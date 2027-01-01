import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { connect } from './github-app.js';
import { parseSource, validateDocument } from './workspace.js';

const repoName = z.string().regex(/^[a-zA-Z0-9][\w-]*\/[\w-][\w.-]*$/);
const path = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\w-]+(?:[. ][\w-]+)*(?:\/[\w-]+(?:[. ][\w-]+)*)*$/);
const casePath = path.endsWith('.flow.md');
export const commitId = z.string().regex(/^[0-9a-f]{40}$/);
const branch = z
  .string()
  .min(1)
  .max(255)
  .refine((s) => s.split('/').every((part) => part && part !== '.' && part !== '..'));
const repository = z.strictObject({
  repo: repoName,
  root: path,
  driver: z.string().trim().min(1),
  target: z.string().trim().min(1),
  write: z.boolean().optional(),
  readOnlyBranches: z.array(branch).max(100).optional(),
  runner: z.strictObject({ repo: repoName, ref: branch, sha: commitId }).optional(),
});
export const workspaceRepositories = z
  .array(repository)
  .max(100)
  .refine(
    (rows) => new Set(rows.map((row) => row.repo.toLowerCase())).size === rows.length,
    'Configure a repository only once.',
  );
export const saveInput = z.strictObject({
  action: z.literal('save'),
  repo: repoName,
  ref: branch,
  sha: commitId,
  path: casePath,
  operation: z.enum(['create', 'fork', 'edit', 'move']),
  sourcePath: casePath.optional(),
  markdown: z.string().min(1).max(65536).optional(),
});
export type Repository = z.infer<typeof repository>;
export type GitClient = Pick<Awaited<ReturnType<typeof connect>>, 'query' | 'graphql'>;
export type Draft = { ref: string; sha: string; base: string; pull?: string };
type File = { path: string; markdown: string };
const objectId = z.object({ sha: commitId });
const gitTree = z.object({
  sha: commitId,
  truncated: z.boolean(),
  tree: z.array(objectId.extend({ path: z.string(), mode: z.string(), type: z.string(), size: z.number().optional() })),
});
const blob = z.object({ oid: commitId, isTruncated: z.literal(false), isBinary: z.literal(false), text: z.string() });
export class LibraryError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export async function head(git: GitClient, ref: string) {
  const name = branch.parse(ref).split('/').map(encodeURIComponent).join('/');
  const result = await git.query('/git/ref/heads/' + name);
  return z.object({ ref: z.literal('refs/heads/' + ref), object: objectId }).parse(result).object.sha;
}

// Request contents by immutable blob IDs in batches, without fetching executable files from the repository.
async function readFiles(git: GitClient, repo: string, entries: { path: string; sha: string }[]) {
  const [owner, name] = repo.split('/') as [string, string];
  const files: File[] = [];
  for (let i = 0; i < entries.length; i += 50) {
    const page = entries.slice(i, i + 50);
    const fields = page
      .map((f, j) => `f${j}:object(oid:"${f.sha}"){... on Blob{oid isTruncated isBinary text}}`)
      .join('\n');
    const result = await git.graphql(
      `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`,
      { owner, name },
    );
    const { data } = z
      .object({ data: z.object({ repository: z.record(z.string(), blob) }), errors: z.never().optional() })
      .parse(result);
    for (const [j, entry] of page.entries()) {
      const value = data.repository['f' + j];
      if (
        !value ||
        value.oid !== entry.sha ||
        createHash('sha1')
          .update('blob ' + Buffer.byteLength(value.text) + '\0')
          .update(value.text)
          .digest('hex') !== entry.sha
      )
        throw new LibraryError('GitHub returned an incomplete flow. Refresh the repository.', 502);
      files.push({ path: entry.path, markdown: value.text });
    }
  }
  return files;
}

export async function snapshot(git: GitClient, source: Repository, ref: string, sha: string) {
  const { repo, root, driver, target } = source;
  const tree = gitTree.parse(await git.query('/git/trees/' + commitId.parse(sha) + '?recursive=1'));
  if (tree.truncated)
    throw new LibraryError(
      'GitHub returned only part of the repository. Cannot guarantee complete suite coverage.',
      422,
    );
  const byPath = new Map(tree.tree.map((e) => [e.path, e]));
  const prefix = root + '/';
  const entries = tree.tree.filter(
    (e) => e.path.startsWith(prefix) && e.path.endsWith('.flow.md') && e.type === 'blob',
  );
  if (
    entries.some(
      (e) => !['100644', '100755'].includes(e.mode) || !casePath.safeParse(e.path.slice(prefix.length)).success,
    )
  )
    throw new LibraryError('The suite contains a symlink or unsupported flow path.', 422);
  if (entries.length > 2000 || entries.reduce((n, e) => n + (e.size ?? 0), 0) > 8 * 1024 * 1024)
    throw new LibraryError('The selected suite exceeds the workspace size limit.', 413);
  const files = await readFiles(
    git,
    repo,
    entries.map((e) => ({ path: e.path.slice(prefix.length), sha: e.sha })).sort((a, b) => (a.path < b.path ? -1 : 1)),
  );
  return {
    tree: { repo, root, ref, sha, driver, target, files, treeSha: byPath.get(root)?.sha ?? '' },
    baseTree: tree.sha,
    byPath,
  };
}

export function changes(before: File[], after: File[]) {
  const original = new Map(before.map((f) => [f.path, f.markdown]));
  const edited = new Map(after.map((f) => [f.path, f.markdown]));
  const paths = [...new Set([...original.keys(), ...edited.keys()])].sort();
  return paths
    .filter((p) => original.get(p) !== edited.get(p))
    .map((path) => ({
      path,
      status: !edited.has(path) ? 'removed' : !original.has(path) ? 'added' : 'modified',
      before: original.get(path),
    }));
}

export async function save(
  git: GitClient,
  current: Awaited<ReturnType<typeof snapshot>>,
  input: z.infer<typeof saveInput>,
  draft?: Draft,
) {
  const { tree, baseTree, byPath } = current;
  const { operation, path, sourcePath } = input;
  const source = tree.files.find((f) => f.path === (sourcePath ?? path));
  if (operation !== 'create' && !source) throw new LibraryError('The source file no longer exists.');
  if (
    (operation === 'create' && sourcePath) ||
    (operation === 'edit' && sourcePath && sourcePath !== path) ||
    ((operation === 'fork' || operation === 'move') && (!sourcePath || sourcePath === path))
  )
    throw new LibraryError('Choose a valid source and destination for this operation.', 400);
  const destination = tree.root + '/' + path;
  if (operation !== 'edit' && byPath.has(destination)) throw new LibraryError('This path already exists.');
  const parts = destination.split('/');
  for (let i = 1; i < parts.length; i++) {
    const parent = byPath.get(parts.slice(0, i).join('/'));
    if (parent && parent.type !== 'tree') throw new LibraryError('A file blocks this folder.');
  }
  const markdown = operation === 'move' ? source?.markdown : input.markdown;
  if (!markdown || markdown.includes('\0')) throw new LibraryError('Provide Markdown for this flow.', 400);
  if (operation === 'edit' && source?.markdown === markdown) throw new LibraryError('Make a change before saving.');
  try {
    validateDocument(parseSource(path, markdown));
  } catch {
    throw new LibraryError('Check the name, numbered Steps and bulleted Expected Outcome in the Markdown.', 422);
  }
  const entries = [
    { path: destination, mode: '100644', type: 'blob', content: markdown },
    ...(operation === 'move' ? [{ path: tree.root + '/' + sourcePath, mode: '100644', type: 'blob', sha: null }] : []),
  ];
  const updated = objectId.parse(await git.query('/git/trees', 'POST', { base_tree: baseTree, tree: entries }));
  const commit = objectId.parse(
    await git.query('/git/commits', 'POST', {
      message: `Twright: ${operation} ${path}`,
      tree: updated.sha,
      parents: [tree.sha],
    }),
  );
  const ref = draft?.ref ?? 'twright/flows-' + randomUUID();
  // Only create an isolated test branch or fast-forward the server-owned ref.
  const expected = 'refs/heads/' + ref;
  const result = draft
    ? await git.query('/git/refs/heads/' + ref, 'PATCH', { sha: commit.sha, force: false })
    : await git.query('/git/refs', 'POST', { ref: expected, sha: commit.sha });
  z.object({ ref: z.literal(expected), object: z.object({ sha: z.literal(commit.sha) }) }).parse(result);
  return { ref, sha: commit.sha };
}

export async function propose(git: GitClient, repo: string, draft: Draft, base: string) {
  if (draft.pull) return draft.pull;
  const response = await git.query('/pulls', 'POST', {
    title: 'Review Twright flow changes',
    head: draft.ref,
    base,
    body: 'Review the changed Markdown and refresh the affected checks and driver plans before running the suite.',
  });
  const pull = z
    .object({
      number: z.number().int().positive(),
      head: z.object({ sha: z.literal(draft.sha), repo: z.object({ full_name: z.literal(repo) }) }),
    })
    .parse(response);
  return 'https://github.com/' + repo + '/pull/' + pull.number;
}
