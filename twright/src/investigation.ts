import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { InvestigationServer } from './cursor-cloud.js';
import { connect } from './github-app.js';
import {
  type InvestigationHost,
  InvestigationJobs,
  InvestigationWorker,
  type ReviewScope,
} from './investigation-actions.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const revision = z.enum(['head', 'base']);
const line = z.number().int().positive();
const file = z.object({
  path: z.string(),
  mode: z.enum(['100644', '100755']),
  sha,
  size: z.number().int().nonnegative(),
});
const path = z
  .string()
  .max(1024)
  .regex(/^\/(?!\/)[^\\\r\n]*$/);
const label = z.string().min(1).max(512);
const runtime = z.enum(['node', 'python']);
const service = { revision, runtime, start: z.string().min(1).max(2048), port: z.number().int().min(1024).max(65535) };
const action = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['click', 'focus', 'wait']), selector: label }),
  z.strictObject({ action: z.literal('press'), value: label }),
  z.strictObject({ action: z.literal('fill'), selector: label, value: z.string().max(1024) }),
]);
const tools = {
  list_files: {
    description: 'List files at an approved revision. Use offset to page through paths.',
    schema: z.strictObject({
      revision,
      prefix: z.string().max(512).default(''),
      offset: z.number().int().nonnegative().default(0),
    }),
  },
  read_file: {
    description: 'Read up to 150 source lines at an approved revision, starting at line (one-based).',
    schema: z.strictObject({ revision, path: label, line: line.default(1) }),
  },
  command: {
    description:
      'Explore with a native command in a fresh offline workspace. Output alone cannot prove application behavior.',
    schema: z.strictObject({ revision, runtime, command: z.string().min(1).max(4096) }),
  },
  http: {
    description:
      'Start the app from source with its documented command and issue ordered HTTP requests to its local port. Each probe has a fresh offline workspace.',
    schema: z.strictObject({
      ...service,
      requests: z
        .array(
          z.strictObject({
            method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
            path,
            body: z.string().max(4096).optional(),
          }),
        )
        .min(1)
        .max(8),
    }),
  },
  browser: {
    description:
      'Start the app in a fresh offline workspace and observe the final page in Chromium. Use Playwright selectors. For exclusions finish with wait on a visible result marker inside the page body.',
    schema: z.strictObject({ ...service, path, actions: z.array(action).max(24) }),
  },
};
// Controller-only. Register only tools above with the remote MCP client.
const savedTest = z.strictObject({ ...service, revision: z.literal('head'), bundle: z.string().min(1).max(300000) });
const output = {
  twright: z.strictObject({
    items: z.array(z.record(z.string(), z.unknown())).min(1).max(128),
    version: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  command: z.strictObject({ exit: z.number().int(), text: z.string().max(32768) }),
  http: z.strictObject({
    responses: z
      .array(z.strictObject({ status: z.number().int().min(100).max(599), body: z.string().max(32768) }))
      .min(1)
      .max(8),
  }),
  browser: z.strictObject({
    status: z.number().int().min(200).max(299),
    ready: z.boolean(),
    url: z.string().max(4096),
    text: z.string().max(32768),
    focus: z.string().max(2048).nullable(),
  }),
};
export type InvestigationObservation = {
  id: string;
  sha: string;
  method: 'source' | 'command' | 'http' | 'browser' | 'twright';
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  runId?: number;
};

async function readSource(host: InvestigationHost, scope: ReviewScope, commit: string, args: Record<string, unknown>) {
  const { query } = await connect(host.credentials, scope.repository, { contents: 'read' });
  const { tree } = z
    .object({ tree: z.object({ sha }), sha: z.literal(commit) })
    .parse(await query('/git/commits/' + commit));
  const snapshot = z
    .object({ tree: z.array(z.unknown()), truncated: z.literal(false), sha: z.literal(tree.sha) })
    .parse(await query('/git/trees/' + tree.sha + '?recursive=1'));
  const files = snapshot.tree.flatMap((entry) => {
    const row = file.safeParse(entry);
    return row.success ? [row.data] : [];
  });
  scope.signal.throwIfAborted();
  if (!('path' in args)) {
    const { prefix, offset } = tools.list_files.schema.parse(args);
    const paths = files.filter((f) => f.path.startsWith(prefix)).map((f) => f.path);
    return { paths: paths.slice(offset, offset + 200), total: paths.length };
  }
  const { path, line } = tools.read_file.schema.parse(args);
  const match = files.find((entry) => entry.path === path);
  if (!match || match.size > 512 * 1024) throw Error('Source unavailable');
  const blob = z
    .object({ sha: z.literal(match.sha), encoding: z.literal('base64'), content: z.string() })
    .parse(await query('/git/blobs/' + match.sha));
  const bytes = Buffer.from(blob.content, 'base64');
  if (
    bytes.length !== match.size ||
    bytes.includes(0) ||
    createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex') !== match.sha
  )
    throw Error('Source mismatch');
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n');
  if (line > lines.length) throw Error('Invalid source line');
  const text = lines.slice(line - 1, line + 149).join('\n');
  if (text.length > 64000) throw Error('Source too large');
  return { path, line, text, blob: match.sha };
}

type Session = { handle: (action: string, request: Request) => Promise<Response> };

export class InvestigationBroker {
  private sessions = new Map<string, Session>();
  private jobs: InvestigationJobs;
  constructor(private host: InvestigationHost) {
    const url = new URL(host.origin);
    if (url.protocol !== 'https:' || url.origin !== host.origin) throw Error('Invalid investigation origin');
    this.jobs = new InvestigationJobs(host);
  }
  recover() {
    return this.jobs.recover();
  }
  async handle(request: Request) {
    const url = new URL(request.url);
    const match = /^\/api\/investigations\/([a-f0-9-]{36})\/([a-z]+)$/.exec(url.pathname);
    const session = match && this.sessions.get(match[1]!);
    if (url.origin !== this.host.origin || request.method !== 'POST' || !session || !match)
      return new Response(null, { status: 404 });
    try {
      return await session.handle(match[2]!, request);
    } catch {
      return new Response(null, { status: 403 });
    }
  }
  open(options: ReviewScope & { checkCommand?: (command: string) => Promise<void> }) {
    sha.parse(options.head);
    sha.parse(options.base);
    z.string()
      .regex(/^[\w-]+\/[\w.-]+$/)
      .parse(options.repository);
    options.signal.throwIfAborted();
    const id = randomUUID();
    const audience = this.host.origin + '/api/investigations/' + id;
    const token = 'Bearer ' + randomBytes(32).toString('hex');
    const server: InvestigationServer = { name: 'twright', url: audience + '/mcp', headers: { Authorization: token } };
    const observations: InvestigationObservation[] = [];
    const controller = new AbortController();
    const scope = {
      ...options,
      signal: AbortSignal.any([controller.signal, options.signal, AbortSignal.timeout(30 * 60000)]),
    };
    const worker = new InvestigationWorker(this.jobs, this.host.credentials, scope, id, audience);
    const authorize = async () => {
      scope.signal.throwIfAborted();
      await scope.authorize();
      scope.signal.throwIfAborted();
    };
    let calls = 0;
    const trustedCommand = tools.command.schema.extend({ command: z.string().min(1).max(49152) });
    const invoke = async (name: keyof typeof tools | 'twright', raw: unknown) => {
      const input = (name === 'twright' ? savedTest : name === 'command' ? trustedCommand : tools[name].schema).parse(
        raw,
      );
      const commit = scope[input.revision];
      const key = { id: randomUUID(), sha: commit, input };
      await authorize();
      let observation: InvestigationObservation;
      if (name === 'read_file' || name === 'list_files') {
        observation = { ...key, method: 'source', output: await readSource(this.host, scope, commit, input) };
      } else {
        if ('command' in input && input.revision === 'head') await options.checkCommand?.(input.command);
        const result = await worker.execute({ ...key, method: name });
        const observed = output[name].parse(result.output);
        if ('requests' in input && (!('responses' in observed) || observed.responses.length !== input.requests.length))
          throw Error('Missing response');
        observation = { ...key, method: name, output: observed, runId: result.runId };
      }
      await authorize();
      observations.push(observation);
      return observation;
    };
    const call = async (name: keyof typeof tools, raw: unknown) => {
      try {
        if (++calls > 80) throw Error('Tool budget exhausted');
        const observation = await invoke(name, raw);
        return { content: [{ type: 'text' as const, text: JSON.stringify(observation) }] };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: 'No verified result. Check the path, approved runtime and setup. Leave unsupported behavior unverified.',
            },
          ],
        };
      }
    };
    this.sessions.set(id, {
      handle: async (action, request) => {
        if (action !== 'mcp') return worker.handle(action, request);
        if (request.headers.get('authorization') !== token || request.headers.has('origin'))
          return new Response(null, { status: 403 });
        const mcp = new McpServer({ name: 'twright', version: '1.0.0' });
        for (const name of Object.keys(tools) as (keyof typeof tools)[]) {
          const tool = tools[name];
          mcp.registerTool(name, { description: tool.description, inputSchema: tool.schema }, async (raw: unknown) =>
            call(name, raw),
          );
        }
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await mcp.connect(transport);
        try {
          return await transport.handleRequest(request);
        } finally {
          await mcp.close();
        }
      },
    });
    const close = () => {
      this.sessions.delete(id);
      scope.signal.removeEventListener('abort', abort);
      controller.abort();
      return worker.close();
    };
    const abort = () => void close().catch(() => {});
    scope.signal.addEventListener('abort', abort, { once: true });
    return { server, invoke, observations: observations as readonly InvestigationObservation[], close };
  }
}
