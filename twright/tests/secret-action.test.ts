import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { captureLiteralFill, captureSecretFill, replayLiteralFill, replaySecretFill } from '../src/secret-action.js';

describe('secret fill recording', () => {
  it('records a unique field and secret reference, then replays without storing the value', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<label>Password <input type="password"></label>');
      const value = 'synthetic-secret-value';
      await page.getByLabel('Password').fill(value);
      const recording = await captureSecretFill(page, { TEST_PASSWORD: value });
      expect(recording).toEqual({
        kind: 'fill-secret',
        secret: 'TEST_PASSWORD',
        target: { by: 'label', value: 'Password' },
      });
      expect(JSON.stringify(recording)).not.toContain(value);
      await page.reload();
      await page.setContent('<label>Password <input type="password"></label>');
      await replaySecretFill(page, recording!, { TEST_PASSWORD: value });
      expect(await page.getByLabel('Password').inputValue()).toBe(value);
      await page.setContent('<label>Password <input></label><label>Password <input></label>');
      await expect(replaySecretFill(page, recording!, { TEST_PASSWORD: value })).rejects.toMatchObject({
        code: 'CACHE_STALE',
      });
    } finally {
      await browser.close();
    }
  });
  it('does not record an ambiguous or unlabelled secret field', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<input type="password">');
      await page.locator('input').fill('secret-value');
      expect(await captureSecretFill(page, { TEST_PASSWORD: 'secret-value' })).toBeUndefined();
      await page.setContent('<label>Password <input type="password"></label>');
      await page.getByLabel('Password').fill('secret-value');
      expect(await captureSecretFill(page, { FIRST: 'secret-value', SECOND: 'secret-value' })).toBeUndefined();
    } finally {
      await browser.close();
    }
  });
  it('records and replays a uniquely targeted literal only when it is an authored value', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<label>Query <textarea></textarea></label>');
      await page.getByLabel('Query').fill('{}');
      expect(await captureLiteralFill(page, ['unrelated'], {})).toBeUndefined();
      const recording = await captureLiteralFill(page, ['{}'], {});
      expect(recording).toEqual({ kind: 'fill-literal', value: '{}', target: { by: 'label', value: 'Query' } });
      await page.getByLabel('Query').fill('old');
      await replayLiteralFill(page, recording!);
      expect(await page.getByLabel('Query').inputValue()).toBe('{}');
      expect(await captureLiteralFill(page, ['{}'], { SECRET: '{}' })).toBeUndefined();
    } finally {
      await browser.close();
    }
  });
});
