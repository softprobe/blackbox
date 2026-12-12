# Capture an HTTP/2 booking with the Softprobe Java agent

The classic demo-ota v3.0.0 books through OkHttp and the airline's HTTP/2 OrderCreate endpoint. Use the Softprobe Java agent and the OpenTelemetry Collector configuration in this directory to store that call's request and response alongside the browser and REST spans. OBI's generic HTTP/2 instrumentation records the request metadata. Its HTTP/2 body capture is available for Go clients. [OBI payload capture support](https://github.com/open-telemetry/opentelemetry-ebpf-instrumentation/blob/v1.0.1/SUPPORT_MATRIX.md#payload-capture)

The Collector example accepts the demo's business HTTP spans, extracts the recorded HTTP bodies, and masks `documentNumber`, `cardNumber`, and `cvv` in both directions. It promotes the session ID from the Java agent's recorded W3C baggage so DuckLake can select the backend and browser spans by the same session ID. The Collector drops the replay attributes and the remaining Java agent tags before export. Keep the Collector receiver on the demo's private network. The Java agent is the backend tracer for this example. Browser capture sends its telemetry directly to Blackbox.

When an OpenTelemetry service calls the Java backend, the Collector uses the recorded W3C parent for the exported Servlet span if the request's trace ID and upstream span ID match the Java agent's recorded identities. This keeps the intermediate service in the Blackbox trace while preserving the Java agent's recording and replay behavior.

Build `sp-agent.jar` from the Java agent release candidate that adds OkHttp `protocolVersion` and standard OTLP/JSON IDs. From the Blackbox repository root, run the local browser journey against a fresh Blackbox instance.

```sh
E2E_AGENT_JAR=/path/to/sp-agent.jar CI=true \
  uv run --no-project --with-requirements e2e/requirements.txt python e2e/verify_java_http2.py
```

The verifier checks how the Collector handles same-trace and mismatched parent data, then starts the digest-pinned, unmodified demo with `-javaagent` and `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json`. It compares the stored OrderCreate offer, fare, and order identifiers to the browser's actual booking. It checks the negotiated HTTP/2 version, ancestry, document masking, and the stored session ID on the Java spans. The report contains span identifiers and the agent JAR checksum. It omits payload bodies and credentials.
