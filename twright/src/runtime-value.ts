import type { Page } from 'playwright';
import { z } from 'zod';
import { FlowError } from './model.js';

// A selector is stored in the plan; the value it resolves is never stored there.
export const runtimeValueSourceSchema = z.object({
  role: z.enum(['heading', 'textbox', 'combobox', 'link', 'button', 'status', 'cell', 'row', 'listitem']),
  name: z.string().optional(),
  level: z.number().int().min(1).max(6).optional(),
  value: z.enum(['text', 'input']),
});
export type RuntimeValueSource = z.infer<typeof runtimeValueSourceSchema>;

export async function readRuntimeValue(page: Page, source: RuntimeValueSource): Promise<string> {
  if (source.level !== undefined && source.role !== 'heading')
    throw new FlowError('VALUE_SOURCE_INVALID', 'Heading level requires a heading source');
  const locator = page.getByRole(source.role, {
    ...(source.name === undefined ? {} : { name: source.name, exact: true }),
    ...(source.level === undefined ? {} : { level: source.level }),
  });
  try {
    await locator.waitFor({ state: 'visible', timeout: 10_000 });
  } catch {
    throw new FlowError('VALUE_SOURCE_UNAVAILABLE', 'Value source is missing, hidden, or ambiguous');
  }
  if ((await locator.count()) !== 1)
    throw new FlowError('VALUE_SOURCE_UNAVAILABLE', 'Value source is missing, hidden, or ambiguous');
  if (source.value === 'input') {
    const kind = await locator.evaluate((element) => ({ tag: element.tagName, type: element.getAttribute('type') }));
    if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(kind.tag) || kind.type?.toLowerCase() === 'password')
      throw new FlowError('VALUE_SOURCE_INVALID', 'Value source is not a permitted input');
  }
  const value = (source.value === 'input' ? await locator.inputValue() : await locator.textContent())?.trim();
  if (!value || value.length > 4096) throw new FlowError('VALUE_SOURCE_INVALID', 'Value is empty or too long');
  return value;
}

export function assertRuntimeValue(expected: string, actual: string): void {
  if (expected !== actual) throw new FlowError('VALUE_MISMATCH', 'Observed value differs from the captured value');
}
