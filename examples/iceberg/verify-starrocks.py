"""Compare one demo-ota session's HTTP data and original paths at a pinned snapshot."""

import argparse
import json
from getpass import getpass
from pathlib import Path
from uuid import UUID

import duckdb
import pymysql

from verify import identifier


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--starrocks-host", default="127.0.0.1")
    parser.add_argument("--starrocks-port", type=int, default=9030)
    parser.add_argument("--starrocks-user", required=True)
    parser.add_argument("--prompt-password", action="store_true")
    parser.add_argument("--iceberg-catalog", type=identifier, required=True)
    parser.add_argument("--schema", type=identifier, required=True)
    parser.add_argument("--duckdb-setup", type=Path, required=True,
                        help="Local SQL that attaches the source as blackbox in read-only mode")
    parser.add_argument("--snapshot-id", type=int, required=True)
    parser.add_argument("--session-id", type=UUID, required=True)
    args = parser.parse_args()
    if args.snapshot_id < 0:
        parser.error("--snapshot-id must be nonnegative")

    session_id = str(args.session_id)
    columns = """trace_id, span_id, service_name, http_request_path,
                 http_response_status_code, http_request_body, http_response_body"""
    catalog = f"`{args.iceberg_catalog}`.`{args.schema}`"
    password = getpass("StarRocks password: ") if args.prompt_password else ""
    with pymysql.connect(host=args.starrocks_host, port=args.starrocks_port, user=args.starrocks_user,
                         password=password, connect_timeout=10, read_timeout=60) as starrocks:
        with starrocks.cursor() as query:
            query.execute(f"""
                SELECT {columns}, `_file`
                FROM {catalog}.traces FOR VERSION AS OF CAST(%s AS BIGINT)
                WHERE session_id = %s
                ORDER BY trace_id, span_id
            """, (args.snapshot_id, session_id))
            observed = query.fetchall()

    with duckdb.connect() as source:
        source.execute(args.duckdb_setup.read_text())
        expected = source.execute(f"""
            SELECT {columns}, filename
            FROM blackbox."{args.schema}".traces AT (VERSION => {args.snapshot_id})
            WHERE session_id = ?
            ORDER BY trace_id, span_id
        """, [session_id]).fetchall()
        source_files = {
            row[0] for row in source.execute("""
                SELECT data_file
                FROM ducklake_list_files('blackbox', 'traces', schema => ?, snapshot_version => ?)
            """, [args.schema, args.snapshot_id]).fetchall()
        }

    observed_files = {row[-1] for row in observed}
    if not expected or tuple(expected) != observed:
        raise RuntimeError(
            f"Snapshot {args.snapshot_id} returned different spans, HTTP data or source paths "
            f"(DuckLake {len(expected)} rows, StarRocks {len(observed)} rows)"
        )
    if not observed_files <= source_files:
        raise RuntimeError(f"StarRocks returned paths outside the DuckLake snapshot: {observed_files - source_files}")
    print(json.dumps({
        "session_id": session_id,
        "ducklake_snapshot": args.snapshot_id,
        "matching_rows": len(observed),
        "matching_http_body_pairs": sum(row[5] is not None and row[6] is not None for row in observed),
        "shared_parquet_files": sorted(observed_files),
    }, indent=2))


if __name__ == "__main__":
    main()
