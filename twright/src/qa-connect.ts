import type { Binding, HostedConfig } from './qa-access.js';

const esc = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
function page(title: string, body: string, status = 200, cookie?: string) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Twright</title><style>
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,sans-serif;background:#f7f9f8;color:#182a27}
header{display:flex;justify-content:space-between;padding:16px 6%;background:white;border-bottom:1px solid #dce4e1}
header span,small{color:#516562}a{color:#08644c;text-decoration:none;font-weight:600}a:hover{text-decoration:underline}
main{max-width:640px;margin:6vh auto;padding:0 18px 60px}h1{font-size:29px;letter-spacing:-.03em}h2{font-size:16px;margin:0 0 8px}
section{padding:24px;border-radius:12px;border:1px solid #dce4e1;background:white;margin:16px 0}
p{margin:0 0 16px}label{display:block;font-weight:600;margin:14px 0}input,select,button,.primary{font:inherit;border-radius:7px;padding:9px 12px}
input:not([type=checkbox]),select{display:block;width:100%;background:white;color:inherit;border:1px solid #afbfbb;margin-top:5px}
input[type=checkbox]{margin-right:7px;accent-color:#115e4b}button,.primary{display:inline-block;background:#115e4b;color:white;border:0;cursor:pointer;font-weight:600}
.secondary{color:#115e4b;background:#eef5f3}footer{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}strong{overflow-wrap:anywhere}
</style></head><body><header><strong>Twright <span>by Blackbox</span></strong><a href="/explorer">Blackbox Explorer ↗</a></header>
<main><h1>${title}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html;charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        ...(cookie ? { 'Set-Cookie': cookie } : {}),
      },
    },
  );
}
const logout = '<form method="post" action="/qa/auth/logout"><button class="secondary">Switch account</button></form>';
export function accessPage(
  reason: 'signin' | 'denied' | 'funding' | 'connected',
  status: number,
  url?: string,
  cookie?: string,
) {
  if (reason === 'signin')
    return page(
      'Review your pull request',
      `<section><p>Sign in to view private QA results or connect a repository. Your first visit links your GitHub account to Blackbox.</p><a class="primary" href="${esc(url!)}">Continue with GitHub →</a></section>`,
      status,
      cookie,
    );
  if (reason === 'funding')
    return page(
      'Automatic review is off',
      '<section>Ask your workspace owner to enable managed Cursor access and approve a time budget. No paid work has started.</section>',
      status,
    );
  if (reason === 'connected')
    return page(
      'Repository already connected',
      '<section>Ask the current owner to manage this connection. <a href="/qa/connect">Back to repositories</a></section>',
      status,
    );
  return page(
    'This account can’t open the review',
    `<section><h2>How to get access</h2><p>Ask the sender for a Blackbox workspace invitation and ask the repository owner for read access. To add a repository, you must own the workspace and administer the repository.</p>${logout}</section>`,
    status,
  );
}
export function connectPage(
  login: string,
  spaces: { id: string; name: string }[],
  bindings: Binding[],
  options: HostedConfig['hosted'],
) {
  const owner = new Set(spaces.map((s) => s.id));
  const list = bindings
    .map(
      (b) =>
        `<section><footer><strong>${esc(b.repository)}</strong>${owner.has(b.workspace) ? `<form method="post" action="/qa/disconnect"><input type="hidden" name="repository" value="${esc(b.repository)}"><input type="hidden" name="binding" value="${b.id}"><button class="secondary">Disconnect</button></form>` : ''}</footer><small>${b.budgetMinutes} min per revision · ${b.fullRegression ? 'Full regression' : 'Targeted checks'} · ${b.automaticTests ? 'Automatic test PRs' : 'Test PRs by approval'}</small></section>`,
    )
    .join('');
  const form = spaces.length
    ? `<section><h2>Automatic QA</h2><p>On each new ready PR and push from a member, Cursor checks the change and reports findings in GitHub. Drafts, forks, bots and test proposals are excluded.</p>
  <form action="/qa/connect" method="post">
  <label>Repository<input name="repository" required placeholder="owner/repository" autocomplete="off" pattern="[a-zA-Z0-9_.\\-]+/[a-zA-Z0-9_.\\-]+"></label>
  <a href="https://github.com/apps/${options.slug}/installations/new" target="_blank" rel="noopener noreferrer">Select repositories in GitHub ↗</a>
  <label>Save private evidence in<select name="workspace" required>${spaces.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>
  <label>Maximum minutes per revision<input type="number" min="1" max="30" name="budgetMinutes" value="10" required></label>
  <small>Workspace viewers will have report-only access, including after disconnect. Members can inspect raw captures. Starts with targeted checks. A maintainer can request the full suite or approve a separate test PR.</small>
  <label><input type="checkbox" name="fullRegression">Require full regression on every push</label>
  <label><input type="checkbox" name="automaticTests">Allow separate test branches and pull requests automatically</label>
  <label><input type="checkbox" name="consent" required>Approve managed Cursor usage within this limit</label>
  <footer><button>Connect repository</button><small>Connecting uses no credits.</small></footer>
  </form></section>`
    : `<section><h2>Choose a workspace you own</h2><p>Ask a workspace owner to connect the repository or create a private workspace.</p>
  <form method="post" action="/qa/workspaces"><label>Workspace name<input required maxlength="120" name="name"></label><button>Create workspace</button></form></section>`;
  return page(
    'Connect a repository',
    `<footer>Signed in as @${esc(login)} <a href="/qa/reviews">Pull requests →</a></footer>${list}${options.funded ? form : '<section>Automatic QA is off. Ask the service owner to enable managed Cursor access. No paid work has started.</section>'}${logout}`,
  );
}
