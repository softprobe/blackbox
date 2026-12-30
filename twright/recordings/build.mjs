import { mkdir, readFile, writeFile } from 'node:fs/promises';
const read = (name) => readFile(new URL(name, import.meta.url), 'utf8');
const watch = await read('../src/templates/watch.html');
const part = (start, end) => {
  const a = watch.indexOf(start);
  const b = watch.indexOf(end, a);
  if (a < 0 || b < 0) throw Error('Missing Twright Watch component ' + start);
  return watch.slice(a, b);
};
const launch = await read('launch.html'),
  styles = await read('launch.css');
const html = (await read('dashboard.html'))
  .replace('<!-- launch -->', () => launch)
  .replace('/* launch styles */', () => styles)
  .replace('<!-- watch styles -->', () => part('<style>', '</style>') + '</style>')
  .replace('<!-- watch brand -->', () => part('<div class="brand">', '<span class="divider">'))
  .replaceAll(
    '__TWRIGHT_FAVICON__',
    'data:image/svg+xml,' + encodeURIComponent((await read('../src/templates/favicon.svg')).trim()),
  );
const script =
  part('const element = (tag, text, className', 'let matches = []') +
  (await read('dashboard.js')) +
  '\n' +
  (await read('launch.js'));
const control = await read('control.mjs');
const worker = (await read('worker.mjs')).replace("export { QaControl } from './control.mjs';", () => control);
if (!worker.includes('/* dashboard assets */ null')) throw Error('Missing Worker assets');
const bundle = worker.replace('/* dashboard assets */ null', () => JSON.stringify({ html, script }));
await mkdir(new URL('../dist/', import.meta.url), { recursive: true });
await writeFile(new URL('../dist/qa-worker.mjs', import.meta.url), bundle);
