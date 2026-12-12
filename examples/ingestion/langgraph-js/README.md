# Trace the Travel OTA TypeScript LangGraph profile with OpenInference

Run [`demo-ota` with the TypeScript LangGraph agent](https://github.com/softprobe/demo-ota/tree/949f80736030e6e3f65ea6699dff0dea1f789a37#typescript-langgraph). The plain image runs the browser site, the LangGraph process and the Java business API. This example attaches OpenInference and an HTTP payload policy on the agent at startup. Use the existing official OBI capture policy on the Java process.

## Prepare the deployment

Use a Linux Docker host with the permissions required by official OBI. Set `DEMO_OTA_CHECKOUT` to the checked-out demo source and `OBI_BINARY` to the official OBI v1.0.0 executable. Set `INGESTION_KEY` and the OTLP endpoints for the same Blackbox workspace. Provide the agent with model credentials, such as `ANTHROPIC_API_KEY`. [OBI setup](https://opentelemetry.io/docs/zero-code/obi/setup/) · [Blackbox OTLP settings](https://docs.softprobe.ai/en/blackbox/configuration#send-telemetry)

Run these commands from the Blackbox checkout to prepare the external Node preload and the published browser bundle.

```sh
capture_dir=$(mktemp -d)
cp examples/ingestion/langgraph-js/otel-preload.mjs "$capture_dir/"
npm install --prefix "$capture_dir" --save-exact --ignore-scripts \
  @arizeai/openinference-instrumentation-langchain@4.2.6 @langchain/core@1.5.4 \
  @opentelemetry/api@1.9.0 @opentelemetry/core@1.30.1 \
  @opentelemetry/resources@1.30.1 @opentelemetry/sdk-trace-node@1.30.1 \
  @opentelemetry/exporter-trace-otlp-proto@0.57.2 @softprobe/web-record@0.2.7
docker build -f "$DEMO_OTA_CHECKOUT/docker/Dockerfile.langgraph-js" \
  -t demo-ota:langgraph-js "$DEMO_OTA_CHECKOUT"
```

On Linux, host networking makes a loopback Blackbox endpoint reachable from the demo container. Also set `SOFTPROBE_WEB_TRACES_ENDPOINT` to the browser-reachable trace URL when it differs from `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`.

```sh
hooks="$DEMO_OTA_CHECKOUT/docker/blackbox"
docker run --rm --privileged --network host \
  -e INGESTION_KEY -e OTEL_EXPORTER_OTLP_TRACES_ENDPOINT -e SOFTPROBE_WEB_TRACES_ENDPOINT \
  -e ANTHROPIC_API_KEY -e TRAVEL_PROVIDER=anthropic \
  -e LANGCHAIN_CALLBACKS_BACKGROUND=false -e ANTHROPIC_OPEN_TELEMETRY=false \
  -e BLACKBOX_JAVA_CAPTURE=obi \
  -e 'AGENT_CMD=node --import /opt/preload/otel-preload.mjs server.ts' \
  -v "$capture_dir:/opt/preload:ro" \
  -v "$capture_dir/node_modules/@softprobe/web-record/dist/browser.js:/opt/softprobe/web/web-record.js:ro" \
  -v "$OBI_BINARY:/usr/local/bin/obi:ro" \
  -v "$hooks/10-blackbox.sh:/etc/demo-ota/init.d/10-blackbox.sh:ro" \
  -v "$hooks/20-obi-post-start.sh:/etc/demo-ota/post-start.d/20-obi-post-start.sh:ro" \
  -v "$hooks/obi.yaml.template:/opt/softprobe/obi.yaml.template:ro" \
  demo-ota:langgraph-js
```

## Check the stored session

Open `/agent`, search for a flight, prepare it for review, approve the booking, and pay and issue. In Blackbox, check the browser session, OpenInference model messages and token usage, tool arguments and results, the agent's approved checkout bodies, and the separately linked Java ticket notification. The `travel_search` tool is the parent of the outgoing agent HTTP span for the demo's single search in that turn. Use `e2e/verify_session.py --flavor langgraph-js` to check a committed session by ID.

The preload records reasoning children from visible Anthropic thinking blocks when the provider returns them. It uses Arize for model and tool spans and disables Anthropic's duplicate provider spans in this deployment. The strict reasoning proof used a synthetic provider response that supplied the visible text. [Committed session and evidence](https://github.com/softprobe/dev/issues/572#issuecomment-7659884444)
