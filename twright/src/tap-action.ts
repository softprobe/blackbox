import type { Page } from 'playwright';
import { z } from 'zod';
import { FlowError } from './model.js';

export const tapSchema = z.object({
  kind: z.literal('tap'),
  role: z.enum(['button', 'link', 'tab']),
  name: z.string().min(1),
});
export type Tap = z.infer<typeof tapSchema>;

export async function beginTapCapture(page: Page): Promise<void> {
  await page.evaluate(() => {
    const key = Symbol.for('uwright.lastTap');
    if (!Reflect.has(document, key)) {
      const state: { last?: { role: string; name: string } } = {};
      Reflect.set(document, key, state);
      document.addEventListener(
        'click',
        (event) => {
          const target =
            event.target instanceof Element
              ? event.target.closest('button,a,[role="button"],[role="link"],[role="tab"]')
              : null;
          if (!target) return;
          const role =
            target.getAttribute('role') ||
            (target.tagName === 'BUTTON' ? 'button' : target.tagName === 'A' ? 'link' : '');
          const name = (target.getAttribute('aria-label') || target.textContent || '').replace(/\s+/g, ' ').trim();
          state.last = { role, name };
        },
        true,
      );
    }
    const state = Reflect.get(document, key);
    state.last = undefined;
  });
}

export async function captureTap(page: Page, summary: string): Promise<Tap | undefined> {
  const direct = /^tap (button|link|tab) ("(?:[^"\\]|\\.)*")$/.exec(summary);
  const point = /^tap the point \([^)]*\) on (?:node|button|link|tab) ("(?:[^"\\]|\\.)*")$/.exec(summary);
  const last = await page.evaluate(() => Reflect.get(document, Symbol.for('uwright.lastTap'))?.last);
  const match = direct ?? point;
  if (!match) return;
  let name: unknown;
  try {
    name = JSON.parse((direct ? match[2] : match[1])!);
  } catch {
    return;
  }
  const parsed = tapSchema.safeParse({ kind: 'tap', role: direct ? match[1] : last?.role, name });
  if (!parsed.success) return;
  const locator = page.getByRole(parsed.data.role, { name: parsed.data.name, exact: true });
  if (point && !last) return;
  if (last && (last.role !== parsed.data.role || last.name !== parsed.data.name)) return;
  if (last) {
    try {
      await locator.first().waitFor({ state: 'attached', timeout: 4000 });
    } catch {
      return;
    }
  }
  if ((await locator.count()) !== 1) return;
  const focused = await locator.evaluate((element) => element === document.activeElement);
  if (!focused) {
    if (!last || last.role !== parsed.data.role || last.name !== parsed.data.name) return;
  }
  return parsed.data;
}

export async function replayTap(page: Page, action: Tap): Promise<void> {
  const locator = page.getByRole(action.role, { name: action.name, exact: true });
  if ((await locator.count()) !== 1)
    throw new FlowError(
      'CACHE_STALE',
      `Target ${action.role} ${JSON.stringify(action.name)} is missing or ambiguous`,
      3,
    );
  try {
    await locator.click();
  } catch {
    throw new FlowError(
      'ACTION_UNCERTAIN',
      `Click may have been attempted on ${action.role} ${JSON.stringify(action.name)}; inspect the page before retrying`,
      3,
    );
  }
}
