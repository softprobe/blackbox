import { readFile } from 'node:fs/promises';

export async function withFavicon(html: string) {
  const svg = await readFile(new URL('./templates/favicon.svg', import.meta.url), 'utf8');
  return html.replaceAll('__UWRIGHT_FAVICON__', `data:image/svg+xml,${encodeURIComponent(svg.trim())}`);
}
