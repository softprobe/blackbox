import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { withFavicon } from '../src/favicon.js';

describe('favicon', () => {
  it('inlines the Softprobe SVG into every placeholder', async () => {
    const svg = (await readFile(new URL('../src/templates/favicon.svg', import.meta.url), 'utf8')).trim();
    const href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    expect(await withFavicon('<link href="__TWRIGHT_FAVICON__" /><img src="__TWRIGHT_FAVICON__" />')).toBe(
      `<link href="${href}" /><img src="${href}" />`,
    );
    expect(svg).toContain('aria-label="Softprobe"');
  });

  it('leaves HTML unchanged when the placeholder is absent', async () => {
    expect(await withFavicon('<title>Twright</title>')).toBe('<title>Twright</title>');
  });
});
