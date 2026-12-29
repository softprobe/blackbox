import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { assertRuntimeValue, readRuntimeValue } from '../src/runtime-value.js';

describe('runtime values', () => {
  it('captures current text and detects a change without embedding either value in errors', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<h1>Record A</h1>');
      const source = { role: 'heading', value: 'text' } as const;
      const first = await readRuntimeValue(page, source);
      await page.setContent('<h1>Record B</h1>');
      const second = await readRuntimeValue(page, source);
      expect(() => assertRuntimeValue(first, first)).not.toThrow();
      expect(() => assertRuntimeValue(first, second)).toThrow('Observed value differs from the captured value');
      try {
        assertRuntimeValue(first, second);
      } catch (error) {
        expect(String(error)).not.toContain('Record A');
        expect(String(error)).not.toContain('Record B');
      }
    } finally {
      await browser.close();
    }
  });

  it('rejects ambiguous and password sources', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<h1>A</h1><h1>B</h1><label>Secret<input type="password" value="private"></label>');
      await expect(readRuntimeValue(page, { role: 'heading', value: 'text' })).rejects.toMatchObject({
        code: 'VALUE_SOURCE_UNAVAILABLE',
      });
      await expect(readRuntimeValue(page, { role: 'textbox', name: 'Secret', value: 'input' })).rejects.toMatchObject({
        code: 'VALUE_SOURCE_INVALID',
      });
    } finally {
      await browser.close();
    }
  });

  it('distinguishes headings by level', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<h1>Record</h1><h2>Details</h2>');
      await expect(readRuntimeValue(page, { role: 'heading', level: 1, value: 'text' })).resolves.toBe('Record');
      await expect(readRuntimeValue(page, { role: 'button', level: 1, value: 'text' })).rejects.toMatchObject({
        code: 'VALUE_SOURCE_INVALID',
      });
    } finally {
      await browser.close();
    }
  });
});
