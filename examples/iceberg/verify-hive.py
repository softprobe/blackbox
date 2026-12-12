"""Verify Hive scalar session queries against the original DuckLake snapshot."""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
from uuid import UUID

import duckdb

from scalar_catalog import FIELDS, scalar_metadata, write_hadoop_tables_overlay
from verify import identifier


def project(args: argparse.Namespace) -> None:
    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    metadata = scalar_metadata(args.metadata_uri, args.s3_endpoint, region, args.snapshot_id)
    print(write_hadoop_tables_overlay(args.metadata_root, metadata))


def verify(args: argparse.Namespace) -> None:
    from pyhive import hive

    columns = ", ".join(FIELDS)
    table = f"`{args.hive_database}`.`{args.hive_table}`"
    with closing(hive.connect(host=args.hive_host, port=args.hive_port, username=args.hive_user)) as connection:
        with closing(connection.cursor()) as cursor:
            cursor.execute("SET hive.vectorized.execution.enabled=false")
            cursor.execute("SET hive.execution.engine=mr")
            cursor.execute("SET mapreduce.framework.name=local")
            cursor.execute("SET hive.exec.mode.local.auto=true")
            cursor.execute(f"SELECT snapshot_id FROM {table}.snapshots ORDER BY committed_at DESC LIMIT 1")
            if cursor.fetchall() != [(args.snapshot_id,)]:
                raise RuntimeError(f"Hive must register the same DuckLake snapshot {args.snapshot_id}")
            cursor.execute(f"""
                SELECT {columns}
                FROM {table}
                WHERE session_id = '{args.session_id}'
                ORDER BY trace_id, span_id
            """)
            observed = cursor.fetchall()
            cursor.execute(f"SELECT file_path FROM {table}.files")
            observed_files = {row[0] for row in cursor.fetchall()}

    with duckdb.connect() as source:
        source.execute(args.duckdb_setup.read_text())
        expected = source.execute(f"""
            SELECT {columns}, filename
            FROM blackbox."{args.schema}".traces AT (VERSION => {args.snapshot_id})
            WHERE session_id = ?
            ORDER BY trace_id, span_id
        """, [str(args.session_id)]).fetchall()
        source_files = {row[0] for row in source.execute("""
            SELECT data_file
            FROM ducklake_list_files('blackbox', 'traces', schema => ?, snapshot_version => ?)
        """, [args.schema, args.snapshot_id]).fetchall()}
    if not expected or observed != [row[:-1] for row in expected]:
        raise RuntimeError(
            f"Snapshot {args.snapshot_id} returned different spans or HTTP data "
            f"(DuckLake {len(expected)} rows, Hive {len(observed)} rows)"
        )
    if observed_files != source_files:
        raise RuntimeError(f"Hive's snapshot lists different data files: {sorted(observed_files ^ source_files)}")

    request_body = FIELDS.index("http_request_body")
    response_body = FIELDS.index("http_response_body")
    print(json.dumps({
        "session_id": str(args.session_id),
        "ducklake_snapshot": args.snapshot_id,
        "matching_rows": len(observed),
        "matching_http_body_pairs": sum(row[request_body] is not None and row[response_body] is not None for row in observed),
        "matching_snapshot_files": sorted(observed_files),
        "session_files_from_ducklake": sorted({row[-1] for row in expected}),
    }, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    overlay = commands.add_parser("project", help="write a local scalar Iceberg metadata overlay")
    overlay.add_argument("--metadata-uri", required=True)
    overlay.add_argument("--metadata-root", required=True, type=Path)
    overlay.add_argument("--s3-endpoint", help="Endpoint for S3-compatible storage")
    overlay.add_argument("--snapshot-id", type=int, required=True)
    overlay.set_defaults(run=project)

    reader = commands.add_parser("verify", help="compare Hive to read-only DuckLake at the pinned snapshot")
    reader.add_argument("--hive-host", default="127.0.0.1")
    reader.add_argument("--hive-port", type=int, default=10000)
    reader.add_argument("--hive-user", default="hive")
    reader.add_argument("--hive-database", type=identifier, required=True)
    reader.add_argument("--hive-table", type=identifier, required=True)
    reader.add_argument("--schema", type=identifier, required=True)
    reader.add_argument("--duckdb-setup", type=Path, required=True, help="SQL that attaches the source read-only as blackbox")
    reader.add_argument("--snapshot-id", type=int, required=True)
    reader.add_argument("--session-id", type=UUID, required=True)
    reader.set_defaults(run=verify)

    args = parser.parse_args()
    if args.snapshot_id < 0:
        parser.error("--snapshot-id must be nonnegative")
    args.run(args)


if __name__ == "__main__":
    main()
