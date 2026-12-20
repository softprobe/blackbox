/**
 * Forward Explorer browser calls to thelake after Softprobe assertion auth.
 *
 * Browser / agents:  /api/thelake/v1/...  + Authorization Bearer (session JWT | workspace API key | smoke)
 * Gateway mints X-Softprobe-Assertion and proxies to thelake.
 * Gateway:  injects X-Softprobe-Assertion (workspace_id)
 * Here:     verify assertion → forward to THELAKE_URL with the same assertion header
 */

import {
  ASSERTION_HEADER,
  DEV_ASSERTION_SECRET,
  isWorkspaceUuid,
  verifySoftprobeAssertion,
} from "./assertionAuth";
import { CANONICAL_EVENTS, normalizeSpanPayloads } from "./payloadNormalizer";

export type ThelakeProxyEnv = {
  THELAKE_URL?: string;
  ASSERTION_HMAC_SECRET?: string;
  DEV_FIXTURES?: string;
};

type JsonFn = (body: unknown, status?: number) => Response;
type ErrorFn = (message: string, status?: number) => Response;

const PREFIX = "/api/thelake";

export function isThelakeProxyPath(pathname: string): boolean {
  return (
    pathname === PREFIX ||
    pathname.startsWith(`${PREFIX}/`) ||
    pathname.startsWith("/v1/") ||
    TEMPO_PATH_RE.test(pathname)
  );
}

const TEMPO_PATH_RE =
  /^\/api\/(?:search(?:\/tags|\/tag\/[^/]+\/values)?|(?:v2\/)?traces\/[^/]+)$/;

function isAllowedUpstreamPath(path: string): boolean {
  return path.startsWith("/v1/") || TEMPO_PATH_RE.test(path);
}

/** Softprobe API Keys may read session and trace data through the proxy. */
export function isSoftprobeApiKeyReadRequest(method: string, upstreamPath: string): boolean {
  const upperMethod = method.toUpperCase();
  if (upperMethod === "GET") {
    return (
      /^\/v1\/(?:sessions|spans|traces)(?:\/|$)/.test(upstreamPath) ||
      TEMPO_PATH_RE.test(upstreamPath)
    );
  }
  return (
    upperMethod === "POST" &&
    /^\/v1\/(?:sessions|spans|traces)\/search$/.test(upstreamPath)
  );
}

type FixtureSpanEvent = {
  name: string;
  timeNs: string;
  attributes: Array<{ key: string; stringValue?: string; intValue?: string }>;
};

type FixtureSpan = {
  spanHex: string;
  parentHex: string;
  service: string;
  scope: string;
  name: string;
  kind: number;
  startNs: string;
  endNs: string;
  statusCode: number;
  statusMessage?: string;
  attributes: Array<{ key: string; stringValue?: string; intValue?: string }>;
  events?: FixtureSpanEvent[];
};

type FixtureTrace = {
  traceId: string;
  rootServiceName: string;
  rootTraceName: string;
  startNs: string;
  durationMs: number;
  sessionId: string | null;
  agentId: string;
  agentName: string;
  orphanParentSpanId: string | null;
  hasError: boolean;
  spans: FixtureSpan[];
};

function hexToBase64(hex: string): string {
  if (!hex) return "";
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
  }
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

const DEV_TEMPO_TRACES: readonly FixtureTrace[] = [
  {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    rootServiceName: "travel-ota-web",
    rootTraceName: "POST /api/orders/checkout",
    startNs: "1731618000000000000",
    durationMs: 184,
    sessionId: "ses_checkout_correlated_01",
    agentId: "travel-ota",
    agentName: "Travel OTA",
    orphanParentSpanId: null,
    hasError: true,
    spans: [
      {
        spanHex: "1111111111111111",
        parentHex: "",
        service: "travel-ota-web",
        scope: "@softprobe/web-record",
        name: "POST /api/orders/checkout",
        kind: 3,
        startNs: "1731618000000000000",
        endNs: "1731618000184000000",
        statusCode: 2,
        statusMessage: "HTTP 502 Bad Gateway",
        attributes: [
          { key: "http.request.method", stringValue: "POST" },
          { key: "url.path", stringValue: "/api/orders/checkout" },
          { key: "http.response.status_code", intValue: "502" },
          { key: "sp.session.id", stringValue: "ses_checkout_correlated_01" },
          { key: "sp.agent.id", stringValue: "travel-ota" },
          { key: "agent.name", stringValue: "Travel OTA" },
          { key: "sp.agent.name", stringValue: "Travel OTA" },
        ],
      },
      {
        spanHex: "2222222222222222",
        parentHex: "1111111111111111",
        service: "travel-ota-web",
        scope: "@softprobe/web-record",
        name: "softprobe.http.body.capture",
        kind: 1,
        startNs: "1731618000002000000",
        endNs: "1731618000182000000",
        statusCode: 0,
        attributes: [
          {
            key: "http.request.body.content",
            stringValue: JSON.stringify({
              offerId: "OFFER-SFO-NRT-902",
              passengers: [{ fullName: "Alex Rivera" }],
              payment: { cardNumber: "[REDACTED]" },
            }),
          },
          {
            key: "http.response.body.content",
            stringValue: JSON.stringify({
              error: "ndc_upstream_timeout",
              message: "Airline NDC gateway timed out after 150ms",
            }),
          },
        ],
      },
      {
        spanHex: "3333333333333333",
        parentHex: "1111111111111111",
        service: "travel-ota-api",
        scope: "obi",
        name: "POST /api/orders/checkout",
        kind: 2,
        startNs: "1731618000012000000",
        endNs: "1731618000176000000",
        statusCode: 2,
        statusMessage: "HTTP 502",
        attributes: [
          { key: "http.request.method", stringValue: "POST" },
          { key: "url.path", stringValue: "/api/orders/checkout" },
          { key: "http.response.status_code", intValue: "502" },
          { key: "sp.session.id", stringValue: "ses_checkout_correlated_01" },
          { key: "sp.agent.id", stringValue: "travel-ota" },
          { key: "agent.name", stringValue: "Travel OTA" },
          { key: "sp.agent.name", stringValue: "Travel OTA" },
        ],
      },
      {
        spanHex: "4444444444444444",
        parentHex: "3333333333333333",
        service: "spair-ndc-gateway",
        scope: "obi",
        name: "POST /ndc/v21.3/ordercreate",
        kind: 3,
        startNs: "1731618000024000000",
        endNs: "1731618000170000000",
        statusCode: 2,
        statusMessage: "Gateway Timeout",
        attributes: [
          { key: "http.request.method", stringValue: "POST" },
          { key: "url.path", stringValue: "/ndc/v21.3/ordercreate" },
          { key: "server.address", stringValue: "spair.softprobe.ai" },
          { key: "http.response.status_code", intValue: "504" },
          { key: "sp.session.id", stringValue: "ses_checkout_correlated_01" },
        ],
      },
    ],
  },
  {
    traceId: "8fa10b4429e847129c01d5b4a77e1209",
    rootServiceName: "travel-ota-api",
    rootTraceName: "POST /api/cart/quote",
    startNs: "1731617940000000000",
    durationMs: 68,
    sessionId: null,
    agentId: "travel-ota",
    agentName: "Travel OTA",
    orphanParentSpanId: "deadbeefcafebabe",
    hasError: false,
    spans: [
      {
        spanHex: "5555555555555555",
        parentHex: "deadbeefcafebabe",
        service: "travel-ota-api",
        scope: "obi",
        name: "POST /api/cart/quote",
        kind: 2,
        startNs: "1731617940000000000",
        endNs: "1731617940068000000",
        statusCode: 1,
        attributes: [
          { key: "http.request.method", stringValue: "POST" },
          { key: "url.path", stringValue: "/api/cart/quote" },
          { key: "http.response.status_code", intValue: "200" },
          { key: "sp.agent.id", stringValue: "travel-ota" },
          { key: "agent.name", stringValue: "Travel OTA" },
          { key: "sp.agent.name", stringValue: "Travel OTA" },
        ],
        events: [
          {
            name: CANONICAL_EVENTS.httpRequest.name,
            timeNs: "1731617940001000000",
            attributes: [
              {
                key: CANONICAL_EVENTS.httpRequest.bodyKey,
                stringValue: JSON.stringify({
                  origin: "SFO",
                  destination: "NRT",
                  cabin: "ECONOMY",
                }),
              },
              {
                key: CANONICAL_EVENTS.httpRequest.headersKey,
                stringValue: JSON.stringify({ "content-type": "application/json" }),
              },
            ],
          },
          {
            name: CANONICAL_EVENTS.httpResponse.name,
            timeNs: "1731617940067000000",
            attributes: [
              {
                key: CANONICAL_EVENTS.httpResponse.bodyKey,
                stringValue: JSON.stringify({ quoteId: "QT-882", totalUsd: 842 }),
              },
              {
                key: CANONICAL_EVENTS.httpResponse.headersKey,
                stringValue: JSON.stringify({ "content-type": "application/json" }),
              },
            ],
          },
        ],
      },
    ],
  },
  {
    traceId: "2c74e91a50b34f88b1239c0e44a89012",
    rootServiceName: "travel-ota-api",
    rootTraceName: "GET /api/flights/search",
    startNs: "1731617880000000000",
    durationMs: 42,
    sessionId: "ses_baggage_recovered_02",
    agentId: "travel-ota",
    agentName: "Travel OTA",
    orphanParentSpanId: null,
    hasError: false,
    spans: [
      {
        spanHex: "6666666666666666",
        parentHex: "9999999999999999",
        service: "travel-ota-api",
        scope: "obi",
        name: "GET /api/flights/search",
        kind: 2,
        startNs: "1731617880000000000",
        endNs: "1731617880042000000",
        statusCode: 1,
        attributes: [
          { key: "http.request.method", stringValue: "GET" },
          { key: "url.path", stringValue: "/api/flights/search" },
          { key: "http.response.status_code", intValue: "200" },
          { key: "http.request.header.baggage", stringValue: "sp.session.id=ses_baggage_recovered_02" },
          { key: "sp.session.id", stringValue: "ses_baggage_recovered_02" },
          { key: "sp.agent.id", stringValue: "travel-ota" },
          { key: "agent.name", stringValue: "Travel OTA" },
          { key: "sp.agent.name", stringValue: "Travel OTA" },
        ],
      },
    ],
  },
  {
    traceId: "6d01f23c91a447028e55b701c33d4501",
    rootServiceName: "inventory-sync-worker",
    rootTraceName: "POST /webhooks/airline-fare-update",
    startNs: "1731617820000000000",
    durationMs: 29,
    sessionId: null,
    agentId: "travel-ota",
    agentName: "Travel OTA",
    orphanParentSpanId: null,
    hasError: false,
    spans: [
      {
        spanHex: "7777777777777777",
        parentHex: "",
        service: "inventory-sync-worker",
        scope: "obi",
        name: "POST /webhooks/airline-fare-update",
        kind: 2,
        startNs: "1731617820000000000",
        endNs: "1731617820029000000",
        statusCode: 1,
        attributes: [
          { key: "http.request.method", stringValue: "POST" },
          { key: "url.path", stringValue: "/webhooks/airline-fare-update" },
          { key: "http.response.status_code", intValue: "202" },
          { key: "sp.agent.id", stringValue: "travel-ota" },
          { key: "agent.name", stringValue: "Travel OTA" },
          { key: "sp.agent.name", stringValue: "Travel OTA" },
        ],
      },
    ],
  },
];

function buildFixtureTempoSearch(url: URL) {
  const q = (url.searchParams.get("q") ?? "{}").trim();
  const limit = Math.max(1, Number(url.searchParams.get("limit") ?? "20") || 20);
  const filtered = DEV_TEMPO_TRACES.filter((t) => {
    if (q.includes("status = error") && !t.hasError) return false;
    if (q.includes('.sp.session.id !~ ".+"') && t.sessionId !== null) return false;
    if (q.includes('.sp.session.id =~ ".+"') && t.sessionId === null) return false;
    const svcMatch = /resource\.service\.name\s*=\s*"([^"]+)"/.exec(q);
    if (svcMatch && !t.spans.some((s) => s.service === svcMatch[1])) return false;
    const agentMatch = /\.(?:sp\.)?agent\.name\s*=\s*"([^"]+)"/.exec(q);
    if (agentMatch && t.agentName !== agentMatch[1]) return false;
    const statusMatch = /\.http\.response\.status_code\s*=\s*(?:"([^"]+)"|(\d+))/.exec(q);
    const wantedStatus = statusMatch?.[1] ?? statusMatch?.[2];
    if (
      wantedStatus &&
      !t.spans.some((s) =>
        s.attributes.some(
          (a) => a.key === "http.response.status_code" && (a.intValue ?? a.stringValue) === wantedStatus,
        ),
      )
    ) {
      return false;
    }
    const reqBodyMatch = /\.http\.request\.body\s*=~\s*"([^"]+)"/.exec(q);
    if (reqBodyMatch?.[1]) {
      const re = new RegExp(reqBodyMatch[1]);
      const matched = t.spans.some((s) => {
        const attrs = Object.fromEntries(
          s.attributes.map((a) => [a.key, a.intValue ?? a.stringValue ?? ""]),
        );
        const events = (s.events ?? []).map((ev) => ({
          name: ev.name,
          attributes: Object.fromEntries(
            ev.attributes.map((a) => [a.key, a.intValue ?? a.stringValue ?? ""]),
          ),
        }));
        const body = normalizeSpanPayloads({ attributes: attrs, events }).http.requestBody.value;
        return body !== null && re.test(body);
      });
      if (!matched) return false;
    }
    return true;
  }).slice(0, limit);

  return {
    traces: filtered.map((t) => {
      const visibleSpans = t.spans.filter((s) => s.name !== "softprobe.http.body.capture");
      const serviceStats: Record<string, { spanCount: number; errorCount?: number }> = {};
      for (const s of visibleSpans) {
        const cur = serviceStats[s.service] ?? { spanCount: 0 };
        cur.spanCount += 1;
        if (s.statusCode === 2) cur.errorCount = (cur.errorCount ?? 0) + 1;
        serviceStats[s.service] = cur;
      }
      const metaAttrs: Array<{ key: string; value: { stringValue: string } }> = [
        { key: "sp.agent.id", value: { stringValue: t.agentId } },
        { key: "agent.name", value: { stringValue: t.agentName } },
        { key: "sp.agent.name", value: { stringValue: t.agentName } },
      ];
      if (t.sessionId) metaAttrs.push({ key: "sp.session.id", value: { stringValue: t.sessionId } });
      if (t.orphanParentSpanId) {
        metaAttrs.push({ key: "sp.orphan_parent_span_id", value: { stringValue: t.orphanParentSpanId } });
      }
      const rootSpan = visibleSpans[0]!;
      return {
        traceID: t.traceId,
        rootServiceName: t.rootServiceName,
        rootTraceName: t.rootTraceName,
        startTimeUnixNano: t.startNs,
        durationMs: t.durationMs,
        serviceStats,
        spanSet: {
          spans: [
            {
              spanID: rootSpan.spanHex,
              startTimeUnixNano: rootSpan.startNs,
              durationNanos: String(t.durationMs * 1_000_000),
              attributes: metaAttrs,
            },
          ],
          matched: visibleSpans.length,
        },
      };
    }),
    metrics: { inspectedTraces: DEV_TEMPO_TRACES.length },
  };
}

function buildFixtureTempoTrace(traceId: string, v2: boolean) {
  const found = DEV_TEMPO_TRACES.find((t) => t.traceId === traceId.toLowerCase());
  if (!found) return null;
  const byService = new Map<string, FixtureSpan[]>();
  for (const span of found.spans) {
    const list = byService.get(span.service) ?? [];
    list.push(span);
    byService.set(span.service, list);
  }
  const resourceSpans = [...byService.entries()].map(([service, spans]) => ({
    resource: {
      attributes: [{ key: "service.name", value: { stringValue: service } }],
    },
    scopeSpans: [
      {
        scope: { name: spans[0]?.scope ?? "obi", version: "1.0.0" },
        spans: spans.map((s) => ({
          traceId: hexToBase64(found.traceId),
          spanId: hexToBase64(s.spanHex),
          parentSpanId: hexToBase64(s.parentHex),
          name: s.name,
          kind: s.kind,
          startTimeUnixNano: s.startNs,
          endTimeUnixNano: s.endNs,
          status: { code: s.statusCode, ...(s.statusMessage ? { message: s.statusMessage } : {}) },
          attributes: s.attributes.map((a) => ({
            key: a.key,
            value: a.intValue !== undefined ? { intValue: a.intValue } : { stringValue: a.stringValue ?? "" },
          })),
          ...(s.events && s.events.length > 0
            ? {
                events: s.events.map((ev) => ({
                  name: ev.name,
                  timeUnixNano: ev.timeNs,
                  attributes: ev.attributes.map((a) => ({
                    key: a.key,
                    value:
                      a.intValue !== undefined
                        ? { intValue: a.intValue }
                        : { stringValue: a.stringValue ?? "" },
                  })),
                })),
              }
            : {}),
        })),
      },
    ],
  }));
  return v2 ? { trace: { resourceSpans } } : { batches: resourceSpans };
}

/** Canonical thelake is /v1/* and Tempo /api/{search,traces,v2/traces}/*; keep legacy /api/thelake/* prefix mapping. */
export function thelakeUpstreamPath(pathname: string): string | null {
  if (!isThelakeProxyPath(pathname)) return null;
  let rest = pathname;
  if (pathname === PREFIX || pathname.startsWith(`${PREFIX}/`)) {
    rest = pathname.slice(PREFIX.length);
    if (!rest || rest === "/") return null;
  }
  const path = (rest.startsWith("/") ? rest : `/${rest}`).replace(/^\/v1\/llm(?=\/|$)/, "/v1");
  return isAllowedUpstreamPath(path) ? path : null;
}

export async function forwardThelakeRoute(
  request: Request,
  env: ThelakeProxyEnv,
  helpers: { json: JsonFn; error: ErrorFn },
): Promise<Response> {
  if (request.method === "OPTIONS") {
    const origin = request.headers.get("origin");
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": origin || "*",
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type, Accept, Baggage, traceparent",
        "access-control-max-age": "86400",
        ...(origin ? { vary: "Origin" } : {}),
      },
    });
  }

  if (request.headers.has("X-Softprobe-Capture-ID")) {
    return helpers.error("X-Softprobe-Capture-ID is not supported; use the Ingestion Key for ingest identity", 400);
  }

  const url = new URL(request.url);
  const upstreamPath = thelakeUpstreamPath(url.pathname);
  if (!upstreamPath) {
    return helpers.error("thelake proxy path must be /api/thelake/v1/... or /api/thelake/api/...", 404);
  }
  const secret = env.ASSERTION_HMAC_SECRET || DEV_ASSERTION_SECRET;
  const assertion = request.headers.get(ASSERTION_HEADER) ?? "";
  const claims = await verifySoftprobeAssertion(assertion, secret);
  const bearer = request.headers.get("authorization") ?? "";
  const apiKeyRead =
    !claims && isSoftprobeApiKeyReadRequest(request.method, upstreamPath) &&
    /^Bearer\s+\S+$/i.test(bearer.trim());
  if (!claims && !apiKeyRead) return helpers.error(`Missing or invalid ${ASSERTION_HEADER}`, 401);

  if (claims && !isWorkspaceUuid(claims.workspace_id)) {
    return helpers.error("No workspace_id on Softprobe assertion for thelake access", 403);
  }

  if (upstreamPath.startsWith("/api/") && request.method !== "GET" && request.method !== "HEAD") {
    return helpers.error("Tempo API routes only accept GET requests", 405);
  }

  if (env.DEV_FIXTURES === "true") {
    if (upstreamPath === "/api/search") {
      return helpers.json(buildFixtureTempoSearch(url));
    }
    if (upstreamPath === "/api/search/tags") {
      return helpers.json({
        tagNames: [
          "service.name",
          "sp.session.id",
          "agent.name",
          "sp.agent.name",
          "http.request.method",
          "http.response.status_code",
          "url.path",
        ],
      });
    }
    const tagValuesMatch = /^\/api\/search\/tag\/([^/]+)\/values$/.exec(upstreamPath);
    if (tagValuesMatch) {
      const tag = decodeURIComponent(tagValuesMatch[1]!);
      const values =
        tag === "service.name" || tag === "resource.service.name"
          ? ["travel-ota-web", "travel-ota-api", "spair-ndc-gateway", "inventory-sync-worker"]
          : tag === "sp.session.id"
            ? ["ses_checkout_correlated_01", "ses_baggage_recovered_02"]
            : tag === "agent.name" || tag === "sp.agent.name"
              ? ["Travel OTA"]
              : ["200", "502", "504"];
      return helpers.json({
        tagValues: values.map((value) => ({ type: "string", value })),
      });
    }
    const v2TraceMatch = /^\/api\/v2\/traces\/([^/]+)$/.exec(upstreamPath);
    if (v2TraceMatch) {
      const trace = buildFixtureTempoTrace(decodeURIComponent(v2TraceMatch[1]!), true);
      return trace ? helpers.json(trace) : helpers.error("trace not found", 404);
    }
    const v1TraceMatch = /^\/api\/traces\/([^/]+)$/.exec(upstreamPath);
    if (v1TraceMatch) {
      const trace = buildFixtureTempoTrace(decodeURIComponent(v1TraceMatch[1]!), false);
      return trace ? helpers.json(trace) : helpers.error("trace not found", 404);
    }
    if (
      upstreamPath.includes("/sessions/search") ||
      upstreamPath.includes("/spans/search") ||
      upstreamPath.includes("/traces/search")
    ) {
      return helpers.json({ items: [], next_cursor: null, cursor_supported: true });
    }
    if (upstreamPath.includes("/score-configs")) {
      return helpers.json({ items: [] });
    }
    if (upstreamPath === "/v1/promotions/recommendations") {
      return helpers.json({
        specVersion: "softprobe.promotion.recommendations.v1",
        activeColumns: [],
        recommendations: [],
      });
    }
    return helpers.json({});
  }

  const base = (env.THELAKE_URL ?? "https://thelake.softprobe.ai").replace(/\/$/, "");
  const target = `${base}${upstreamPath}${url.search}`;

  const headers = new Headers();
  headers.set("accept", request.headers.get("accept") || "application/json");
  if (claims) {
    headers.set(ASSERTION_HEADER, assertion);
  } else {
    headers.set("authorization", bearer);
  }
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const contentEncoding = request.headers.get("content-encoding");
  if (contentEncoding) headers.set("content-encoding", contentEncoding);
  const baggage = request.headers.get("baggage");
  if (baggage) headers.set("baggage", baggage);
  // Hosted thelake historically rejects browser Origin; never forward it.
  headers.set("user-agent", "SoftprobeExplorerWorker/1.0");

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: "manual",
    signal: request.signal,
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = await request.arrayBuffer();
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, init);
  } catch (err) {
    if (request.signal.aborted) {
      const abortHeaders = new Headers({ "cache-control": "no-store" });
      const origin = request.headers.get("origin");
      if (origin) {
        abortHeaders.set("access-control-allow-origin", origin);
        abortHeaders.set("vary", "Origin");
      }
      return new Response(null, { status: 499, headers: abortHeaders });
    }
    throw err;
  }
  const outHeaders = new Headers();
  const pass = ["content-type", "cache-control"];
  for (const name of pass) {
    const v = upstream.headers.get(name);
    if (v) outHeaders.set(name, v);
  }
  outHeaders.set("cache-control", outHeaders.get("cache-control") || "no-store");
  const origin = request.headers.get("origin");
  if (origin) {
    outHeaders.set("access-control-allow-origin", origin);
    outHeaders.set("vary", "Origin");
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: outHeaders,
  });
}
