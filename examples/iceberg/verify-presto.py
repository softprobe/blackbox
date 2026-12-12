"""Serve a read-only scalar Iceberg projection and verify it with Presto."""

import argparse
import json
import os
from pathlib import Path
from threading import Event
from uuid import UUID

import duckdb
import httpx

from scalar_catalog import FIELDS, scalar_metadata, serve_scalar_catalog
from verify import identifier, read_statement_rows


def serve(args: argparse.Namespace) -> None:
    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    metadata = scalar_metadata(args.metadata_uri, args.s3_endpoint, region, args.snapshot_id)
    with serve_scalar_catalog(args.schema, args.metadata_uri, metadata) as address:
        print(address, flush=True)
        try:
            Event().wait()
        except KeyboardInterrupt:
            pass


def verify(args: argparse.Namespace) -> None:
    columns = ", ".join(FIELDS)
    table = f'"{args.iceberg_catalog}"."{args.schema}"'
    statement_url = f"{args.presto_url.rstrip('/')}/v1/statement"
    with httpx.Client(headers={"X-Presto-User": args.presto_user}, timeout=30) as client:
        current = read_statement_rows(client, statement_url, f"""
            SELECT snapshot_id FROM {table}."traces$snapshots"
            ORDER BY committed_at DESC LIMIT 1
        """)
        if current != [[args.snapshot_id]]:
            raise RuntimeError(f"Presto must register the same DuckLake snapshot {args.snapshot_id}")
        observed = [
            tuple(row) for row in read_statement_rows(client, statement_url, f"""
                SELECT {columns}, "$path"
                FROM {table}.traces FOR VERSION AS OF BIGINT '{args.snapshot_id}'
                WHERE session_id = '{args.session_id}'
                ORDER BY trace_id, span_id
            """)
        ]

    with duckdb.connect() as source:
        source.execute(args.duckdb_setup.read_text())
        expected = source.execute(f"""
            SELECT {columns}, filename
            FROM blackbox."{args.schema}".traces AT (VERSION => {args.snapshot_id})
            WHERE session_id = ?
            ORDER BY trace_id, span_id
        """, [str(args.session_id)]).fetchall()
    if not expected or observed != expected:
        raise RuntimeError(
            f"Snapshot {args.snapshot_id} returned different spans, HTTP data or source paths "
            f"(DuckLake {len(expected)} rows, Presto {len(observed)} rows)"
        )
    request_body = FIELDS.index("http_request_body")
    response_body = FIELDS.index("http_response_body")
    print(json.dumps({
        "session_id": str(args.session_id),
        "ducklake_snapshot": args.snapshot_id,
        "matching_rows": len(observed),
        "matching_http_body_pairs": sum(row[request_body] is not None and row[response_body] is not None for row in observed),
        "shared_parquet_files": sorted({row[-1] for row in observed}),
    }, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    shared = argparse.ArgumentParser(add_help=False)
    shared.add_argument("--schema", type=identifier, required=True)
    shared.add_argument("--snapshot-id", type=int, required=True)
    commands = parser.add_subparsers(dest="command", required=True)

    server = commands.add_parser("serve", parents=[shared], help="serve a scalar catalog on a loopback port")
    server.add_argument("--metadata-uri", required=True, help="Existing unpartitioned Iceberg v2 metadata in S3")
    server.add_argument("--s3-endpoint", help="Endpoint for an S3-compatible warehouse")
    server.set_defaults(run=serve)

    reader = commands.add_parser("verify", parents=[shared], help="compare Presto to the pinned live DuckLake snapshot")
    reader.add_argument("--presto-url", required=True)
    reader.add_argument("--presto-user", required=True)
    reader.add_argument("--iceberg-catalog", type=identifier, default="iceberg")
    reader.add_argument("--duckdb-setup", type=Path, required=True, help="SQL that attaches the source read-only as blackbox")
    reader.add_argument("--session-id", type=UUID, required=True)
    reader.set_defaults(run=verify)

    args = parser.parse_args()
    if args.snapshot_id < 0:
        parser.error("--snapshot-id must be nonnegative")
    args.run(args)


if __name__ == "__main__":
    main()
