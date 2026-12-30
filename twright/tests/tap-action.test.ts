import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { beginTapCapture, captureTap, replayTap } from '../src/tap-action.js';

describe('tap recording', () => {
  it('records a uniquely focused control that matches the reported action', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<button onclick="this.dataset.clicked=\'yes\'">Run query</button>');
      await page.getByRole('button', { name: 'Run query' }).click();
      expect(await captureTap(page, 'tap button "Other"')).toBeUndefined();
      const action = await captureTap(page, 'tap button "Run query"');
      expect(action).toEqual({ kind: 'tap', role: 'button', name: 'Run query' });
      await page
        .getByRole('button', { name: 'Run query' })
        .evaluate((element) => delete (element as HTMLElement).dataset.clicked);
      await replayTap(page, action!);
      expect(await page.getByRole('button', { name: 'Run query' }).getAttribute('data-clicked')).toBe('yes');
      await page.setContent('<button>Run query</button><button>Run query</button>');
      await expect(replayTap(page, action!)).rejects.toMatchObject({ code: 'CACHE_STALE' });
    } finally {
      await browser.close();
    }
  });
  it('records the actual click when the application moves focus away', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<button onclick="this.blur()">Run query</button>');
      await beginTapCapture(page);
      await page.getByRole('button', { name: 'Run query' }).click();
      expect(await captureTap(page, 'tap button "Run query"')).toEqual({
        kind: 'tap',
        role: 'button',
        name: 'Run query',
      });
      expect(await captureTap(page, 'tap button "Other"')).toBeUndefined();
    } finally {
      await browser.close();
    }
  });
  it('converts a point click to a unique semantic target only when the observed click matches', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<button aria-label="Sessions">Sessions</button>');
      await beginTapCapture(page);
      const box = await page.getByRole('button', { name: 'Sessions' }).boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
      expect(await captureTap(page, 'tap the point (65, 137) on node "Sessions"')).toEqual({
        kind: 'tap',
        role: 'button',
        name: 'Sessions',
      });
      expect(await captureTap(page, 'tap the point (65, 137) on node "Other"')).toBeUndefined();
    } finally {
      await browser.close();
    }
  });
});
