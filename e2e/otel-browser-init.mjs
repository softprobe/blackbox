import { ROOT_CONTEXT, SpanKind, SpanStatusCode, propagation, trace } from "@opentelemetry/api";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

const search = "/api/flights/search";
const book = "/api/flights/book";
const pay = "/api/flights/payandissue";
const order = "/api/flights/orders/query";
const approvedFields = {
  [search]: [["fromCity", "toCity", "departureDate", "tripType", "cabinClass", "passengerInfo"], []],
  [book]: [["flightId", "fareId"], ["bookingId", "confirmationNumber"]],
  [pay]: [["bookingId", "amount", "currency"], ["status", "bookingId"]],
  [order]: [["confirmationNumber"], ["confirmationNumber", "status"]],
};

function flightIds(result) {
  if (!result || typeof result !== "object") return [];
  if (typeof result.flightId === "string") return [{ flightId: result.flightId }];
  return Object.values(result).flatMap(flightIds);
}

function approvedBody(path, body, response) {
  if (!body || typeof body !== "object") return;
  if (path === search && response) return { offers: flightIds(body).slice(0, 100) };
  const fields = approvedFields[path][Number(response)];
  const selected = Object.fromEntries(fields.filter((field) => Object.hasOwn(body, field)).map((field) => [field, body[field]]));
  if (path === search && body.passengerInfo) {
    const { adults, children, infants } = body.passengerInfo;
    selected.passengerInfo = { adults, children, infants };
  }
  if (path === pay && !response && body.paymentDetails) {
    selected.paymentDetails = { cardNumber: "[REDACTED]", cvv: "[REDACTED]" };
  }
  return selected;
}

async function attachBody(span, path, message, response) {
  const data = await message.clone().json().catch(() => undefined);
  const selected = approvedBody(path, data, response);
  if (selected) span.setAttribute(response ? "http.response.body" : "http.request.body", JSON.stringify(selected));
}

const sessionKey = "ota-otel-session";
const sessionId = sessionStorage.getItem(sessionKey) ?? crypto.randomUUID();
sessionStorage.setItem(sessionKey, sessionId);
const exporter = new OTLPTraceExporter({ url: otelBrowserEndpoint });
const provider = new TracerProvider({
  resource: resourceFromAttributes({ "service.name": "travel-ota-web" }),
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});
const tracer = provider.getTracer("demo-ota-browser");
const propagator = new CompositePropagator({
  propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
});
const sessionContext = propagation.setBaggage(
  ROOT_CONTEXT, propagation.createBaggage({ "sp.session.id": { value: sessionId } }),
);

window.__otelSession = { sessionId, flush: () => provider.forceFlush() };
const fetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, location.href);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (url.origin !== location.origin || method.toUpperCase() !== "POST" || !Object.hasOwn(approvedFields, url.pathname)) {
    return fetch(input, init);
  }

  const span = tracer.startSpan("POST", {
    kind: SpanKind.CLIENT,
    attributes: { "http.request.method": "POST", "url.path": url.pathname, "session.id": sessionId },
  });
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  propagator.inject(trace.setSpan(sessionContext, span), headers, {
    set: (carrier, key, value) => carrier.set(key, value),
  });

  try {
    const captureRequest = new Request(input instanceof Request ? input.clone() : input, init);
    const requestBody = attachBody(span, url.pathname, captureRequest, false);
    const response = await fetch(input, { ...init, headers });
    span.setAttribute("http.response.status_code", response.status);
    if (!response.ok) span.setStatus({ code: SpanStatusCode.ERROR });
    await Promise.all([requestBody, attachBody(span, url.pathname, response, true)]);
    return response;
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
};
