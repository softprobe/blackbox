// Shared Watch markup and keyboard navigation are inserted by recordings/build.mjs.
// No run, edit, proposal or local file handlers are loaded on the hosted page.
function connectWatch(item) {
  /* watch tabs */
  /* watch code */
  const files = Object.keys(item.files || {});
  const md = files.find((name) => name.endsWith('.flow.md'));
  const remaining = files.filter((name) => name !== md);
  $('#edit').hidden = !md;
  if (md) $('#editor').textContent = item.files[md];
  $('#generated-tab').hidden = !remaining.length;
  $('#generated-tab').textContent = item.framework === 'native' ? 'Test code' : 'Generated Code';
  for (const tab of tabs) tab.onclick = () => showTab(tab);
  if (!remaining.length) return;
  const groups = [
    ['Driver', (name) => /\.(mjs|ts|py|js|yaml)$/.test(name) && !name.endsWith('.injection.ts')],
    ['Arex injection TS', (name) => name.endsWith('.injection.ts')],
    ['Plan JSON', (name) => name.endsWith('.json')],
  ];
  const modes = $('.code-modes');
  for (const [title, test] of groups) {
    const paths = remaining.filter(test);
    if (!paths.length) continue;
    const button = node('button', title);
    button.onclick = () => {
      for (const segment of modes.children) segment.setAttribute('aria-pressed', String(segment === button));
      file.replaceChildren(...paths.map((path) => new Option(path, path)));
      file.onchange();
    };
    modes.append(button);
  }
  file.onchange = () => showSource(item.files[file.value]);
  modes.firstElementChild?.click();
}

function testURL(c, finding) {
  const query = new URLSearchParams({ case: c.id, version: c.version });
  if (c.run) query.set('run', c.run.id);
  if (c.run?.step) query.set('step', String(c.run.step));
  if (finding) query.set('finding', finding);
  return '/qa/watch/' + id + '?' + query;
}

function watchPlan(item) {
  const { run, steps } = item;
  const plan = node('ol');
  plan.id = 'plan';
  const planBody = node('div.plan-body', plan);
  const stepsText = run?.actions || [];
  const entries = stepsText.map((text, i) => ({
    text,
    step: i + 1,
    status: steps?.[i]?.status,
    line: steps?.[i]?.line,
  }));
  if (run && !entries.some((e) => e.step === run.step)) entries.push({ text: run.expected, status: item.status });
  const current = node('div');
  const buttons = [];
  let primary;
  for (const entry of entries) {
    const title = entry.step ? 'Step ' + entry.step : 'Expected outcome';
    const status = entry.status;
    const step = node(
      'button.step',
      node('span.dot', entry.step || '•'),
      node(
        'span.step-copy',
        node('span.step-label', title, status ? ' · ' + label(status) : ''),
        node('span.step-text', entry.text),
      ),
    );
    if (status) step.classList.add(status);
    step.onclick = () => {
      buttons.forEach((b) => b.removeAttribute('aria-current'));
      step.setAttribute('aria-current', 'step');
      current.replaceChildren(spread(node('h2', title), status ? badge(status) : undefined), node('p', entry.text));
      if (entry.line) current.append(note('Markdown line ', entry.line));
      if (entry.step && entry.step === run.step) current.append(node('p', node('strong', 'Expected · '), run.expected));
      if (!entry.step || entry.step === run.step) current.append(node('p', node('strong', 'Observed · '), run.actual));
    };
    buttons.push(step);
    if (entry.step === run.step || !entry.step) primary = step;
    plan.append(node('li', step));
  }
  if (!entries.length) current.append(note(item.blocked || item.reason));
  const panel = node('section.card', node('div.plan-head', node('h2', 'Test plan')), planBody);
  panel.hidden = !entries.length;
  return {
    panel,
    current,
    focus() {
      primary?.click();
      if (primary?.classList.contains('failed')) {
        primary.focus({ preventScroll: true });
        primary.scrollIntoView({ block: 'nearest' });
      }
    },
  };
}

async function showWatch() {
  const query = new URLSearchParams(location.search);
  const route = '/qa/api/watch/' + id;
  const data = await api(route + location.search);
  const { item, repository, pr, head, cases } = data;
  const origin = query.get('finding') || query.get('from');
  const back =
    base +
    '/' +
    id +
    (origin ? '?finding=' + encode(origin) + '&focus=' + encode(query.get('focus') || item.id) : '#cases');
  const browser = browserList(cases, (c) => {
    let href = testURL(c);
    if (origin) href += '&from=' + encode(origin) + '&focus=' + encode(query.get('focus') || item.id);
    const row = link(href, line(badge(c.status), label(c.change)), node('span', c.title));
    if (c.id === item.id) row.setAttribute('aria-current', 'page');
    row.className = 'case-link';
    return row;
  });
  const list = node('details.card.case-list', node('summary', 'Test cases · ', cases.length), browser);
  list.open = innerWidth > 960;
  const plan = watchPlan(item);
  const workspace = $('#watch-workspace').content.cloneNode(true);
  document.title = item.title + ' · Twright Watch';
  main.classList.add('watch');
  main.replaceChildren(
    spread(
      line(
        link(back, origin ? '← Back to bug report' : '← Test cases'),
        repository + ' #' + pr,
        node('code', short(head)),
      ),
      line('Twright Watch · Read-only'),
    ),
    node('h1', item.title),
    line(
      badge(item.status),
      item.id + ' · ' + item.framework + ' · Version',
      node('code', short(item.version)),
      item.run && '· Run',
      item.run && node('code.execution', item.run.id),
    ),
    node('div.watch-grid', list, plan.panel, workspace),
  );
  connectWatch(item);
  const logs = $('#logs');
  logs.textContent = item.logs?.join('\n') || 'No run logs available.';
  $('.lower details').open = item.status === 'failed';
  $('#status').textContent = label(item.status);
  $('#status').classList.add(item.status);
  const live = $('#live-panel');
  live.append(plan.current);
  const media = div();
  media.className = 'space';
  live.append(media);
  if (data.explorer) {
    const anchor = link(data.explorer, 'Open span in Blackbox ↗');
    anchor.rel = 'noopener noreferrer';
    anchor.target = '_blank';
    live.append(anchor);
  }
  if (item.run?.url) live.append(external(item.run.url, 'View CI job'));
  if (data.recording) {
    const video = Object.assign(node('video'), {
      controls: true,
      preload: 'metadata',
      src: route + '/video' + location.search,
    });
    video.setAttribute('aria-label', 'Run recording');
    video.onerror = () => video.replaceWith(note('Recording unavailable.'));
    media.append(video);
    $('#live-tab').textContent = 'Replay';
  } else if (data.live) {
    const screen = Object.assign(node('img'), { alt: 'Live application under test' });
    const state = note('Waiting for a live frame…');
    media.append(state, screen);
    screen.hidden = true;
    async function refresh() {
      if (!document.hidden) {
        try {
          const event = await api(route + '/live' + location.search);
          state.textContent = event.message || 'Live';
          if (event.frame) {
            screen.src = 'data:image/jpeg;base64,' + event.frame;
            screen.hidden = false;
          }
        } catch {
          media.replaceChildren(note('Live view ended.'));
          return updateSelection();
        }
      }
      setTimeout(refresh, 1500);
    }
    refresh();
  } else {
    $('#live-tab').textContent = 'Run details';
    media.append(note('No recording available.'));
    if (['pending', 'running'].includes(item.status)) setTimeout(updateSelection, 5000);
  }
  async function updateSelection() {
    try {
      const suite = await api(route);
      const c = suite.cases.find((c) => c.id === item.id && c.version === item.version);
      if (!c) return unavailable();
      if (c.status !== item.status || c.run?.id !== item.run?.id) location.replace(testURL(c));
      else setTimeout(updateSelection, 5000);
    } catch {
      unavailable();
    }
  }
  if (!data.source) $('#logs').textContent = 'Source access is required to inspect logs.';
  plan.focus();
}
