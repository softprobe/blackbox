# Trace the ASP.NET Core Travel OTA backend

The classic .NET demo image contains the same browser, NDC airline client and payment and notification sandbox as the other plain REST profiles. This separate capture bundle builds the ASP.NET Core service from the same demo source with approved HTTP payload annotations. It uses .NET SDK 10.0.405, ASP.NET Core runtime 10.0.16, OpenTelemetry .NET 1.21.0 and OTLP/HTTP protobuf.

From the Blackbox repository, pass the demo's source directory and the matching plain image.

```sh
examples/ingestion/dotnet/build.sh "$DEMO_SOURCE" "$DEMO_IMAGE" demo-ota:classic-dotnet-capture
```

The SDK starter uses ASP.NET Core instrumentation for the four business routes. HTTP client activities record the approved downstream JSON in the same session. The bundle masks partner document, payment and contact fields before export. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to the base Blackbox OTLP URL and set `OTEL_EXPORTER_OTLP_HEADERS` to `Authorization=Bearer%20<ingestion-key>`.

Use the same bundle with the official OpenTelemetry .NET automatic instrumentation 1.20.0. Extract the Linux archive matching the runner architecture, then pass its directory to the verifier. The automatic startup script configures the ASP.NET server spans. The bundle adds the approved payload tags and its scoped outbound spans to those traces. The verifier enables the bundle's activity source and disables the overlapping stock HTTP client spans. [Official 1.20.0 release](https://github.com/open-telemetry/opentelemetry-dotnet-instrumentation/releases/tag/v1.20.0)

```sh
CI=true uv run --no-project --with-requirements e2e/requirements.txt \
  python examples/ingestion/rest-sdk/verify.py \
  --blackbox-image blackbox:local --demo-image demo-ota:classic-dotnet-capture

CI=true uv run --no-project --with-requirements e2e/requirements.txt \
  python examples/ingestion/rest-sdk/verify.py \
  --blackbox-image blackbox:local --demo-image demo-ota:classic-dotnet-capture \
  --dotnet-auto "$DOTNET_AUTO_DIR"
```

Both runs check the committed browser and ASP.NET Core ancestry, scoped request and response bodies, synthetic value masking, payment authorization, ticket issuance, and browser replay. The stock .NET auto launcher captures standard HTTP trace metadata. The annotations in this bundle provide the approved body fields.
