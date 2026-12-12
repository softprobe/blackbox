# Trace the PHP Travel OTA backend

Use the plain Travel OTA PHP profile and the separate capture bundle. The bundle pins PHP OpenTelemetry SDK 1.19.0, OTLP exporter 1.7.0, the PHP extension 1.5.0, and Slim and Guzzle instrumentation 1.5.1. Slim and Guzzle still run the original application's routes and HTTP calls.

Build on the pinned PHP profile from the Blackbox repository.

```sh
demo_image=docker.io/softprobe/demo-ota:v3.0.0-rc.4-classic-php@sha256:2aeb3f12f0f8b23ab8f1a7572b69a924a44ffbb67d69e711284a000680b6cef9
docker build --build-arg DEMO_IMAGE="$demo_image" \
  -f examples/ingestion/php/Dockerfile -t demo-ota:classic-php-capture \
  examples/ingestion/php
```

Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` on the server. Configure the browser recorder with an explicit same-origin OTLP endpoint. The verification gateway adds the workspace ingestion credential on the server. [Blackbox OTLP settings](https://docs.softprobe.ai/en/blackbox/instrumentation/#set-the-otlp-destination).

Slim starts the SERVER span from the browser's W3C trace context. Its route action wraps the Guzzle calls for payment and ticket notification. The separate capture middleware adds approved fields to those spans and masks document and payment identifiers.

Run the committed-session verifier with the matching web-record and tracing 0.2.12 packages. Set `WEB_RECORD_TARBALL_DIR` to their tarball directory when verifying a candidate build.

```sh
CI=true WEB_RECORD_VERSION=0.2.12 uv run --no-project --with-requirements e2e/requirements.txt \
  python examples/ingestion/php/verify.py \
  --blackbox-image blackbox:local --demo-image demo-ota:classic-php-capture
```

An empty `errors` list confirms that search, booking, pay-and-issue, and order lookup share the browser session and preserve exact parent links, approved HTTP bodies, and replay.
