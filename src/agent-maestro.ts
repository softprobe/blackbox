import { execFile } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isNode, isSeq, LineCounter, parseAllDocuments } from 'yaml';
import { z } from 'zod';
import { type AgentPlan, implementationSnapshot } from './agent-plan.js';
import type { ItemResult } from './agent-run.js';
import { FlowError } from './model.js';
import type { Watch } from './watch.js';

type Header = { appId?: string; url?: string; env?: Record<string, string>; [key: string]: unknown };
export type MaestroSource = { source: string; injection?: string; header: Header; commands: unknown[] };
export type MaestroOptions = {
  device?: string;
  signal?: AbortSignal;
  withMaestro?(
    context: MaestroSource & {
      root: string;
      plan: AgentPlan;
      runDir: string;
      device?: string;
      signal: AbortSignal;
      frame(data: Buffer): void;
      log(text: string): void;
    },
    run: () => Promise<void>,
  ): Promise<void>;
};

const assertions = new Set(['assertVisible', 'assertNotVisible', 'assertTrue']);
const configuration = new Set(['defineVariablesCommand', 'applyConfigurationCommand']);
function optional(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    Object.entries(value).some(([key, child]) => (key === 'optional' ? child !== false : optional(child)))
  );
}

export function validateMaestro(source: string, items: AgentPlan['items']) {
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(source, { lineCounter });
  if (docs.length !== 2 || docs.some((d) => d.errors.length || d.warnings.length))
    throw new FlowError('INVALID_BINDING', 'Expected one Maestro YAML flow');
  const [header, commands] = docs.map((d) => d.toJS());
  if (
    !header ||
    typeof header !== 'object' ||
    Boolean(header.url) === Boolean(header.appId) ||
    !Array.isArray(commands) ||
    'onFlowStart' in header ||
    'onFlowComplete' in header
  )
    throw new FlowError('INVALID_BINDING', 'Expected a single self-contained flow with a url or appId');
  if (header.env && Object.hasOwn(header.env, 'AREX'))
    throw new FlowError(
      'INVALID_BINDING',
      'Embedded env.AREX is unsupported. Regenerate with a separate .injection.ts file.',
    );
  const names = commands.map((cmd: unknown) => {
    const keys = typeof cmd === 'string' ? [cmd] : cmd && typeof cmd === 'object' ? Object.keys(cmd) : [];
    const name = keys[0];
    if (keys.length !== 1 || !name || ['runFlow', 'runScript', 'evalScript', 'repeat'].includes(name) || optional(cmd))
      throw new FlowError('INVALID_BINDING', 'Use required top-level commands only');
    return name;
  });
  let offset = 0;
  for (const { id, kind, binding } of items) {
    if (!('commands' in binding)) throw new FlowError('INVALID_BINDING', id + ': expected a command count');
    if (kind === 'check' && !names.slice(offset, offset + binding.commands).some((name) => assertions.has(name)))
      throw new FlowError('INVALID_BINDING', id + ': expected a native assertion');
    offset += binding.commands;
  }
  if (offset !== commands.length) throw new FlowError('INVALID_BINDING', 'Cover every Maestro command exactly once');
  const sequence = docs[1]!.contents;
  const lines = isSeq(sequence)
    ? sequence.items.map((item) => (isNode(item) && item.range ? lineCounter.linePos(item.range[0]).line : 1))
    : [];
  return { header: header as Header, commands: commands as unknown[], names, lines };
}

const records = z.array(
  z.object({
    command: z
      .record(z.string(), z.looseObject({ optional: z.boolean().optional() }))
      .refine((obj) => Object.keys(obj).length === 1),
    metadata: z.object({
      depth: z.literal(0),
      status: z.string(),
      sequenceNumber: z.number().int().nonnegative(),
      error: z.object({ message: z.string().optional() }).nullish(),
    }),
  }),
);

async function results(dir: string, items: ItemResult[], names: string[], watch?: Watch) {
  const files = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  const paths = files.filter((f) => path.basename(f) === 'commands.json');
  if (paths.length !== 1) throw new Error('Missing or ambiguous Maestro command evidence');
  const rows = records.parse(JSON.parse(await readFile(path.join(dir, paths[0]!), 'utf8')));
  if (rows.some((r, i) => r.metadata.sequenceNumber !== i)) throw new Error('Unexpected Maestro command sequence');
  let offset = 0;
  while (rows.length && configuration.has(Object.keys(rows[0]!.command)[0]!)) {
    const config = rows.shift()!;
    if (config.metadata.status !== 'COMPLETED' || config.metadata.error || optional(config.command))
      throw new Error('Incomplete Maestro configuration');
  }
  for (const item of items) {
    const count = 'commands' in item.binding ? item.binding.commands : 0;
    const group = rows.slice(offset, offset + count);
    const fail = group.findIndex(
      (row, i) =>
        row.metadata.status !== 'COMPLETED' ||
        row.metadata.error ||
        optional(row.command) ||
        configuration.has(Object.keys(row.command)[0]!) ||
        (assertions.has(names[offset + i]!) && !row.command.assertConditionCommand),
    );
    item.evidence = group.map((r) => Object.keys(r.command)[0] + ' ' + r.metadata.status).join(', ');
    if (fail !== -1 || group.length !== count) {
      const i = fail === -1 ? group.length : fail;
      const reason = (group[i]?.metadata.error?.message || 'Incomplete Maestro command or assertion')
        .replaceAll(path.dirname(dir), '<run>')
        .split('\n')[0]!
        .slice(0, 500);
      item.status = 'failed';
      item.error = `Command ${offset + i + 1} (${names[offset + i]}): ${reason}`;
      watch?.add({ text: item.text, status: 'failed', detail: item.error }, item.id);
      throw new Error(item.error);
    }
    item.status = 'passed';
    const checks = group.filter((row) => row.command.assertConditionCommand).length;
    const detail =
      `${count} command${count === 1 ? '' : 's'} passed` +
      (checks ? ` · ${checks} assertion${checks === 1 ? '' : 's'}` : '');
    watch?.add({ text: item.text, status: 'passed', detail }, item.id);
    offset += count;
  }
  if (rows.length !== offset) throw new Error('Unexpected Maestro command evidence');
}

export async function runMaestro(
  root: string,
  plan: AgentPlan,
  runDir: string,
  items: ItemResult[],
  timeout: number,
  options: MaestroOptions & { planFile?: string },
  watch?: Watch,
) {
  const { device, withMaestro } = options;
  if (device !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(device))
    throw new FlowError('CONFIG_ERROR', 'Supply a single Maestro device ID.');
  const { source, injection, assertFresh } = await implementationSnapshot(root, plan, options.planFile);
  const { header, commands, names } = validateMaestro(source, items);
  if (plan.injection && !withMaestro)
    throw new FlowError('CONFIG_ERROR', 'A paired injection plan requires a withMaestro host.');
  const signal =
    watch && options.signal
      ? AbortSignal.any([watch.signal, options.signal])
      : (watch?.signal ?? options.signal ?? new AbortController().signal);
  const run = async () => {
    signal.throwIfAborted();
    await assertFresh();
    const selected = path.join(runDir, 'flow.yaml');
    await writeFile(selected, source, { flag: 'wx', mode: 0o600 });
    const destination = path.join(runDir, 'maestro');
    const args = [
      ...(device ? ['--device', device] : []),
      'test',
      ...(header.url ? ['--headless'] : []),
      '--test-output-dir',
      destination,
      selected,
    ];
    watch?.action('Running Maestro on the selected target…');
    const error = await promisify(execFile)('maestro', args, { timeout, signal }).then(
      () => null,
      (e: Error) => e,
    );
    signal.throwIfAborted();
    await results(destination, items, names, watch).catch((e) => {
      if (error && e.message === 'Missing or ambiguous Maestro command evidence') throw error;
      throw e;
    });
    if (error) throw error;
  };
  if (!withMaestro) {
    await run();
    return assertFresh();
  }
  let invocation: Promise<void> | undefined;
  let closed = false;
  let repeated = false;
  let finished = false;
  try {
    await withMaestro(
      {
        root,
        plan: structuredClone(plan),
        source,
        injection,
        runDir,
        device,
        header,
        commands,
        signal,
        frame: (data) => {
          if (!closed && !signal.aborted) watch?.frame(data);
        },
        log: (text) => watch?.log(text),
      },
      () => {
        if (closed || invocation) {
          repeated = true;
          throw new Error('Run Maestro exactly once.');
        }
        invocation = run().finally(() => {
          finished = true;
        });
        return invocation;
      },
    );
    if (invocation && !finished) throw new Error('Await the Maestro run before verifying the result.');
  } finally {
    closed = true;
    // A wrapper cannot turn a caught runner rejection into a passing result.
    await invocation;
  }
  if (!invocation || repeated) throw new Error('Run Maestro exactly once.');
  await assertFresh();
}
