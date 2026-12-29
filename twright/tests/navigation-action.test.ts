import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { captureNavigation, replayNavigation } from '../src/navigation-action.js';

describe('navigation recording', () => {
  it('replays a same-origin URL and refuses secret or cross-origin targets', async () => {
    const server = createServer((_request, response) => {
      response.end('<h1>Destination</h1>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Server did not start');
    const base = `http://127.0.0.1:${address.port}/`,
      browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const action = captureNavigation('navigate to "/search?q=report"', base, {});
      expect(action).toEqual({ kind: 'navigate', path: '/search?q=report' });
      await replayNavigation(page, action!, base, 5000);
      expect(new URL(page.url()).pathname).toBe('/search');
      expect(captureNavigation('navigate to "https://other.test/"', base, {})).toBeUndefined();
      expect(
        captureNavigation('navigate to "/?token=secret%23value"', base, { TOKEN: 'secret#value' }),
      ).toBeUndefined();
      await expect(
        replayNavigation(page, { kind: 'navigate', path: '//other.test/' }, base, 5000),
      ).rejects.toMatchObject({ code: 'LOCK_INVALID' });
    } finally {
      await browser.close();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });
});
