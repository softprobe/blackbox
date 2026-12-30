import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { driverSchema } from './agent-plan.js';
import { diffLocks } from './diff.js';
import { WebDriver } from './driver.js';
import { runE2E } from './e2e-runner.js';
import { Runner } from './runner.js';
import { loadWorkspace } from './workspace.js';

const result = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });

// A fresh process keeps trusted modules and their transitive imports out of
// the long-lived server's module cache. A later run always loads current code.
async function agent(...args: string[]) {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'agent', ...args], {
      maxBuffer: 16 * 1024 * 1024,
    });
    return result(JSON.parse(stdout));
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    return { isError: true, content: [{ type: 'text' as const, text: stdout || stderr || String(error) }] };
  }
}

export async function startMcp(hostArgs: string[] = []) {
  const { name, version } = createRequire(import.meta.url)('../package.json');
  const server = new McpServer({ name, version });
  server.registerTool(
    'twright_get_catalog',
    { description: 'List flows and reusable skills', inputSchema: {} },
    async () => {
      const ws = await loadWorkspace();
      const secrets = [...ws.contexts, ...ws.skills, ...ws.flows]
        .flatMap((d) => d.frontmatter.secrets)
        .map((k) => [k, process.env[k]] as const);
      const clean = (v: string) =>
        secrets.reduce((text, [k, value]) => (value ? text.split(value).join(`[REDACTED:${k}]`) : text), v);
      return result({
        contexts: ws.contexts.map((d) => clean(d.source)),
        skills: ws.skills.map((s) => JSON.parse(clean(JSON.stringify(s.frontmatter)))),
        flows: ws.flows.map((f) => ({ path: f.path, name: clean(f.frontmatter.name ?? '') })),
      });
    },
  );
  server.registerTool('twright_validate', { description: 'Validate the workspace', inputSchema: {} }, async () => {
    const ws = await loadWorkspace();
    return result({
      valid: true,
      flows: ws.flows.length,
      skills: ws.skills.length,
      notice: 'Natural-language references are checked during compilation.',
    });
  });
  server.registerTool(
    'twright_run',
    { description: 'Run a flow', inputSchema: { flowPath: z.string(), mode: z.enum(['strict', 'heal', 'record']) } },
    async ({ flowPath, mode }) => {
      const ws = await loadWorkspace();
      const flow = ws.flows.find((f) => f.path === path.resolve(flowPath) || f.frontmatter.name === flowPath);
      if (!flow) throw new Error('Flow not found');
      return result(
        ws.config.execution.runtime === 'e2e' ? await runE2E(ws, flow, mode) : await new Runner(ws, mode).run(flow),
      );
    },
  );
  server.registerTool('twright_diff_lock', { description: 'Read lock generation', inputSchema: {} }, async () => {
    const ws = await loadWorkspace();
    return result(await diffLocks(ws));
  });
  server.registerTool(
    'twright_inspect_screen',
    { description: 'Inspect accessibility tree at a URL', inputSchema: { urlOrDeepLink: z.string() } },
    async ({ urlOrDeepLink }) => {
      const ws = await loadWorkspace();
      const d = new WebDriver(
        ws.config,
        path.join(ws.root, ws.config.artifactsDir, `inspect-${Date.now()}`, 'trace.zip'),
      );
      try {
        await d.start();
        await d.page.goto(new URL(urlOrDeepLink, ws.config.target.baseUrl).href);
        let tree = await d.observe();
        for (const doc of [...ws.contexts, ...ws.skills, ...ws.flows])
          for (const key of doc.frontmatter.secrets) {
            const v = process.env[key];
            if (v) tree = tree.split(v).join(`[REDACTED:${key}]`);
          }
        return result({ treeText: tree });
      } finally {
        await d.stop();
      }
    },
  );
  const file = z.string().min(1);
  server.registerTool(
    'twright_agent_drivers',
    { description: 'Discover native plan drivers, bindings and requirements', inputSchema: {} },
    () => agent('drivers'),
  );
  server.registerTool(
    'twright_agent_spec',
    { description: 'Read a Markdown flow, its contexts, skills and ordered items', inputSchema: { flow: file } },
    ({ flow }) => agent('spec', flow),
  );
  server.registerTool(
    'twright_agent_propose',
    {
      description:
        'Propose independent checks from a proof JSON file. A reviewer must approve the revision separately.',
      inputSchema: { flow: file, proof: file },
    },
    ({ flow, proof }) => agent('propose', flow, '--proof', proof),
  );
  server.registerTool(
    'twright_agent_plan',
    {
      description:
        'Bind ordered JSON entries to a native module and write a new .plan.json file. Does not execute handlers.',
      inputSchema: {
        flow: file,
        driver: driverSchema,
        module: file,
        injection: file.optional(),
        bindings: file,
        out: file.optional(),
      },
    },
    ({ flow, driver, module, injection, bindings, out }) =>
      agent(
        'plan',
        flow,
        '--driver',
        driver,
        '--module',
        module,
        ...(injection !== undefined ? ['--injection', injection] : []),
        '--bindings',
        bindings,
        ...(out !== undefined ? ['--out', out] : []),
      ),
  );
  server.registerTool(
    'twright_agent_suite',
    {
      description:
        'Execute reviewed, trusted suite plans for one driver. Omit scope for the entire suite. Executes code with your account permissions.',
      inputSchema: { driver: driverSchema, scope: file.optional() },
    },
    ({ driver, scope }) =>
      agent('suite', ...hostArgs, '--driver', driver, ...(scope !== undefined ? ['--', scope] : [])),
  );
  server.registerTool(
    'twright_agent_validate',
    {
      description: 'Check every binding and plan dependency without executing handlers',
      inputSchema: { plans: z.array(file).min(1) },
    },
    ({ plans }) => agent('validate', ...plans),
  );
  server.registerTool(
    'twright_agent_diff',
    {
      description: 'Compare a plan with the workspace or a previous plan',
      inputSchema: { plan: file, previous: file.optional() },
    },
    ({ plan, previous }) => agent('diff', plan, ...(previous ? [previous] : [])),
  );
  server.registerTool(
    'twright_agent_run',
    {
      description:
        'Run reviewed, trusted plans only. Executes native code with your environment, network and filesystem permissions.',
      inputSchema: { plans: z.array(file).min(1) },
    },
    ({ plans }) => agent('run', ...hostArgs, '--', ...plans),
  );
  server.registerTool(
    'twright_agent_evidence',
    { description: 'Read saved agent run evidence by evidenceFile', inputSchema: { evidenceFile: file } },
    ({ evidenceFile }) => agent('evidence', evidenceFile),
  );
  await server.connect(new StdioServerTransport());
}
