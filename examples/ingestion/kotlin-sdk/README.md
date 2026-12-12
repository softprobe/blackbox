# Capture Travel OTA with the OpenTelemetry Kotlin SDK

Run the published `v3.0.0-rc.5-classic-kotlin` image with the regular OpenTelemetry Kotlin Multiplatform SDK 0.10.0 on JVM 21. The verifier compiles the external Spring Boot extension with Maven and mounts it into the plain image. The extension uses the Kotlin SDK's OTLP/HTTP protobuf exporter and the W3C context on the browser's requests.

From the Blackbox repository root, run the same browser journey with a fresh Blackbox instance:

```sh
CI=true uv run --no-project --with-requirements e2e/requirements.txt \
  python e2e/verify_kotlin_sdk.py
```

Install [the harness prerequisites](../../../e2e/README.md#run-the-suite), JDK 21 and Maven. Set `BLACKBOX_IMAGE` to use a published Blackbox image.

The browser and Kotlin REST spans record approved JSON for search, booking, order lookup and payment. A Spring HTTP interceptor records the actual payment authorization and ticket issuance calls with the REST span as their parent. The verifier compares the committed bodies with the actual browser journey, checks masking and replay, and confirms the SDK identifies itself as `telemetry.sdk.language=kotlin` and `telemetry.sdk.mode=regular`.

The example uses the Kotlin/JVM build of the Multiplatform SDK. Android, iOS and Kotlin/JS use their own runtime and packaging setup. Use the [Java agent example](../java-auto#run-the-kotlinjvm-travel-ota-service) for JVM automatic instrumentation. [OpenTelemetry Kotlin SDK setup](https://opentelemetry.io/docs/languages/kotlin/getting-started/)
