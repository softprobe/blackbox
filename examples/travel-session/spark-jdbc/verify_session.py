#!/usr/bin/env python3
"""Verify that Spark JDBC can query a captured Travel OTA session through DuckDB."""

import argparse
import json
import re
from pathlib import Path

import duckdb
from pyspark.sql import SparkSession


def utc_timestamp(value):
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z", value):
        raise argparse.ArgumentTypeError("use an RFC 3339 UTC timestamp ending in Z")
    return value


def sql_string(value):
    return "'" + value.replace("'", "''") + "'"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--init-sql", required=True, type=Path)
    parser.add_argument("--schema", default="main", help="DuckLake table schema")
    parser.add_argument("--snapshot-id", required=True, type=int)
    parser.add_argument("--workspace-id", required=True)
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--from", dest="start", required=True, type=utc_timestamp)
    parser.add_argument("--to", dest="end", required=True, type=utc_timestamp)
    args = parser.parse_args()

    init_path = args.init_sql.resolve(strict=True)
    if not init_path.is_file() or init_path.stat().st_mode & 0o077:
        parser.error("--init-sql must be a private file with mode 0600")
    if ";" in str(init_path):
        parser.error("--init-sql path cannot contain a semicolon")
    schema = '"' + args.schema.replace('"', '""') + '"'
    start = sql_string(args.start)
    end = sql_string(args.end)
    query = f"""
        SELECT trace_id, span_id, parent_span_id, service_name,
               http_request_path, http_response_status_code,
               http_request_body, http_response_body,
               epoch_ns(timestamp) AS timestamp_ns, filename AS source_file
        FROM blackbox.{schema}.traces AT (VERSION => {args.snapshot_id})
        WHERE workspace_id = {sql_string(args.workspace_id)}
          AND session_id = {sql_string(args.session_id)}
          AND timestamp >= CAST({start} AS TIMESTAMP_NS)
          AND timestamp < CAST({end} AS TIMESTAMP_NS)
    """
    connection_options = {"TimeZone": "UTC", "threads": "2"}
    with duckdb.connect(config=connection_options) as source:
        if not source.execute(
            "SELECT CAST(? AS TIMESTAMP_NS) < CAST(? AS TIMESTAMP_NS)", [args.start, args.end]
        ).fetchone()[0]:
            parser.error("--from must precede --to")
        source.execute(init_path.read_text(encoding="utf-8"))
        expected = source.execute(query + " ORDER BY trace_id, span_id").fetchall()
        if not expected:
            parser.error("no spans matched the workspace, session, UTC window and snapshot")
        snapshot_files = {
            row[0] for row in source.execute(
                """
                SELECT data_file FROM ducklake_list_files(
                    'blackbox', 'traces', schema => ?, snapshot_version => ?
                )
                """,
                [args.schema, args.snapshot_id],
            ).fetchall()
        }
        source_files = {row[-1] for row in expected}
        if not source_files <= snapshot_files:
            parser.error("some spans are not in the snapshot's Parquet files, use a snapshot after flushing")

    spark = SparkSession.builder.appName("Blackbox DuckLake read through JDBC").getOrCreate()
    try:
        observed = [
            tuple(row) for row in (
                spark.read.format("jdbc")
                .option("driver", "org.duckdb.DuckDBDriver")
                .option("url", f"jdbc:duckdb:;session_init_sql_file={init_path}")
                .option("query", query)
                .options(**connection_options)
                .load()
                .orderBy("trace_id", "span_id")
                .collect()
            )
        ]
        if observed != expected:
            raise SystemExit("Spark JDBC returned a different session projection than direct DuckDB")
    finally:
        spark.stop()

    print(json.dumps({
        "session_id": args.session_id,
        "snapshot_id": args.snapshot_id,
        "from_utc": args.start,
        "to_utc": args.end,
        "matching_spans": len(observed),
        "matching_http_body_pairs": sum(row[6] is not None and row[7] is not None for row in observed),
        "original_parquet_files": sorted(source_files),
    }, indent=2))


if __name__ == "__main__":
    main()
