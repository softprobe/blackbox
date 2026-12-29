import { expect, it } from 'vitest';
import { appManifest } from '../src/github-register.js';

it('requests a private installation with no webhook or administrative grants', () => {
  const m = appManifest('Softprobe Twright', 'http://127.0.0.1:1000/finish');
  expect(m.public).toBe(false);
  expect(m).not.toHaveProperty('hook_attributes');
  expect(m.default_permissions).toEqual({
    pull_requests: 'write',
    checks: 'write',
    actions: 'write',
    contents: 'write',
  });
  expect(m.redirect_url).toBe('http://127.0.0.1:1000/finish');
});

import { checkConclusion, selectPull } from '../src/github-app.js';

const sha = 'a'.repeat(40);
const pull = {
  state: 'open',
  number: 12,
  head: { sha, repo: { full_name: 'example/book' } },
  base: { sha: 'b'.repeat(40) },
};
it('pins the open PR head and refuses closed or fork targets', () => {
  expect(selectPull('example/book', pull)).toEqual({ sha, pr: 12 });
  expect(() => selectPull('example/book', { ...pull, state: 'closed' })).toThrow();
  expect(() => selectPull('other/repo', pull)).toThrow();
});
it('ties results to one installation dispatch and treats missing results as a blocker', () => {
  const request = {
    repository: 'example/book',
    sha,
    event: 'pull_request',
    pr: 12,
    runId: '44',
    attempt: '1',
    suiteSha: sha,
  };
  const job = { id: 44, run_attempt: 1, head_sha: sha, conclusion: 'success' };
  const report = {
    request,
    passed: true,
    results: [
      {
        flow: 'one',
        status: 'passed',
        passed: true,
        traceHash: sha + 'a'.repeat(24),
        items: [{ id: 'outcome', status: 'passed' }],
      },
    ],
  };
  expect(checkConclusion(request, job, report).conclusion).toEqual('success');
  expect(checkConclusion(request, { ...job, conclusion: 'failure' }, report).conclusion).toEqual('failure');
  expect(
    checkConclusion(
      request,
      { ...job, conclusion: 'failure' },
      { ...report, passed: false, results: [{ ...report.results[0], status: 'failed', passed: false }] },
    ).title,
  ).toContain('1 failed');
  for (const bad of [
    { ...report, request: { ...request, runId: '45' } },
    { ...report, results: [] },
    { ...report, results: [...report.results, ...report.results] },
  ])
    expect(() => checkConclusion(request, job, bad)).toThrow();
});
