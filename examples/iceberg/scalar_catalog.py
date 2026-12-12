"""Read a scalar Iceberg catalog projection over existing DuckLake data."""

from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

import boto3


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


def write_hadoop_tables_overlay(metadata_root: Path, metadata: dict) -> Path:
    output = metadata_root / "metadata"
    output.mkdir(parents=True, exist_ok=True)
    (output / "v1.metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
    (output / "version-hint.text").write_text("1\n", encoding="utf-8")
    return output


@contextmanager
def serve_scalar_catalog(schema: str, metadata_uri: str, metadata: dict):
    namespace = f"/v1/namespaces/{schema}"
    table = f"{namespace}/tables/traces"

    class Catalog(BaseHTTPRequestHandler):
        def respond(self, status: int, body: dict) -> None:
            payload = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self) -> None:
            path = urlsplit(self.path).path
            if path == "/v1/config":
                body = {"defaults": {}, "overrides": {}}
            elif path == "/v1/namespaces":
                body = {"namespaces": [[schema]]}
            elif path == namespace:
                body = {"namespace": [schema], "properties": {}}
            elif path == f"{namespace}/tables":
                body = {"identifiers": [{"namespace": [schema], "name": "traces"}]}
            elif path == table:
                body = {"metadata-location": metadata_uri, "metadata": metadata, "config": {}}
            else:
                error = "NoSuchViewException" if "/views/" in path else "NoSuchTableException"
                self.respond(404, {"error": {"type": error, "message": "Object not found", "code": 404}})
                return
            self.respond(200, body)

        def do_HEAD(self) -> None:
            path = urlsplit(self.path).path
            self.send_response(200 if path in {namespace, table} else 404)
            self.end_headers()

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
            yield f"http://127.0.0.1:{catalog.server_port}"
        finally:
            catalog.shutdown()
            worker.join()
