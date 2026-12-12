import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { context, createContextKey, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { LangChainInstrumentation } from '@arizeai/openinference-instrumentation-langchain';
import * as CallbackManagerModule from '/opt/langgraph-js/node_modules/@langchain/core/dist/callbacks/manager.js';

const exporter = new OTLPTraceExporter({
  url: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
  headers: process.env.INGESTION_KEY
    ? { Authorization: 'Bearer ' + process.env.INGESTION_KEY }
    : undefined,
});
const activeSearchTools = new Map();
const langGraphProcessor = {
  onStart(span) {
    if (span.name === 'travel_search' && span.instrumentationLibrary.name === '@arizeai/openinference-instrumentation-langchain') {
      activeSearchTools.set(span.spanContext().traceId, span);
    }
  },
  onEnd(span) {
    const traceId = span.spanContext().traceId;
    if (activeSearchTools.get(traceId) === span) activeSearchTools.delete(traceId);
    if (span.name === 'ChatAnthropic' && span.attributes['openinference.span.kind'] === 'LLM') {
      recordProviderThinking(span);
    }
  },
  async forceFlush() {},
  async shutdown() {},
};
const sdk = new NodeSDK({
  serviceName: 'travel-agent',
  traceExporter: exporter,
  spanProcessors: [new SimpleSpanProcessor(exporter), langGraphProcessor],
});
sdk.start();
new LangChainInstrumentation({ tracerProvider: trace.getTracerProvider() }).manuallyInstrument(CallbackManagerModule);
const tracer = trace.getTracer('travel-http-capture');

function recordProviderThinking(span) {
  let output;
  try {
    output = JSON.parse(span.attributes['output.value']);
  } catch {
    return;
  }
  if (!Array.isArray(output?.generations)) return;
  const thinking = output.generations.flat().flatMap(generation => {
    const content = generation.message?.kwargs?.content;
    if (!Array.isArray(content)) return [];
    return content
      .filter(block => block?.type === 'thinking' && typeof block.thinking === 'string')
      .map(block => block.thinking)
      .filter(Boolean);
  });
  if (!thinking.length) return;
  const attrs = {
    'gen_ai.operation.name': 'reasoning',
    'sp.observation.type': 'reasoning',
    'sp.output': JSON.stringify(thinking),
  };
  if (span.attributes['session.id']) attrs['session.id'] = span.attributes['session.id'];
  const reasoning = tracer.startSpan('ChatAnthropic.reasoning', { attributes: attrs },
    trace.setSpan(context.active(), span));
  reasoning.end();
}

const travelSession = createContextKey('travel-session-id');
const actionPath = /^\/(?:agent\/)?api\/sessions\/(ses_[a-zA-Z0-9_-]+)\/(approve|pay)$/;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const requestLimit = 16 * 1024;
const responseLimit = 256 * 1024;

function parsePayload(body) {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function captureRequest(req, span) {
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size <= requestLimit) chunks.push(chunk);
  });
  req.once("end", () => {
    if (size > requestLimit) return;
    const body = parsePayload(Buffer.concat(chunks).toString("utf8"));
    if (typeof body?.requestId !== "string" || !requestIdPattern.test(body.requestId)) return;
    const payload = { requestId: body.requestId };
    if (typeof body.injectSilentBug === "boolean") payload.injectSilentBug = body.injectSilentBug;
    span.setAttribute("http.request.body", JSON.stringify(payload));
  });
}

function captureResponse(res, span) {
  const end = res.end;
  res.end = function (body, ...args) {
    if (res.statusCode < 400 && typeof body === "string" && Buffer.byteLength(body) <= responseLimit) {
      const reply = parsePayload(body);
      const payload = {};
      for (const key of ["accepted", "awaitingManagerApproval", "completed", "paid"]) {
        if (typeof reply?.[key] === "boolean") payload[key] = reply[key];
      }
      const booking = reply?.booking ?? reply?.session?.booking;
      if (booking && typeof booking === "object") {
        const { bookingId, confirmationNumber, status, paymentStatus, verified } = booking;
        payload.booking = { bookingId, confirmationNumber, status, paymentStatus, verified };
      }
      if (Object.keys(payload).length) span.setAttribute("http.response.body", JSON.stringify(payload));
    }
    return end.call(this, body, ...args);
  };
  res.once("close", () => {
    if (res.headersSent) span.setAttribute("http.response.status_code", res.statusCode);
    if (!res.writableFinished || res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  });
}


const createServer = http.createServer;
http.createServer = function (...args) {
  const listener = args.at(-1);
  if (typeof listener !== 'function') return createServer.apply(this, args);
  args[args.length - 1] = function (req, res) {
    const path = req.url.split('?', 1)[0];
    if (!/^\/(?:agent\/)?api\/sessions(?:\/|$)/.test(path)) return listener.call(this, req, res);
    const match = /\/(ses_[a-zA-Z0-9_-]+)(?:\/|$)/.exec(path);
    const route = path.replace(/^\/agent/, '').replace(/ses_[a-zA-Z0-9_-]+/, ':sessionId');
    const incoming = propagation.extract(context.active(), req.headers);
    const parent = match ? incoming.setValue(travelSession, match[1]) : incoming;
    return tracer.startActiveSpan(req.method + ' ' + route, {
      kind: SpanKind.SERVER, attributes: {
        'http.request.method': req.method, 'http.route': route, 'url.path': path,
        ...(match ? { 'session.id': match[1] } : {}),
      },
    }, parent, span => {
      if (req.method === 'POST' && actionPath.test(path)) {
        captureRequest(req, span);
        captureResponse(res, span);
      } else {
        res.once('close', () => {
          span.setAttribute('http.response.status_code',res.statusCode);
          span.end();
        });
      }
      return listener.call(this, req, res);
    });
  };
  return createServer.apply(this, args);
};
syncBuiltinESMExports();

const outbound = globalThis.fetch;
const ota = new URL(process.env.TRAVEL_OTA_BASE_URL ?? 'http://127.0.0.1:8081');
globalThis.fetch = async function captureFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' ? input : input.url ?? input.toString());
  if (url.origin !== ota.origin || !url.pathname.startsWith('/api/flights/')) return outbound(input, init);
  const method = init.method ?? 'GET';
  const active = context.active();
  const traceId = trace.getSpan(active)?.spanContext().traceId;
  const sessionId = active.getValue(travelSession);
  const tool = url.pathname === '/api/flights/search' && traceId && activeSearchTools.get(traceId);
  const parent = tool ? trace.setSpan(active, tool) : active;
  return tracer.startActiveSpan(method + ' ' + url.pathname, {
    kind: SpanKind.CLIENT, attributes: {
      'http.request.method': method,
      'url.path': url.pathname,
      ...(sessionId ? { 'session.id': sessionId } : {}),
    },
  }, parent, async span => {
    try {
      const headers = Object.fromEntries(new Headers(init.headers));
      propagation.inject(context.active(), headers);
      const response = await outbound(input, { ...init, headers });
      span.setAttribute('http.response.status_code',response.status);
      return response;
    } finally {
      span.end();
    }
  });
};
