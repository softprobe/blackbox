// Every result, citation and link below belongs to the selected assessment.
// Render all repository and investigation text as DOM text nodes.
const $ = (selector) => document.querySelector(selector);
const main = $('main');
const base = '/qa/reviews';
const id = location.pathname.split('/')[3];
const endpoint = '/qa/api/reviews' + (id ? '/' + id : '');
const encode = encodeURIComponent;
const short = (sha) => sha.slice(0, 7);
const when = (time) => new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const node = (tag, ...children) => {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name);
  el.className = classes.join(' ');
  el.append(...children.flat().filter((c) => c !== undefined && c !== null && c !== false));
  return el;
};
const div = (...children) => node('div', ...children);
const line = (...children) => node('div.lineup', ...children);
const spread = (...children) => node('div.spread', ...children);
const note = (...children) => node('p.note', ...children);
const section = (...children) => node('section.section', ...children);
const box = (...children) => node('section.box', ...children);
const link = (href, ...content) => Object.assign(node('a', ...content), { href });
const external = (url, label) => {
  if (!url || !/^https:\/\/github\.com\//.test(url)) return;
  return Object.assign(link(url, label + ' ↗'), { rel: 'noopener noreferrer', target: '_blank' });
};
const label = (key) =>
  ({
    failure: 'Needs a fix',
    success: 'Verified',
    action_required: 'Verification incomplete',
    neutral: 'No verdict',
    unrun: 'Not run',
    unpublished: 'Publication pending',
    investigating: 'Investigating',
    ci: 'CI',
    api: 'API',
  })[key] || key[0].toUpperCase() + key.slice(1).replaceAll('_', ' ');
function badge(state) {
  const tone = ['failed', 'failure', 'high'].includes(state)
    ? 'bad'
    : ['passed', 'success'].includes(state)
      ? 'good'
      : ['blocked', 'interrupted', 'skipped', 'action_required', 'medium', 'unpublished'].includes(state)
        ? 'warn'
        : 'plain';
  return node('span.state.' + tone, label(state));
}
const verdict = (row) => (row.state === 'complete' ? row.assessment.conclusion : row.state);
const scopeLabel = (scope) => (scope.selection === 'full' ? 'Full regression' : 'Targeted review');
const issue = (scope) => scope.repository + ' #' + scope.pr;
const active = (state) => ['queued', 'investigating', 'publishing'].includes(state);
async function api(url, options = {}) {
  const res = await fetch(url, { ...options, cache: 'no-store', redirect: 'error' });
  if (!res.ok) throw Error('Unavailable');
  return options.method ? undefined : res.json();
}
function unavailable() {
  window.onhashchange = null;
  main.replaceChildren(
    box(
      node('h2', 'Review unavailable'),
      node('p', 'Check your access or sign in again.'),
      link(base, 'Return to pull requests'),
    ),
  );
}
function index({ reviews }) {
  const list = div();
  const search = Object.assign(node('input'), {
    type: 'search',
    placeholder: 'Find a pull request',
    ariaLabel: 'Find a pull request',
  });
  search.oninput = () => {
    const visible = reviews.filter(({ assessment: a, title }) =>
      (issue(a.scope) + ' ' + title).toLowerCase().includes(search.value.toLowerCase()),
    );
    list.replaceChildren(
      ...visible.map((row) => {
        const { assessment: a } = row;
        const item = link(
          base + '/' + a.id,
          spread(line(badge(verdict(row)), issue(a.scope), node('code', short(a.scope.head))), note(when(a.created))),
          node('h2', row.title || issue(a.scope)),
          note(scopeLabel(a.scope), ' · ', a.findings.length, ' findings'),
        );
        item.className = 'item';
        return item;
      }),
    );
    if (!visible.length)
      list.append(
        box(
          reviews.length
            ? 'No matching pull requests.'
            : 'No reviews yet. Open a pull request in a connected repository.',
        ),
      );
  };
  search.oninput();
  list.className = 'space';
  main.replaceChildren(spread(node('h1', 'Pull requests'), search), list);
}
function select(title, keys) {
  const el = node('select', new Option(title, ''), ...keys.map((k) => new Option(label(k), k)));
  el.setAttribute('aria-label', title);
  return el;
}
function browserList(cases, render) {
  const status = select('All results', [...new Set(cases.map((c) => c.status))]);
  const change = select('All changes', [...new Set(cases.map((c) => c.change))]);
  const list = div();
  function show() {
    const filtered = cases.filter(
      (c) => (!status.value || c.status === status.value) && (!change.value || c.change === change.value),
    );
    list.replaceChildren(...filtered.map(render));
    if (!filtered.length) list.append(note('No matching test cases.'));
  }
  status.onchange = change.onchange = show;
  show();
  return div(line(status, change), node('div.space', list));
}
function review(data, suite) {
  const { assessment: a, ci, history, locations, maintenance, proposal } = data;
  const { scope, questions, observations, findings } = a;
  const { source, cases, comparisons } = suite;
  const github = 'https://github.com/' + scope.repository;
  const pr = github + '/pull/' + scope.pr;
  const [tab = 'findings', key] = location.hash.slice(1).split('/');
  const route = tab || 'findings';
  const tabs = [
    ['findings', 'Findings', findings.length],
    ['verifications', 'Verifications', questions.length],
    ['ci', 'CI checks', source ? ci.length : null],
    ['cases', 'Test cases', cases.length],
    ['history', 'Run history', history.length],
  ];
  const navigation = node(
    'nav.sections',
    ...tabs.map(([path, title, count]) => {
      const item = link('#' + path, title, count !== null && node('span.count', count));
      if (
        path === route ||
        (route === 'finding' && path === 'findings') ||
        (route === 'verification' && path === 'verifications')
      )
        item.setAttribute('aria-current', 'page');
      return item;
    }),
  );
  const previous = history[0] && history[0].id !== id;
  const actions = line(external(data.comment, 'QA comment'), external(data.check, 'QA check'), external(pr, 'View PR'));
  if (data.canStop) {
    const stop = node('button.btn', 'Stop review');
    stop.onclick = async () => {
      stop.disabled = true;
      try {
        await api(endpoint + '/stop', { method: 'POST' });
        location.reload();
      } catch {
        stop.replaceWith(note('Could not stop this review. Refresh to check its status.'));
      }
    };
    actions.append(stop);
  }
  const qfor = (o) => questions.find((q) => q.id === o.question);
  const related = (q) => observations.filter((o) => o.question === q.id);
  const codeLink = (
    o,
    at = (o.revision === scope.head && locations[o.question]) || (o.method === 'source' ? o : null),
  ) =>
    source &&
    at &&
    external(
      github + '/blob/' + o.revision + '/' + at.path.split('/').map(encode).join('/') + '#L' + at.line,
      at.path + ':' + at.line,
    );
  const comparison = (o) =>
    ({
      new_regression: 'Regression · The same check passed on the base commit.',
      pre_existing: 'Pre-existing · The same failure occurred on the base commit.',
      no_comparable_base: 'No comparable behavior on the base commit.',
      unknown: 'Observed on this commit. A regression has not been established.',
    })[comparisons[o.id]];
  const testLink = (c, finding) => {
    const anchor = link(testURL(c, finding), c.run ? 'Inspect test run →' : 'View case →');
    anchor.dataset.case = c.id;
    anchor.className = finding ? 'btn primary' : 'btn';
    return anchor;
  };
  const context = () =>
    box(
      section(
        node('h2', 'Review scope'),
        note(scopeLabel(scope)),
        note('Head ', node('code', short(scope.head)), ' · Base ', node('code', short(scope.base))),
        note(when(a.created)),
      ),
      section(
        node('h3', 'Regression coverage'),
        node('p', maintenance),
        line(link('#cases', 'Test cases →'), external(proposal, 'Review test PR')),
      ),
    );
  const gaps = questions.filter((q) => q.gap);
  const gap = (q) => div(node('p', q.gap.reason), note(node('b', q.gap.owner), ' · ', q.gap.action));
  function overview() {
    const rank = { high: 0, medium: 1, low: 2 };
    const items = [...findings]
      .sort((l, r) => rank[l.severity] - rank[r.severity])
      .map((f) => {
        const failed = observations.filter((o) => f.observations.includes(o.id));
        const methods = [...new Set(failed.map((o) => label(o.method)))];
        const item = link(
          '#finding/' + encode(f.id),
          line(badge(f.severity), methods.join(' · ')),
          node('h2', f.title),
          node('p', f.impact),
        );
        item.className = 'item';
        return item;
      });
    if (!items.length)
      items.push(
        box(
          node('h2', active(data.state) ? 'Review in progress' : 'No findings reported'),
          note('See the checks and gaps in ', link('#verifications', 'Verifications'), '.'),
        ),
      );
    if (gaps.length)
      items.push(
        box(
          node('h2', 'Verification gaps'),
          ...gaps.map((q) => node('div.entry', link('#verification/' + encode(q.id), q.expected), gap(q))),
        ),
      );
    return node('div.columns', div(...items), context());
  }
  function report(f) {
    const failed = observations.filter(
      (o) => o.verdict === 'failed' && o.revision === scope.head && f.observations.includes(o.id),
    );
    const reports = failed.map((o) => {
      const q = qfor(o);
      const c =
        o.run &&
        cases.find(
          (c) =>
            c.id === o.run.caseId && c.version === o.run.version && c.run?.id === o.run.id && c.status === 'failed',
        );
      if (c && o.run.supports && failed.some((original) => original.id === o.run.supports))
        return section(spread(div(node('strong', c.title), note(c.id, ' · ', short(c.version))), testLink(c, f.id)));
      return section(
        node(
          'div.pair',
          div(node('h3', 'Expected'), node('p', q.expected)),
          div(node('h3', 'Observed'), node('p', o.actual)),
        ),
        note('Requirement · ', q.requirement),
        codeLink(o),
        !!o.actions?.length &&
          node(
            'div.space',
            node('h3', 'Steps to reproduce'),
            note(o.environment),
            node('ol', ...o.actions.map((s) => node('li', s))),
          ),
        note(comparison(o)),
        node(
          'div.space',
          c
            ? spread(
                div(
                  node('strong', c.title),
                  note(c.id, ' · ', short(c.version), o.run.step ? ' · Step ' + o.run.step : ''),
                ),
                testLink(c, f.id),
              )
            : link('#verification/' + encode(q.id), 'View verification →'),
        ),
      );
    });
    return div(
      line(link('#findings', '← Findings'), ' / Bug report', badge(f.severity)),
      node('h1', f.title),
      node('p', f.impact),
      node(
        'div.columns.space',
        box(...(reports.length ? reports : [note('Supporting observations require source access.')])),
        div(node('section.box.callout', node('h2', 'Next action'), node('p', f.next)), context()),
      ),
    );
  }
  function verification(q) {
    return div(
      link('#verifications', '← Verifications'),
      node('h1', q.expected),
      note('Requirement · ', q.requirement),
      q.gap && box(gap(q)),
      ...related(q).map((o) => {
        const record = data.observations.find((r) => r.id === o.evidence && r.sha === o.revision);
        return box(
          line(
            badge(o.verdict),
            label(o.method),
            node('code', short(o.revision)),
            o.revision === scope.head ? 'Head' : 'Base',
            codeLink(o),
          ),
          node('p', o.actual),
          note(o.environment),
          o.actions && node('ol', ...o.actions.map((action) => node('li', action))),
          record &&
            node(
              'details.space',
              node('summary', 'Investigation record'),
              node('pre', JSON.stringify({ input: record.input, output: record.output }, null, 2)),
            ),
        );
      }),
    );
  }
  const pages = {
    findings: overview,
    finding: () => report(findings.find((f) => encode(f.id) === key)),
    verification: () => verification(questions.find((q) => encode(q.id) === key)),
    verifications: () =>
      box(
        node('h2', 'What QA checked'),
        !questions.length && note('No verified observations yet.'),
        ...questions.map((q) => {
          const records = related(q).filter((o) => o.revision === scope.head);
          return node(
            'div.entry',
            line(
              badge(
                q.gap
                  ? 'blocked'
                  : records.some((o) => o.verdict === 'failed')
                    ? 'failed'
                    : records.length
                      ? 'passed'
                      : 'unrun',
              ),
              [...new Set(records.map((o) => label(o.method)))].join(' · '),
            ),
            link('#verification/' + encode(q.id), q.expected),
            q.gap && gap(q),
          );
        }),
      ),
    ci: () =>
      box(
        node('h2', 'GitHub Actions'),
        note(
          !source
            ? 'Job details require source access.'
            : !ci.length
              ? 'No GitHub Actions jobs recorded.'
              : 'These are workflow results. A passing job can include skipped steps.',
        ),
        ...ci.map((j) =>
          node(
            'div.entry',
            spread(line(badge(j.conclusion || j.status), node('strong', j.name)), external(j.url, 'View job')),
            note(j.workflow, ' · ', label(j.checkout), ' checkout · Run ', node('code', short(j.head))),
            node(
              'details.space',
              node('summary', 'Job steps'),
              ...j.steps.map((s) =>
                node('div.entry', line(badge(s.conclusion || s.status), s.name), s.command && node('pre', s.command)),
              ),
            ),
          ),
        ),
      ),
    cases: () =>
      box(
        section(
          spread(node('h2', 'Regression coverage'), external(proposal, 'Review test PR')),
          node('p', maintenance),
          note(
            scopeLabel(scope),
            ' · ',
            cases.length,
            ' total · ',
            cases.filter((c) => c.status === 'passed').length,
            ' passed · ',
            cases.filter((c) => c.status === 'failed').length,
            ' failed',
          ),
        ),
        cases.length
          ? section(
              browserList(cases, (c) =>
                node(
                  'div.entry',
                  spread(line(badge(c.status), label(c.change), c.framework, node('code', c.id)), testLink(c)),
                  node('h3', c.title),
                  note(c.blocked || c.reason),
                ),
              ),
            )
          : note('No saved cases in this review.'),
      ),
    history: () =>
      box(
        node('h2', 'Run history'),
        ...history.map((h) =>
          node(
            'div.entry',
            spread(
              line(badge(h.conclusion), node('code', short(h.head)), when(h.created)),
              h.id === id ? 'Current view' : link(base + '/' + h.id, 'Open review →'),
            ),
          ),
        ),
      ),
  };
  document.title = issue(scope) + ' · Twright';
  main.replaceChildren(
    previous ? box('Earlier review · ', link(base + '/' + history[0].id, 'View latest review →')) : nullNode(),
    spread(line(badge(verdict(data)), issue(scope), node('code', short(scope.head)), scopeLabel(scope)), actions),
    !['finding', 'verification'].includes(route) ? node('h1', data.title || issue(scope)) : nullNode(),
    navigation,
    Object.hasOwn(pages, route) ? pages[route]() : overview(),
  );
  navigation.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
const nullNode = () => document.createDocumentFragment();
async function load() {
  try {
    if (location.pathname.startsWith('/qa/watch/')) return await showWatch();
    if (!id) return await index(await api(endpoint));
    const [data, suite] = await Promise.all([api(endpoint), api('/qa/api/watch/' + id)]);
    const render = () => {
      try {
        review(data, suite);
      } catch {
        unavailable();
      }
    };
    render();
    if (originFocus) {
      [...document.querySelectorAll('[data-case]')].find((a) => a.dataset.case === originFocus)?.focus();
    }
    window.onhashchange = () => {
      render();
      window.scrollTo(0, 0);
    };
    if (active(data.state)) setTimeout(load, 5000);
  } catch {
    unavailable();
  }
}
window.onpageshow = (event) => {
  if (event.persisted) location.reload();
};
const query = new URLSearchParams(location.search);
const requested = query.get('finding');
const originFocus = query.get('focus');
if (requested && location.pathname.startsWith(base + '/'))
  history.replaceState(null, '', location.pathname + '#finding/' + encode(requested));
load();
