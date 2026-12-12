"""Compare Spark and DuckDB on the original Parquet files of one scalar Iceberg snapshot."""

import argparse
import json
import os
from pathlib import Path

import duckdb
from pyspark.sql import SparkSession, functions as F

from scalar_catalog import FIELDS, scalar_metadata, serve_scalar_catalog
from verify import identifier


def read_spark(args: argparse.Namespace, metadata: dict, region: str) -> list[tuple]:
    with serve_scalar_catalog(args.schema, args.metadata_uri, metadata) as catalog_url:
        builder = (
            SparkSession.builder.master("local[2]")
            .appName("Blackbox DuckLake scalar verification")
            .config("spark.jars", args.jars)
            .config("spark.ui.enabled", "false")
            .config("spark.driver.bindAddress", "127.0.0.1")
            .config("spark.sql.catalog.scalars", "org.apache.iceberg.spark.SparkCatalog")
            .config("spark.sql.catalog.scalars.type", "rest")
            .config("spark.sql.catalog.scalars.uri", catalog_url)
            .config("spark.sql.catalog.scalars.io-impl", "org.apache.iceberg.aws.s3.S3FileIO")
            .config("spark.sql.catalog.scalars.client.region", region)
        )
        if args.s3_endpoint:
            builder = (builder.config("spark.sql.catalog.scalars.s3.endpoint", args.s3_endpoint)
                       .config("spark.sql.catalog.scalars.s3.path-style-access", "true"))
        spark = builder.getOrCreate()
        try:
            rows = (
                spark.read.table(f"scalars.{args.schema}.traces")
                .where(F.col("session_id") == args.session_id)
                .select(*FIELDS, "_file")
                .orderBy("trace_id", "span_id")
                .collect()
            )
            return [tuple(row) for row in rows]
        finally:
            spark.stop()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--schema", type=identifier, required=True)
    parser.add_argument("--metadata-uri", required=True, help="Existing unpartitioned Iceberg v2 metadata in S3")
    parser.add_argument("--s3-endpoint", help="Endpoint for an S3-compatible warehouse")
    parser.add_argument("--duckdb-setup", type=Path, required=True, help="SQL that attaches the source read-only as blackbox")
    parser.add_argument("--snapshot-id", type=int, required=True)
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--jars", required=True, help="Comma-separated paths to the matching Iceberg Spark runtime and AWS bundle")
    args = parser.parse_args()
    if args.snapshot_id < 0:
        parser.error("--snapshot-id must be nonnegative")

    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
    metadata = scalar_metadata(args.metadata_uri, args.s3_endpoint, region, args.snapshot_id)
    columns = ", ".join(FIELDS)
    with duckdb.connect() as source:
        source.execute(args.duckdb_setup.read_text())
        expected = source.execute(f"""
            SELECT {columns}, filename
            FROM blackbox."{args.schema}".traces AT (VERSION => {args.snapshot_id})
            WHERE session_id = ?
            ORDER BY trace_id, span_id
        """, [args.session_id]).fetchall()
        source_files = {row[0] for row in source.execute("""
            SELECT data_file
            FROM ducklake_list_files('blackbox', 'traces', schema => ?, snapshot_version => ?)
        """, [args.schema, args.snapshot_id]).fetchall()}
    if not expected:
        raise RuntimeError(f"The original DuckLake snapshot {args.snapshot_id} has no rows for this session")

    observed = read_spark(args, metadata, region)
    observed_files = {row[-1] for row in observed}
    if observed != expected or not observed_files <= source_files:
        raise RuntimeError(
            f"Snapshot {args.snapshot_id} returned different spans, HTTP data or source paths "
            f"(DuckLake {len(expected)} rows, Spark {len(observed)} rows)"
        )

    request_body = FIELDS.index("http_request_body")
    response_body = FIELDS.index("http_response_body")
    print(json.dumps({
        "session_id": args.session_id,
        "ducklake_snapshot": args.snapshot_id,
        "matching_rows": len(observed),
        "matching_http_body_pairs": sum(row[request_body] is not None and row[response_body] is not None for row in observed),
        "shared_parquet_files": sorted(observed_files),
    }, indent=2))


if __name__ == "__main__":
    main()
