# Trace the Swift Travel OTA client

This fixture builds the existing demo-ota native Swift API client and its booking models with the official OpenTelemetry Swift SDK and OTLP/HTTP exporter 2.6.0. The test transport observes the client's real URLSession requests. It adds W3C trace context to the requests sent to the published classic Travel OTA Java backend. The Swift spans include only allowlisted JSON fields and mask sensitive values. Local OpenTelemetry Collectors forward the Swift and Java telemetry to Blackbox using a server-side ingestion key.

The fixture uses Swift 6.4.2 on Linux and the same Swift 5 language mode as the native app. It verifies the API client, model decoding, SDK payloads, Java parent spans, payment authorization and ticket issuance. The shared verifier checks all the committed data. SwiftUI simulator interaction and Apple-only automatic URLSession instrumentation use separate test paths.

Build the fixture from the [matching demo-ota source](https://github.com/softprobe/demo-ota/tree/9977503a1657afa7c36ed20db48829eb73fd49ec) and run it against a local Blackbox image. Use the [Java capture agent candidate with standard OTLP/JSON IDs](../java-http2/README.md). The verified JAR was built from [Java agent commit 2a3a8467](https://github.com/softprobe/sp-agent-java/tree/2a3a846772e0827fe8150bfb1136c399ca2a1144).

```sh
examples/ingestion/swift/build.sh "$DEMO_SOURCE" demo-ota:swift-sdk-client
CI=true E2E_AGENT_JAR="$JAVA_CAPTURE_AGENT_JAR" \
  uv run --no-project --with-requirements e2e/requirements.txt \
  python examples/ingestion/swift/verify.py \
  --blackbox-image blackbox:local --client-image demo-ota:swift-sdk-client
```

The test prints the persisted session ID and the trace IDs for search, booking, pay and issue, and order lookup. The Swift client supplies the approved request and response bodies. Browser-style DOM replay requires a separate recorder.
