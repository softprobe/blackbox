import { createHash } from 'node:crypto';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { init, parse } from 'es-module-lexer';
import { z } from 'zod';
import { validateMaestro } from './agent-maestro.js';
import { newE2EPlan } from './e2e-lock.js';
import { FlowError, type Workspace } from './model.js';
import { pinOutcomes, requireOutcomeReview, reviewFile, reviewOutcomes } from './outcome-review.js';
import { assertionSchema, parseAssertion, proofItem } from './outcomes.js';
import { contextsFor } from './workspace.js';

export const driverSchema = z.enum(['playwright', 'e2e', 'maestro']);
export const handlerSchema = z.strictObject({ use: z.string().min(1), args: z.json().optional() });
export const commandSchema = z.strictObject({ commands: z.number().int().positive() });
const bindingSchema = z.union([handlerSchema, commandSchema]);
const itemSchema = z.strictObject({
  id: z.string(),
  section: z.enum(['setup', 'steps', 'expected outcome', 'teardown']),
  index: z.number().int().positive(),
  line: z.number().int().positive(),
  text: z.string().min(1),
  kind: z.enum(['check', 'action']),
  assertion: assertionSchema.optional(),
  proof: proofItem.optional(),
  binding: bindingSchema,
});
const planSchema = z.strictObject({
  version: z.literal(1),
  reviewRevision: z.string().optional(),
  outcomes: z.array(z.string()).optional(),
  verifierHash: z.string().optional(),
  driver: driverSchema,
  flow: z.string(),
  module: z.string(),
  injection: z.string().min(1).optional(),
  bindingHash: z.string(),
  dependencies: z.array(z.strictObject({ source: z.string(), hash: z.string() })),
  items: z.array(itemSchema).min(1),
});
export type AgentPlan = z.infer<typeof planSchema>;
export type SourceFile = { path: string; content: string; commandLines?: number[] };

export function relative(root: string, file: string) {
  const name = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
  if (!name || name === '..' || name.startsWith('../') || path.isAbsolute(name))
    throw new FlowError('INVALID_PATH', 'Expected a file inside the workspace');
  return name;
}

export async function localFile(root: string, file: string) {
  const absolute = path.join(root, relative(root, file));
  relative(await realpath(root), await realpath(absolute));
  return absolute;
}

export async function readJson(root: string, file: string) {
  if (!file.endsWith('.json')) throw new FlowError('INVALID_PATH', 'Expected a JSON file');
  const source = await readFile(await localFile(root, file), 'utf8');
  try {
    return JSON.parse(source);
  } catch {
    throw new FlowError('INVALID_PLAN', `Invalid JSON in ${file}`);
  }
}

export function redactor(ws: Workspace) {
  const keys = new Set([...ws.flows, ...ws.contexts, ...ws.skills].flatMap((doc) => doc.frontmatter.secrets));
  const secrets = [...keys]
    .map((key) => [key, process.env[key] ?? ''] as const)
    .filter(([, value]) => value)
    .sort((a, b) => b[1].length - a[1].length);
  return (text: string) => secrets.reduce((s, [key, value]) => s.replaceAll(value, `[REDACTED:${key}]`), text);
}

export function agentSpec(ws: Workspace, file: string) {
  const flow = relative(ws.root, file);
  const doc = ws.flows.find((f) => f.path === path.resolve(ws.root, file));
  if (!doc) throw new FlowError('FLOW_NOT_FOUND', flow);
  const contexts = contextsFor(ws, doc);
  const describe = (d: typeof doc) => ({ path: relative(ws.root, d.path), source: d.source });
  const items: Omit<AgentPlan['items'][number], 'binding'>[] = (
    ['setup', 'steps', 'expected outcome', 'teardown'] as const
  ).flatMap((section) =>
    (doc.sections[section] ?? []).map(
      ({ line, text }, i) =>
        ({
          id: `${flow}:${line}`,
          section,
          index: i + 1,
          line,
          text,
          ...(section === 'expected outcome' && parseAssertion(text) ? { assertion: parseAssertion(text) } : {}),
          kind: section === 'expected outcome' ? 'check' : 'action',
        }) as const,
    ),
  );
  return {
    flow,
    source: doc.source,
    frontmatter: doc.frontmatter,
    contexts: contexts.map(describe),
    skills: ws.skills.map(describe),
    items,
    dependencies: newE2EPlan({ ...ws, contexts }, doc).dependencies,
  };
}

// Resolve proof before generating bindings. A separate review can expand one
// Markdown sentence to many verification items, or cover several in one.
export async function reviewedSpec(ws: Workspace, file: string) {
  const spec = agentSpec(ws, file);
  const review = await reviewOutcomes(ws, spec.flow);
  const proof = review.proof;
  if (!proof) return { ...spec, reviewRevision: undefined, outcomes: undefined, verifierHash: undefined };
  if (review.required) throw new FlowError('OUTCOME_REVIEW_REQUIRED', review.reason!);
  const original = spec.items.filter((i) => i.kind === 'check');
  const checks = proof.checks.map(({ assertion, ...check }, i) => ({
    ...original[(check.outcomes[0] ?? 1) - 1]!,
    id: spec.flow + '#' + check.id,
    index: i + 1,
    text: check.description,
    assertion,
    proof: check,
  }));
  spec.items.splice(spec.items.indexOf(original[0]!), original.length, ...checks);
  const source = reviewFile(ws, spec.flow);
  const record = await readFile(await localFile(ws.root, source));
  if (JSON.parse(record.toString()).revision !== review.revision)
    throw new FlowError('STALE_PLAN', 'Review changed during planning.');
  spec.dependencies.push({ source, hash: digest(record) });
  return { ...spec, reviewRevision: review.revision, outcomes: review.outcomes, verifierHash: proof.verifierHash };
}

export function digest(content: string | Buffer) {
  return createHash('sha256').update(content).digest('hex');
}

// Inspect exports and pin relative imports without executing reviewed code.
async function inspectModule(root: string, plan: AgentPlan, review = false, files?: SourceFile[]) {
  if (plan.driver !== 'maestro' && !/\.m?[jt]s$/.test(plan.module))
    throw new FlowError('INVALID_BINDING', 'Use a JavaScript or TypeScript ES module');
  if (plan.injection && (!plan.injection.endsWith('.injection.ts') || plan.module === plan.injection))
    throw new FlowError('INVALID_BINDING', 'Use a separate .injection.ts file.');
  const visited = new Set<string>();
  await init;
  function syntax(name: string, source: string) {
    try {
      const parsed = parse(/\.m?ts$/.test(name) ? stripTypeScriptTypes(source) : source, name);
      if (name === plan.injection && !review && !parsed[1].length) throw new Error();
      return parsed;
    } catch (error) {
      if (name !== plan.injection) throw error;
      if (review) return [[], []] as const;
      throw new FlowError(
        'INVALID_BINDING',
        'Supply a TypeScript injection module with exports matching the project API.',
      );
    }
  }
  async function inspect(name: string) {
    if (visited.has(name)) return;
    visited.add(name);
    const source = await readFile(await localFile(root, name), 'utf8');
    plan.dependencies.push({ source: name, hash: digest(source) });
    if (name === plan.module && plan.driver === 'maestro') {
      if (!review) {
        const { lines } = validateMaestro(source, plan.items);
        files?.push({ path: name, content: source, commandLines: lines });
      }
      return;
    }
    if (name.endsWith('.json')) return;
    if (/\.m?[jt]s$/.test(name)) files?.push({ path: name, content: source });
    const [imports, exports] = syntax(name, source);
    if (!review && name === plan.module) {
      const names = new Set(exports.map((e) => e.n));
      if (plan.injection && names.has('start'))
        throw new FlowError('INVALID_BINDING', 'A paired web driver uses the host lifecycle. Remove its start export.');
      for (const { id, binding } of plan.items) {
        if (!('use' in binding) || binding.use === 'start' || !names.has(binding.use))
          throw new FlowError('INVALID_BINDING', `${id}: expected a named handler exported by ${name}`);
      }
    }
    for (const { n, d } of imports) {
      if (d === -2) continue; // import.meta
      if (!n || path.isAbsolute(n) || /^(file|data):/.test(n))
        throw new FlowError('INVALID_BINDING', `${name}: use a literal relative import or a package name`);
      if (n.startsWith('.')) {
        const next = relative(root, path.join(path.dirname(name), n));
        if (next === plan.injection)
          throw new FlowError('INVALID_BINDING', 'Only the host can load the paired injection module.');
        await inspect(next);
      }
    }
  }
  await inspect(plan.module);
  if (plan.injection) {
    try {
      await inspect(plan.injection);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!review) throw new FlowError('STALE_PLAN', 'Missing injection file: ' + plan.injection);
    }
  }
  if (plan.driver !== 'maestro' || plan.injection) {
    for (const name of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock']) {
      try {
        const source = await readFile(await localFile(root, name), 'utf8');
        if (!visited.has(name)) plan.dependencies.push({ source: name, hash: digest(source) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
}

function bindingHash(driver: AgentPlan['driver'], module: string, bindings: unknown, injection?: string) {
  return digest(JSON.stringify({ driver, module, bindings, injection }));
}

async function compile(
  ws: Workspace,
  driver: AgentPlan['driver'],
  file: string,
  module: string,
  bindings: unknown,
  injection?: string,
  files?: SourceFile[],
) {
  const spec = await reviewedSpec(ws, file);
  if (driver === 'maestro' && spec.items.some((item) => item.assertion))
    throw new FlowError('INVALID_BINDING', 'Use Playwright or e2e for independent web outcome checks.');
  const slots = z.array(bindingSchema).parse(bindings);
  if (spec.items.length !== slots.length)
    throw new FlowError(
      'INVALID_BINDING',
      `${spec.flow}: need ${spec.items.length} bindings, received ${slots.length}`,
    );
  const policy = injection === undefined ? undefined : relative(ws.root, injection);
  const plan = planSchema.parse({
    version: 1,
    ...(spec.reviewRevision
      ? {
          reviewRevision: spec.reviewRevision,
          outcomes: spec.outcomes,
          ...(spec.verifierHash ? { verifierHash: spec.verifierHash } : {}),
        }
      : {}),
    driver,
    flow: spec.flow,
    module: relative(ws.root, module),
    ...(policy ? { injection: policy } : {}),
    bindingHash: bindingHash(driver, relative(ws.root, module), slots, policy),
    dependencies: spec.dependencies,
    items: spec.items.map((item, i) => ({ ...item, binding: slots[i] })),
  });
  await inspectModule(ws.root, plan, false, files);
  return plan;
}

export async function createPlan(
  ws: Workspace,
  input: {
    driver: AgentPlan['driver'];
    flow: string;
    module: string;
    injection?: string;
    bindings: string | z.infer<typeof bindingSchema>[];
    out: string;
  },
) {
  const bindings = typeof input.bindings === 'string' ? await readJson(ws.root, input.bindings) : input.bindings;
  const plan = await compile(ws, input.driver, input.flow, input.module, bindings, input.injection);
  const out = relative(ws.root, input.out);
  if (!out.endsWith('.plan.json')) throw new FlowError('INVALID_PATH', 'Use a new .plan.json file');
  const dest = path.join(ws.root, out);
  relative(await realpath(ws.root), path.join(await realpath(path.dirname(dest)), path.basename(out)));
  const redact = redactor(ws);
  const json = JSON.stringify(
    plan,
    (_, value) => {
      if (typeof value === 'string' && value !== redact(value))
        throw new FlowError('INVALID_BINDING', 'Remove declared secret values from the Markdown or bindings');
      return value;
    },
    2,
  );
  await pinOutcomes(ws, plan.flow);
  await writeFile(dest, json + '\n', { flag: 'wx' });
  return { out, plan };
}

async function readPlan(ws: Workspace, file: string) {
  return planSchema.parse(await readJson(ws.root, file));
}

export async function validatePlan(ws: Workspace, file: string, files?: SourceFile[]) {
  const plan = await readPlan(ws, file);
  const current = await compile(
    ws,
    plan.driver,
    plan.flow,
    plan.module,
    plan.items.map((i) => i.binding),
    plan.injection,
    files,
  );
  if (!isDeepStrictEqual(plan, current))
    throw new FlowError(
      'STALE_PLAN',
      `${file}: source, bindings or dependencies changed. Review with agent diff and regenerate.`,
      3,
    );
  await requireOutcomeReview(ws, plan.flow);
  return plan;
}

export async function diffPlan(ws: Workspace, file: string, previous?: string) {
  const selected = await readPlan(ws, file);
  const before = previous ? await readPlan(ws, previous) : selected;
  const after = previous ? selected : await current();
  async function current() {
    const spec = await reviewedSpec(ws, selected.flow);
    const latest = {
      ...selected,
      reviewRevision: spec.reviewRevision,
      verifierHash: spec.verifierHash,
      outcomes: spec.outcomes,
      dependencies: spec.dependencies,
    };
    await inspectModule(ws.root, latest, true);
    latest.bindingHash = bindingHash(
      selected.driver,
      selected.module,
      selected.items.map((item) => item.binding),
      selected.injection,
    );
    return { ...latest, items: spec.items.map((item, i) => ({ ...item, binding: selected.items[i]?.binding })) };
  }
  const changes: Array<{ key: string; before: unknown; after: unknown }> = [];
  const compare = (key: string, a: unknown, b: unknown) => {
    if (!isDeepStrictEqual(a, b)) changes.push({ key, before: a ?? null, after: b ?? null });
  };
  for (const key of [
    'flow',
    'driver',
    'module',
    'injection',
    'bindingHash',
    'reviewRevision',
    'outcomes',
    'verifierHash',
  ] as const)
    compare(key, before[key], after[key]);
  for (const name of new Set([...before.dependencies, ...after.dependencies].map((d) => d.source)))
    compare(
      name,
      before.dependencies.find((d) => d.source === name)?.hash,
      after.dependencies.find((d) => d.source === name)?.hash,
    );
  for (let i = 0; i < Math.max(before.items.length, after.items.length); i++)
    compare(`item ${i + 1}`, before.items[i], after.items[i]);
  return { flow: selected.flow, changes };
}

// Pin local imports, context and binary assets as well as the executable pair.
// File identities detect edits even when a handler restores the original bytes.
export async function implementationSnapshot(root: string, plan: AgentPlan, planFile?: string) {
  const hashes = new Map(plan.dependencies.map(({ source, hash }) => [source, hash]));
  const paths = new Set([plan.module, ...hashes.keys()]);
  if (plan.injection) paths.add(plan.injection);
  if (planFile) paths.add(planFile);
  async function snapshot() {
    return Promise.all(
      Array.from(paths, async (name) => {
        const file = await localFile(root, name);
        const info = await stat(file, { bigint: true });
        const bytes = await readFile(file);
        if (
          name === planFile
            ? !isDeepStrictEqual(JSON.parse(bytes.toString()), plan)
            : hashes.get(name) !== digest(bytes)
        )
          throw new FlowError('STALE_PLAN', name + ': plan or dependencies changed after validation.');
        const text = name === plan.module || name === plan.injection ? bytes.toString() : undefined;
        return { name, text, ino: info.ino, ctime: info.ctimeNs };
      }),
    );
  }
  const initial = await snapshot();
  return {
    source: initial[0]!.text!,
    injection: plan.injection ? initial.find((file) => file.name === plan.injection)!.text : undefined,
    async assertFresh() {
      if (!isDeepStrictEqual(initial, await snapshot()))
        throw new FlowError('STALE_PLAN', 'Plan or source changed during execution.');
    },
  };
}
