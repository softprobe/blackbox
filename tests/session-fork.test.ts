import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { forkSession, type SessionForkOptions, watchSuite } from '../src/index.js';

const sessionId = 'private-session';
const traceId = 'a'.repeat(32);
const flow = 'uwright/flows/pay/retry.flow.md';
const markdown =
  '---\nname: Payment retry\n---\n## Steps\n1. Retry the same booking.\n## Expected Outcome\n- Paid once.\n';
const override = { operation: 'authorize', attempt: 1, outcome: 503 };
const sample = { build: 'abc', service: 'payments', sessionId, traceId, coveredLines: 12, totalLines: 23 };
const summary = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] });

async function project() {
  const root = await mkdtemp(path.join(tmpdir(), 'uwright-session-'));
  await mkdir(path.join(root, 'uwright/flows'), { recursive: true });
  await writeFile(path.join(root, 'uwright/config.yaml'), 'target:\n  baseUrl: https://example.test\n');
  const suite = await watchSuite({ root, driver: 'playwright' });
  const client = new Client({ name: 'host', version: '1' });
  const server = new McpServer({ name: 'local-blackbox-contract', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const timeline = {
    session_id: sessionId,
    actions: [
      { source: 'explicit_ui_action', kind: 'click', value: 'raw-customer', causedTraceIds: [traceId, 'excluded'] },
      { source: 'inferred_browser_http', kind: 'network_call', causedTraceIds: ['passive'] },
    ],
    causedTraces: { excluded: { rootName: 'private' } },
  };
  const span = {
    session_id: sessionId,
    trace_id: traceId,
    service_name: 'payments',
    name: '/payment',
    span_kind: 'SERVER',
    attributes: { authorization: 'raw-token', 'http.status_code': '200' },
  };
  const trace = {
    trace: { session_id: sessionId, trace_id: traceId },
    next_span_cursor: null as string | null,
    scores: [],
    spans: [span, { ...span, span_kind: 'CLIENT', name: '/authorize' }, { ...span, name: '/raw-customer' }],
  };
  const calls: object[] = [];
  server.registerTool(
    'get_session_semantic_actions',
    {
      inputSchema: {
        session_id: z.string(),
        format: z.literal('json'),
        max_actions: z.literal(200),
      },
    },
    (args) => {
      calls.push(args);
      return summary(timeline);
    },
  );
  server.registerTool('get_trace', { inputSchema: { session_id: z.string(), trace_id: z.string() } }, (args) => {
    calls.push(args);
    return summary(trace);
  });
  await server.connect(a);
  await client.connect(b);
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await suite.close();
    await rm(root, { recursive: true, force: true });
  });
  const author = vi.fn<SessionForkOptions['author']>(async () => ({ markdown, overrides: [override] }));
  const review = vi.fn<SessionForkOptions['review']>(() => true);
  const options: SessionForkOptions = {
    suite,
    client,
    flow,
    sessionId,
    traceIds: [traceId],
    operations: { '/payment': 'pay', '/authorize': 'authorize' },
    context: 'Payment by card',
    change: 'Retry an unavailable authorization',
    author,
    review,
    coverage: { build: sample.build, service: sample.service, samples: [sample] },
  };
  return { url: suite.url, trace, timeline, options, calls, author, review, file: path.join(root, flow) };
}

it('creates exactly the reviewed Markdown in Watch without forwarding raw Blackbox input or running a test', async () => {
  const { url, options, calls, author, review, file } = await project();
  const result = await forkSession(options);
  expect(calls).toEqual([
    { session_id: sessionId, format: 'json', max_actions: 200 },
    { session_id: sessionId, trace_id: traceId },
  ]);
  expect(author).toHaveBeenCalledWith({
    context: options.context,
    change: options.change,
    traces: [
      {
        actions: ['click'],
        calls: [
          { kind: 'SERVER', operation: 'pay', status: 200 },
          { kind: 'CLIENT', operation: 'authorize', status: 200 },
        ],
        coverage: { coveredLines: 12, totalLines: 23 },
      },
    ],
  });
  const saved = await readFile(file, 'utf8');
  expect(review).toHaveBeenCalledWith({ ...result, change: options.change, markdown: saved });
  expect(saved).toContain('Blackbox parent SHA-256 ' + result!.parent);
  expect(saved).toContain('Proposed authorize attempt 1 → 503');
  expect(saved).not.toMatch(/private|raw-|\/authorize/);
  expect(saved).not.toContain(traceId);
  const response = await fetch(url + 'source');
  expect(await response.json()).toMatchObject({ flow, content: saved });
  expect((await fetch(url + 'generated')).status).toBe(404);
  await expect(forkSession(options)).rejects.toThrow(/exist/);
  expect(await readFile(file, 'utf8')).toBe(saved);
});

it('blocks unrelated, inferred and cross-session traces before contacting the author', async () => {
  const { options, calls, author, timeline, trace, file } = await project();
  await expect(forkSession({ ...options, traceIds: [traceId, 'passive'] })).rejects.toThrow(/caused/);
  expect(calls).toHaveLength(1);
  await expect(forkSession({ ...options, operations: { '/unknown': 'unknown' } })).rejects.toThrow(/approved/);
  trace.next_span_cursor = 'another-page';
  await expect(forkSession(options)).rejects.toThrow(/Blackbox/);
  trace.next_span_cursor = null;
  trace.trace.session_id = 'wrong';
  await expect(forkSession(options)).rejects.toThrow(/another trace/);
  trace.trace.session_id = sessionId;
  trace.spans[2]!.session_id = 'other';
  await expect(forkSession(options)).rejects.toThrow(/span/);
  trace.spans[2]!.session_id = sessionId;
  trace.spans[1]!.trace_id = 'wrong';
  await expect(forkSession(options)).rejects.toThrow(/span/);
  timeline.session_id = 'other';
  await expect(forkSession(options)).rejects.toThrow(/another session/);
  expect(author).not.toHaveBeenCalled();
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('requires independent approval, valid Markdown and an observed client operation', async () => {
  const { options, author, review, file } = await project();
  await expect(
    forkSession({ ...options, review: options.author as unknown as SessionForkOptions['review'] }),
  ).rejects.toThrow(/reviewer/);
  author.mockResolvedValueOnce({ markdown, overrides: [{ ...override, operation: 'pay' }] });
  await expect(forkSession(options)).rejects.toThrow(/observed/);
  author.mockResolvedValueOnce({ markdown: 'invalid' });
  await expect(forkSession(options)).rejects.toThrow();
  author.mockResolvedValueOnce({ ...{ approved: true }, markdown });
  await expect(forkSession(options)).rejects.toThrow(/Markdown/);
  expect(review).not.toHaveBeenCalled();
  review.mockReturnValue(false);
  await expect(forkSession(options)).resolves.toBeNull();
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps foreign, ambiguous and missing coverage unknown', async () => {
  const { options, author, review, trace } = await project();
  review.mockReturnValue(false);
  for (const samples of [
    [],
    [sample, sample],
    ...['sessionId', 'build', 'service', 'traceId'].map((key) => [{ ...sample, [key]: 'foreign' }]),
  ]) {
    await forkSession({ ...options, coverage: { ...options.coverage!, samples } });
    expect(author.mock.lastCall![0].traces[0]!.coverage).toBeNull();
  }
  for (const span of trace.spans) span.service_name = 'other-service';
  await forkSession(options);
  expect(author.mock.lastCall![0].traces[0]!.coverage).toBeNull();
});
