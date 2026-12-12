# Capture Travel OTA with the OpenTelemetry Java agent

Use the published classic demo-ota v3.0.0 image unchanged. The official Java agent captures automatic Java HTTP spans and W3C context. Browser recording supplies the request and response JSON and masks synthetic payment fields. Use the [Softprobe Java agent and Collector example](../java-http2) to capture bodies on the Java spans themselves.

## Inject the Java agent on Kubernetes

The local example uses kind v0.22.0 with Kubernetes v1.29.2, OpenTelemetry Operator 0.165.0, and Java agent 2.34.0. Use a dedicated kubeconfig for this disposable cluster.

```sh
export KUBECONFIG="$(mktemp -d)/kubeconfig"
kind create cluster --name blackbox-java --image kindest/node:v1.29.2
make image
kind load docker-image softprobe/blackbox:local --name blackbox-java
helm upgrade --install otel-operator opentelemetry-operator \
  --repo https://open-telemetry.github.io/opentelemetry-helm-charts \
  --version 0.131.0 --namespace opentelemetry-operator-system --create-namespace \
  --set manager.collectorImage.repository=otel/opentelemetry-collector-k8s \
  --set admissionWebhooks.certManager.enabled=false \
  --set admissionWebhooks.autoGenerateCert.enabled=true --wait
kubectl create namespace travel-telemetry
kubectl -n travel-telemetry apply -f examples/ingestion/java-auto/operator.yaml
kubectl -n travel-telemetry rollout status deployment/blackbox
kubectl -n travel-telemetry rollout status deployment/travel-ota
```

The pod annotation selects the `travel-java` Instrumentation resource. The Java agent exports OTLP/HTTP to Blackbox. Capturing the synthetic browser's `baggage` header lets Blackbox associate each backend HTTP span with its browser session. Configure baggage to carry only approved values.

Run these port forwards in separate terminals and use the printed local ports in the verification command.

```sh
kubectl -n travel-telemetry port-forward deployment/travel-ota :8080
kubectl -n travel-telemetry port-forward service/blackbox :8090 :4318
```

## Verify the committed trip

Install [the harness prerequisites](../../../e2e/README.md#run-the-suite), including Playwright Chromium. Replace the three example ports with those from port forwarding.

```sh
CI=true uv run --no-project --with-requirements e2e/requirements.txt \
  python e2e/verify_otel_java.py --demo-url http://127.0.0.1:18080 \
  --query-url http://127.0.0.1:18090 --traces-endpoint http://127.0.0.1:14318/v1/traces
```

The result includes the committed session ID and its Java and browser span IDs for search, book, pay and issue, and order lookup. The verifier checks the browser payloads, links and replay, plus Java status, payment authorization and ticket issuance calls. Open the printed session ID in Explorer to inspect the result.

## Launch a Java process with Blackbox

Use `--agent otel` when the process already uses an OpenTelemetry SDK or agent. The wrapper supplies the OTLP destination and service name. To attach the Softprobe Java agent automatically, use `--agent auto`. Blackbox runs the automatically attached agent in capture-only mode. Set `SP_AGENT_JAR` to the Java agent JAR when testing a candidate.

```sh
blackbox run --agent otel --service travel-ota --otlp-endpoint "$OTLP_BASE_URL" -- \
  java -javaagent:./opentelemetry-javaagent.jar -jar app.jar
blackbox run --agent auto --service travel-ota --otlp-endpoint "$OTLP_BASE_URL" -- \
  java -jar app.jar
```

### Run the Kotlin/JVM Travel OTA service

Use the Travel OTA `classic-kotlin` release candidate. The image has the traditional browser, Kotlin Spring Boot REST handlers and JVM business service.

```sh
KOTLIN_IMAGE=docker.io/softprobe/demo-ota:v3.0.0-rc.5-classic-kotlin@sha256:8c79ce6f88574c3bd763053bd22c22726cff8e1792a63718bd4c28599c340eb9
curl -fLO https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/download/v2.34.0/opentelemetry-javaagent.jar
```

From the Blackbox repository root, run the complete session with a fresh Blackbox instance. Set the JAR path to the copy you downloaded:

```sh
E2E_OTEL_JAVA_AGENT_JAR=/path/to/opentelemetry-javaagent.jar CI=true \
  uv run --no-project --with-requirements e2e/requirements.txt \
  python e2e/verify_otel_java.py --demo-image "$KOTLIN_IMAGE"
```

The verifier checks approved browser bodies, masked payment inputs, browser actions and replay, JVM request spans, W3C trace links, and the downstream payment authorization and ticket issuance calls. It also checks for duplicate spans and excludes readiness and static traffic from the session. For HTTP bodies on the JVM spans, run the [Softprobe Java agent with a Collector](../java-http2) in a fresh container and pass `--demo-image "$KOTLIN_IMAGE"` to that verifier.

#### Attach the agent to an existing Blackbox destination

Set `BLACKBOX_TRACES_ENDPOINT` to your Blackbox OTLP/HTTP traces URL as reached from the container and `INGESTION_KEY` to the workspace key. Mount the official agent into the plain image and attach it to the JVM.

```sh
docker run --rm --name travel-ota-kotlin -p 127.0.0.1::8080 \
  -v "$PWD/opentelemetry-javaagent.jar:/opt/javaagent.jar:ro" \
  -e APP_JAVA_OPTS=-javaagent:/opt/javaagent.jar \
  -e OTEL_SERVICE_NAME=travel-ota \
  -e OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf \
  -e OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="$BLACKBOX_TRACES_ENDPOINT" \
  -e OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20${INGESTION_KEY}" \
  -e OTEL_INSTRUMENTATION_HTTP_SERVER_CAPTURE_REQUEST_HEADERS=baggage \
  -e OTEL_METRICS_EXPORTER=none -e OTEL_LOGS_EXPORTER=none \
  "$KOTLIN_IMAGE"
```

Run `docker port travel-ota-kotlin 8080/tcp` to find the published port. Use it with the same [committed-trip verifier](#verify-the-committed-trip) when connecting to a disposable local Blackbox.

[OpenTelemetry Operator Helm chart](https://opentelemetry.io/docs/platforms/kubernetes/helm/operator/) · [Automatic instrumentation](https://opentelemetry.io/docs/platforms/kubernetes/operator/automatic/)
