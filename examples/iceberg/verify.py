"""Compare one demo-ota session at the same published DuckLake snapshot."""

import argparse
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

import duckdb
import httpx


def identifier(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", value):
        raise argparse.ArgumentTypeError("Use a SQL identifier with letters, digits and underscores")
    return value


def utc_timestamp(value: str) -> datetime:
    value = datetime.fromisoformat(value)
    if value.tzinfo is None:
        raise argparse.ArgumentTypeError("Include the UTC offset")
    return value.astimezone(timezone.utc)


def trino_query(client: httpx.Client, statement_url: str, sql: str) -> list[list]:
    response = client.post(statement_url, content=sql)
    rows = []
    while True:
        response.raise_for_status()
        result = response.json()
        if "error" in result:
            raise RuntimeError(result["error"]["message"])
        rows.extend(result.get("data") or [])
        next_uri = result.get("nextUri")
        if not next_uri:
            return rows
        response = client.get(next_uri)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trino-url", required=True)
    parser.add_argument("--trino-user", required=True)
    parser.add_argument("--iceberg-catalog", type=identifier, default="iceberg")
    parser.add_argument("--schema", type=identifier, required=True)
    parser.add_argument("--duckdb-setup", type=Path, required=True,
                        help="Local SQL that attaches the source as blackbox in read-only mode")
    parser.add_argument("--session-id", type=UUID, required=True)
    parser.add_argument("--from", dest="start", type=utc_timestamp, required=True)
    parser.add_argument("--to", dest="end", type=utc_timestamp, required=True)
    args = parser.parse_args()
    if args.start >= args.end:
        parser.error("--from must precede --to")

    iceberg = f'"{args.iceberg_catalog}"."{args.schema}"'
    statement_url = f"{args.trino_url.rstrip('/')}/v1/statement"
    with httpx.Client(headers={"X-Trino-User": args.trino_user}, timeout=30) as client:
        properties = trino_query(client, statement_url, f"""
            SELECT value FROM {iceberg}."traces$properties"
            WHERE key = 'ducklake.snapshot-id'
        """)
        if len(properties) != 1:
            raise RuntimeError("The Iceberg catalog did not report a DuckLake snapshot ID")
        snapshot_id = int(properties[0][0])
        iceberg_rows = trino_query(client, statement_url, f"""
            SELECT trace_id, span_id, http_response_status_code,
                   http_request_body, http_response_body, "$path",
                   CAST("timestamp" AS varchar)
            FROM {iceberg}.traces FOR VERSION AS OF BIGINT '{snapshot_id}'
            WHERE session_id = '{args.session_id}'
            ORDER BY trace_id, span_id
        """)

    # Apply the capture window after Trino's session-ID predicate. Versions
    # of DuckIceLake that publish microsecond bounds for timestamp_ns can
    # silently omit files when the timestamp predicate is pushed down.
    iceberg_rows = [
        row for row in iceberg_rows
        if args.start <= datetime.fromisoformat(row[6]).replace(tzinfo=timezone.utc) < args.end
    ]

    with duckdb.connect() as source:
        source.execute("SET TimeZone = 'UTC'")
        source.execute(args.duckdb_setup.read_text())
        ducklake_rows = source.execute(f"""
            SELECT trace_id, span_id, http_response_status_code,
                   http_request_body, http_response_body
            FROM blackbox."{args.schema}".traces AT (VERSION => {snapshot_id})
            WHERE session_id = ?
              AND timestamp >= ?::TIMESTAMPTZ::TIMESTAMP_NS
              AND timestamp < ?::TIMESTAMPTZ::TIMESTAMP_NS
            ORDER BY trace_id, span_id
        """, [str(args.session_id), args.start, args.end]).fetchall()
        ducklake_files = {
            row[0] for row in source.execute("""
                SELECT data_file
                FROM ducklake_list_files('blackbox', 'traces', schema => ?, snapshot_version => ?)
            """, [args.schema, snapshot_id]).fetchall()
        }

    iceberg_files = {row[5] for row in iceberg_rows}
    if not ducklake_rows or ducklake_rows != [tuple(row[:5]) for row in iceberg_rows]:
        raise RuntimeError(
            f"Snapshot {snapshot_id} returned different ordered trace IDs, span IDs, statuses or HTTP bodies "
            f"(DuckLake {len(ducklake_rows)} rows, Iceberg {len(iceberg_rows)} rows)"
        )
    if not iceberg_files <= ducklake_files:
        raise RuntimeError(f"Iceberg returned files outside the DuckLake snapshot: {iceberg_files - ducklake_files}")
    print(json.dumps({
        "session_id": str(args.session_id),
        "ducklake_snapshot": snapshot_id,
        "matching_rows": len(ducklake_rows),
        "matching_http_body_pairs": sum(row[3] is not None and row[4] is not None for row in ducklake_rows),
        "trace_ids": sorted({row[0] for row in iceberg_rows}),
        "shared_parquet_files": sorted(iceberg_files),
    }, indent=2))


if __name__ == "__main__":
    main()
