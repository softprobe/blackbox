"""Verify Impala scalar session queries against the original DuckLake snapshot."""

import argparse
import json
import os
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

import boto3
import duckdb
from impala.dbapi import connect

from verify import identifier

FIELDS = (
    "trace_id", "span_id", "session_id", "service_name", "http_request_path",
    "http_response_status_code", "http_request_body", "http_response_body",
)


def project_metadata(args: argparse.Namespace) -> None:
    location = urlsplit(args.metadata_uri)
    if location.scheme != "s3" or not location.netloc or not location.path.strip("/"):
        raise ValueError("Use the S3 URI of the published unpartitioned Iceberg metadata JSON")
    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    storage = boto3.client("s3", region_name=region, endpoint_url=args.s3_endpoint)
    with closing(storage.get_object(Bucket=location.netloc, Key=location.path.lstrip("/"))["Body"]) as document:
        metadata = json.load(document)
    if metadata.get("format-version") != 2 or metadata.get("current-snapshot-id") != args.snapshot_id:
        raise ValueError(f"Expected Iceberg v2 metadata at DuckLake snapshot {args.snapshot_id}")
    if any(spec["fields"] for spec in metadata["partition-specs"]):
        raise ValueError("Use the unpartitioned Iceberg metadata for this DuckLake snapshot")

    for schema in metadata["schemas"]:
        schema["fields"] = [field for field in schema["fields"] if field["name"] in FIELDS]
        field_ids = {field["id"] for field in schema["fields"]}
        if "identifier-field-ids" in schema:
            schema["identifier-field-ids"] = [field for field in schema["identifier-field-ids"] if field in field_ids]
    current_schema = next(schema for schema in metadata["schemas"] if schema["schema-id"] == metadata["current-schema-id"])
    if {field["name"] for field in current_schema["fields"]} != set(FIELDS):
        raise ValueError("The Iceberg metadata does not include the full scalar session projection")

    metadata["sort-orders"] = [{"order-id": 0, "fields": []}]
    metadata["default-sort-order-id"] = 0
    metadata.setdefault("properties", {})["write.object-storage.enabled"] = "true"
    output = args.metadata_root / "metadata"
    output.mkdir(parents=True)
    (output / "v1.metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
    (output / "version-hint.text").write_text("1\n", encoding="utf-8")
    print(output)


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
