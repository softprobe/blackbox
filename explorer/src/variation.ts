import type { SpanDetail } from "./api";

const routeTemplate = /^\/(?:[a-zA-Z][\w.-]*|\{[a-zA-Z_]+\}|:[a-zA-Z_]+)(?:\/(?:[a-zA-Z][\w.-]*|\{[a-zA-Z_]+\}|:[a-zA-Z_]+))*\/?$/;
export const validRoute = (value: string) => value.length <= 180 && routeTemplate.test(value);

export function outboundHttp(span: SpanDetail) {
  const attrs = span.attributes;
  const kind = span.span_kind ?? attrs["span.kind"] ?? attrs["otel.span.kind"];
  if (!/^(?:client|span_kind_client|3)$/i.test(String(kind))) return;
  const method = (attrs["http.request.method"] || attrs["http.method"] || "").toUpperCase();
  if (!/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/.test(method)) return;
  // Only use a route template. A raw URL or a concrete path can carry a secret.
  const route = attrs["http.route"] || "";
  return { method, route: validRoute(route) ? route : "" };
}

export function verificationGoal(method: string, route: string, timeout: boolean, outcome: string) {
  if (!validRoute(route) || !outcome.trim()) throw Error("Review the route template and expected outcome.");
  return [
    "Use a fresh isolated session with synthetic data. Do not contact production.",
    "Find the user journey that calls " + method + " " + route + ".",
    "Use Arex to inject " + (timeout ? "a read timeout" : "HTTP 503") + " on the first matching dependency call only.",
    "Verify the delivery receipt and the visible outcome. If either is missing report this as unverified.",
    "Expected outcome: " + outcome.trim(),
  ].join(" ");
}
