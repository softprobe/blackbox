# Trace the Swift Travel OTA client

This fixture builds the existing demo-ota native Swift API client and its booking models with the official OpenTelemetry Swift SDK and OTLP/HTTP exporter 2.6.0. The test transport observes the client's real URLSession requests. It sends only approved JSON fields and a W3C parent header to the published classic Travel OTA Java backend. A local OpenTelemetry Collector receives telemetry from the Swift process and forwards it to Blackbox using a server-side ingestion key.

The fixture uses Swift 6.4.2 on Linux and the same Swift 5 language mode as the native app. It verifies the API client, model decoding, SDK payloads, Java parent spans, payment authorization and ticket issuance. The shared verifier checks all the committed data. SwiftUI simulator interaction and Apple-only automatic URLSession instrumentation use separate test paths.

Build the fixture from the matching demo-ota source and run it against a local Blackbox image.

```sh
examples/ingestion/swift/build.sh "$DEMO_SOURCE" demo-ota:swift-sdk-client
CI=true E2E_AGENT_JAR="$JAVA_CAPTURE_AGENT_JAR" \
  uv run --no-project --with-requirements e2e/requirements.txt \
  python examples/ingestion/swift/verify.py \
  --blackbox-image blackbox:local --client-image demo-ota:swift-sdk-client
```

The test prints the persisted session ID and the trace IDs for search, booking, pay and issue, and order lookup. The Swift client supplies the approved request and response bodies. Browser-style DOM replay requires a separate recorder.
