import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { parse as parseYaml } from 'yaml';
import {
  configSchema,
  type Document,
  FlowError,
  frontmatterSchema,
  type Item,
  projectDirs,
  type Workspace,
} from './model.js';
import { validateOutcomes } from './outcomes.js';

async function files(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return (
      await Promise.all(
        entries.map((e) =>
          e.isDirectory() ? files(path.join(dir, e.name)) : Promise.resolve(e.isFile() ? [path.join(dir, e.name)] : []),
        ),
      )
    ).flat();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

export async function parseDocument(file: string): Promise<Document> {
  return parseSource(file, await readFile(file, 'utf8'));
}

export function parseSource(file: string, source: string): Document {
  let parsed: ReturnType<typeof matter>;
  try {
    parsed = matter(source, {
      engines: {
        javascript: () => {
          throw new Error('Executable front matter is not supported');
        },
      },
    });
  } catch (e) {
    throw new FlowError('MARKDOWN_LINT_ERROR', `${file}:1: ${String(e)}`);
  }
  const fm = frontmatterSchema.safeParse(parsed.data);
  if (!fm.success) throw new FlowError('MARKDOWN_LINT_ERROR', `${file}:1: ${fm.error.message}`);
  const tree = unified().use(remarkParse).parse(parsed.content);
  const offset = source.slice(0, source.length - parsed.content.length).split('\n').length - 1;
  const sections: Record<string, Item[]> = {};
  let section = '';
  for (const node of tree.children) {
    if (node.type === 'heading' && node.depth === 2) {
      section = parsed.content
        .slice(node.position!.start.offset!, node.position!.end.offset!)
        .replace(/^##\s*/, '')
        .trim()
        .toLowerCase();
      if (sections[section])
        throw new FlowError('MARKDOWN_LINT_ERROR', `${file}:${node.position!.start.line + offset}: duplicate section`);
      sections[section] = [];
      continue;
    }
    if (node.type === 'list' && section) {
      for (const item of node.children) {
        const start = item.position!.start.offset!;
        const end = item.position!.end.offset!;
        const text = parsed.content
          .slice(start, end)
          .replace(/^\s*(?:\d+[.)]|[-+*])\s+/, '')
          .trim();
        sections[section]!.push({ text, line: item.position!.start.line + offset });
      }
      if (section === 'steps' && !node.ordered)
        throw new FlowError(
          'MARKDOWN_LINT_ERROR',
          `${file}:${node.position!.start.line + offset}: Steps must be an ordered list`,
        );
      if (['expected outcome', 'postconditions'].includes(section) && node.ordered)
        throw new FlowError(
          'MARKDOWN_LINT_ERROR',
          `${file}:${node.position!.start.line + offset}: outcomes must be an unordered list`,
        );
    }
  }
  return { path: file, source, frontmatter: fm.data, sections };
}

export function validateDocument(d: Document) {
  const required = d.path.endsWith('.flow.md') ? 'expected outcome' : 'postconditions';
  if (!d.frontmatter.name) throw new FlowError('MARKDOWN_LINT_ERROR', `${d.path}:1: name is required`);
  if (!d.sections.steps?.length || !d.sections[required]?.length)
    throw new FlowError('MARKDOWN_LINT_ERROR', `${d.path}:1: nonempty Steps and ${required} sections are required`);
  if (d.path.endsWith('.flow.md')) validateOutcomes(d.sections['expected outcome']!.map((item) => item.text));
  return d.frontmatter.name;
}

// Paths are part of lock fingerprints and approved reviews. Keep existing projects in place.
export async function workspaceConfig(root: string) {
  let found: { projectDir: Workspace['projectDir']; file: string; nested: boolean; source: string } | undefined;
  for (const projectDir of projectDirs) {
    for (const nested of [true, false]) {
      const file = projectDir + (nested ? '/config.yaml' : '.config.yaml');
      try {
        const source = await readFile(path.join(root, file), 'utf8');
        if (found)
          throw new FlowError(
            'CONFIG_ERROR',
            `Both ${found.file} and ${file} exist. Keep one workspace configuration.`,
          );
        found = { projectDir, file, nested, source };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  return found;
}

export async function loadWorkspace(root = process.cwd()): Promise<Workspace> {
  const config = await workspaceConfig(root);
  if (!config)
    throw new FlowError('CONFIG_ERROR', 'Cannot find twright/config.yaml or twright.config.yaml. Run twright init.');
  const { projectDir, nested, source } = config;
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (error) {
    throw new FlowError('CONFIG_ERROR', `Cannot parse configuration: ${String(error)}`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new FlowError('CONFIG_ERROR', parsed.error.message);
  const configured = raw && typeof raw === 'object' ? raw : {};
  if (nested) {
    if (!('flowsDir' in configured)) parsed.data.flowsDir = `./${projectDir}/flows`;
    if (!('lockDir' in configured)) parsed.data.lockDir = `./${projectDir}/locks`;
    if (!('artifactsDir' in configured)) parsed.data.artifactsDir = `./${projectDir}/local/artifacts`;
  } else if (projectDir === 'uwright') {
    if (!('lockDir' in configured)) parsed.data.lockDir = './.uwright/lock';
    if (!('artifactsDir' in configured)) parsed.data.artifactsDir = './.uwright/artifacts';
  }
  const dir = path.resolve(root, parsed.data.flowsDir);
  try {
    const relative = path.relative(await realpath(root), await realpath(dir));
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw new FlowError('INVALID_PATH', 'Flows directory must be inside the workspace.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const all = await files(dir);
  const docs = await Promise.all(
    all
      .filter((f) => f.endsWith('.flow.md') || f.endsWith('.skill.md') || path.basename(f) === 'CONTEXT.md')
      .map(parseDocument),
  );
  const flows = docs.filter((d) => d.path.endsWith('.flow.md')),
    skills = docs.filter((d) => d.path.endsWith('.skill.md')),
    contexts = docs.filter((d) => path.basename(d.path) === 'CONTEXT.md');
  const names = new Set<string>();
  for (const d of [...flows, ...skills]) {
    const name = validateDocument(d);
    if (d.path.endsWith('.skill.md')) {
      if (names.has(name)) throw new FlowError('MARKDOWN_LINT_ERROR', `${d.path}:1: duplicate skill ${name}`);
      names.add(name);
    }
  }
  return { root, projectDir, config: parsed.data, flows, skills, contexts };
}

export function contextsFor(ws: Workspace, doc: Document): Document[] {
  return ws.contexts
    .filter((c) => {
      const rel = path.relative(path.dirname(c.path), path.dirname(doc.path));
      return !rel.startsWith('..') && !path.isAbsolute(rel);
    })
    .sort((a, b) => a.path.length - b.path.length);
}
