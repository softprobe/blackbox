# Query one Travel OTA session

Complete a [demo-ota v3.0.0 booking](https://docs.softprobe.ai/en/blackbox/end-to-end-session-tracing), from flight search through payment and issuance. In Explorer, open the session and record its ID, workspace ID, UTC time window, and the trace ID of the pay-and-issue step. Use a clean run with synthetic traveler and payment information.

Use those values in each query so you can compare the search, booking, and pay-and-issue spans across the same session.

## CLI and HTTP

The local `blackbox up` profile uses `http://127.0.0.1:8090`. Set `SESSION_ID`, `TRACE_ID`, `FROM_UTC`, and `TO_UTC` from Explorer. Use the UTC boundaries in RFC 3339 format.

```sh
blackbox --json sessions search --from "$FROM_UTC" --to "$TO_UTC"
blackbox --json sessions get "$SESSION_ID"
blackbox --json traces get "$TRACE_ID" --session-id "$SESSION_ID"
blackbox --json sessions recording "$SESSION_ID"
blackbox --json logs search --from "$FROM_UTC" --to "$TO_UTC" \
  --query '{service_name="travel-ota"} |= "processing payment"'
```

From a script, request the same session and trace. Demo session IDs are safe path segments.

```sh
BLACKBOX_URL=http://127.0.0.1:8090
curl -fsS "$BLACKBOX_URL/v1/sessions/$SESSION_ID"
curl -fsS --get "$BLACKBOX_URL/v1/traces/$TRACE_ID" \
  --data-urlencode "session_id=$SESSION_ID"
```

Fetch two pages of spans for the session. Use the first result's opaque `next_cursor` with the same window and filter.

```sh
SPAN_QUERY=$(jq -cn --arg from "$FROM_UTC" --arg to "$TO_UTC" \
  --arg session_id "$SESSION_ID" '{from:$from,to:$to,session_id:$session_id,limit:2}')
FIRST_PAGE=$(curl -fsS "$BLACKBOX_URL/v1/spans/search" \
  -H 'Content-Type: application/json' --data-binary "$SPAN_QUERY")
CURSOR=$(printf '%s' "$FIRST_PAGE" | jq -er '.next_cursor')
printf '%s' "$SPAN_QUERY" | jq -c --arg cursor "$CURSOR" '. + {cursor:$cursor}' \
  | curl -fsS "$BLACKBOX_URL/v1/spans/search" \
      -H 'Content-Type: application/json' --data-binary @-
```

The pages should contain different span IDs from the same session. In an isolated workspace, open **SQL** in Explorer and run this query with the observed session ID:

```sql
SELECT trace_id, span_id, service_name, http_request_path, http_response_status_code
FROM traces
WHERE session_id = 'SESSION_ID'
ORDER BY timestamp, trace_id, span_id;
```

Use **Export CSV** or **Export JSONL** to save the query result. The two exports should return the same span IDs. Open the payment span in **Graph** to review payload details.

For an authenticated server, use the correct query URL and a [workspace query credential](https://docs.softprobe.ai/en/blackbox/query/http-api#choose-your-query-url). A workspace ingestion key authorizes telemetry export.

Compare the returned span IDs and request and response payloads with **Graph** in Explorer. Open `POST /api/flights/payandissue` and use its trace ID to find the correlated issuance notification when outbound capture recorded it.

## MCP

Connect [Blackbox MCP](https://docs.softprobe.ai/en/blackbox/query/mcp) over Streamable HTTP at `$BLACKBOX_URL/mcp`. For an MCP client that launches a stdio server, use `blackbox` as its command and `--url`, the Blackbox query URL, and `mcp` as its arguments. For Managed Cloud, connect to the workspace's MCP URL and complete browser authorization.

Ask the agent to use `get_session` and `get_session_spans` with the session ID and UTC window, then open the pay-and-issue trace with `get_trace` and its payment span with `get_span`. Use `logs_by_trace` to find the Java demo's payment log when logs were collected. Compare the trace and span IDs with Explorer and report the captured result for search, booking and pay and issue.

## Grafana

Mount [grafana-datasources.yaml](grafana-datasources.yaml) at `/etc/grafana/provisioning/datasources/blackbox.yaml` in Grafana 12.3. Set `BLACKBOX_QUERY_URL` in Grafana’s environment to the Blackbox query URL reachable from its server, such as `http://blackbox:8090` on a shared Docker network. For an authenticated deployment, add a custom `Authorization: Bearer <WORKSPACE_API_KEY>` header to each data source. [Grafana guide](https://docs.softprobe.ai/en/blackbox/query/grafana)

To collect the Java demo’s application logs, attach the OpenTelemetry Java agent v2.14.0 to the plain classic demo with `APP_JAVA_OPTS=-javaagent:/opt/javaagent.jar` and mount the JAR at that path. Set `OTEL_SERVICE_NAME=travel-ota`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://blackbox:4318`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_INSTRUMENTATION_LOGBACK_APPENDER_ENABLED=true`, and `OTEL_METRICS_EXPORTER=none`. Set `OTEL_TRACES_EXPORTER=otlp` when the Java agent supplies the backend spans. If you already capture those spans with another instrument, use its log integration or run this example in a fresh instance with the Java agent supplying both signals.

Complete the booking and open Grafana Explore with the session’s UTC time window:

1. In **Blackbox Tempo**, run TraceQL `{ resource.service.name = "travel-ota" }` and open the pay-and-issue trace.
2. In **Blackbox Loki**, run LogQL `{service_name="travel-ota"} |= "processing payment"`. Compare the log’s trace and span IDs with the payment operation in Blackbox.

For direct requests, set `FROM_SECONDS` and `TO_SECONDS` to the UTC window boundaries in Unix seconds and use the same query URL, adding an authorization header for a scoped deployment:

```sh
curl -fsS "$BLACKBOX_URL/api/echo"
curl -fsS --get "$BLACKBOX_URL/api/search" \
  --data-urlencode 'q={ resource.service.name = "travel-ota" }' \
  --data-urlencode "start=$FROM_SECONDS" --data-urlencode "end=$TO_SECONDS"
curl -fsS --get "$BLACKBOX_URL/loki/api/v1/query_range" \
  --data-urlencode 'query={service_name="travel-ota"} |= "processing payment"' \
  --data-urlencode "start=${FROM_SECONDS}000000000" --data-urlencode "end=${TO_SECONDS}000000000"
```

The Tempo connection test expects `echo`. The trace search should include the pay-and-issue trace ID and the log query should include the demo’s payment log in the same time window.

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
