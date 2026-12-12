"""Verify DataFusion scalar session rows on the original DuckLake warehouse."""

import argparse
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

import boto3
import duckdb
from datafusion import SessionContext
from pyiceberg.expressions import EqualTo
from pyiceberg.table import StaticTable

from scalar_catalog import FIELDS, scalar_metadata
from verify import identifier


def iceberg_storage_properties(region: str, endpoint: str | None) -> dict[str, str]:
    props = {"s3.region": region}
    if credentials := boto3.Session().get_credentials():
        credentials = credentials.get_frozen_credentials()
        props.update({
            "s3.access-key-id": credentials.access_key,
            "s3.secret-access-key": credentials.secret_key,
        })
        if credentials.token:
            props["s3.session-token"] = credentials.token
    if endpoint:
        props.update({"s3.endpoint": endpoint, "s3.path-style-access": "true"})
    return props


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--schema", type=identifier, required=True)
    parser.add_argument("--metadata-uri", required=True, help="Existing unpartitioned Iceberg v2 metadata in S3")
    parser.add_argument("--s3-endpoint", help="Endpoint for an S3-compatible warehouse")
    parser.add_argument("--duckdb-setup", type=Path, required=True, help="SQL that attaches the source read-only as blackbox")
    parser.add_argument("--snapshot-id", type=int, required=True)
    parser.add_argument("--session-id", type=UUID, required=True)
    args = parser.parse_args()
    if args.snapshot_id < 0:
        parser.error("--snapshot-id must be nonnegative")

    session_id = str(args.session_id)
    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    metadata = scalar_metadata(args.metadata_uri, args.s3_endpoint, region, args.snapshot_id)
    columns = ", ".join(FIELDS)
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
    if not expected:
        raise RuntimeError(f"No rows for the session at the original DuckLake snapshot {args.snapshot_id}")

    with TemporaryDirectory(prefix="blackbox-iceberg-") as temp:
        # This file contains only metadata. The existing manifests still refer to the source objects.
        projected_metadata = Path(temp) / "scalar.metadata.json"
        projected_metadata.write_text(json.dumps(metadata), encoding="utf-8")
        table = StaticTable.from_metadata(
            projected_metadata.as_uri(), iceberg_storage_properties(region, args.s3_endpoint),
        )
        planned = {str(task.file.file_path) for task in table.scan(row_filter=EqualTo("session_id", session_id)).plan_files()}
        if not planned or not planned <= source_files:
            raise RuntimeError("The Iceberg plan does not resolve to the original DuckLake snapshot files")

        ctx = SessionContext()
        ctx.register_table("traces", table)
        frame = ctx.sql(f"""
            SELECT {columns} FROM traces
            WHERE session_id = $session
            ORDER BY trace_id, span_id
        """, param_values={"session": session_id})
        observed = [tuple(row[name] for name in FIELDS) for row in frame.to_arrow_table().to_pylist()]

    expected_files = {row[-1] for row in expected}
    if observed != [row[:-1] for row in expected] or not expected_files <= planned:
        raise RuntimeError(
            f"Snapshot {args.snapshot_id} returned different spans, HTTP data or planned source files "
            f"(DuckLake {len(expected)} rows, DataFusion {len(observed)} rows)"
        )

    request_body = FIELDS.index("http_request_body")
    response_body = FIELDS.index("http_response_body")
    print(json.dumps({
        "session_id": session_id,
        "ducklake_snapshot": args.snapshot_id,
        "matching_rows": len(observed),
        "matching_http_body_pairs": sum(row[request_body] is not None and row[response_body] is not None for row in observed),
        "original_parquet_files_in_scan_plan": sorted(planned),
        "original_parquet_files_with_session": sorted(expected_files),
    }, indent=2))


if __name__ == "__main__":
    main()
