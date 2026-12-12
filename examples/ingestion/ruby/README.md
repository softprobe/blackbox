# Trace the Ruby Travel OTA backend

Use the plain Travel OTA Ruby profile and the OpenTelemetry Ruby SDK. This example loads Rack and Net::HTTP instrumentation through a separate launch bundle. The Ruby app and its Rack routes come from the plain demo image. The bundle pins OpenTelemetry Ruby SDK 1.14.0, OTLP exporter 0.37.1, Rack instrumentation 0.32.0 and Net::HTTP instrumentation 0.30.0.

From the Blackbox repository, build the capture bundle on the same demo image that you want to verify.

```sh
demo_image=docker.io/softprobe/demo-ota:v3.0.0-rc.3-classic-ruby@sha256:2ba49649f666514073797cb4b6b4cedc5d03efe5e13455c86520457df784662e
docker build --build-arg DEMO_IMAGE="$demo_image" \
  -f examples/ingestion/ruby/Dockerfile -t demo-ota:classic-ruby-capture \
  examples/ingestion/ruby
```

Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the Blackbox trace endpoint, including `/v1/traces`. Set `OTEL_EXPORTER_OTLP_HEADERS` on the server to `Authorization=Bearer%20<ingestion-key>`. Use a server-side OTLP gateway for the browser's exports. Set the browser recorder's OTLP endpoint to that gateway and configure the gateway to add the ingestion credential. [Blackbox OTLP settings](https://docs.softprobe.ai/en/blackbox/instrumentation/#set-the-otlp-destination).

The Rack middleware traces the four business routes and captures selected JSON fields. It receives the browser's W3C trace context and session baggage. Net::HTTP forwards that context to payment and issuance. The capture bundle records approved fields on those sandbox calls and masks passport and card data in Rack spans.

Run the committed-session verifier against a local Blackbox image and the capture bundle. The verifier builds matching `@softprobe/web-record` and `@softprobe/tracing` packages from the [pinned SDK candidate](https://github.com/softprobe/softprobe-js/commit/c0f3c62db83b40d47a6083279f54bd9bd07100cf). This candidate enables same-origin browser OTLP without an Authorization header. The gateway adds the ingestion key on the server. Set `WEB_RECORD_TARBALL_DIR` to verify a different pair of candidate tarballs.

```sh
CI=true uv run --no-project --with-requirements e2e/requirements.txt \
  python examples/ingestion/ruby/verify.py \
  --blackbox-image blackbox:local --demo-image demo-ota:classic-ruby-capture
```

An empty `errors` list confirms the stored browser and Ruby spans share a session for search, booking, pay-and-issue and order lookup. The verifier checks masked bodies and separate payment authorization and `TICKET_ISSUED` evidence.
