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
const site = await read('site.mjs');
if (!site.includes('/* dashboard assets */ null')) throw Error('Missing dashboard assets');
const bundle = site.replace('/* dashboard assets */ null', () => JSON.stringify({ html, script }));
await mkdir(new URL('../dist/', import.meta.url), { recursive: true });
await writeFile(new URL('../dist/qa-site.mjs', import.meta.url), bundle);

// Compile the authenticated review shell with Watch branding. No local runner scripts are included.
const watchClient = (await read('review-watch.js'))
  .replace('/* watch tabs */', () => part('const tabs = document.querySelectorAll(".tab")', 'let generated, review'))
  .replace('/* watch code */', () => part('const source = $("#code-source")', 'function mode(active)'));
const reviewScript = watchClient + '\n' + (await read('reviews.js'));
const review = (await read('../src/templates/review.html'))
  .replace('<!-- watch styles -->', () => part('<style>', '</style>') + '</style>')
  .replace('<!-- watch brand -->', () => part('<div class="brand">', '<span class="divider">'))
  .replaceAll(
    '__TWRIGHT_FAVICON__',
    'data:image/svg+xml,' + encodeURIComponent((await read('../src/templates/favicon.svg')).trim()),
  )
  .replace('<!-- tabs -->', () => part('<div class="workspace-head">', '<div class="workspace-body">'))
  .replace('<!-- code viewer -->', () => part('<div class="code-tools">', '</pre>') + '</pre></div>')
  .replace('<!-- logs -->', () => part('<div class="lower">', '</section>'))
  .replace('/* review */', () => reviewScript);
await mkdir(new URL('../dist/templates/', import.meta.url), { recursive: true });
await writeFile(new URL('../dist/templates/review.html', import.meta.url), review);
