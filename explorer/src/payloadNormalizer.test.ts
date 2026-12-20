import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createScore,
  createVerdict,
  defaultFilters,
  evaluatePolicySessionApi,
  getSession,
  getSessionRecording,
  getSpan,
  getTrace,
  searchSessionSpans,
  searchSpans,
  type ExplorerConfig,
  type SpanDetail,
} from "./api";
import { buildSessionTestPrompt, resolveTestAuthoringFlow } from "./sessionTestPrompt";
import { httpFields } from "./e2eForest";
import {
  CANONICAL_EVENTS,
  HTTP_BODY_ALIASES,
  PAYLOAD_STATUS_KEYS,
  UNAUTHORIZED_TARGET_ATTRIBUTES,
  canFillFieldFromHelper,
  describePayloadFieldStatus,
  extractValidSessionIdFromAttrs,
  formatDomainInputPayload,
  formatDomainOutputPayload,
  isValidRawSessionId,
  isValidSessionId,
  normalizeSpanPayloads,
  parseCompatBoolean,
  parseCompatInteger,
  sanitizeObservationSpanDetail,
  validateRawSessionId,
} from "./payloadNormalizer";
import { nodeDetailContent, type TrajectoryNode } from "./sessionTrajectory";
import { coalesceHttpBodySpans, normalizeSpanPayload } from "./spanSemantics";
import { isObservationVisible } from "./spUnifiedTrace";
import {
  diagnoseTraceCorrelation,
  parseTempoSearchResponse,
  parseTempoTraceResponse,
  tempoSpansToE2eInputs,
} from "./tempoApi";

const GOLDEN_DIR = path.resolve(__dirname, "../../docs/protocol-v1-golden");
const GOLDEN_CONSTANTS = JSON.parse(
  fs.readFileSync(path.join(GOLDEN_DIR, "constants.json"), "utf8"),
) as {
  http_body_aliases: { request: string[]; response: string[] };
  unauthorized_target_attributes: string[];
  canonical_events: Record<string, Record<string, string>>;
  payload_status_keys: Record<string, string>;
};
const GOLDEN_VECTORS = JSON.parse(
  fs.readFileSync(path.join(GOLDEN_DIR, "golden_otlp_spans.json"), "utf8"),
) as {
  cases: Array<{
    id: string;
    expect_observation_visible: boolean;
    expect_http_request_body?: string;
    expect_http_response_body?: string;
    expect_http_request_headers?: string;
    expect_http_response_headers?: string;
    expect_session_id?: string;
    expect_exact_literals?: Record<string, string>;
    expect_subcases?: Record<string, Record<string, string | boolean | null>>;
    otlp: { resourceSpans: unknown[] };
  }>;
};

function getGoldenCase(id: string) {
  const found = GOLDEN_VECTORS.cases.find((c) => c.id === id);
  if (!found) throw new Error(`missing golden case ${id}`);
  return found;
}

describe("payloadNormalizer v3.1 contract parity & G13 equivalence", () => {
  it("matches docs/protocol-v1-golden/constants.json tables exactly", () => {
    expect([...HTTP_BODY_ALIASES.request]).toEqual(GOLDEN_CONSTANTS.http_body_aliases.request);
    expect([...HTTP_BODY_ALIASES.response]).toEqual(GOLDEN_CONSTANTS.http_body_aliases.response);
    expect([...UNAUTHORIZED_TARGET_ATTRIBUTES]).toEqual(
      GOLDEN_CONSTANTS.unauthorized_target_attributes,
    );
    expect(CANONICAL_EVENTS.httpRequest.name).toBe(GOLDEN_CONSTANTS.canonical_events.http_request.name);
    expect(CANONICAL_EVENTS.httpRequest.bodyKey).toBe(GOLDEN_CONSTANTS.canonical_events.http_request.body_key);
    expect(CANONICAL_EVENTS.httpRequest.headersKey).toBe(GOLDEN_CONSTANTS.canonical_events.http_request.headers_key);
    expect(CANONICAL_EVENTS.httpResponse.name).toBe(GOLDEN_CONSTANTS.canonical_events.http_response.name);
    expect(CANONICAL_EVENTS.dbQuery.name).toBe(GOLDEN_CONSTANTS.canonical_events.db_query.name);
    expect(CANONICAL_EVENTS.rpcRequest.name).toBe(GOLDEN_CONSTANTS.canonical_events.rpc_request.name);
    expect(CANONICAL_EVENTS.rpcResponse.name).toBe(GOLDEN_CONSTANTS.canonical_events.rpc_response.name);
    expect(CANONICAL_EVENTS.messagingMessage.name).toBe(
      GOLDEN_CONSTANTS.canonical_events.messaging_message.name,
    );
    expect(PAYLOAD_STATUS_KEYS.capture).toBe(GOLDEN_CONSTANTS.payload_status_keys.capture);
    expect(PAYLOAD_STATUS_KEYS.headersCapture).toBe(
      GOLDEN_CONSTANTS.payload_status_keys.headers_capture,
    );
    expect(PAYLOAD_STATUS_KEYS.omittedReason).toBe(
      GOLDEN_CONSTANTS.payload_status_keys.omitted_reason,
    );
    expect(PAYLOAD_STATUS_KEYS.headersOmittedReason).toBe(
      GOLDEN_CONSTANTS.payload_status_keys.headers_omitted_reason,
    );
    expect(PAYLOAD_STATUS_KEYS.truncated).toBe(GOLDEN_CONSTANTS.payload_status_keys.truncated);
    expect(PAYLOAD_STATUS_KEYS.redacted).toBe(GOLDEN_CONSTANTS.payload_status_keys.redacted);
  });

  it("enforces strict raw §2 session.id grammar without trimming", () => {
    expect(isValidSessionId("sess+abc=123")).toBe(true);
    expect(isValidSessionId("a".repeat(128))).toBe(true);
    expect(isValidSessionId("")).toBe(false);
    expect(isValidSessionId(" sess+abc=123")).toBe(false);
    expect(isValidSessionId("sess+abc=123 ")).toBe(false);
    expect(isValidSessionId("a".repeat(129))).toBe(false);
    expect(isValidSessionId("sess\t1")).toBe(false);
    expect(isValidSessionId("sess\x7f")).toBe(false);
  });

  it("G13: produces identical HTTP payloads across Tempo trace, E2E input, and windowed/unwindowed SessionDetail", () => {
    const gc = getGoldenCase("canonical_http_server_json_and_headers");
    const parsedTrace = parseTempoTraceResponse(
      "4bf92f3577b34da6a3ce929d0e0e4736",
      gc.otlp,
    );
    expect(parsedTrace.spans).toHaveLength(1);
    const tempoSpan = parsedTrace.spans[0]!;
    expect(isObservationVisible(tempoSpan)).toBe(gc.expect_observation_visible);
    expect(isValidSessionId(tempoSpan.spanAttributes["session.id"])).toBe(true);
    expect(tempoSpan.spanAttributes["session.id"]).toBe(gc.expect_session_id);
    expect(tempoSpan.httpRequestBody).toBe(gc.expect_http_request_body);
    expect(tempoSpan.httpResponseBody).toBe(gc.expect_http_response_body);
    expect(tempoSpan.httpRequestHeaders).toBe(gc.expect_http_request_headers);
    expect(tempoSpan.httpResponseHeaders).toBe(gc.expect_http_response_headers);

    // Path 2: Tempo -> E2E forest input -> httpFields
    const e2eInputs = tempoSpansToE2eInputs(parsedTrace.spans);
    const e2eHttp = httpFields(e2eInputs[0]!);
    expect(e2eHttp.requestBody).toBe(gc.expect_http_request_body);
    expect(e2eHttp.responseBody).toBe(gc.expect_http_response_body);
    expect(e2eHttp.requestHeaders).toBe(gc.expect_http_request_headers);
    expect(e2eHttp.responseHeaders).toBe(gc.expect_http_response_headers);

    // Path 3: Windowed SessionDetail (physical columns only)
    const windowedDetail: SpanDetail = {
      trace_id: tempoSpan.traceId,
      span_id: tempoSpan.spanId,
      name: tempoSpan.name,
      span_type: "http.server",
      start_time: tempoSpan.startTimeIso,
      attributes: { ...tempoSpan.spanAttributes },
      events: [],
      http_request_body: gc.expect_http_request_body,
      http_response_body: gc.expect_http_response_body,
      http_request_headers: gc.expect_http_request_headers,
      http_response_headers: gc.expect_http_response_headers,
    };
    const windowedPayloads = normalizeSpanPayloads(windowedDetail);
    expect(windowedPayloads.http.requestBody.value).toBe(gc.expect_http_request_body);
    expect(windowedPayloads.http.responseBody.value).toBe(gc.expect_http_response_body);
    expect(windowedPayloads.http.requestHeaders.value).toBe(gc.expect_http_request_headers);
    expect(windowedPayloads.http.responseHeaders.value).toBe(gc.expect_http_response_headers);

    // Path 4: Unwindowed SessionDetail (canonical Events only)
    const unwindowedDetail: SpanDetail = {
      trace_id: tempoSpan.traceId,
      span_id: tempoSpan.spanId,
      name: tempoSpan.name,
      span_type: "http.server",
      start_time: tempoSpan.startTimeIso,
      attributes: { ...tempoSpan.spanAttributes },
      events: tempoSpan.events.map((ev) => ({ name: ev.name, attributes: ev.attributes })),
    };
    const unwindowedPayloads = normalizeSpanPayloads(unwindowedDetail);
    expect(unwindowedPayloads.http.requestBody.value).toBe(windowedPayloads.http.requestBody.value);
    expect(unwindowedPayloads.http.responseBody.value).toBe(
      windowedPayloads.http.responseBody.value,
    );
    expect(unwindowedPayloads.http.requestHeaders.value).toBe(
      windowedPayloads.http.requestHeaders.value,
    );
    expect(unwindowedPayloads.http.responseHeaders.value).toBe(
      windowedPayloads.http.responseHeaders.value,
    );
  });

  it("preserves opaque canonical plaintext strings byte-for-byte without stripping, trimming, or base64 decoding", () => {
    const gc = getGoldenCase("opaque_canonical_literals_exact_preservation");
    const parsedTrace = parseTempoTraceResponse("11111111111111111111111111111111", gc.otlp);
    expect(parsedTrace.spans).toHaveLength(2);

    const span1 = parsedTrace.spans[0]!;
    const span2 = parsedTrace.spans[1]!;
    expect(span1.httpRequestBody).toBe("sp.json:hello");
    expect(span1.httpResponseBody).toBe("  hello  ");
    expect(span2.httpRequestBody).toBe("SGVsbG8=");
    expect(span2.httpResponseBody).toBe("");
    expect(span2.payloads.http.responseBody.status).toBe("present");
    expect(canFillFieldFromHelper(span2.payloads.http.responseBody)).toBe(false);

    // Also verify `sp-json:hello` literal preservation and that OBI helper NEVER overwrites explicit `""`.
    const parent: SpanDetail = {
      trace_id: "11111111111111111111111111111113",
      span_id: "aaaaaaaaaaaaaaaa",
      name: "POST /opaque-dash",
      span_type: "http.server",
      start_time: "2025-01-01T00:00:00.000Z",
      attributes: { "http.request.method": "POST", "url.path": "/opaque-dash" },
      events: [
        { name: "http.request", attributes: { "http.request.body": "sp-json:hello" } },
        { name: "http.response", attributes: { "http.response.body": "" } },
      ],
    };
    const helper: SpanDetail = {
      trace_id: "11111111111111111111111111111113",
      span_id: "bbbbbbbbbbbbbbbb",
      parent_span_id: "aaaaaaaaaaaaaaaa",
      name: "softprobe.http.body.capture",
      span_type: "http_body",
      start_time: "2025-01-01T00:00:00.001Z",
      attributes: {
        "http.request.body.content": "HELPER_MUST_NOT_OVERRIDE_REQ",
        "http.response.body.content": "HELPER_MUST_NOT_OVERRIDE_EMPTY_RESP",
      },
      events: [],
    };
    const coalesced = coalesceHttpBodySpans([parent, helper]);
    expect(coalesced.spans).toHaveLength(1);
    const merged = coalesced.details.get("aaaaaaaaaaaaaaaa")!;
    const resolved = normalizeSpanPayloads(merged);
    expect(resolved.http.requestBody.value).toBe("sp-json:hello");
    expect(resolved.http.responseBody.value).toBe("");
    expect(resolved.http.responseBody.status).toBe("present");

    const sem = normalizeSpanPayload(merged, merged);
    expect(sem.rawInput).toBe("sp-json:hello");
    expect(sem.rawOutput).toBe("");
  });

  it("enforces 4-way independent suppression & omission precedence and blocks attribute + helper fallback", () => {
    const gc = getGoldenCase("independent_body_headers_omission_and_suppression");
    const parsedTrace = parseTempoTraceResponse("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", gc.otlp);
    expect(parsedTrace.spans).toHaveLength(3);

    // 1. POST /upload: req body omitted(binary) + req headers preserved; resp headers omitted(budget_exceeded) + resp body preserved
    const upload = parsedTrace.spans.find((s) => s.name === "POST /upload")!;
    expect(upload.httpRequestBody).toBeNull();
    expect(upload.payloads.http.requestBody.status).toBe("omitted");
    expect(upload.payloads.http.requestBody.omittedReason).toBe("binary");
    expect(upload.httpRequestHeaders).toBe('{"content-type":"application/octet-stream"}');
    expect(upload.httpResponseBody).toBe('{"ok":true}');
    expect(upload.httpResponseHeaders).toBeNull();
    expect(upload.payloads.http.responseHeaders.status).toBe("omitted");
    expect(upload.payloads.http.responseHeaders.omittedReason).toBe("budget_exceeded");
    expect(describePayloadFieldStatus(upload.payloads.http.requestBody, "Request body")).toContain(
      "binary",
    );

    // 2. POST /secret: payload.capture="policy_suppressed" blocks sp.http.request.body, headers, and all bodies
    const secret = parsedTrace.spans.find((s) => s.name === "POST /secret")!;
    expect(secret.httpRequestBody).toBeNull();
    expect(secret.httpResponseBody).toBeNull();
    expect(secret.httpRequestHeaders).toBeNull();
    expect(secret.httpResponseHeaders).toBeNull();
    expect(secret.payloads.http.requestBody.status).toBe("policy_suppressed");
    expect(secret.payloads.http.responseBody.status).toBe("policy_suppressed");
    expect(secret.payloads.http.requestHeaders.status).toBe("policy_suppressed");
    expect(secret.payloads.http.responseHeaders.status).toBe("policy_suppressed");

    const policySuppressedWithHeaders = normalizeSpanPayloads({
      attributes: {
        "payload.capture": "policy_suppressed",
        "http.request.headers": '{"authorization":"Bearer secret"}',
      },
      events: [
        {
          name: "http.request",
          attributes: {
            "http.request.body": "SECRET_EVENT",
            "http.request.headers": '{"x-secret":"blocked"}',
          },
        },
      ],
    });
    expect(policySuppressedWithHeaders.http.requestBody.value).toBeNull();
    expect(policySuppressedWithHeaders.http.requestHeaders.value).toBeNull();
    expect(policySuppressedWithHeaders.http.requestHeaders.status).toBe("policy_suppressed");

    // 3. POST /no-headers: payload.headers.capture="disabled" blocks headers while preserving body
    const noHeaders = parsedTrace.spans.find((s) => s.name === "POST /no-headers")!;
    expect(noHeaders.httpRequestBody).toBe('{"keep":"me"}');
    expect(noHeaders.httpRequestHeaders).toBeNull();
    expect(noHeaders.payloads.http.requestHeaders.status).toBe("disabled");

    // Verify OBI helper span CANNOT bypass policy_suppressed or omitted_reason in coalesceHttpBodySpans
    const parentSuppressed: SpanDetail = {
      trace_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      span_id: "2222222222222221",
      name: "POST /secret",
      span_type: "http.server",
      start_time: "2025-01-01T00:00:00.000Z",
      attributes: {
        "payload.capture": "policy_suppressed",
        "sp.http.request.body": "ATTR_LEAK",
      },
      events: [],
    };
    const helperLeak: SpanDetail = {
      trace_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      span_id: "2222222222222222",
      parent_span_id: "2222222222222221",
      name: "softprobe.http.body.capture",
      span_type: "http_body",
      start_time: "2025-01-01T00:00:00.001Z",
      attributes: {
        "http.request.body.content": "HELPER_LEAK",
        "http.response.body.content": "HELPER_RESP_LEAK",
      },
      events: [],
    };
    const sanitized = [parentSuppressed, helperLeak].map(sanitizeObservationSpanDetail);
    const coalesced = coalesceHttpBodySpans(sanitized);
    const merged = coalesced.details.get("2222222222222221")!;
    const resolved = normalizeSpanPayloads(merged);
    expect(resolved.http.requestBody.value).toBeNull();
    expect(resolved.http.responseBody.value).toBeNull();
    expect(resolved.http.requestBody.status).toBe("policy_suppressed");
    expect(merged.attributes["http.request.body.content"]).toBeUndefined();
  });

  it("merges duplicate and partial canonical Events with strict omission precedence and stringified flags", () => {
    const mergedParts = normalizeSpanPayloads({
      attributes: {},
      events: [
        {
          name: "http.request",
          attributes: {
            "http.request.body": '{"part":1}',
            "payload.truncated": "true",
          },
        },
        {
          name: "http.request",
          attributes: {
            "http.request.headers": '{"x-req":"ok"}',
            "payload.redacted": "1",
          },
        },
      ],
    });
    expect(mergedParts.http.requestBody.value).toBe('{"part":1}');
    expect(mergedParts.http.requestBody.truncated).toBe(true);
    expect(mergedParts.http.requestBody.redacted).toBe(true);
    expect(mergedParts.http.requestHeaders.value).toBe('{"x-req":"ok"}');
    expect(mergedParts.http.requestHeadersMap["x-req"]).toBe("ok");

    // Duplicate Event with omission MUST override an earlier partial Event's body while keeping headers
    const omittedWins = normalizeSpanPayloads({
      attributes: {},
      events: [
        {
          name: "http.request",
          attributes: {
            "http.request.body": '{"stale":"body"}',
            "http.request.headers": '{"x-safe":"keep"}',
          },
        },
        {
          name: "http.request",
          attributes: {
            "payload.omitted_reason": "redaction_error",
          },
        },
      ],
    });
    expect(omittedWins.http.requestBody.value).toBeNull();
    expect(omittedWins.http.requestBody.status).toBe("omitted");
    expect(omittedWins.http.requestBody.omittedReason).toBe("redaction_error");
    expect(omittedWins.http.requestHeaders.value).toBe('{"x-safe":"keep"}');

    expect(parseCompatBoolean("true")).toBe(true);
    expect(parseCompatBoolean("1")).toBe(true);
    expect(parseCompatBoolean("false")).toBe(false);
    expect(parseCompatBoolean("0")).toBe(false);
    expect(parseCompatInteger("42")).toBe(42);
    expect(parseCompatInteger("not-a-num")).toBeNull();
  });

  it("normalizes DB, RPC, and MQ canonical Events from golden_otlp_spans.json", () => {
    const gc = getGoldenCase("db_rpc_mq_canonical_events");
    const parsedTrace = parseTempoTraceResponse("4bf92f3577b34da6a3ce929d0e0e4736", gc.otlp);
    expect(parsedTrace.spans).toHaveLength(3);

    const dbSpan = parsedTrace.spans.find((s) => s.name === "UPDATE orders")!;
    expect(dbSpan.payloads.db.system).toBe("mysql");
    expect(dbSpan.payloads.db.operation).toBe("UPDATE");
    expect(dbSpan.payloads.db.queryText.value).toBe(
      "UPDATE orders SET status='PAID' WHERE id=?",
    );
    expect(formatDomainInputPayload(dbSpan.payloads)).toBe(
      "UPDATE orders SET status='PAID' WHERE id=?",
    );

    const rpcSpan = parsedTrace.spans.find(
      (s) => s.name === "com.example.PaymentService/charge",
    )!;
    expect(rpcSpan.payloads.rpc.system).toBe("dubbo");
    expect(rpcSpan.payloads.rpc.requestBody.value).toBe('{"orderId":"ORD-1001"}');
    expect(rpcSpan.payloads.rpc.responseBody.value).toBe('{"status":"OK"}');
    expect(formatDomainInputPayload(rpcSpan.payloads)).toBe('{"orderId":"ORD-1001"}');
    expect(formatDomainOutputPayload(rpcSpan.payloads)).toBe('{"status":"OK"}');

    const mqSpan = parsedTrace.spans.find((s) => s.name === "orders.events publish")!;
    expect(mqSpan.payloads.messaging.system).toBe("kafka");
    expect(mqSpan.payloads.messaging.destination).toBe("orders.events");
    expect(mqSpan.payloads.messaging.messages).toHaveLength(1);
    expect(mqSpan.payloads.messaging.messages[0]!.id).toBe("msg-001");
    expect(mqSpan.payloads.messaging.messages[0]!.body.value).toBe(
      '{"event":"ORDER_CREATED"}',
    );
    expect(formatDomainInputPayload(mqSpan.payloads)).toBe('{"event":"ORDER_CREATED"}');
  });

  it("strips unauthorized sp_target_* attributes and excludes golden replay spans via isObservationVisible", () => {
    const spoofed = getGoldenCase("spoofed_observation_with_recording_and_target_attrs");
    const spoofTrace = parseTempoTraceResponse("dddddddddddddddddddddddddddddddd", spoofed.otlp);
    const spoofSpan = spoofTrace.spans[0]!;
    const detail: SpanDetail = {
      trace_id: spoofSpan.traceId,
      span_id: spoofSpan.spanId,
      name: spoofSpan.name,
      span_type: "http.server",
      start_time: spoofSpan.startTimeIso,
      attributes: { ...spoofSpan.spanAttributes },
      events: [],
    };
    const sanitized = sanitizeObservationSpanDetail(detail);
    for (const forbidden of UNAUTHORIZED_TARGET_ATTRIBUTES) {
      expect(sanitized.attributes[forbidden]).toBeUndefined();
    }

    const replayCase = getGoldenCase("replay_isolation_sp_mode_and_resource_variants");
    const replayTrace = parseTempoTraceResponse("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", replayCase.otlp);
    expect(replayTrace.spans).toHaveLength(2);
    for (const span of replayTrace.spans) {
      expect(isObservationVisible(span)).toBe(false);
    }
  });

  it("R1 P1-08: rejects untrimmed/invalid session.id values at every Explorer boundary without trimming", () => {
    expect(isValidRawSessionId("session+1=ok")).toBe(true);
    expect(validateRawSessionId("session+1=ok")).toBe("session+1=ok");
    expect(isValidRawSessionId(" session+1 ")).toBe(false);
    expect(validateRawSessionId(" session+1 ")).toBeNull();
    expect(extractValidSessionIdFromAttrs({ "sp.session.id": " session+1 " })).toBeNull();
    expect(extractValidSessionIdFromAttrs({ "session.id": "session+1=ok" })).toBe("session+1=ok");

    // Tempo search summary must NOT trim `" session+1 "` into `"session+1"`
    const searchSummaries = parseTempoSearchResponse({
      traces: [
        {
          traceID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          rootServiceName: "api",
          rootTraceName: "GET /invalid-sid",
          startTimeUnixNano: "1710000000000000000",
          durationMs: 10,
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "1111111111111111",
                attributes: [
                  { key: "sp.session.id", value: { stringValue: " session+1 " } },
                ],
              },
            ],
          },
        },
        {
          traceID: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          rootServiceName: "api",
          rootTraceName: "GET /valid-sid",
          startTimeUnixNano: "1710000000000000000",
          durationMs: 10,
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "2222222222222222",
                attributes: [
                  { key: "session.id", value: { stringValue: "session+1=ok" } },
                ],
              },
            ],
          },
        },
      ],
    });
    expect(searchSummaries[0]!.sessionId).toBeNull();
    expect(searchSummaries[1]!.sessionId).toBe("session+1=ok");

    // Trace correlation diagnostic must reject `" session+1 "` and preserve valid raw bytes
    const invalidTrace = parseTempoTraceResponse("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
      batches: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "api" } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "1111111111111111",
                  name: "GET /x",
                  kind: 2,
                  startTimeUnixNano: "1710000000000000000",
                  endTimeUnixNano: "1710000000010000000",
                  attributes: [
                    { key: "sp.session.id", value: { stringValue: " session+1 " } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(diagnoseTraceCorrelation(invalidTrace.spans)).toEqual({ kind: "unassigned" });

    const validTrace = parseTempoTraceResponse("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", {
      batches: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "api" } },
              { key: "session.id", value: { stringValue: "session+1=ok" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                  spanId: "2222222222222222",
                  name: "GET /y",
                  kind: 2,
                  startTimeUnixNano: "1710000000000000000",
                  endTimeUnixNano: "1710000000010000000",
                  attributes: [],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(diagnoseTraceCorrelation(validTrace.spans)).toEqual({
      kind: "correlated",
      sessionId: "session+1=ok",
      source: "explicit_or_inferred",
    });
  });

  it("R1 P1-10A: strips suppressed/omitted values from ALL raw display containers including golden POST /secret", () => {
    const secretCase = getGoldenCase("independent_body_headers_omission_and_suppression");
    const parsed = parseTempoTraceResponse("cccccccccccccccccccccccccccccccc", secretCase.otlp);
    const secretSpan = parsed.spans.find((s) => s.name === "POST /secret");
    expect(secretSpan).toBeDefined();
    expect(secretSpan!.httpRequestBody).toBeNull();
    expect(secretSpan!.payloads.http.requestBody.status).toBe("policy_suppressed");
    expect(secretSpan!.spanAttributes["sp.http.request.body"]).toBeUndefined();
    expect(JSON.stringify(secretSpan!.spanAttributes)).not.toContain("ENCRYPTED_NEVER_SHOW");
    expect(JSON.stringify(secretSpan!.resourceAttributes)).not.toContain("ENCRYPTED_NEVER_SHOW");
    expect(JSON.stringify(secretSpan!.events)).not.toContain("ENCRYPTED_NEVER_SHOW");

    const e2eInputs = tempoSpansToE2eInputs(parsed.spans);
    const secretE2e = e2eInputs.find((s) => s.name === "POST /secret");
    expect(secretE2e).toBeDefined();
    expect(JSON.stringify(secretE2e)).not.toContain("ENCRYPTED_NEVER_SHOW");

    // sanitizeObservationSpanDetail cleans attributes, spanAttributes, resource_attributes, events, AND physical columns
    const dirtySpan: SpanDetail = {
      span_id: "dirty-1",
      trace_id: "t-dirty",
      parent_span_id: null,
      name: "POST /secret",
      span_type: "http.server",
      start_time: "2026-12-20T00:00:00Z",
      end_time: "2026-12-20T00:00:01Z",
      status_code: "OK",
      http_request_body: "PHYSICAL_REQ_LEAK",
      http_response_body: "PHYSICAL_RESP_LEAK",
      http_request_headers: '{"authorization":"PHYSICAL_HDR_LEAK"}',
      http_response_headers: '{"set-cookie":"PHYSICAL_RESP_HDR_LEAK"}',
      attributes: {
        "payload.capture": "policy_suppressed",
        "sp.http.request.body": "ATTR_REQ_LEAK",
        "http.request.header.authorization": "ATTR_HDR_LEAK",
        sp_target_req: "TARGET_LEAK",
      },
      resource_attributes: {
        "sp.http.request.body": "RES_REQ_LEAK",
      },
      events: [
        {
          name: "http.request",
          attributes: {
            "http.request.body": "EVENT_REQ_LEAK",
            "http.request.headers": '{"x-secret":"EVENT_HDR_LEAK"}',
          },
        },
      ],
    };
    const cleaned = sanitizeObservationSpanDetail(dirtySpan);
    const serialized = JSON.stringify(cleaned);
    for (const leaked of [
      "PHYSICAL_REQ_LEAK",
      "PHYSICAL_RESP_LEAK",
      "PHYSICAL_HDR_LEAK",
      "PHYSICAL_RESP_HDR_LEAK",
      "ATTR_REQ_LEAK",
      "ATTR_HDR_LEAK",
      "TARGET_LEAK",
      "RES_REQ_LEAK",
      "EVENT_REQ_LEAK",
      "EVENT_HDR_LEAK",
    ]) {
      expect(serialized).not.toContain(leaked);
    }
    expect(cleaned.http_request_body).toBeNull();
    expect(cleaned.http_response_body).toBeNull();
    expect(cleaned.http_request_headers).toBeNull();
    expect(cleaned.http_response_headers).toBeNull();
    expect(cleaned.attributes["payload.capture"]).toBe("policy_suppressed");
  });

  it("R1 P1-10C: helper payload.capture='disabled' never overrides parent canonical body, and helper truncation/redaction metadata is preserved", () => {
    // 1. coalesceHttpBodySpans: helper carrying payload.capture="disabled" must NOT turn parent "keep" into disabled
    const parentSpan: SpanDetail = {
      span_id: "p1",
      trace_id: "t1",
      parent_span_id: null,
      name: "POST /orders",
      span_type: "http.server",
      start_time: "2026-12-20T00:00:00Z",
      end_time: "2026-12-20T00:00:01Z",
      status_code: "OK",
      attributes: { "http.request.method": "POST" },
      events: [{ name: "http.request", attributes: { "http.request.body": "keep" } }],
    };
    const disabledHelper: SpanDetail = {
      span_id: "h1",
      trace_id: "t1",
      parent_span_id: "p1",
      name: "softprobe.http.body.capture",
      span_type: "http_body",
      start_time: "2026-12-20T00:00:00Z",
      end_time: "2026-12-20T00:00:01Z",
      status_code: "OK",
      attributes: {
        "sp.observation.type": "http_body",
        "payload.capture": "disabled",
        "payload.headers.capture": "disabled",
        "http.request.body": "SHOULD_NOT_WIN",
      },
      events: [],
    };
    const { spans: mergedSpans, details: mergedDetails } = coalesceHttpBodySpans([
      parentSpan,
      disabledHelper,
    ]);
    expect(mergedSpans).toHaveLength(1);
    const mergedParent = mergedDetails.get("p1")!;
    expect(mergedParent.attributes["payload.capture"]).toBeUndefined();
    expect(mergedParent.attributes["payload.headers.capture"]).toBeUndefined();
    const resolvedParent = normalizeSpanPayloads(mergedParent);
    expect(resolvedParent.http.requestBody.status).toBe("present");
    expect(resolvedParent.http.requestBody.value).toBe("keep");

    // 2. parseTempoTraceResponse: merges only eligible absent fields together with helper truncated/redacted flags
    const trace = parseTempoTraceResponse("dddddddddddddddddddddddddddddddd", {
      batches: [
        {
          resource: { attributes: [{ key: "service.name", value: { stringValue: "api" } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "dddddddddddddddddddddddddddddddd",
                  spanId: "1111111111111111",
                  name: "POST /upload",
                  kind: 2,
                  startTimeUnixNano: "1710000000000000000",
                  endTimeUnixNano: "1710000000050000000",
                  attributes: [{ key: "http.request.method", value: { stringValue: "POST" } }],
                  events: [
                    {
                      name: "http.response",
                      timeUnixNano: "1710000000040000000",
                      attributes: [
                        { key: "payload.omitted_reason", value: { stringValue: "binary" } },
                      ],
                    },
                  ],
                },
                {
                  traceId: "dddddddddddddddddddddddddddddddd",
                  spanId: "2222222222222222",
                  parentSpanId: "1111111111111111",
                  name: "softprobe.http.body.capture",
                  kind: 1,
                  startTimeUnixNano: "1710000000010000000",
                  endTimeUnixNano: "1710000000020000000",
                  attributes: [{ key: "sp.observation.type", value: { stringValue: "http_body" } }],
                  events: [
                    {
                      name: "http.request",
                      timeUnixNano: "1710000000015000000",
                      attributes: [
                        { key: "http.request.body", value: { stringValue: '{"part":"redacted"}' } },
                        { key: "payload.truncated", value: { stringValue: "true" } },
                        { key: "payload.redacted", value: { boolValue: true } },
                      ],
                    },
                    {
                      name: "http.response",
                      timeUnixNano: "1710000000018000000",
                      attributes: [
                        { key: "http.response.body", value: { stringValue: "HELPER_RESP_BLOCKED" } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(trace.spans).toHaveLength(1);
    const upload = trace.spans[0]!;
    expect(upload.payloads.http.requestBody.status).toBe("present");
    expect(upload.payloads.http.requestBody.value).toBe('{"part":"redacted"}');
    expect(upload.payloads.http.requestBody.truncated).toBe(true);
    expect(upload.payloads.http.requestBody.redacted).toBe(true);
    // Parent response omission MUST NOT be overwritten by helper
    expect(upload.payloads.http.responseBody.status).toBe("omitted");
    expect(upload.payloads.http.responseBody.omittedReason).toBe("binary");
    expect(upload.httpResponseBody).toBeNull();
    expect(
      JSON.stringify({
        spanAttributes: upload.spanAttributes,
        resourceAttributes: upload.resourceAttributes,
        events: upload.events,
      }),
    ).not.toContain("HELPER_RESP_BLOCKED");
  });

  it("R1 P2-01: preserves explicit empty string '' in sessionTrajectory and scopes suppression notices by protocol", () => {
    const emptyBodyDetail: SpanDetail = {
      span_id: "s-empty",
      trace_id: "t-empty",
      parent_span_id: null,
      name: "POST /ping",
      span_type: "http.server",
      start_time: "2026-12-20T00:00:00Z",
      end_time: "2026-12-20T00:00:01Z",
      status_code: "OK",
      attributes: { "http.request.method": "POST" },
      events: [
        { name: "http.request", attributes: { "http.request.body": "" } },
        { name: "http.response", attributes: { "http.response.body": "" } },
      ],
    };
    const staleNode: TrajectoryNode = {
      id: "s-empty",
      kind: "system",
      label: "POST /ping",
      input: "stale",
      output: "stale-out",
    };
    const content = nodeDetailContent(staleNode, emptyBodyDetail);
    expect(content.input).toBe("");
    expect(content.output).toBe("");

    // Globally suppressed HTTP span must NOT emit DB/RPC suppression notices
    const suppressedHttpDetail: SpanDetail = {
      span_id: "s-http-sup",
      trace_id: "t-http-sup",
      parent_span_id: null,
      name: "POST /secret",
      span_type: "http.server",
      start_time: "2026-12-20T00:00:00Z",
      end_time: "2026-12-20T00:00:01Z",
      status_code: "OK",
      attributes: {
        "http.request.method": "POST",
        "payload.capture": "policy_suppressed",
      },
      events: [],
    };
    const httpPayloads = normalizeSpanPayloads(suppressedHttpDetail);
    expect(httpPayloads.db.queryText.status).toBe("absent");
    expect(httpPayloads.rpc.requestBody.status).toBe("absent");
    expect(httpPayloads.rpc.responseBody.status).toBe("absent");
    expect(formatDomainInputPayload(httpPayloads)).toBeNull();
    expect(formatDomainOutputPayload(httpPayloads)).toBeNull();

    const httpNode: TrajectoryNode = {
      id: "s-http-sup",
      kind: "system",
      label: "POST /secret",
    };
    const httpContent = nodeDetailContent(httpNode, suppressedHttpDetail);
    expect(httpContent.input).not.toContain("Database query");
    expect(httpContent.output).not.toContain("RPC response");
    expect(httpContent.input).toContain("Request body suppressed");
    expect(httpContent.output).toContain("Response body suppressed");

    // Actual DB span under global suppression DOES emit Database query notice
    const suppressedDbDetail: SpanDetail = {
      span_id: "s-db-sup",
      trace_id: "t-db-sup",
      parent_span_id: null,
      name: "SELECT users",
      span_type: "span",
      start_time: "2026-12-20T00:00:00Z",
      end_time: "2026-12-20T00:00:01Z",
      status_code: "OK",
      attributes: {
        "db.system.name": "postgresql",
        "payload.capture": "policy_suppressed",
      },
      events: [],
    };
    const dbPayloads = normalizeSpanPayloads(suppressedDbDetail);
    expect(dbPayloads.db.queryText.status).toBe("policy_suppressed");
    expect(formatDomainInputPayload(dbPayloads)).toBe("Database query suppressed by capture policy.");
    expect(formatDomainOutputPayload(dbPayloads)).toBeNull();
  });

  it("R2 P1-08: enforces strict raw session.id across prompt/API boundaries and rejects non-string OTLP AnyValue", async () => {
    // 1. sessionTestPrompt must NOT trim `" session+1 "` into `"session+1"`
    expect(resolveTestAuthoringFlow({ sessionId: " session+1 " })).toBe("spec");
    expect(resolveTestAuthoringFlow({ sessionId: "session+1" })).toBe("session");
    const paddedPrompt = buildSessionTestPrompt({ sessionId: " session+1 " });
    expect(paddedPrompt).not.toContain("session+1");
    expect(paddedPrompt).not.toContain("from Softprobe session");
    const validPrompt = buildSessionTestPrompt({ sessionId: "session+1" });
    expect(validPrompt).toContain("`session+1`");

    // 2. api.ts session/score/verdict/search boundaries must reject invalid raw session IDs with ZERO outgoing fetch calls
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const cfg: ExplorerConfig = { baseUrl: "http://127.0.0.1:1" };
      await expect(getSession(cfg, " session+1 ")).rejects.toThrow(/Invalid session_id/);
      await expect(getSessionRecording(cfg, " session+1 ")).rejects.toThrow(/Invalid session_id/);
      await expect(
        getSpan(cfg, "span-1", undefined, undefined, undefined, " session+1 "),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(
        getSpan(cfg, "span-1", undefined, undefined, undefined, ""),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(getTrace(cfg, "trace-1", undefined, " session+1 ")).rejects.toThrow(
        /Invalid session_id/,
      );
      await expect(getTrace(cfg, "trace-1", undefined, "")).rejects.toThrow(/Invalid session_id/);
      await expect(
        createScore(cfg, {
          scoreId: "sc-1",
          name: "correctness",
          dataType: "numeric",
          numericValue: 1,
          sessionId: " session+1 ",
        }),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(
        createScore(cfg, {
          scoreId: "sc-2",
          name: "correctness",
          dataType: "numeric",
          numericValue: 1,
          sessionId: "",
        }),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(
        createVerdict(cfg, {
          verdict: "pass",
          sessionId: " session+1 ",
        }),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(
        createVerdict(cfg, {
          verdict: "pass",
          sessionId: "",
        }),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(
        searchSessionSpans(cfg, "", "2026-12-20T00:00:00Z", "2026-12-21T00:00:00Z"),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(
        searchSessionSpans(cfg, " session+1 ", "2026-12-20T00:00:00Z", "2026-12-21T00:00:00Z"),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(
        searchSpans(cfg, {
          ...defaultFilters(),
          from: "2026-12-20T00:00:00Z",
          to: "2026-12-21T00:00:00Z",
          sessionId: " session+1 ",
        }),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(
        evaluatePolicySessionApi("tok", { sessionId: " session+1 " }),
      ).rejects.toThrow(/Invalid session_id/);
      await expect(evaluatePolicySessionApi("tok", { sessionId: "" })).rejects.toThrow(
        /Invalid session_id/,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    // 3. tempoApi parseAttributes must ONLY accept OTLP stringValue for session.id / sp.session.id
    const intSessionTrace = parseTempoTraceResponse("cccccccccccccccccccccccccccccccc", {
      batches: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "api" } },
              { key: "session.id", value: { intValue: "123" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "cccccccccccccccccccccccccccccccc",
                  spanId: "1111111111111111",
                  name: "GET /int-sid",
                  kind: 2,
                  startTimeUnixNano: "1710000000000000000",
                  endTimeUnixNano: "1710000000010000000",
                  attributes: [
                    { key: "session.id", value: { intValue: "123" } },
                    { key: "sp.session.id", value: { boolValue: true } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(intSessionTrace.spans[0]!.spanAttributes["session.id"]).toBeUndefined();
    expect(intSessionTrace.spans[0]!.spanAttributes["sp.session.id"]).toBeUndefined();
    expect(intSessionTrace.spans[0]!.resourceAttributes["session.id"]).toBeUndefined();
    expect(diagnoseTraceCorrelation(intSessionTrace.spans)).toEqual({ kind: "unassigned" });

    const intSearchSummaries = parseTempoSearchResponse({
      traces: [
        {
          traceID: "dddddddddddddddddddddddddddddddd",
          rootServiceName: "api",
          rootTraceName: "GET /int-search-sid",
          startTimeUnixNano: "1710000000000000000",
          durationMs: 10,
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "2222222222222222",
                attributes: [{ key: "session.id", value: { intValue: "123" } }],
              },
            ],
          },
        },
      ],
    });
    expect(intSearchSummaries[0]!.sessionId).toBeNull();
  });

  it("R2 P1-10: scrubs suppressed payload aliases from EVERY Event regardless of Event name while keeping per-message MQ semantics", () => {
    const secretCase = getGoldenCase("independent_body_headers_omission_and_suppression");
    const clonedOtlp = JSON.parse(JSON.stringify(secretCase.otlp)) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{
            name: string;
            events?: Array<{ name: string; attributes: Array<{ key: string; value: Record<string, unknown> }> }>;
          }>;
        }>;
      }>;
    };
    const secretSpanRaw = clonedOtlp.resourceSpans[0]!.scopeSpans[0]!.spans.find(
      (s) => s.name === "POST /secret",
    )!;
    secretSpanRaw.events = [
      ...(secretSpanRaw.events ?? []),
      {
        name: "http.response",
        attributes: [
          { key: "sp.http.request.body", value: { stringValue: "ENCRYPTED_NEVER_SHOW" } },
          { key: "db.query.text", value: { stringValue: "SELECT * FROM secrets" } },
          { key: "messaging.message.body", value: { stringValue: "MQ_SECRET" } },
        ],
      },
      {
        name: "diagnostic.note",
        attributes: [
          { key: "http.request.body.content", value: { stringValue: "ENCRYPTED_NEVER_SHOW" } },
          { key: "safe.note", value: { stringValue: "keep-me" } },
        ],
      },
    ];

    const parsed = parseTempoTraceResponse("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", clonedOtlp);
    const parsedSecret = parsed.spans.find((s) => s.name === "POST /secret")!;
    expect(parsedSecret.payloads.http.requestBody.status).toBe("policy_suppressed");
    expect(parsedSecret.httpRequestBody).toBeNull();
    expect(JSON.stringify(parsedSecret.events)).not.toContain("ENCRYPTED_NEVER_SHOW");
    expect(JSON.stringify(parsedSecret.events)).not.toContain("SELECT * FROM secrets");
    expect(JSON.stringify(parsedSecret.events)).not.toContain("MQ_SECRET");
    expect(JSON.stringify(parsedSecret.events)).toContain("keep-me");

    const e2eInputs = tempoSpansToE2eInputs(parsed.spans);
    const secretE2e = e2eInputs.find((s) => s.name === "POST /secret")!;
    expect(JSON.stringify(secretE2e.events)).not.toContain("ENCRYPTED_NEVER_SHOW");
    expect(JSON.stringify(secretE2e.events)).not.toContain("SELECT * FROM secrets");
    expect(JSON.stringify(secretE2e.events)).not.toContain("MQ_SECRET");

    // Per-message MQ omission semantics: Event 1 omitted -> body scrubbed; Event 2 non-omitted -> body preserved
    const mqSpan: SpanDetail = {
      span_id: "mq-1",
      trace_id: "t-mq",
      parent_span_id: null,
      name: "kafka consume",
      span_type: "span",
      start_time: "2026-12-20T00:00:00Z",
      end_time: "2026-12-20T00:00:01Z",
      status_code: "OK",
      attributes: { "messaging.system": "kafka" },
      events: [
        {
          name: "messaging.message",
          attributes: {
            "payload.omitted_reason": "binary",
            "messaging.message.body": "BINARY_LEAK_MUST_BE_SCRUBBED",
          },
        },
        {
          name: "messaging.message",
          attributes: {
            "messaging.message.body": "SAFE_MQ_MESSAGE_2",
          },
        },
      ],
    };
    const cleanedMq = sanitizeObservationSpanDetail(mqSpan);
    expect(JSON.stringify(cleanedMq.events?.[0])).not.toContain("BINARY_LEAK_MUST_BE_SCRUBBED");
    expect(JSON.stringify(cleanedMq.events?.[1])).toContain("SAFE_MQ_MESSAGE_2");
  });

  it("R2 P2-01: canonical HTTP empty body and suppression notices take precedence over generic sp.input/sp.output", () => {
    const emptyCanonicalDetail: SpanDetail = {
      span_id: "http-empty-sp",
      trace_id: "t-http-empty-sp",
      parent_span_id: null,
      name: "POST /empty-with-sp-input",
      span_type: "span",
      start_time: "2026-12-20T00:00:00Z",
      end_time: "2026-12-20T00:00:01Z",
      status_code: "OK",
      attributes: {
        "http.request.method": "POST",
        "sp.input": "stale",
        "sp.output": "stale-out",
      },
      events: [
        {
          name: "http.request",
          attributes: { "http.request.body": "" },
        },
        {
          name: "http.response",
          attributes: { "http.response.body": "" },
        },
      ],
    };
    const emptyNode: TrajectoryNode = {
      id: "http-empty-sp",
      kind: "system",
      label: "POST /empty-with-sp-input",
      input: "stale-node",
      output: "stale-node-out",
    };
    const emptyResult = nodeDetailContent(emptyNode, emptyCanonicalDetail);
    expect(emptyResult.input).toBe("");
    expect(emptyResult.output).toBe("");

    const suppressedWithSpInput: SpanDetail = {
      span_id: "http-sup-sp",
      trace_id: "t-http-sup-sp",
      parent_span_id: null,
      name: "POST /secret-with-sp-input",
      span_type: "span",
      start_time: "2026-12-20T00:00:00Z",
      end_time: "2026-12-20T00:00:01Z",
      status_code: "OK",
      attributes: {
        "http.request.method": "POST",
        "payload.capture": "policy_suppressed",
        "sp.input": "stale",
        "sp.output": "stale-out",
      },
      events: [],
    };
    const supResult = nodeDetailContent(
      { id: "http-sup-sp", kind: "system", label: "POST /secret-with-sp-input" },
      suppressedWithSpInput,
    );
    expect(supResult.input).not.toBe("stale");
    expect(supResult.output).not.toBe("stale-out");
    expect(supResult.input).toContain("Request body suppressed");
    expect(supResult.output).toContain("Response body suppressed");
  });
});
