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


def utc_nanoseconds(value: str, *, allow_naive: bool = False) -> int:
    parts = re.fullmatch(
        r"([0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2})"
        r"(?:[.,]([0-9]{1,9}))?(Z|[+-][0-9]{2}(?::?[0-9]{2})?)?",
        value,
    )
    if not parts or (not parts[3] and not allow_naive):
        raise argparse.ArgumentTypeError("Use an ISO timestamp with a UTC offset and up to nine fractional digits")
    second = datetime.fromisoformat(parts[1] + (parts[3] or "+00:00"))
    elapsed = second - datetime(1970, 1, 1, tzinfo=timezone.utc)
    fraction = int((parts[2] or "").ljust(9, "0"))
    return (elapsed.days * 86400 + elapsed.seconds) * 1_000_000_000 + fraction


def trino_timestamp(nanoseconds: int) -> str:
    second, fraction = divmod(nanoseconds, 1_000_000_000)
    utc = datetime.fromtimestamp(second, tz=timezone.utc)
    return f"TIMESTAMP '{utc:%Y-%m-%d %H:%M:%S}.{fraction:09}'"


def read_statement_rows(client: httpx.Client, statement_url: str, sql: str) -> list[list]:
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
    parser.add_argument("--snapshot-id", type=int,
                        help="Compare a retained DuckLake snapshot that the bridge published")
    parser.add_argument("--session-id", type=UUID, required=True)
    parser.add_argument("--from", dest="start", type=utc_nanoseconds, required=True)
    parser.add_argument("--to", dest="end", type=utc_nanoseconds, required=True)
    args = parser.parse_args()
    if args.start >= args.end:
        parser.error("--from must precede --to")
    if args.snapshot_id is not None and args.snapshot_id < 0:
        parser.error("--snapshot-id must be nonnegative")

    iceberg = f'"{args.iceberg_catalog}"."{args.schema}"'
    statement_url = f"{args.trino_url.rstrip('/')}/v1/statement"
    with httpx.Client(headers={"X-Trino-User": args.trino_user}, timeout=30) as client:
        snapshot_id = args.snapshot_id
        if snapshot_id is None:
            properties = read_statement_rows(client, statement_url, f"""
                SELECT value FROM {iceberg}."traces$properties"
                WHERE key = 'ducklake.snapshot-id'
            """)
            if len(properties) != 1:
                raise RuntimeError("The Iceberg catalog did not report a DuckLake snapshot ID")
            snapshot_id = int(properties[0][0])
        iceberg_rows = read_statement_rows(client, statement_url, f"""
            SELECT trace_id, span_id, http_response_status_code,
                   http_request_body, http_response_body, "$path",
                   CAST("timestamp" AS varchar)
            FROM {iceberg}.traces FOR VERSION AS OF BIGINT '{snapshot_id}'
            WHERE session_id = '{args.session_id}'
              AND "timestamp" >= {trino_timestamp(args.start)}
              AND "timestamp" < {trino_timestamp(args.end)}
            ORDER BY trace_id, span_id
        """)

    observed = [
        (*span, utc_nanoseconds(recorded_at, allow_naive=True))
        for *span, recorded_at in iceberg_rows
    ]

    with duckdb.connect() as source:
        source.execute("SET TimeZone = 'UTC'")
        source.execute(args.duckdb_setup.read_text())
        ducklake_rows = source.execute(f"""
            SELECT trace_id, span_id, http_response_status_code,
                   http_request_body, http_response_body, filename,
                   epoch_ns(timestamp)
            FROM blackbox."{args.schema}".traces AT (VERSION => {snapshot_id})
            WHERE session_id = ?
              AND timestamp >= make_timestamp_ns(?)
              AND timestamp < make_timestamp_ns(?)
            ORDER BY trace_id, span_id
        """, [str(args.session_id), args.start, args.end]).fetchall()
        ducklake_files = {
            row[0] for row in source.execute("""
                SELECT data_file
                FROM ducklake_list_files('blackbox', 'traces', schema => ?, snapshot_version => ?)
            """, [args.schema, snapshot_id]).fetchall()
        }

    iceberg_files = {row[5] for row in observed}
    if not ducklake_rows or ducklake_rows != observed:
        raise RuntimeError(
            f"Snapshot {snapshot_id} returned different spans, timestamps, HTTP data or source files "
            f"(DuckLake {len(ducklake_rows)} rows, Iceberg {len(observed)} rows)"
        )
    if not iceberg_files <= ducklake_files:
        raise RuntimeError(f"Iceberg returned files outside the DuckLake snapshot: {iceberg_files - ducklake_files}")
    print(json.dumps({
        "session_id": str(args.session_id),
        "ducklake_snapshot": snapshot_id,
        "matching_rows": len(ducklake_rows),
        "matching_http_body_pairs": sum(row[3] is not None and row[4] is not None for row in ducklake_rows),
        "trace_ids": sorted({row[0] for row in observed}),
        "shared_parquet_files": sorted(iceberg_files),
    }, indent=2))


if __name__ == "__main__":
    main()
