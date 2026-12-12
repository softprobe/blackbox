"""Verify Impala scalar session queries against the original DuckLake snapshot."""

import argparse
import json
import os
from contextlib import closing
from pathlib import Path
from uuid import UUID

import duckdb
from impala.dbapi import connect

from scalar_catalog import FIELDS, scalar_metadata, write_hadoop_tables_overlay
from verify import identifier

def project_metadata(args: argparse.Namespace) -> None:
    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    metadata = scalar_metadata(args.metadata_uri, args.s3_endpoint, region, args.snapshot_id)
    metadata["properties"]["write.object-storage.enabled"] = "true"
    print(write_hadoop_tables_overlay(args.metadata_root, metadata))


def verify_session(args: argparse.Namespace) -> None:
    session_id = str(args.session_id)
    columns = ", ".join(FIELDS)
    table = f"`{args.impala_database}`.`{args.impala_table}`"
    with connect(host=args.impala_host, port=args.impala_port, auth_mechanism="NOSASL") as connection:
        with connection.cursor() as query:
            query.execute(f"SELECT snapshot_id FROM {table}.`snapshots` ORDER BY committed_at DESC LIMIT 1")
            if query.fetchone() != (args.snapshot_id,):
                raise RuntimeError(f"Impala must register the same DuckLake snapshot {args.snapshot_id}")
            query.execute(f"""
                SELECT {columns}
                FROM {table} FOR SYSTEM_VERSION AS OF {args.snapshot_id}
                WHERE session_id = %s
                ORDER BY trace_id, span_id
            """, (session_id,))
            observed = query.fetchall()
            query.execute(f"SELECT file_path FROM {table}.`files`")
            observed_files = {row[0] for row in query.fetchall()}

    with duckdb.connect() as source:
        source.execute(args.duckdb_setup.read_text(encoding="utf-8"))
        expected = source.execute(f"""
            SELECT {columns}, filename
            FROM blackbox."{args.schema}".traces AT (VERSION => {args.snapshot_id})
            WHERE session_id = ?
            ORDER BY trace_id, span_id
        """, [session_id]).fetchall()
        source_files = {row[0] for row in source.execute("""
            SELECT data_file
            FROM ducklake_list_files('blackbox', 'traces', schema => ?, snapshot_version => ?)
        """, [args.schema, args.snapshot_id]).fetchall()}
    if not expected or [row[:-1] for row in expected] != observed:
        raise RuntimeError(
            f"Snapshot {args.snapshot_id} returned different session IDs, HTTP metadata or bodies "
            f"(DuckLake {len(expected)} rows, Impala {len(observed)} rows)"
        )
    if observed_files != source_files:
        raise RuntimeError(f"Impala's snapshot lists different data files: {sorted(observed_files ^ source_files)}")
    print(json.dumps({
        "session_id": session_id,
        "ducklake_snapshot": args.snapshot_id,
        "matching_rows": len(observed),
        "matching_http_body_pairs": sum(row[6] is not None and row[7] is not None for row in observed),
        "matching_snapshot_files": sorted(observed_files),
        "session_files_from_ducklake": sorted({row[-1] for row in expected}),
    }, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    project = commands.add_parser("project", help="write a local scalar Iceberg metadata overlay")
    project.add_argument("--metadata-uri", required=True)
    project.add_argument("--metadata-root", required=True, type=Path)
    project.add_argument("--s3-endpoint", help="endpoint for S3-compatible storage")
    project.add_argument("--snapshot-id", type=int, required=True)
    project.set_defaults(run=project_metadata)
    verify = commands.add_parser("verify", help="compare the registered Impala table to read-only DuckLake")
    verify.add_argument("--impala-host", default="127.0.0.1")
    verify.add_argument("--impala-port", type=int, default=21050)
    verify.add_argument("--impala-database", type=identifier, required=True)
    verify.add_argument("--impala-table", type=identifier, required=True)
    verify.add_argument("--schema", type=identifier, required=True)
    verify.add_argument("--duckdb-setup", type=Path, required=True, help="SQL that attaches the source read-only as blackbox")
    verify.add_argument("--snapshot-id", type=int, required=True)
    verify.add_argument("--session-id", type=UUID, required=True)
    verify.set_defaults(run=verify_session)
    args = parser.parse_args()
    if args.snapshot_id < 0:
        parser.error("--snapshot-id must be nonnegative")
    args.run(args)


if __name__ == "__main__":
    main()
