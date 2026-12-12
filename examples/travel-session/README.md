# Query one Travel OTA session

Complete a [demo-ota v3.0.0 booking](https://docs.softprobe.ai/en/blackbox/end-to-end-session-tracing), from flight search through payment and issuance. In Explorer, open the session and record its ID, workspace ID, UTC time window, and the trace ID of the pay-and-issue step. Use a clean run with synthetic traveler and payment information.

Use those values in each query so you can compare the search, booking, and pay-and-issue spans across the same session.

## CLI and HTTP

The local `blackbox up` profile uses `http://127.0.0.1:8090`. Set `SESSION_ID`, `TRACE_ID`, `FROM_UTC`, and `TO_UTC` from Explorer. Use the UTC boundaries in RFC 3339 format.

```sh
blackbox --json sessions search --from "$FROM_UTC" --to "$TO_UTC"
blackbox --json sessions get "$SESSION_ID"
blackbox --json traces get "$TRACE_ID" --session-id "$SESSION_ID"
```

From a script, request the same session and trace. Demo session IDs are safe path segments.

```sh
BLACKBOX_URL=http://127.0.0.1:8090
curl -fsS "$BLACKBOX_URL/v1/sessions/$SESSION_ID"
curl -fsS --get "$BLACKBOX_URL/v1/traces/$TRACE_ID" \
  --data-urlencode "session_id=$SESSION_ID"
```

For an authenticated server, use the correct query URL and a [workspace query credential](https://docs.softprobe.ai/en/blackbox/query/http-api#choose-your-query-url). A workspace ingestion key authorizes telemetry export.

Compare the returned span IDs and request and response payloads with **Graph** in Explorer. Open `POST /api/flights/payandissue` and use its trace ID to find the correlated issuance notification when outbound capture recorded it.

## MCP and Grafana

Connect [Blackbox MCP](https://docs.softprobe.ai/en/blackbox/query/mcp), then ask the agent to open this session and find the search, booking and pay-and-issue spans. Give it the session ID and UTC window. Ask it to report the trace and span IDs and the captured result for each step.

In [Grafana with the Blackbox Tempo data source](https://docs.softprobe.ai/en/blackbox/query/grafana), use the same UTC window and open the pay-and-issue trace ID directly. To find the demo backend by service, use TraceQL `{ resource.service.name = "travel-ota" }`. If you also collected the demo's application logs, search with LogQL `{service_name="travel-ota"}` and follow the trace ID on the relevant record.

## Export the session from DuckLake

Run the exporter on the Blackbox host with Python 3.11+ and the DuckDB version compatible with the Blackbox release. This example uses the SQLite DuckLake catalog of a local `blackbox up` instance. The first invocation installs the DuckLake and SQLite extensions. `WORKSPACE_ID` is the workspace that owns the selected session.

```sh
python -m pip install 'duckdb==2.0.1'
python examples/travel-session/export_session.py \
  --catalog ~/.blackbox/catalog.sqlite \
  --workspace-id "$WORKSPACE_ID" --session-id "$SESSION_ID" \
  --from "$FROM_UTC" --to "$TO_UTC" \
  --output travel-export
```

If the warehouse path is different on the host, pass the local mount as `--data-path`.

Read `travel-export/snapshot.json` alongside `travel-export/travel-session.parquet`. The manifest records the exact workspace, UTC session window, DuckLake snapshot and observed span count. The exporter reads a single committed snapshot and copies only matching spans. It writes the already-captured payloads as stored. Restrict access to the output directory to people authorized to view the session.

To reread a previous snapshot, supply its manifest's `snapshot_id` with `--snapshot-id` and use a new output directory. [DuckLake snapshot retention](https://ducklake.select/docs/stable/duckdb/usage/time_travel)

### Spark SQL

Make the exported file readable by your Spark driver and executors. Use Spark's Parquet reader with the path to the exported file:

```sql
SELECT trace_id, span_id, service_name, http_request_path, http_response_status_code,
       http_request_body, http_response_body
FROM parquet.`/absolute/path/to/travel-session.parquet`
ORDER BY start_ns, trace_id, span_id;
```

### Trino with Hive

Upload only the Parquet file to a dedicated directory that the Hive catalog can access. Replace the catalog, schema and location in this registration:

```sql
CREATE TABLE hive.telemetry.travel_session (
    workspace_id varchar,
    session_id varchar,
    trace_id varchar,
    span_id varchar,
    parent_span_id varchar,
    service_name varchar,
    span_kind varchar,
    start_ns bigint,
    http_request_method varchar,
    http_request_path varchar,
    http_response_status_code integer,
    http_request_body varchar,
    http_response_body varchar,
    attributes_json varchar
)
WITH (format = 'PARQUET', external_location = 's3://your-bucket/travel-export/');
```

```sql
SELECT trace_id, span_id, service_name, http_request_path, http_response_status_code,
       http_request_body, http_response_body
FROM hive.telemetry.travel_session
ORDER BY start_ns, trace_id, span_id;
```

Compare row counts, ordered trace and span IDs, REST paths, status codes, and exact captured bodies with DuckDB at the exported snapshot. Record time to the first complete matching result after each engine is ready. [Spark Parquet setup](https://spark.apache.org/docs/latest/sql-data-sources-parquet.html) · [Trino Hive setup](https://trino.io/docs/current/connector/hive.html)
