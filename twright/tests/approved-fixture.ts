import { approveOutcomes, outcomeRevision } from '../src/outcome-review.js';
import { loadWorkspace, parseSource } from '../src/workspace.js';

// Only approve the fixed fixture text. A mutation on disk must still be rejected.
export async function approveFixture(root: string, flow: string, source: string) {
  const expected = parseSource(flow, source).sections['expected outcome']!.map((item) => item.text);
  await approveOutcomes(await loadWorkspace(root), flow, outcomeRevision(flow, expected));
}
