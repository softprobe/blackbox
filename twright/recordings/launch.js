// New QA run shares the Watch shell, source highlighter and reviewer session.
let controlState,
  pollTimer,
  pollVersion = 0,
  liveMode = 'markdown',
  displayedSource = '',
  displayedFrame = '',
  activityId = '',
  activities = [];
const liveId = () => selected().get('live');
const activeJob = (job) => job && ['running', 'queued', 'stopping'].includes(job.status);
const catalogTargets = () => controlState?.catalog.find((c) => c.repository === $('repository').value)?.targets ?? [];
const reviewTarget = () => blackbox?.location().searchParams.has('launch') && blackbox.review;
const repoTargets = () => reviewTarget() ? [reviewTarget()] : catalogTargets();
const publishing = () => reviewTarget() && $('publish').checked;
const revision = () => repoTargets().find((t) => t.kind === $('kind').value && t.ref === $('revision').value);
const strategyNotes = {
  extend:
    'Cursor checks existing coverage, reuses relevant regressions and writes new tests for gaps. Up to four scenarios.',
  explore: 'Cursor designs up to four scenarios from your instructions and the application source.',
  saved: 'Run the selected revision’s saved Twright regressions without generating new tests. Up to four scenarios.',
};
function strategyChanged() {
  const value = $('strategy').value;
  $('strategy-note').textContent = strategyNotes[value];
  $('goal-field').hidden = value === 'saved';
  $('goal').required = value !== 'saved';
}
function availability() {
  const online = controlState?.online && controlState.catalog?.length > 0;
  $('availability').classList.toggle('offline', !online);
  $('availability').textContent = online ? 'Cloud online' : 'Cloud offline';
  const target = revision();
  $('commit-label').textContent = target
    ? 'Commit ' + target.head.slice(0, 12) + ' · Verified again at launch'
    : online
      ? 'No matching targets.'
      : 'The cloud controller is unavailable.';
  const review = reviewTarget();
  const busy = activeJob(controlState?.job);
  const privateAllowed = !review || (!review.draft && catalogTargets().some((t) =>
    t.kind === review.kind && t.ref === review.ref && t.head === review.head));
  if (review) {
    $('commit-label').textContent = (review.draft ? 'Draft · ' : '') +
      'Head ' + review.head.slice(0, 12) + ' · Base ' + review.base.slice(0, 12);
    $('publish-note').textContent = busy ? 'Another run is active. Wait for it to finish.' :
      !privateAllowed && !publishing() ? 'This revision requires explicit publication to run.' :
      review.saved ? 'Run the saved tests and report their results.' :
      'Published reviews can also propose regression tests in a separate pull request.';
  }
  $('privacy').textContent = publishing() ? 'Visible to repository readers' : 'Private run · No repository changes';
  $('submit-run').textContent = publishing() ? 'Run and publish' : 'Start QA run';
  $('submit-run').disabled = !online || !target || busy || (!privateAllowed && !publishing());
}
function updateTargets(prefer) {
  const kind = $('kind').value;
  $('revision-label').textContent = kind === 'pr' ? 'Pull request' : 'Branch';
  const targets = repoTargets().filter((t) => t.kind === kind);
  $('revision').replaceChildren(...targets.map((t) => new Option(t.label, t.ref)));
  if (prefer && targets.some((t) => t.ref === prefer)) $('revision').value = prefer;
  updateStrategy();
  availability();
}
function updateStrategy() {
  const saved = revision()?.savedOnly || reviewTarget()?.saved;
  $('strategy').disabled = !!saved;
  if (saved) $('strategy').value = 'saved';
  strategyChanged();
}
function showForm() {
  const state = controlState;
  if (!state) return;
  const review = reviewTarget();
  if (!review && activeJob(state.job)) return follow(state.job.id);
  $('start-error').textContent = '';
  $('publish-field').hidden = !review;
  $('publish').checked = false;
  for (const field of ['repository', 'kind', 'revision']) $(field).disabled = !!review;
  const repos = review ? [review] : state.catalog;
  $('repository').replaceChildren(...repos.map((r) => new Option(r.repository, r.repository)));
  if (!review && repos.some((r) => r.repository === current?.repository)) $('repository').value = current.repository;
  $('kind').value = repoTargets().some((t) => t.kind === 'pr') ? 'pr' : 'branch';
  if (review) {
    $('strategy').value = review.saved ? 'saved' : 'extend';
    $('goal').value = 'Review the PR diff and CI results. Verify affected behavior and add or update regression tests where needed.';
  }
  updateTargets(review ? review.ref : current?.pr ? String(current.pr) : 'main');
  $('launch').showModal();
}
async function command(path, data) {
  const r = await request('/api/qa/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const result = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(result.error || 'Could not submit the request. Refresh the dashboard.');
  return result;
}
function follow(id) {
  $('history').classList.remove('open');
  navigate(runHref(null, '#live=' + id));
  loadRun();
}
function liveShell() {
  $('detail').hidden = true;
  $('empty').hidden = true;
  $('live').hidden = false;
  $('panel').replaceChildren();
  $('live-title').textContent = 'Starting QA run';
  $('activity').textContent = 'Connecting to Twright…';
  if (activityId !== liveId()) {
    activities = [];
    activityId = liveId();
    displayedFrame = '';
    displayedSource = '';
    liveMode = 'markdown';
    $('live-frame').removeAttribute('src');
    $('live-frame').hidden = true;
    $('waiting').hidden = false;
    $('live-code').hidden = true;
    for (const id of [
      'coverage',
      'scenarios',
      'timeline',
      'live-goal',
      'live-step',
      'live-revision',
      'live-caption',
      'live-phase',
      'elapsed',
      'waiting-title',
      'waiting-note',
    ])
      $(id).replaceChildren();
  }
  pollLive();
}
function renderLiveSource(probe) {
  $('live-code').hidden = !probe;
  if (!probe) {
    displayedSource = '';
    return;
  }
  const text = probe[liveMode];
  if (displayedSource === text) return;
  displayedSource = text;
  $('live-modes').replaceChildren();
  for (const [key, title] of [
    ['markdown', 'Markdown'],
    ['driver', 'Playwright'],
    ['injection', 'Arex injection'],
  ]) {
    const b = button(title, () => {
      liveMode = key;
      renderLiveSource(probe);
    });
    checkbox(b, key === liveMode);
    $('live-modes').append(b);
  }
  $('live-source').replaceChildren(...text.split('\n').map(codeLine));
  $('live-source').scrollTop = 0;
}
const timeLabel = (seconds) =>
  String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
function renderLive({ job, progress: p, online }) {
  if (!job || liveId() !== job.id) {
    $('live').hidden = true;
    empty('Live run unavailable', 'Check run history for completed recordings.');
    return;
  }
  if (job.status === 'complete' && job.result) {
    navigate(runHref(job.result.split('/')[2]), true);
    $('live').hidden = true;
    start().catch(() => empty('Run published', 'Reload to view the recording.'));
    return;
  }
  const active = activeJob(job);
  const stopping = job.status === 'stopping';
  const elapsed = timeLabel(Math.max(0, Math.floor((Date.now() - job.started) / 1000)));
  const message =
    !online && active
      ? 'Waiting for Twright'
      : stopping
        ? 'Stopping after the current operation…'
        : job.message || p.message || 'Waiting for Twright';
  document.title = (active ? 'Live · ' : '') + job.repository + ' · Twright QA';
  $('repo').replaceChildren(icon('folder'), document.createTextNode(job.repository));
  $('live-title').textContent = job.label;
  $('live-revision').textContent = job.repository + ' · ' + job.head.slice(0, 8);
  $('running-status').classList.toggle('offline', !active || !online);
  $('running-status').textContent = !active
    ? job.status === 'stopped'
      ? 'Stopped'
      : 'Blocked'
    : online
      ? 'Live'
      : 'Reconnecting';
  $('live-goal').textContent = job.goal;
  $('elapsed').textContent = active ? elapsed : '';
  $('activity').textContent = message;
  $('stop').hidden = !active;
  $('stop').disabled = stopping;
  const frame = p.frame || '';
  if (frame !== displayedFrame) {
    displayedFrame = frame;
    if (frame) $('live-frame').src = 'data:image/jpeg;base64,' + frame;
    else $('live-frame').removeAttribute('src');
  }
  $('live-frame').hidden = !frame;
  $('waiting').hidden = !!frame;
  $('waiting').querySelector('.ring').hidden = !active;
  $('waiting-title').textContent = active
    ? p.probe
      ? 'Preparing the sandbox'
      : job.strategy === 'saved'
        ? 'Loading saved tests'
        : 'Cursor Cloud Agent'
    : 'Investigation ended';
  $('waiting-note').textContent = active ? 'The live browser will appear when Playwright starts.' : message;
  $('live-caption').textContent = 'Playwright sandbox' + (p.attempt ? ' · Attempt ' + p.attempt : '');
  $('live-phase').textContent = frame ? 'Live preview' : '';
  $('live-step').textContent = p.step && p.probe ? p.step + '. ' + p.probe.steps[p.step - 1] : '';
  const suite = p.suite ?? [];
  $('suite-count').textContent = suite.length + ' planned';
  $('coverage').textContent =
    p.discovered === undefined ? '' : p.discovered + ' existing ' + (p.discovered === 1 ? 'test' : 'tests') + ' found';
  $('scenarios').replaceChildren();
  suite.forEach((item, i) => {
    const row = el('article', '', item.status === 'failed' ? 'failed' : i === p.active ? 'active' : '');
    const status = item.status[0].toUpperCase() + item.status.slice(1);
    row.append(
      el('div', (item.source === 'Cursor' ? 'New · Cursor' : 'Saved regression') + ' · ' + status),
      el('b', i + 1 + '. ' + item.title),
    );
    $('scenarios').append(row);
  });
  if (activities.at(-1)?.message !== message) {
    if (p.events?.length)
      activities = p.events
        .filter((e) => e.message !== message)
        .map((e) => ({ elapsed: timeLabel(Math.max(0, Math.floor((e.at - job.started) / 1000))), message: e.message }));
    activities.push({ elapsed, message });
    $('timeline').replaceChildren(
      ...activities
        .slice(-12)
        .reverse()
        .map((e) => {
          const li = el('li');
          li.append(el('time', e.elapsed), el('span', e.message));
          return li;
        }),
    );
  }
  renderLiveSource(p.probe);
}
async function pollLive() {
  const version = ++pollVersion;
  clearTimeout(pollTimer);
  if ($('main').hidden) return;
  try {
    const response = await request('/api/qa');
    if (version !== pollVersion) return;
    if ([401, 403, 404].includes(response.status)) {
      $('new-run').hidden = true;
      $('resume').hidden = true;
      if (liveId()) {
        $('live').hidden = true;
        empty('Run operator access required', blackbox ? 'Ask a workspace administrator for access.' : 'Sign in with an authorized reviewer account.');
      }
      return;
    }
    if (!response.ok) throw Error();
    const state = await response.json();
    if (version !== pollVersion) return;
    controlState = state;
    $('new-run').hidden = !!activeJob(state.job);
    $('resume').hidden = !activeJob(state.job) || !!liveId();
    if ($('launch').open) {
      if (!$('repository').value && state.catalog.length) {
        $('repository').replaceChildren(...state.catalog.map((r) => new Option(r.repository, r.repository)));
        updateTargets();
      }
      availability();
    }
    if (liveId()) renderLive(state);
  } catch {
    if (liveId()) $('activity').textContent = 'Reconnecting to the live run…';
  }
  if (version === pollVersion)
    pollTimer = setTimeout(pollLive, liveId() && activeJob(controlState?.job) ? 320 : $('launch').open ? 3000 : 10000);
}
$('new-run').onclick = showForm;
$('resume').onclick = () => follow(controlState.job.id);
$('dismiss').onclick = () => $('launch').close();
$('repository').onchange = () => updateTargets();
$('kind').onchange = () => updateTargets();
$('launch').onclose = () => {
  if (reviewTarget()) blackbox.cancelReview();
};
$('publish').onchange = availability;
$('revision').onchange = () => {
  updateStrategy();
  availability();
};
$('strategy').onchange = strategyChanged;
$('launch-form').onsubmit = async (e) => {
  e.preventDefault();
  if ($('submit-run').disabled) return;
  $('submit-run').disabled = true;
  const target = revision(),
    strategy = $('strategy').value;
  try {
    const { id } = await command('start', {
      repository: $('repository').value,
      kind: target.kind,
      ref: target.ref,
      head: target.head,
      ...(publishing() ? { publish: true, base: target.base, draft: target.draft } : {}),
      strategy,
      goal: strategy === 'saved' ? 'Run saved regression tests' : $('goal').value.trim(),
    });
    $('launch').close();
    $('goal').value = '';
    follow(id);
  } catch (error) {
    $('start-error').textContent = error.message;
    availability();
  }
};
$('stop').onclick = async () => {
  $('stop').disabled = true;
  try {
    await command('stop', { id: liveId() });
    await pollLive();
  } catch (error) {
    $('activity').textContent = error.message;
    $('stop').disabled = false;
  }
};
