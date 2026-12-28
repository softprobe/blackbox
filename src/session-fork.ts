import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { z } from 'zod';
import { digest } from './agent-plan.js';
import type { watchSuite } from './suite-watch.js';
import { parseSource, validateDocument } from './workspace.js';

const id = z
  .string()
  .regex(/^[a-zA-Z0-9_:.-]+$/)
  .refine((s) => !s.includes('..'));
const alias = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.]{0,79}$/);
const source = z.object({
  sessionId: id.refine((s) => s.length <= 128),
  traceIds: z.array(id.refine((s) => s.length <= 200)).min(1),
  operations: z.record(z.string().min(1), alias),
  context: z.string().trim().min(1),
  change: z.string().trim().min(1),
  flow: z.string().endsWith('.flow.md'),
});
const timeline = z.object({
  session_id: z.string(),
  actions: z.array(
    z.object({
      source: z.string(),
      kind: z.string(),
      causedTraceIds: z.array(z.string()).default([]),
    }),
  ),
});
const trace = z.object({
  trace: z.object({ trace_id: z.string(), session_id: z.string() }),
  next_span_cursor: z.null(),
  spans: z
    .array(
      z.object({
        session_id: z.string(),
        trace_id: z.string(),
        span_kind: z.string().nullable(),
        service_name: z.string().nullable(),
        attributes: z.object({
          'http.response.status_code': z.unknown().optional(),
          'http.status_code': z.unknown().optional(),
        }),
        name: z.string(),
      }),
    )
    .min(1),
});
const proposal = z.strictObject({
  markdown: z.string().min(1),
  overrides: z
    .array(
      z.strictObject({
        operation: alias,
        attempt: z.int().positive(),
        outcome: z.union([z.int().min(100).max(599), z.literal('timeout')]),
      }),
    )
    .optional(),
});
const lines = z.object({ coveredLines: z.int().nonnegative(), totalLines: z.int().positive() });
type Counts = z.infer<typeof lines>;
type Target = { build: string; service: string };
type Coverage = Target & {
  samples: (Counts & Target & { sessionId: string; traceId: string })[];
};
type Observation = {
  actions: string[];
  calls: { kind: 'CLIENT' | 'SERVER'; operation: string; status?: number }[];
  coverage: Counts | null;
};

export type SessionForkOptions = z.infer<typeof source> & {
  client: Pick<Client, 'callTool'>;
  suite: Pick<Awaited<ReturnType<typeof watchSuite>>, 'createCase'>;
  coverage?: Coverage;
  author(input: { context: string; change: string; traces: Observation[] }): Promise<z.infer<typeof proposal>>;
  review(input: { flow: string; parent: string; change: string; markdown: string }): boolean | Promise<boolean>;
};

function attributed(coverage: Coverage | undefined, sessionId: string, traceId: string) {
  if (!coverage?.build || !coverage.service) return null;
  const matches = coverage.samples.filter(
    (sample) =>
      sample.build === coverage.build &&
      sample.service === coverage.service &&
      sample.sessionId === sessionId &&
      sample.traceId === traceId,
  );
  if (matches.length !== 1) return null;
  const result = lines.safeParse(matches[0]);
  return result.success && result.data.coveredLines <= result.data.totalLines ? result.data : null;
}

// Keep MCP errors, bodies, titles and arbitrary attributes on the trusted side.
async function read<T>(
  client: SessionForkOptions['client'],
  name: string,
  args: Record<string, string | number>,
  schema: z.ZodType<T>,
) {
  try {
    const reply = await client.callTool({ name, arguments: args });
    const content = z
      .object({
        isError: z.literal(false).optional(),
        content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
      })
      .parse(reply);
    return schema.parse(JSON.parse(content.content[0].text));
  } catch {
    throw new Error('Missing or invalid Blackbox result for ' + name + '.');
  }
}

const verbs = new Set([
  'click',
  'tap',
  'submit',
  'select',
  'input',
  'type',
  'navigate',
  'load',
  'route_change',
  'press',
  'swipe',
]);

export async function forkSession(options: SessionForkOptions) {
  const parsed = source.safeParse(options);
  if (
    !parsed.success ||
    typeof options.review !== 'function' ||
    typeof options.author !== 'function' ||
    Object.is(options.author, options.review)
  )
    throw new Error('Provide an approved session, trace selection, operation labels, author and reviewer.');
  const { sessionId, traceIds, context, change, operations, flow } = parsed.data;
  const { client, author, review, suite } = options;
  const selected = new Set(traceIds);
  if (!Object.keys(operations).length || selected.size !== traceIds.length)
    throw new Error('Select approved operations and each trace once.');
  const result = await read(
    client,
    'get_session_semantic_actions',
    {
      session_id: sessionId,
      format: 'json',
      max_actions: 200,
    },
    timeline,
  );
  if (result.session_id !== sessionId) throw new Error('Blackbox returned another session.');
  const causes = new Map<string, string[]>();
  for (const action of result.actions) {
    if (action.source !== 'explicit_ui_action') continue;
    for (const key of action.causedTraceIds) {
      if (!selected.has(key)) continue;
      const kinds = causes.get(key) ?? [];
      kinds.push(verbs.has(action.kind) ? action.kind : 'interaction');
      causes.set(key, kinds);
    }
  }
  if (causes.size !== selected.size) throw new Error('Choose only traces caused by the selected session’s UI actions.');

  const traces: Observation[] = [];
  const dependencies = new Set<string>();
  for (const [traceId, actions] of causes) {
    const data = await read(client, 'get_trace', { session_id: sessionId, trace_id: traceId }, trace);
    if (data.trace.session_id !== sessionId || data.trace.trace_id !== traceId)
      throw new Error('Blackbox returned another trace or session.');
    const calls: Observation['calls'] = [];
    let serviceMatched = false;
    for (const span of data.spans) {
      if (span.session_id !== sessionId || span.trace_id !== traceId)
        throw new Error('A span belongs to another trace or session.');
      if (span.span_kind !== 'CLIENT' && span.span_kind !== 'SERVER') continue;
      if (!Object.hasOwn(operations, span.name)) continue;
      const operation = operations[span.name]!;
      if (span.service_name === options.coverage?.service) serviceMatched = true;
      const code = span.attributes['http.response.status_code'] ?? span.attributes['http.status_code'];
      const status =
        (typeof code === 'number' || typeof code === 'string') && /^[1-5]\d{2}$/.test(String(code))
          ? Number(code)
          : undefined;
      calls.push({ kind: span.span_kind, operation, status });
      if (span.span_kind === 'CLIENT') dependencies.add(operation);
    }
    if (!calls.length) throw new Error('No approved operations found for a selected trace.');
    traces.push({ actions, calls, coverage: serviceMatched ? attributed(options.coverage, sessionId, traceId) : null });
  }

  const draft = proposal.safeParse(await author({ context, change, traces }));
  if (!draft.success) throw new Error('Expected Markdown and optional dependency overrides.');
  const parent = digest(JSON.stringify([sessionId, ...causes.keys()]));
  const notes = ['Blackbox parent SHA-256 ' + parent];
  const overrides = new Set<string>();
  for (const { operation, attempt, outcome } of draft.data.overrides ?? []) {
    const key = operation + ' attempt ' + attempt;
    if (!dependencies.has(operation) || overrides.has(key))
      throw new Error('Propose each observed dependency attempt at most once.');
    overrides.add(key);
    notes.push('Proposed ' + key + ' → ' + outcome);
  }
  const markdown = draft.data.markdown.trimEnd() + '\n\n<!-- ' + notes.join('\n') + ' -->\n';
  validateDocument(parseSource(flow, markdown));
  if ((await review({ flow, parent, change, markdown })) !== true) return null;
  await suite.createCase(flow, markdown);
  return { flow, parent };
}
