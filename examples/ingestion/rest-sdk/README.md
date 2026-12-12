# Trace a demo-ota backend with the OpenTelemetry SDK

Run the demo-ota v3.0.0 classic browser journey with the C++, Go, or Rust REST backend. These examples build a separate SDK-instrumented image from the existing REST variant at demo-ota commit `32e0cea`. They use the same browser, business API, payment sandbox, and ticket notification service.

The [ASP.NET Core example](../dotnet/README.md) uses the same verifier for the .NET SDK and the official automatic launcher.

## Go

The Go example uses the OpenTelemetry SDK `1.48.0`, `otelhttp` `0.73.0`, and Go `1.26.12`. It reads the raw JSON at the HTTP boundary before mapping it into business structs. This preserves field names and fields the business handler doesn't use. [Go exporter guide](https://opentelemetry.io/docs/languages/go/exporters/).

## Rust

The Rust example uses OpenTelemetry Rust `0.33.1` and Axum middleware. It records the approved JSON supplied to the handler and the JSON the handler returns. [Rust exporter guide](https://opentelemetry.io/docs/languages/rust/exporters/).

## C++

The C++ example uses the OpenTelemetry C++ SDK `1.19.0-3` on Debian Trixie with OTLP/HTTP protobuf. It extracts the browser trace context and session baggage at the cpp-httplib request boundary, records masked JSON, and propagates context to libcurl calls. The verified image uses cpp-httplib `0.18.7-1+deb13u1`. [C++ exporter guide](https://opentelemetry.io/docs/languages/cpp/exporters/)

## Build and verify the session

Install Docker, Git, Node.js 22+, npm, and uv on a Linux host. Run these commands from the Blackbox repository root. Set `flavor` to `cpp`, `go`, or `rust`.

```sh
flavor=cpp
make image IMAGE=blackbox:local
examples/ingestion/rest-sdk/build.sh "$flavor" "demo-ota:classic-$flavor-sdk"
uv run --no-project --with-requirements e2e/requirements.txt playwright install chromium

CI=true uv run --no-project --with-requirements e2e/requirements.txt \
  python examples/ingestion/rest-sdk/verify.py \
    --blackbox-image blackbox:local --demo-image "demo-ota:classic-$flavor-sdk"
```

The script prints the image ID, session ID, UTC bounds, and four business trace IDs. An empty `errors` list confirms the browser and REST spans share one session. The shared verifier matches stored calls and bodies to flight search, booking, payment and order lookup. It checks payment authorization and a linked `TICKET_ISSUED` notification for the same booking. It also checks browser actions and replay. The verifier creates a disposable local Blackbox workspace and removes it on exit.

Use synthetic booking data in these examples. The three SDK examples receive the browser's W3C trace context and session baggage and mask synthetic passport IDs, contact details, card numbers and CVVs before export. Apply your application's data handling policy to choose the fields it sends.

For an existing Blackbox workspace, set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to its HTTP trace endpoint including `/v1/traces`, set `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, and pass its workspace ingestion key in `OTEL_EXPORTER_OTLP_HEADERS`. Configure browser capture for the same workspace. [Blackbox OTLP settings](https://docs.softprobe.ai/en/blackbox/instrumentation/#set-the-otlp-destination).

## Run the Google ADK flavor

Use the same SDK image as the [traditional backend for Google ADK](agent/README.md). The example starts the existing browser and Python agent separately and preserves the same REST contract.
