import { expect, it, vi } from 'vitest';
import { validateProbe } from '../src/github-qa.js';
import { propose, regressionFiles } from '../src/qa-regression.js';

const head = 'a'.repeat(40);
const directory = 'twright/regressions/' + 'f'.repeat(16);
const scenario = (label: string) =>
  validateProbe({
    markdown:
      '---\nname: Open receipt\n---\n\n## Steps\n1. Open the confirmation.\n\n## Expected Outcome\n- Show ' +
      label +
      '.',
    visible: label,
    driver: 'export async function open() {}',
    injection: 'export function handle() {}',
    handlers: ['open'],
    deliveries: [{ operation: 'lookup', outcome: 200 }],
  });

function repo() {
  const existing = regressionFiles(scenario('Confirmation'));
  const query = vi.fn(async (path: string, method?: string, _body?: unknown): Promise<unknown> => {
    for (const [name, body] of Object.entries(existing)) {
      if (path === '/contents/' + directory + '/' + name + '?ref=' + head)
        return { type: 'file', encoding: 'base64', content: Buffer.from(body).toString('base64') };
    }
    if (path.startsWith('/pulls?') || path.startsWith('/git/matching-refs/heads/')) return [];
    if (path === '/git/commits/' + head) return { tree: { sha: head } };
    if (method === 'POST' && path === '/pulls') return { number: 52 };
    if (method === 'POST' && ['/git/trees', '/git/commits', '/git/refs'].includes(path)) return { sha: 'd'.repeat(40) };
    throw Error('Unexpected request ' + path);
  });
  return query;
}

it('proposes edits at the selected directory alongside new cases, without writing to the reviewed branch', async () => {
  const query = repo();
  const edited = scenario('Order confirmation');
  expect(
    await propose(
      query,
      'org/shop',
      51,
      head,
      'feature',
      [edited, scenario('Gift receipt')],
      'https://qa.example/runs/1',
      [directory, null],
    ),
  ).toBe(52);
  const post = (path: string) => query.mock.calls.find(([p, m]) => p === path && m === 'POST')?.[2];
  const tree = post('/git/trees') as { tree: { path: string; content: string }[] };
  const files = tree.tree.filter((f) => f.path.startsWith(directory + '/'));
  expect(Object.fromEntries(files.map((f) => [f.path.slice(directory.length + 1), f.content]))).toEqual(
    regressionFiles(edited),
  );
  expect(new Set(tree.tree.map((f) => f.path)).size).toBe(8);
  expect(post('/git/commits')).toMatchObject({ parents: [head] });
  expect(post('/git/refs')).toMatchObject({ ref: expect.stringMatching(/^refs\/heads\/twright\/regression-51-/) });
  expect(post('/pulls')).toMatchObject({
    base: 'feature',
    body: expect.stringContaining('Update `' + directory + '`'),
  });
});

it('rejects duplicate, missing, unknown or unsafe destinations before any writes', async () => {
  for (const updates of [
    [directory, directory],
    [],
    ['twright/regressions/' + 'b'.repeat(16), null],
    ['../.github/workflows', null],
  ]) {
    const query = repo();
    await expect(
      propose(
        query,
        'org/shop',
        51,
        head,
        'feature',
        [scenario('A'), scenario('B')],
        'https://qa.example/runs/1',
        updates,
      ),
    ).rejects.toThrow();
    expect(query.mock.calls.every(([, method]) => !method)).toBe(true);
  }
});
