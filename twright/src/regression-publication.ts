import { z } from 'zod';
import type { ReviewScope } from './qa-assessment.js';
import { digest } from './qa-hosting.js';
import { writeCases } from './qa-regression.js';
import { inventory, prefix, type Query } from './regression-manifest.js';
import type { StoredCase } from './regression-store.js';

export async function publishTests(
  scope: ReviewScope,
  changes: StoredCase[],
  query: Query,
  authorize: () => Promise<void>,
  url: string,
) {
  const { repository, pr, head, headRef } = scope;
  const current = await inventory(query, head);
  if (
    !changes.length ||
    changes.some(
      (item) =>
        item.change === 'existing' || !item.run || current.find((c) => c.id === item.id)?.version !== item.replaces,
    )
  )
    throw Error('The proposal no longer applies.');
  const files = changes.map(({ id, files }) => {
    const folder = prefix(id);
    const content = Object.fromEntries(
      Object.entries(files).map(([path, value]) => {
        if (!path.startsWith(folder) || !/^[\w.-]+$/.test(path.slice(folder.length))) throw Error('Invalid path');
        return [path.slice(folder.length), value];
      }),
    );
    return { directory: folder.slice(0, -1), content };
  });
  const id = digest(JSON.stringify(changes.map((c) => [c.id, c.version]).sort())).slice(0, 16);
  const body = [
    'Regression tests for #' + pr + ' at `' + head + '`. [Inspect test results](' + url + ').',
    ...changes.map((c) => '- `' + c.id + '` ' + c.status + ' · `' + c.version + '`'),
    'Review the assertions and code before merging. Use Replay in Twright to run the saved files without generation.',
  ].join('\n\n');
  const number = await writeCases(
    async (path, method, data) => {
      if (method) await authorize();
      return query(path, method, data);
    },
    repository,
    pr,
    head,
    headRef,
    files,
    id,
    body,
  );
  const pull = z
    .object({
      state: z.literal('open'),
      base: z.object({ ref: z.literal(headRef), sha: z.literal(head) }),
      head: z.object({ repo: z.object({ full_name: z.literal(repository) }), sha: z.string().regex(/^[a-f0-9]{40}$/) }),
    })
    .parse(await query('/pulls/' + number));
  const published = pull.head.sha;
  z.object({ parents: z.tuple([z.object({ sha: z.literal(head) })]) }).parse(await query('/git/commits/' + published));
  const versions = await inventory(query, published);
  if (changes.some((c) => versions.find((v) => v.id === c.id)?.version !== c.version))
    throw Error('Unverified proposal content.');
  return 'https://github.com/' + repository + '/pull/' + number;
}
