const $ = (id) => document.getElementById(id);
const el = (tag, text = '', cls = '') => element(tag, text, cls);
const paths = {
  search: 'M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0',
  external: 'M7 17 17 7M7 7h10v10',
  branch:
    'M6 8v8m12 0v-5c0-4-4-6-7-6m2-3-3 3 3 3M9 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0M9 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0M21 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  commit: 'M2 12h5m10 0h5m-5 0a5 5 0 1 1-10 0 5 5 0 0 1 10 0',
  manual: 'M6 3h12v18H6zM9 8h6m-6 4h6m-6 4h4',
  failed: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9l6 6m0-6-6 6',
  passed: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3 3 7-7',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2',
  replay: 'M3 5h18v14H3zM10 9l5 3-5 3Z',
  markdown: 'M5 2h9l5 5v15H5zM14 2v6h5M9 12h6m-6 4h4',
  code: 'M7 7l-5 5 5 5m10-10 5 5-5 5m-4-13-3 16',
  trace: 'M2 12h5l3-9 4 18 3-9h5',
  logout: 'M10 3H4v18h6m-1-9h12m-5-5 5 5-5 5',
  menu: 'M3 5h18M3 12h18M3 19h18',
  folder: 'M3 5h7l2 2h9v13H3z',
  warning: 'M12 3 2 21h20ZM12 9v5m0 3v.5',
  copy: 'M9 9h12v12H9zM5 15H3V3h12v2',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }))
    svg.setAttribute(k, v);
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
function label(name, text, cls = 'inline-row') {
  const span = el('span', text, cls);
  span.prepend(icon(name));
  return span;
}
function button(text, handler, cls = '') {
  const b = el('button', text, cls);
  b.onclick = handler;
  return b;
}
function link(text, href, cls = 'link') {
  const a = el('a', text, cls);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
function github(text, path, cls = 'link') {
  const a = link(text, 'https://github.com/' + current.repository + path, cls);
  a.append(icon('external'));
  return a;
}
const date = (time) =>
  new Date(time).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
let list = [],
  current,
  caseNo = 0,
  attempt = 0,
  tab = 0,
  file = 'driver',
  filter = 'All',
  generation = 0,
  authTimer;
const test = () => current.cases[caseNo],
  run = () => test().runs[attempt];
const tabs = ['Replay', 'Markdown', 'Generated Code', 'Trace'];
let blackbox;
const request = (path, init) => blackbox ? blackbox.request(path, init) : fetch(path, init);
const route = () => blackbox ? blackbox.location().searchParams.get('run') : location.pathname.split('/')[2];
const selected = () => new URLSearchParams((blackbox ? blackbox.location() : location).hash.slice(1));
function runHref(id, hash = '') {
  return blackbox ? blackbox.href(id, hash) : '/runs' + (id ? '/' + id : '') + hash;
}
function navigate(url, replace = false) {
  if (blackbox) blackbox.navigate(url, replace);
  else history[replace ? 'replaceState' : 'pushState'](null, '', url);
}
let recording;
function releaseRecording() {
  if (recording) URL.revokeObjectURL(recording);
  recording = undefined;
}
const params = (data, key, total) => Math.min(total - 1, Math.max(0, (Number(data.get(key)) || 1) - 1)) | 0;
const checkbox = (b, on) => b.setAttribute('aria-pressed', String(on));
function historyList() {
  const q = $('query').value.trim().toLowerCase();
  const matches = list.filter(
    (r) =>
      (filter === 'All' || (filter === 'Failed') === !!r.failed) &&
      [r.repository, r.head, r.pr ? 'PR #' + r.pr : 'Manual', r.title].join(' ').toLowerCase().includes(q),
  );
  $('count').textContent = matches.length;
  $('runs').replaceChildren();
  if (!matches.length) {
    const p = el('p', list.length ? 'No runs match your filters.' : 'No published runs yet.');
    p.id = 'no-results';
    $('runs').append(p);
  }
  for (const info of matches) {
    const a = el('a', '', 'run');
    a.href = runHref(info.id);
    a.setAttribute('aria-current', String(info.id === route()));
    const head = label(info.pr ? 'branch' : 'manual', info.pr ? 'PR #' + info.pr : 'Manual run');
    const state = label(info.failed ? 'failed' : 'passed', '', info.failed ? 'result' : 'result ok');
    state.setAttribute('aria-label', info.failed ? 'Failed' : 'Passed');
    head.append(state);
    a.append(head, el('b', info.title), el('small', info.head.slice(0, 7) + ' · ' + date(info.started)));
    if (info.count > 1)
      a.append(
        el(
          'small',
          info.count - info.failed + ' passed · ' + info.failed + ' failed',
          info.failed ? 'suite-failure' : 'suite-success',
        ),
      );
    a.onclick = (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      $('history').classList.remove('open');
      navigate(a.href);
      loadRun();
    };
    $('runs').append(a);
  }
}
function filters() {
  $('filter').replaceChildren();
  for (const text of ['All', 'Failed', 'Passed']) {
    const b = button(text, () => {
      filter = text;
      filters();
      historyList();
    });
    checkbox(b, text === filter);
    $('filter').append(b);
  }
}
function empty(message, hint = '') {
  $('detail').hidden = true;
  $('empty').hidden = false;
  $('message').textContent = message;
  $('hint').textContent = hint;
}
function signIn() {
  if (blackbox) return;
  $('new-run').hidden = true;
  $('resume').hidden = true;
  current = null;
  list = [];
  $('repo').replaceChildren();
  $('main').hidden = true;
  $('menu').hidden = true;
  $('logout').hidden = true;
  $('auth').hidden = false;
}
async function loadRun() {
  releaseRecording();
  const id = route(),
    mine = ++generation;
  historyList();
  if (liveId()) return liveShell();
  $('live').hidden = true;
  if (blackbox?.launch && !id) {
    blackbox.launch = false;
    empty('New QA run', 'Select a repository and a target in the QA run form.');
    await pollLive();
    if (mine === generation && controlState) showForm();
    else if (mine === generation) empty('QA run unavailable', 'Check your workspace permissions and the cloud connection.');
    return;
  }
  pollLive();
  $('panel').replaceChildren();
  empty('Loading run…');
  if (!id) {
    empty('No published runs yet', 'Results appear here when a QA investigation is published.');
    return;
  }
  try {
    const response = await request('/api/runs/' + id);
    if (mine !== generation) return;
    if (response.status === 401) return signIn();
    if (response.status === 404)
      return empty('Run unavailable', 'This link may have expired. Published runs are kept for seven days.');
    if (!response.ok) throw Error();
    const data = await response.json();
    if (mine !== generation) return;
    current = data;
    document.title = (current.pr ? 'PR #' + current.pr : 'Manual run') + ' · ' + current.repository + ' · Twright';
    $('repo').replaceChildren(icon('folder'), document.createTextNode(current.repository));
    const paramsIn = selected();
    caseNo = paramsIn.has('case')
      ? params(paramsIn, 'case', current.cases.length)
      : Math.max(
          0,
          current.cases.findIndex((c) => c.failed),
        );
    attempt = params(paramsIn, 'attempt', test().runs.length);
    tab = Math.max(
      0,
      tabs.findIndex((t) => t.toLowerCase() === paramsIn.get('tab')),
    );
    file = paramsIn.get('file') === 'injection' ? 'injection' : 'driver';
    $('empty').hidden = true;
    $('detail').hidden = false;
    render();
  } catch {
    if (mine === generation) empty('Could not load this run', 'Reload the page to try again.');
  }
}
async function start() {
  const response = await request('/api/runs');
  if (response.status === 401) {
    signIn();
    return false;
  }
  if (!response.ok) throw Error();
  clearInterval(authTimer);
  list = await response.json();
  if (!blackbox) {
    $('auth').hidden = true;
    $('logout').hidden = false;
  }
  $('main').hidden = false;
  $('menu').hidden = false;
  if (!blackbox && !route() && !liveId() && list.length) navigate(runHref(list[0].id), true);
  filters();
  await loadRun();
  return true;
}
function syncLink() {
  const data = new URLSearchParams();
  if (current.cases.length > 1) data.set('case', caseNo + 1);
  if (attempt) data.set('attempt', attempt + 1);
  if (tab) data.set('tab', tabs[tab].toLowerCase());
  if (tab === 2 && file === 'injection') data.set('file', file);
  navigate(runHref(route(), data.size ? '#' + data : ''), true);
}
function render() {
  releaseRecording();
  const c = test(),
    r = run(),
    pr = current.pr;
  $('title').textContent = c.title;
  const context = $('context');
  context.replaceChildren();
  if (current.cases.length > 1) {
    const menu = el('select');
    menu.id = 'scenario';
    menu.setAttribute('aria-label', 'Scenario');
    current.cases.forEach((item, i) =>
      menu.append(new Option((item.failed ? 'Failed' : 'Passed') + ' · ' + item.title, i)),
    );
    menu.value = caseNo;
    menu.onchange = () => {
      caseNo = Number(menu.value);
      attempt = 0;
      tab = 0;
      file = 'driver';
      render();
    };
    const failures = current.cases.filter((c) => c.failed).length;
    context.append(
      el(
        'span',
        current.cases.length - failures + ' passed · ' + failures + ' failed',
        failures ? 'suite-failure' : 'suite-success',
      ),
      menu,
    );
  }
  context.append(
    pr ? github('PR #' + pr, '/pull/' + pr) : label('manual', current.branch || 'Manual run'),
    el('span', '', 'line'),
    github(current.head.slice(0, 8), '/commit/' + current.head, 'link mono'),
    el('span', '', 'line'),
    el('span', date(current.started)),
  );
  if (current.build !== current.head)
    context.append(
      el('span', '', 'line'),
      github('App build ' + current.build.slice(0, 8), '/commit/' + current.build),
    );
  const verdict = r.base ? (r.matched ? 'Base passed' : 'Base failed') :
    c.comparison === 'matched' ? 'New regression' : c.comparison === 'mismatch' ? 'Pre-existing failure' :
    c.failed ? 'Failed' : 'Passed';
  const status = el('span', verdict, 'badge ' + (r.matched ? 'passed' : 'failed'));
  $('meta').replaceChildren(
    status,
    el('span', r.driver[0].toUpperCase() + r.driver.slice(1)),
    label('clock', (r.elapsed / 1000).toFixed(1) + ' s'),
  );
  if (c.origin) $('meta').append(el('span', c.origin === 'Cursor' ? 'New · Cursor' : 'Saved regression'));
  $('actions').replaceChildren();
  if (current.check) $('actions').append(github('GitHub check', '/runs/' + current.check, 'btn'));
  if (c.regression)
    $('actions').append(github('Review regression #' + c.regression, '/pull/' + c.regression, 'btn primary'));
  else if (pr && current.comment && !c.origin)
    $('actions').append(
      github('Add as regression test', '/pull/' + pr + '#issuecomment-' + current.comment, 'btn primary'),
    );
  const modes = $('tabs');
  modes.replaceChildren();
  tabs.forEach((text, i) => {
    const b = button(
      text,
      () => {
        tab = i;
        render();
        $('tabs').children[i].focus();
      },
      'tab' + (i === tab ? ' active' : ''),
    );
    b.prepend(icon(['replay', 'markdown', 'code', 'trace'][i]));
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(i === tab));
    b.tabIndex = i === tab ? 0 : -1;
    b.id = 'mode-' + i;
    b.setAttribute('aria-controls', 'panel');
    b.onkeydown = (e) => {
      if (['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) {
        e.preventDefault();
        const next =
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? tabs.length - 1
              : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        modes.children[next].click();
      }
    };
    modes.append(b);
  });
  const select = $('attempts');
  select.replaceChildren();
  c.runs.forEach((item, i) => select.append(new Option(item.base ? 'PR base · ' + item.base.slice(0, 8) : i ? 'Archived run' : 'Tested revision', i)));
  select.value = attempt;
  select.hidden = c.runs.length < 2;
  select.onchange = () => {
    attempt = Number(select.value);
    render();
  };
  const panel = $('panel');
  panel.setAttribute('aria-labelledby', 'mode-' + tab);
  panel.replaceChildren();
  syncLink();
  if (tab === 0) overview(panel);
  if (tab === 1) {
    const pre = el('pre', c.markdown);
    pre.id = 'markdown-source';
    panel.append(pre);
  }
  if (tab === 2) code(panel);
  if (tab === 3) trace(panel);
}
function requestRow(prefix, path, status) {
  const row = el('div', '', 'request');
  row.append(
    el('span', prefix, 'method'),
    el('code', path),
    el('span', String(status), 'status' + (typeof status === 'string' ? ' delay' : status >= 400 ? ' bad' : '')),
  );
  return row;
}
function overview(panel) {
  const c = test(),
    r = run();
  const layout = el('div', '', 'overview'),
    left = el('div'),
    right = el('div', '', 'plan');
  const screen = el('div', '', 'screen'),
    video = el('video');
  video.controls = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.setAttribute('aria-label', c.title + ' · ' + $('attempts').selectedOptions[0].text);
  if (r.poster) video.poster = 'data:image/jpeg;base64,' + r.poster;
  video.onerror = () => {
    if (screen.isConnected) {
      const error = el('div', 'Recording unavailable. Refresh to check your session.', 'error');
      screen.replaceChildren(error);
    }
  };
  const media = '/watch/' + r.video + '.webm';
  if (!blackbox) video.src = media;
  else request(media).then(async (response) => {
    if (!response.ok) throw Error();
    const data = await response.blob();
    if (video.isConnected) {
      recording = URL.createObjectURL(data);
      video.src = recording;
    }
  }).catch(() => video.dispatchEvent(new Event('error')));
  screen.append(video);
  const caption = el('div', '', 'split player-label');
  const viewTrace = button(
    'View trace →',
    () => {
      tab = 3;
      render();
    },
    'text-button',
  );
  caption.append(label('replay', $('attempts').selectedOptions[0].text), viewTrace);
  left.append(screen, caption);
  if (c.failed) {
    const box = el('section', '', 'error');
    const message = r.exception || 'The observed result did not match the expected outcome.';
    const split = message.lastIndexOf(' at ');
    box.append(
      label('warning', r.exception ? 'Uncaught browser exception' : 'Outcome mismatch', 'inline-row'),
      el('p', split > 0 ? message.slice(0, split) : message),
    );
    if (split > 0) box.append(el('code', message.slice(split + 1).replace('[origin]', '')));
    if (r.exception && r.outcome === 'passed')
      box.append(
        el('p', 'The expected text appeared. The uncaught exception still failed this test.', 'explanation'),
      );
    left.append(box);
  }
  const headings = el('div', '', 'split');
  headings.append(el('h3', 'Test plan'), el('span', c.steps.length + ' steps', 'count'));
  right.append(headings);
  c.steps.forEach((text, i) => {
    const block = el('div', '', 'step'),
      copy = el('div', '', 'step-copy');
    const line = button(
      c.handlers[i] + '() ↗',
      () => {
        file = 'driver';
        tab = 2;
        render();
        highlight(c.handlers[i]);
      },
      'binding-link',
    );
    line.title = 'Open handler in Generated Code';
    copy.append(el('span', text, 'step-text'), line);
    const number = el('span', String(i + 1), 'dot');
    number.title = 'Line ' + r.steps[i].line + ' · ' + r.steps[i].status;
    block.append(number, copy);
    right.append(block);
  });
  const expected = el('div', '', 'expect');
  expected.append(
    el(
      'span',
      'Expected outcome' + (r.outcome === 'passed' ? ' · text found' : r.outcome === 'failed' ? ' · text missing' : ''),
      'step-label',
    ),
    document.createTextNode(c.markdown.split('## Expected Outcome').at(-1).trim().replace(/^-\s*/, '')),
  );
  right.append(expected);
  layout.append(left, right);
  panel.append(layout);
  const calls = el('section', '', 'traffic');
  const h = el('div', '', 'split');
  h.append(
    el('h3', 'Arex deliveries'),
    button(
      'View injection ↗',
      () => {
        tab = 2;
        file = 'injection';
        render();
      },
      'text-button',
    ),
  );
  calls.append(h);
  for (const call of r.calls)
    calls.append(
      requestRow(call.method, call.path, call.outcome === 'timeout' ? (call.phase || '') + ' timeout' : call.outcome),
    );
  left.append(calls);
}
function highlight(query) {
  const lines = Array.from($('code-source').children);
  const found = lines.find((line) => line.textContent.includes('function ' + query + '('));
  if (found) {
    found.classList.add('match');
    $('code-source').scrollTop = Math.max(0, found.offsetTop - 32);
  }
}
function code(panel) {
  const c = test(),
    toolbar = el('div', '', 'code-tools'),
    modes = el('div', '', 'code-modes');
  for (const [key, name] of [
    ['driver', 'Playwright'],
    ['injection', 'Arex injection'],
  ]) {
    const b = button(name, () => {
      file = key;
      render();
    });
    checkbox(b, file === key);
    modes.append(b);
  }
  const search = el('input');
  search.id = 'code-search';
  search.placeholder = 'Find in file';
  search.type = 'search';
  search.setAttribute('aria-label', 'Find in file');
  const pre = el('pre');
  pre.id = 'code-source';
  pre.tabIndex = 0;
  pre.replaceChildren(...c[file].split('\n').map(codeLine));
  let pos = 0;
  const find = () => {
    const q = search.value.toLowerCase();
    let first;
    const hits = Array.from(pre.children).filter((line) => {
      const found = q && line.textContent.toLowerCase().includes(q);
      line.classList.toggle('match', !!found);
      return found;
    });
    if (hits.length) {
      first = hits[pos % hits.length];
      pre.scrollTop = Math.max(0, first.offsetTop - 34);
    }
  };
  search.oninput = () => {
    pos = 0;
    find();
  };
  search.onkeydown = (e) => {
    if (e.key === 'Enter') {
      pos++;
      find();
    }
  };
  const copy = button(
    'Copy',
    async () => {
      try {
        await navigator.clipboard.writeText(c[file]);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Select the code to copy';
      }
    },
    'btn',
  );
  copy.prepend(icon('copy'));
  toolbar.append(modes, el('span', file === 'driver' ? 'driver.mjs' : 'case.injection.ts', 'mono'), search, copy);
  panel.append(toolbar, pre);
}
function trace(panel) {
  const r = run();
  const browser = el('section', '', 'trace-block');
  browser.append(el('h3', 'Browser responses'));
  for (const e of r.responses) browser.append(requestRow('HTTP', e.path, e.status));
  const calls = el('section', '', 'trace-block');
  calls.append(el('h3', 'Java deliveries · ' + r.calls.length + ' verified'));
  r.calls.forEach((call, i) => {
    const row = el('details');
    const summary = el('summary', i + 1 + '. ' + call.operation);
    summary.append(
      requestRow(call.method, call.path, call.outcome === 'timeout' ? (call.phase || '') + ' timeout' : call.outcome),
    );
    row.append(summary, el('p', 'Selected and delivered SHA-256 match · ' + call.hash));
    calls.append(row);
  });
  const browserTrace = el('details');
  browserTrace.append(el('summary', 'Browser trace digest'), el('p', r.trace));
  calls.append(browserTrace);
  panel.append(browser, calls);
  if (r.exception) panel.append(el('div', r.exception, 'error'));
}
$('query').oninput = historyList;
$('menu').append(icon('menu'));
$('menu').onclick = () => $('history').classList.toggle('open');
$('query').before(icon('search'));
if (location.pathname.startsWith('/qa/workspace/')) {
  document.body.classList.add('embedded');
  window.addEventListener('pagehide', releaseRecording);
  if (parent === window) {
    const id = location.pathname.split('/')[4];
    location.replace('/explorer?twright=runs' + (/^[a-f0-9]{32}$/.test(id) ? '&run=' + id : ''));
  } else {
    window.mountTwright = (host) => {
      blackbox = host;
      const all = $('empty').querySelector('a');
      all.href = runHref();
      all.target = '_top';
      const back = all.cloneNode();
      back.classList.add('return-runs');
      back.textContent = '← All runs';
      $('menu').after(back);
      all.hidden = true;
      start().catch(() => {
        $('main').hidden = false;
        empty('Could not load Twright', 'Reload Blackbox to try again.');
      });
      return loadRun;
    };
  }
} else {
  $('logout').append(icon('logout'));
  $('logout').onclick = async () => {
    await fetch('/session/logout', { method: 'POST' });
    location.reload();
  };
  $('login').onsubmit = async (e) => {
    e.preventDefault();
    const form = new FormData(e.target);
    const text = form.get('user') + ':' + form.get('password');
    const auth = btoa(String.fromCharCode(...new TextEncoder().encode(text)));
    const reply = await fetch('/session', { method: 'POST', headers: { Authorization: 'Basic ' + auth } });
    if (!reply.ok) {
      $('login-error').textContent =
        reply.status === 401 ? 'Incorrect username or password.' : 'Sign-in is unavailable. Reload to try again.';
      return;
    }
    e.target.reset();
    location.reload();
  };
  $('pair').onclick = async () => {
    clearInterval(authTimer);
    const result = await fetch('/session/request', { method: 'POST' });
    if (!result.ok) {
      $('login-error').textContent = 'Could not start sign-in.';
      return;
    }
    const { code } = await result.json();
    $('pairing').hidden = false;
    $('command').textContent = 'twright github dashboard --viewer viewer.json --approve ' + code;
    const expiry = Date.now() + 180000;
    authTimer = setInterval(async () => {
      if (Date.now() > expiry) {
        clearInterval(authTimer);
        $('pairing').hidden = true;
        $('login-error').textContent = 'Request expired. Start a new sign-in.';
        return;
      }
      if (await start()) $('pairing').hidden = true;
    }, 2500);
  };
  window.onpopstate = loadRun;
  start().catch(() => {
    signIn();
    $('login-error').textContent = 'Could not reach the dashboard. Try reloading.';
  });
}
