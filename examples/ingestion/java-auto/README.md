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

[OpenTelemetry Operator Helm chart](https://opentelemetry.io/docs/platforms/kubernetes/helm/operator/) · [Automatic instrumentation](https://opentelemetry.io/docs/platforms/kubernetes/operator/automatic/)
