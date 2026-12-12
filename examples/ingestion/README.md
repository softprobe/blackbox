# Forward a demo-ota session through an OpenTelemetry Collector

Run the published demo-ota v3.0.0 classic web example on Linux with Docker Compose. The Collector receives OTLP over HTTP and forwards each trace to two local Blackbox instances. Compare the booking session in the primary and secondary instances using the same trace IDs. The published demo image configures browser recording and the backend instrumentation.

Build the Blackbox image by running `make image` at the repository root, or set `BLACKBOX_IMAGE` to an existing image built from this checkout. Then run these commands from this example directory.

```sh
docker compose up -d blackbox secondary collector
collector_address=$(docker compose port collector 4318)
DEMO_BROWSER_OTLP_URL="http://$collector_address/v1/traces" docker compose up -d demo

printf 'Demo: http://%s/\n' "$(docker compose port demo 8080)"
printf 'Blackbox: http://%s/\n' "$(docker compose port blackbox 8090)"
printf 'Second receiver: http://%s/\n' "$(docker compose port secondary 8090)"
```

Open the demo URL. Search for a flight, select an offer, book with synthetic passenger details, and pay using the demo's sandbox payment details. In the first Explorer, open that session, check its recorded actions and available payloads, and copy a trace ID. Open the same session in the second Explorer and check that it contains the same trace ID. Both instances store the traces they receive. The logs pipeline delivers OTLP logs to the first Blackbox when an application exports them.

To exercise Blackbox's local OTLP/gRPC listener, restart the Collector with `BLACKBOX_TRACE_EXPORTER=otlp_grpc/blackbox docker compose up -d --force-recreate collector`. The demo still sends HTTP to the Collector, which exports to Blackbox over gRPC with its default gzip compression. Start the demo with the updated browser endpoint from `docker compose port collector 4318`. Run a fresh session and compare its trace IDs again.

The local trace listener accepts gzip and uncompressed OTLP/gRPC messages. An unsupported gRPC encoding returns `UNIMPLEMENTED` with the refused encoding in the error message.

Run `docker compose down` to stop the containers and discard the example data.
