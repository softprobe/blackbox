# Trace the classic Travel OTA service with the Java SDK

This example starts the published Java 21 classic Travel OTA service with an external Spring initializer. The initializer uses OpenTelemetry Java SDK and OTLP exporter 1.69.0. The browser, Java business routes, payment and notification sandbox and airline client come from the published demo image.

```sh
demo_image=docker.io/softprobe/demo-ota:v3.0.0-classic@sha256:46733240167ae65a1acde987367bbff0628876f378c127da1cbaa626783a6e4b
docker build --build-arg DEMO_IMAGE="$demo_image" \
  -t demo-ota:classic-java-sdk-capture examples/ingestion/java-sdk
```

The initializer calls `AutoConfiguredOpenTelemetrySdk.builder().setResultAsGlobal().build()` once. The servlet filter extracts incoming W3C trace context and baggage, sets `session.id`, and records only allowlisted JSON fields for the four business routes. The outgoing interceptor uses the current Java server span as the parent for payment authorization and ticket issuance. The demo's request and response bodies reach the business code intact. Capture masks passport and payment values on the emitted spans.

For a standalone launch set `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the trace route including `/v1/traces`, and configure `OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$INGESTION_KEY"` on the Java service. For same-origin browser export configure the gateway to add its own ingestion credential.

From the Blackbox repository, run the full browser trip and committed readback. Build or tag the local Blackbox image as `blackbox:local`.

```sh
CI=true uv run --no-project --with-requirements e2e/requirements.txt \
  python examples/ingestion/java-sdk/verify.py \
  --blackbox-image blackbox:local --demo-image demo-ota:classic-java-sdk-capture
```

The verifier checks the Java SDK resource, original browser and Java parents, allowlisted input and output bodies, replay, one authorization and one separate ticket issuance. An empty `errors` list confirms the checked session.
