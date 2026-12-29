import type { Page } from 'playwright';
import { z } from 'zod';
import { FlowError } from './model.js';

export const navigationSchema = z.object({ kind: z.literal('navigate'), path: z.string().startsWith('/') });
export type Navigation = z.infer<typeof navigationSchema>;

export function captureNavigation(
  summary: string,
  baseUrl: string,
  secrets: Record<string, string>,
  actualUrl?: string,
): Navigation | undefined {
  const match = /^navigate to ("(?:[^"\\]|\\.)*")$/.exec(summary);
  if (!match) return;
  try {
    const raw: unknown = JSON.parse(match[1]!);
    if (typeof raw !== 'string') return;
    const base = new URL(baseUrl),
      target = new URL(raw, base);
    if (target.origin !== base.origin || target.username || target.password) return;
    const value = `${target.pathname}${target.search}${target.hash}`;
    const actual = actualUrl ?? '';
    const decoded = decodeURIComponent(`${value}\n${actual}`);
    if (/\[REDACTED|<secret:/i.test(value)) return;
    if (
      Object.values(secrets).some(
        (secret) =>
          secret &&
          (value.includes(secret) ||
            value.includes(encodeURIComponent(secret)) ||
            actual.includes(secret) ||
            actual.includes(encodeURIComponent(secret)) ||
            decoded.includes(secret)),
      )
    )
      return;
    return { kind: 'navigate', path: value };
  } catch {
    return;
  }
}

export async function replayNavigation(
  page: Page,
  action: Navigation,
  baseUrl: string,
  timeout: number,
): Promise<void> {
  const base = new URL(baseUrl),
    target = new URL(action.path, base);
  if (target.origin !== base.origin || target.username || target.password)
    throw new FlowError('LOCK_INVALID', 'Recorded navigation leaves the configured origin', 3);
  try {
    await page.goto(target.href, { waitUntil: 'load', timeout });
  } catch {
    throw new FlowError('ACTION_UNCERTAIN', 'Navigation may have been attempted; inspect the page before retrying', 3);
  }
}
