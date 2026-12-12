# Run the Google ADK chat with a traditional REST replacement

Use the demo-ota v3.0.0 Google ADK browser and agent with a C++, Go, or Rust REST backend. The agent handles the conversation, model, tools, and approval. The selected REST service handles search, booking, order lookup, payment, and ticket issuance.

Build the pinned [Google ADK capture overlay](https://github.com/softprobe/document-website/blob/253fa197a1f79ce7ce66706a228477cd4788ee56/en/blackbox/end-to-end-session-tracing.md) as `demo-ota-capture:google-adk-py`. Build a [REST SDK example](../README.md) as `demo-ota:classic-${flavor}-sdk`.

Use a Docker network from which the containers can reach your Blackbox collector. Set `BLACKBOX_NETWORK` to its name and set `BLACKBOX_CONTAINER_TRACES` and `BLACKBOX_BROWSER_TRACES` to the full HTTP/protobuf trace endpoints reachable from the containers and browser respectively. Export the workspace `INGESTION_KEY` and your agent's `GOOGLE_GENERATIVE_AI_API_KEY`.

From the Blackbox checkout, start the backend in one terminal.

```sh
flavor=cpp
docker run --rm --name demo-ota-rest --network "$BLACKBOX_NETWORK" \
  -e OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf \
  -e "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=$BLACKBOX_CONTAINER_TRACES" \
  -e "OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20$INGESTION_KEY" \
  "demo-ota:classic-${flavor}-sdk"
```

In another terminal, start the agent and browser without launching a Java process. Run the same commands for Go or Rust by setting the supported backend flavor before starting the first container.

```sh
docker run --rm --network "$BLACKBOX_NETWORK" -p 127.0.0.1:8080:8080 \
  --entrypoint /bin/bash \
  -v "$PWD/examples/ingestion/rest-sdk/agent/start.sh:/opt/agent-only.sh:ro" \
  -e INGESTION_KEY -e GOOGLE_GENERATIVE_AI_API_KEY \
  -e "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=$BLACKBOX_CONTAINER_TRACES" \
  -e "SOFTPROBE_WEB_TRACES_ENDPOINT=$BLACKBOX_BROWSER_TRACES" \
  -e TRAVEL_OTA_BASE_URL=http://demo-ota-rest:8080 \
  demo-ota-capture:google-adk-py /opt/agent-only.sh
```

Open [the demo](http://127.0.0.1:8080/agent) and complete the same trip with synthetic data. In Explorer, compare the browser, agent and REST spans in one session. Inspect the agent's model and tool messages, the REST request/response bodies, payment authorization, and the separate issuance notification. Use the Google ADK option in the [stored-session verifier](../../../../e2e/README.md) for the same booking and UTC window.
