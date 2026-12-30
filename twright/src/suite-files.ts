import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type AgentPlan, digest, driverSchema, redactor, relative, validatePlan } from './agent-plan.js';
import { FlowError, type Workspace } from './model.js';
import { loadWorkspace, parseSource, validateDocument } from './workspace.js';

const suffix = '.flow.md';

function caseStem(ws: Workspace, flow: string) {
  const root = path.resolve(ws.root, ws.config.flowsDir);
  const absolute = path.resolve(ws.root, flow);
  const name = relative(root, absolute);
  if (
    relative(ws.root, absolute) !== flow ||
    !name.endsWith(suffix) ||
    ['', '.', '..'].includes(path.basename(name, suffix))
  )
    throw new FlowError('INVALID_PATH', 'Use a workspace-relative .flow.md path inside the flows directory.');
  return name.slice(0, -suffix.length);
}

export function listCases(ws: Workspace) {
  return ws.flows
    .map((doc) => ({
      flow: relative(ws.root, doc.path),
      name: doc.frontmatter.name!,
      revision: digest(doc.source),
    }))
    .sort((a, b) => (a.flow < b.flow ? -1 : a.flow > b.flow ? 1 : 0));
}

export function selectCases(ws: Workspace, scope?: string) {
  const cases = listCases(ws);
  const id = scope === undefined ? undefined : relative(ws.root, scope);
  const selected = id === undefined ? cases : cases.filter(({ flow }) => flow === id || flow.startsWith(id + '/'));
  if (!selected.length) throw new FlowError('FLOW_NOT_FOUND', 'No test cases in ' + (scope ?? ws.config.flowsDir));
  return selected;
}

export function suitePlan(ws: Workspace, flow: string, driver: AgentPlan['driver']) {
  return ws.projectDir + '/plans/' + caseStem(ws, flow) + '/' + driverSchema.parse(driver) + '.plan.json';
}

// Create one directory at a time. Recursive mkdir would follow a symlink before
// checking the destination, even if writing the file itself were later refused.
export async function ensureParent(root: string, name: string, create = true) {
  let dir = root;
  const file = relative(root, name);
  for (const segment of file.split('/').slice(0, -1)) {
    dir = path.join(dir, segment);
    if (create) {
      try {
        await mkdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    if (!(await lstat(dir)).isDirectory())
      throw new FlowError('INVALID_PATH', 'Expected a directory inside the workspace.');
  }
  return path.join(root, file);
}

function checkSource(ws: Workspace, flow: string, content: string) {
  caseStem(ws, flow);
  const doc = parseSource(path.resolve(ws.root, flow), content);
  validateDocument(doc);
  const redact = redactor({ ...ws, flows: [...ws.flows, doc] });
  const previous = ws.flows.find(({ path }) => path === doc.path)?.source ?? '';
  if (redact(content) !== content || redact(previous) !== previous)
    throw new FlowError('INVALID_BINDING', 'Remove declared secret values from the Markdown before editing.');
}

export async function createCase(ws: Workspace, flow: string, content: string) {
  checkSource(ws, flow, content);
  if (
    caseStem(ws, flow)
      .split('/')
      .some(
        (part) =>
          !part ||
          part.startsWith('.') ||
          part.endsWith('.') ||
          part.trim() !== part ||
          /[<>:"\\|?*]/.test(part) ||
          /\p{Cc}/u.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part),
      )
  )
    throw new FlowError('INVALID_PATH', 'Use portable case and directory names.');
  const file = await ensureParent(ws.root, flow);
  await writeFile(file, content, { flag: 'wx', mode: 0o600 });
}

async function readRevision(file: string, revision: string) {
  if (!(await lstat(file)).isFile()) throw new FlowError('INVALID_PATH', 'Expected a regular file.');
  const source = await readFile(file, 'utf8');
  if (digest(source) !== revision)
    throw new FlowError('STALE_PLAN', 'Markdown changed. Reload the case before editing.');
  return source;
}

// Exclusive staging prevents concurrent saves from checking the same revision.
async function replace(file: string, content: string, revision?: string) {
  const staging = file + '.saving';
  const handle = await open(staging, 'wx', 0o600);
  try {
    await handle.writeFile(content);
    if (revision !== undefined) await readRevision(file, revision);
    await rename(staging, file);
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  } finally {
    await handle.close();
  }
}

export async function saveCase(ws: Workspace, flow: string, content: string, revision: string) {
  checkSource(ws, flow, content);
  await replace(await ensureParent(ws.root, flow, false), content, revision);
}

export async function forkCase(ws: Workspace, flow: string, to: string, revision: string) {
  caseStem(ws, flow);
  const source = await readRevision(await ensureParent(ws.root, flow, false), revision);
  await createCase(ws, to, source);
}

export async function publishPlan(
  ws: Workspace,
  flow: string,
  driver: AgentPlan['driver'],
  file: string,
  verifiedHash?: string,
) {
  const target = suitePlan(ws, flow, driver);
  const fresh = await loadWorkspace(ws.root);
  if (JSON.stringify(ws.config) !== JSON.stringify(fresh.config))
    throw new FlowError('STALE_PLAN', 'Runtime configuration changed during generation.');
  const plan = await validatePlan(fresh, file);
  if (plan.driver !== driver || plan.flow !== flow)
    throw new FlowError('INVALID_PLAN', 'The returned plan belongs to a different case or driver.');
  if (verifiedHash !== undefined && digest(JSON.stringify(plan)) !== verifiedHash)
    throw new FlowError('STALE_PLAN', 'The candidate changed after verification.');
  const destination = await ensureParent(ws.root, target);
  await replace(destination, JSON.stringify(plan, null, 2) + '\n');
  return target;
}
