# Trace the Travel OTA BEAM backend

The classic Travel OTA image supplies the browser, Elixir 1.19.7 and Erlang/OTP 28 REST service, airline client, payment sandbox, and notification sandbox. This separate launch bundle supplies OpenTelemetry API 1.5.0, SDK 1.7.0, and OTLP exporter 1.11.0. It can start and annotate spans with the Elixir tracer or Erlang macros. Both use the same business routes in the published application.

From the Blackbox checkout, choose either API on the same pinned Travel OTA image.

```sh
demo_image=docker.io/softprobe/demo-ota:v3.0.0-rc.6-classic-elixir@sha256:9b37d012188b6b9bfd6070c89886978af132d29815a7527000af709a45d50278

docker build --build-arg DEMO_IMAGE="$demo_image" --build-arg BEAM_API=elixir \
  -t demo-ota:classic-elixir-capture examples/ingestion/beam
docker build --build-arg DEMO_IMAGE="$demo_image" --build-arg BEAM_API=erlang \
  -t demo-ota:classic-erlang-capture examples/ingestion/beam
```

Set `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` and set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the Blackbox endpoint including `/v1/traces`. For the pinned BEAM exporter, give the server `OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $INGESTION_KEY"`. Supply the space inside the quoted value. For browser OTLP configure a same-origin gateway that adds the ingestion credential on the server.

The capture bundle extracts the browser's W3C trace context and session baggage. It traces the four business REST routes and wraps the outgoing calls to the local payment and notification sandbox. A route-specific allowlist limits the captured JSON and masks card and passport values.

Run the committed-session verifier on each bundle to check the actual browser trip on a local Blackbox image.

```sh
for api in elixir erlang; do
  CI=true uv run --no-project --with-requirements e2e/requirements.txt \
    python examples/ingestion/beam/verify.py \
    --blackbox-image blackbox:local --demo-image "demo-ota:classic-${api}-capture"
done
```

An empty `errors` list confirms that the stored spans share the browser session and that the direct HTTP parents, approved payloads, replay, payment authorization and separate ticket issuance match the journey.
