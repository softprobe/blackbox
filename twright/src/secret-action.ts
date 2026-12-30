import type { Locator, Page } from 'playwright';
import { z } from 'zod';
import { FlowError } from './model.js';

export const secretFillSchema = z.object({
  kind: z.literal('fill-secret'),
  secret: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  parameter: z.string().min(1).optional(),
  target: z.discriminatedUnion('by', [
    z.object({ by: z.literal('label'), value: z.string().min(1) }),
    z.object({ by: z.literal('test-id'), value: z.string().min(1) }),
    z.object({ by: z.literal('placeholder'), value: z.string().min(1) }),
  ]),
});
export type SecretFill = z.infer<typeof secretFillSchema>;
export const literalFillSchema = secretFillSchema
  .omit({ secret: true, parameter: true, kind: true })
  .extend({ kind: z.literal('fill-literal'), value: z.string() });
export type LiteralFill = z.infer<typeof literalFillSchema>;

function locate(page: Page, target: SecretFill['target']): Locator {
  if (target.by === 'label') return page.getByLabel(target.value, { exact: true });
  if (target.by === 'test-id') return page.getByTestId(target.value);
  return page.getByPlaceholder(target.value, { exact: true });
}

async function focusedField(page: Page): Promise<{ value: string; target: SecretFill['target'] } | undefined> {
  const focus = page.locator(':focus');
  if ((await focus.count()) !== 1) return;
  const details = await focus.evaluate((element) => {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return undefined;
    return {
      value: element.value,
      labels: [...(element.labels ?? [])]
        .map((label) => label.textContent?.trim())
        .filter((text): text is string => !!text),
      ariaLabel: element.getAttribute('aria-label')?.trim(),
      testId: element.getAttribute('data-testid')?.trim(),
      placeholder: element.getAttribute('placeholder')?.trim(),
    };
  });
  if (!details) return;
  const candidates: SecretFill['target'][] = [];
  if (details.testId) candidates.push({ by: 'test-id', value: details.testId });
  for (const label of [...details.labels, ...(details.ariaLabel ? [details.ariaLabel] : [])])
    candidates.push({ by: 'label', value: label });
  if (details.placeholder) candidates.push({ by: 'placeholder', value: details.placeholder });
  for (const target of candidates) {
    const locator = locate(page, target);
    if ((await locator.count()) === 1 && (await locator.evaluate((element) => element === document.activeElement)))
      return { value: details.value, target };
  }
}

export async function captureSecretFill(page: Page, secrets: Record<string, string>): Promise<SecretFill | undefined> {
  const field = await focusedField(page);
  if (!field?.value) return;
  const matches = Object.entries(secrets).filter(([, value]) => value === field.value);
  if (matches.length === 1) return { kind: 'fill-secret', secret: matches[0]![0], target: field.target };
}

export async function captureLiteralFill(
  page: Page,
  allowed: string[],
  secrets: Record<string, string>,
): Promise<LiteralFill | undefined> {
  const field = await focusedField(page);
  if (!field || !allowed.includes(field.value)) return;
  if (
    Object.values(secrets).some(
      (secret) => secret && (field.value.includes(secret) || (field.value && secret.includes(field.value))),
    )
  )
    return;
  return { kind: 'fill-literal', value: field.value, target: field.target };
}

export async function replaySecretFill(page: Page, action: SecretFill, secrets: Record<string, string>): Promise<void> {
  const value = secrets[action.secret];
  if (!value) throw new FlowError('CONFIG_SECRET_MISSING', `Missing environment variable ${action.secret}`);
  const locator = locate(page, action.target);
  if ((await locator.count()) !== 1)
    throw new FlowError(
      'CACHE_STALE',
      `Secret field ${action.target.by} ${JSON.stringify(action.target.value)} is missing or ambiguous`,
      3,
    );
  try {
    await locator.fill(value);
    if ((await locator.inputValue()) !== value) throw new Error('Value did not match');
  } catch {
    throw new FlowError(
      'ACTION_UNCERTAIN',
      `Secret fill may have been attempted on ${action.target.by} ${JSON.stringify(action.target.value)}; inspect the page before retrying`,
      3,
    );
  }
}

export async function replayLiteralFill(page: Page, action: LiteralFill): Promise<void> {
  const locator = locate(page, action.target);
  if ((await locator.count()) !== 1)
    throw new FlowError(
      'CACHE_STALE',
      `Field ${action.target.by} ${JSON.stringify(action.target.value)} is missing or ambiguous`,
      3,
    );
  try {
    await locator.fill(action.value);
    if ((await locator.inputValue()) !== action.value) throw new Error('Value did not match');
  } catch {
    throw new FlowError(
      'ACTION_UNCERTAIN',
      `Fill may have been attempted on ${action.target.by} ${JSON.stringify(action.target.value)}; inspect the page before retrying`,
      3,
    );
  }
}
