import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { connect } from './github-app.js';
import { validateProbe } from './github-qa.js';
import type { InvestigationObservation } from './investigation.js';
import { digest } from './qa-hosting.js';
import { regressionFiles } from './qa-regression.js';
import type { Proposal } from './review-evidence.js';
import { parseSource } from './workspace.js';

export type Query = Awaited<ReturnType<typeof connect>>['query'];
const identity = z.string().regex(/^[A-Za-z0-9][\w-]{0,79}$/);
const version = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().trim().min(1).max(350);
const check = z.strictObject({
  field: z.enum(['text', 'url', 'focus', 'status', 'body']),
  response: z.number().int().min(0).max(7).optional(),
  context: text.optional(),
  path: z
    .array(z.union([z.string().min(1), z.number().int().nonnegative()]))
    .max(12)
    .optional(),
  op: z.enum(['equals', 'contains', 'excludes']),
  value: z.union([text, z.number(), z.boolean(), z.null()]),
});
const planSchema = z.strictObject({
  title: text,
  rule: text,
  method: z.enum(['http', 'browser']),
  input: z.record(z.string(), z.unknown()),
  check,
  native: z.enum(['node', 'python']).optional(),
  ci: z
    .strictObject({ workflowBlob: text, job: text, step: text, command: text, environment: text, inputs: text })
    .optional(),
});
export type Plan = z.infer<typeof planSchema>;
type Files = Record<string, string>;
export type FrozenCase = {
  id: string;
  version: string;
  title: string;
  framework: 'native' | 'twright';
  change: 'existing' | 'updated' | 'new';
  files: Files;
  replaces?: string;
  selected: boolean;
  reason: string;
  blocked?: string;
};
export const prefix = (id: string) => 'twright/regressions/' + identity.parse(id) + '/';
export const nativeFile = (runtime: string) => (runtime === 'python' ? 'test_case.py' : 'case.test.mjs');

export function frozenVersion(files: Files) {
  return digest(
    JSON.stringify([
      'twright:regression-v1',
      Object.keys(files)
        .sort()
        .map((k) => [k, files[k]]),
    ]),
  );
}

export function definition(id: string, files: Files) {
  const p = prefix(id);
  const file = (name: string) => {
    const data = files[p + name];
    if (!data?.trim()) throw Error('Missing frozen source.');
    return data;
  };
  if (files[p + 'check.json']) {
    const plan = planSchema.parse(JSON.parse(file('check.json')));
    if (plan.native && Buffer.byteLength(file(nativeFile(plan.native))) > 32768)
      throw Error('Native test exceeds worker budget.');
    return { plan, title: plan.title };
  }
  const probe = validateProbe({
    ...z
      .strictObject({ handlers: z.unknown(), visible: z.unknown(), deliveries: z.unknown() })
      .parse(JSON.parse(file('case.json'))),
    markdown: file('scenario.flow.md').trim(),
    driver: file('driver.mjs').trim(),
    injection: file('case.injection.ts').trim(),
  });
  return { probe, title: probe.title };
}

function entry(id: string, files: Files): FrozenCase {
  const { title, plan } = definition(id, files);
  return {
    id,
    title,
    version: frozenVersion(files),
    framework: plan?.native ? 'native' : 'twright',
    files,
    change: 'existing',
    selected: false,
    reason: 'Outside targeted scope.',
  };
}

const sha = z.string().regex(/^[a-f0-9]{40}$/);

export async function inventory(query: Query, base: string) {
  const tree = z
    .object({
      truncated: z.literal(false),
      tree: z.array(z.object({ path: z.string(), type: z.string(), mode: z.string(), sha })),
    })
    .parse(await query('/git/trees/' + sha.parse(base) + '?recursive=1')).tree;
  const groups = new Map<string, typeof tree>();
  const paths = new Set<string>();
  for (const f of tree) {
    if (paths.has(f.path)) throw Error('Duplicate source path');
    paths.add(f.path);
    if (f.type === 'tree') continue;
    const id = /^twright\/regressions\/([^/]+)\//.exec(f.path)?.[1];
    const flow = /^twright\/flows\/(.+)\.flow\.md$/.exec(f.path)?.[1];
    if (!id && !flow) continue;
    const key = id ? identity.parse(id) : 'flow:' + flow;
    const group = groups.get(key) ?? [];
    group.push(f);
    groups.set(key, group);
  }
  const read = async (f: (typeof tree)[number]) => {
    if (f.type !== 'blob' || !['100644', '100755'].includes(f.mode)) throw Error('Unsupported file');
    const blob = z
      .object({ sha: z.literal(f.sha), encoding: z.literal('base64'), content: z.string().max(200000) })
      .parse(await query('/git/blobs/' + f.sha));
    const bytes = Buffer.from(blob.content, 'base64');
    if (
      createHash('sha1')
        .update('blob ' + bytes.length + '\0')
        .update(bytes)
        .digest('hex') !== f.sha
    )
      throw Error('Changed case content.');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  };
  const result: FrozenCase[] = [];
  for (const [id, group] of groups) {
    const files: Files = {};
    try {
      for (const file of group) files[file.path] = await read(file);
      if (id.startsWith('flow:')) {
        const stem = id.slice(5);
        const flow = 'twright/flows/' + stem + '.flow.md';
        const planFile = 'twright/plans/' + stem + '/playwright.plan.json';
        const review = 'twright/reviews/' + stem + '.json';
        const plan = tree.find((t) => t.path === planFile);
        if (!plan) throw Error('No reviewed plan at this revision.');
        files[planFile] = await read(plan);
        const deps = z.array(z.object({ source: z.string() })).parse(JSON.parse(files[planFile]).dependencies);
        const config = ['twright/config.yaml', 'twright.config.yaml'].filter((file) => paths.has(file));
        if (config.length !== 1 || !paths.has(review)) throw Error('Missing review or configuration.');
        const inputs = new Set([...config, review, ...deps.map((d) => d.source)]);
        for (const name of inputs) {
          if (Object.hasOwn(files, name)) continue;
          const file = tree.find((t) => t.path === name);
          if (!file) throw Error('Missing dependency');
          files[name] = await read(file);
        }
        const title = parseSource(flow, files[flow]!).frontmatter.name ?? stem;
        result.push({
          id,
          title,
          framework: 'twright',
          version: frozenVersion(files),
          files,
          change: 'existing',
          selected: false,
          reason: 'Outside targeted scope.',
        });
        continue;
      }
      result.push(entry(id, files));
    } catch (error) {
      const blocked =
        id.startsWith('flow:') &&
        error instanceof Error &&
        ['Missing review or configuration.', 'No reviewed plan at this revision.'].includes(error.message)
          ? error.message
          : 'Missing or invalid regression files.';
      result.push({
        id,
        title: id,
        framework: 'twright',
        version: frozenVersion(files),
        files,
        change: 'existing',
        selected: false,
        reason: blocked,
        blocked,
      });
    }
  }
  return result;
}

export function proposed(proposal: Proposal, record: InvestigationObservation) {
  const save = proposal.save!;
  const content: Files = {};
  if (save.arex) {
    if (save.framework !== 'twright' || save.native) throw Error('Conflicting test drivers');
    Object.assign(content, regressionFiles(validateProbe(save.arex)));
  } else {
    const { evidence: _, ...assertion } = proposal.check;
    if ((save.framework === 'native') !== !!save.native) throw Error('Missing native test file');
    const plan = planSchema.parse({
      title: proposal.title,
      rule: proposal.rule,
      method: record.method,
      input: record.input,
      check: assertion,
      native: save.native?.runtime,
    });
    content['check.json'] = JSON.stringify(plan, null, 2) + '\n';
    if (save.native) content[nativeFile(save.native.runtime)] = save.native.source;
  }
  const id = identity.parse(save.id ?? digest(JSON.stringify(content)).slice(0, 16));
  const files = Object.fromEntries(Object.entries(content).map(([name, value]) => [prefix(id) + name, value]));
  return {
    ...entry(id, files),
    reason: save.reason,
    selected: true,
    change: save.replacesVersion ? ('updated' as const) : ('new' as const),
    replaces: save.replacesVersion,
  };
}

function retains(previous: FrozenCase, next: FrozenCase) {
  if (previous.blocked || next.replaces !== previous.version || previous.framework !== next.framework) return false;
  const a = definition(previous.id, previous.files),
    b = definition(next.id, next.files);
  if (a.probe && b.probe) {
    return (
      a.probe.visible === b.probe.visible &&
      isDeepStrictEqual(a.probe.deliveries, b.probe.deliveries) &&
      a.probe.markdown.split('## Expected Outcome')[1] === b.probe.markdown.split('## Expected Outcome')[1] &&
      a.probe.steps.every((s, i) => s === b.probe!.steps[i])
    );
  }
  if (!a.plan || !b.plan || a.plan.native || b.plan.native) return false;
  return (
    a.plan.rule === b.plan.rule &&
    a.plan.method === b.plan.method &&
    isDeepStrictEqual(a.plan.check, b.plan.check) &&
    isDeepStrictEqual(a.plan.input, b.plan.input)
  );
}

export function selectCases(existing: FrozenCase[], changes: FrozenCase[], selected: string[], full: boolean) {
  const byId = new Map<string, FrozenCase>();
  for (const item of existing) {
    if (byId.has(item.id)) throw Error('Duplicate case ID');
    byId.set(item.id, {
      ...item,
      selected: full || selected.includes(item.id),
      reason: full
        ? 'Full regression.'
        : selected.includes(item.id)
          ? 'Selected for this change.'
          : 'Outside targeted scope.',
    });
  }
  for (const item of changes) {
    const prior = byId.get(item.id);
    if (prior ? prior.change !== 'existing' || !retains(prior, item) : item.change !== 'new' || item.replaces)
      throw Error('A case replacement needs review.');
    if (!version.safeParse(item.version).success || frozenVersion(item.files) !== item.version)
      throw Error('Changed version');
    byId.set(item.id, { ...item, selected: true });
  }
  if (selected.some((id) => !byId.has(id))) throw Error('Unknown case ID');
  return [...byId.values()];
}
