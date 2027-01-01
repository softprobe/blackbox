import { z } from 'zod';
import { connect } from './github-app.js';
import { ExecutionError, libraryExecution } from './library-execution.js';
import {
  changes,
  commitId,
  type Draft,
  head,
  LibraryError,
  propose,
  type Repository,
  save,
  saveInput,
  snapshot,
} from './library-git.js';
import type { QaStore } from './qa-store.js';
import type { workspaceConfig } from './qa-workspace.js';
import { workspaceReviews } from './workspace-reviews.js';

type Config = {
  blackbox: z.infer<typeof workspaceConfig>;
  credentials: string;
  webhookBranchPrefix?: string;
};
const envelope = z.object({
  action: z.enum([
    'repositories',
    'connection',
    'reviews',
    'policy',
    'tree',
    'save',
    'propose',
    'preview',
    'run',
    'runs',
    'result',
  ]),
  repo: z.string().optional(),
  ref: z.string().optional(),
  sha: commitId.optional(),
});
const review = z.object({ number: z.number().int().positive().optional() });
const connection = z.object({ connected: z.boolean() });
const policy = z.object({ review: z.enum(['manual', 'automatic']) });
const info = z.object({
  full_name: z.string(),
  default_branch: z.string(),
  archived: z.boolean(),
  disabled: z.boolean(),
});
const unavailable = () => new LibraryError('Repository unavailable in this workspace.', 403);
const denied = () => new LibraryError('This action requires an authorized workspace owner or admin.', 403);
const stale = () => new LibraryError('The Git revision changed. Refresh the repository before continuing.');
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

export function createLibrary(store: QaStore, config: Config, profileRepo: string) {
  const { db } = store;
  // The database is pinned to one Blackbox workspace by QaStore.checkScope().
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_drafts (
      repo TEXT NOT NULL, root TEXT NOT NULL, ref TEXT NOT NULL, base TEXT NOT NULL, sha TEXT NOT NULL,
      pull TEXT, PRIMARY KEY(repo,root,ref)
    );
    CREATE TABLE IF NOT EXISTS library_paused (repo TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS library_policy (repo TEXT PRIMARY KEY, automatic INTEGER NOT NULL);
  `);
  const repositories = config.blackbox.repositories ?? [];
  const connected = (repo: string) => !db.prepare('SELECT 1 FROM library_paused WHERE repo=?').get(repo);
  const profileConnected = () => connected(profileRepo);
  const automatic = () =>
    profileConnected() &&
    db.prepare('SELECT automatic FROM library_policy WHERE repo=?').get(profileRepo)?.automatic !== 0;
  const drafts = (source: Repository) =>
    db
      .prepare('SELECT ref,sha,base,pull FROM library_drafts WHERE repo=? AND root=? ORDER BY rowid DESC')
      .all(source.repo, source.root) as Draft[];
  async function access(source: Repository, write = false) {
    const git = await connect(
      config.credentials,
      source.repo,
      write ? { contents: 'write', pull_requests: 'write' } : { contents: 'read' },
    );
    const metadata = info.parse(await git.query(''));
    if (metadata.full_name !== source.repo || metadata.disabled) throw unavailable();
    const permissions = git.installation.permissions;
    const writable = !!(
      source.write &&
      !metadata.archived &&
      permissions?.contents === 'write' &&
      permissions.pull_requests === 'write'
    );
    if (write && !writable) throw denied();
    return { git, writable, branch: metadata.default_branch };
  }

  async function inventory(source: Repository, admin: boolean) {
    const { repo, root, target, driver } = source;
    const reviewPrefix = repo === profileRepo ? config.webhookBranchPrefix : undefined;
    const common = {
      repo,
      root,
      target,
      driver,
      reviewPrefix,
      connected: connected(repo),
      readOnlyBranches: source.readOnlyBranches,
      review: repo !== profileRepo ? 'off' : reviewPrefix && automatic() ? 'automatic' : 'manual',
    };
    if (!common.connected) return { ...common, defaultBranch: '', branches: [], write: false, run: false };
    try {
      const { git, writable, branch } = await access(source);
      return {
        ...common,
        defaultBranch: branch,
        branches: [...new Set([branch, ...(source.readOnlyBranches ?? []), ...drafts(source).map((d) => d.ref)])],
        write: admin && writable,
        run: admin && !!source.runner,
        gitHubSlug: git.app.slug,
        installationId: git.installation.id,
      };
    } catch {
      return {
        ...common,
        defaultBranch: '',
        branches: [],
        write: false,
        run: false,
        error: 'Check the GitHub App installation and repository permissions.',
      };
    }
  }

  async function handle(input: unknown, admin: boolean) {
    const { action, repo, ref, sha } = envelope.parse(input);
    if (action === 'repositories')
      return json({
        admin,
        repositories: await Promise.all(
          repositories.filter((r) => admin || connected(r.repo)).map((r) => inventory(r, admin)),
        ),
      });
    const source = repositories.find((r) => r.repo === repo);
    if (!source) throw unavailable();
    if (action === 'connection') {
      if (!admin) throw denied();
      const next = connection.parse(input);
      if (next.connected) {
        await access(source);
        db.prepare('DELETE FROM library_paused WHERE repo=?').run(source.repo);
      } else {
        db.prepare('INSERT OR IGNORE INTO library_paused (repo) VALUES (?)').run(source.repo);
      }
      return json(next);
    }
    if (!connected(source.repo)) throw unavailable();
    const readOnly = !!ref && source.readOnlyBranches?.includes(ref);
    if (readOnly && action !== 'tree') throw denied();
    const write = action === 'save' || action === 'propose';
    if ((write && (!source.write || !admin)) || (!admin && ['policy', 'run'].includes(action))) throw denied();
    if (action === 'reviews') return workspaceReviews(config.credentials, source.repo, review.parse(input).number);
    const { git, branch } = await access(source, write);
    if (action === 'policy') {
      if (repo !== profileRepo || !config.webhookBranchPrefix) throw denied();
      const next = policy.parse(input);
      db.prepare('INSERT OR REPLACE INTO library_policy (repo,automatic) VALUES (?,?)').run(
        profileRepo,
        Number(next.review === 'automatic'),
      );
      return json(next);
    }
    const execute = async (tree: { repo: string } | Awaited<ReturnType<typeof snapshot>>['tree']) => {
      if (!source.runner && action === 'run')
        throw new LibraryError('No approved runner is configured for this repository.', 422);
      return json(
        await libraryExecution({
          input,
          tree,
          workspace: config.blackbox.workspaceId,
          store,
          credentials: config.credentials,
          runner: source.runner,
        }),
      );
    };
    if (action === 'runs' || action === 'result') return execute({ repo: source.repo });
    const draft = drafts(source).find((d) => d.ref === ref);
    if (!ref || (ref !== branch && !draft && !readOnly)) throw unavailable();
    if ((action === 'run' || action === 'preview') && ref !== branch)
      throw new LibraryError('Only the approved default branch can run.', 403);
    if (write && draft && draft.ref === branch) throw denied();
    const latest = await head(git, ref);
    if ((action !== 'tree' && sha !== latest) || (draft && latest !== draft.sha)) throw stale();
    const current = await snapshot(git, source, ref, latest);
    if (action === 'tree') {
      const previous = draft ? await snapshot(git, source, branch, draft.base) : undefined;
      return json({
        ...current.tree,
        changes: previous ? changes(previous.tree.files, current.tree.files) : [],
        pull: draft?.pull ?? undefined,
      });
    }
    if (!connected(source.repo)) throw unavailable();
    // A large directory can take multiple GitHub round trips. Recheck the reviewed
    // revision immediately before granting a write or dispatch.
    if ((write || action === 'run') && (await head(git, ref)) !== latest) throw stale();
    if (write && draft && draft.base !== (await head(git, branch))) throw stale();
    if (action === 'save') {
      const next = await save(git, current, saveInput.parse(input), draft);
      db.prepare(`INSERT INTO library_drafts(repo,root,ref,base,sha) VALUES(?,?,?,?,?)
      ON CONFLICT(repo,root,ref) DO UPDATE SET sha=excluded.sha`).run(
        source.repo,
        source.root,
        next.ref,
        draft?.base ?? latest,
        next.sha,
      );
      return json(next);
    }
    if (action === 'propose') {
      if (!draft) throw new LibraryError('Choose a draft to propose.');
      const pull = await propose(git, source.repo, draft, branch);
      db.prepare('UPDATE library_drafts SET pull=? WHERE repo=? AND root=? AND ref=?').run(
        pull,
        source.repo,
        source.root,
        draft.ref,
      );
      return json({ pull });
    }
    return execute(current.tree);
  }

  return {
    automatic,
    profileConnected,
    async serve(request: Request, role: string) {
      try {
        if (!['admin', 'owner', 'member'].includes(role)) throw denied();
        const input = await request.json().catch(() => null);
        return await handle(input, role === 'admin' || role === 'owner');
      } catch (error) {
        if (error instanceof LibraryError) return json({ error: error.message }, error.status);
        if (error instanceof ExecutionError) return json({ error: error.message }, 422);
        if (error instanceof z.ZodError)
          return json({ error: 'Invalid flow request or incomplete GitHub response.' }, 400);
        return json(
          { error: 'Cannot complete the GitHub request. Check repository access and refresh the current revision.' },
          502,
        );
      }
    },
  };
}
