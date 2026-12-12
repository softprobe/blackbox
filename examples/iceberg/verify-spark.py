"""Compare Spark and DuckDB on the original Parquet files of one scalar Iceberg snapshot."""

import argparse
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

import boto3
import duckdb
from pyspark.sql import SparkSession, functions as F

from verify import identifier


FIELDS = (
    "trace_id", "span_id", "session_id", "service_name", "http_request_path",
    "http_response_status_code", "http_request_body", "http_response_body",
)


def scalar_metadata(uri: str, endpoint: str | None, region: str, snapshot: int) -> dict:
    location = urlsplit(uri)
    if location.scheme != "s3" or not location.netloc or not location.path.strip("/"):
        raise ValueError("Expected the URI of an existing Iceberg metadata object in S3")
    storage = boto3.client("s3", region_name=region, endpoint_url=endpoint)
    with closing(storage.get_object(Bucket=location.netloc, Key=location.path.lstrip("/"))["Body"]) as document:
        metadata = json.load(document)
    if metadata.get("format-version") != 2 or metadata.get("current-snapshot-id") != snapshot:
        raise ValueError(f"Expected an Iceberg v2 metadata object at DuckLake snapshot {snapshot}")
    if any(spec["fields"] for spec in metadata["partition-specs"]):
        raise ValueError("Use the unpartitioned Iceberg metadata published over this DuckLake snapshot")

    for schema in metadata["schemas"]:
        schema["fields"] = [field for field in schema["fields"] if field["name"] in FIELDS]
        ids = {field["id"] for field in schema["fields"]}
        if "identifier-field-ids" in schema:
            schema["identifier-field-ids"] = [field_id for field_id in schema["identifier-field-ids"] if field_id in ids]
    current_schema = next(schema for schema in metadata["schemas"] if schema["schema-id"] == metadata["current-schema-id"])
    if {field["name"] for field in current_schema["fields"]} != set(FIELDS):
        raise ValueError("The existing Iceberg schema does not contain the full scalar session projection")

    metadata["sort-orders"] = [{"order-id": 0, "fields": []}]
    metadata["default-sort-order-id"] = 0
    metadata.setdefault("properties", {})["read.parquet.vectorization.enabled"] = "false"
    return metadata


def read_spark(args: argparse.Namespace, metadata: dict, region: str) -> list[tuple]:
    table = f"/v1/namespaces/{args.schema}/tables/traces"

    class Catalog(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            path = urlsplit(self.path).path
            if path == "/v1/config":
                body = {"defaults": {}, "overrides": {}}
            elif path == table:
                body = {"metadata-location": args.metadata_uri, "metadata": metadata, "config": {}}
            else:
                self.send_error(404)
                return
            payload = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_POST(self) -> None:
            if urlsplit(self.path).path == f"{table}/metrics":
                self.send_response(204)
                self.end_headers()
            else:
                self.send_error(405)

    with ThreadingHTTPServer(("127.0.0.1", 0), Catalog) as catalog:
        worker = Thread(target=catalog.serve_forever, daemon=True)
        worker.start()
        try:
            builder = (
                SparkSession.builder.master("local[2]")
                .appName("Blackbox DuckLake scalar verification")
                .config("spark.jars", args.jars)
                .config("spark.ui.enabled", "false")
                .config("spark.driver.bindAddress", "127.0.0.1")
                .config("spark.sql.catalog.scalars", "org.apache.iceberg.spark.SparkCatalog")
                .config("spark.sql.catalog.scalars.type", "rest")
                .config("spark.sql.catalog.scalars.uri", f"http://127.0.0.1:{catalog.server_port}")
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
        finally:
            catalog.shutdown()
            worker.join()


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
