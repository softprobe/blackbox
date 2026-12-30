import { lstat, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

type Code = { driver: string; injection: string };
export type Recording = {
  title: string;
  status: string;
  repeat?: boolean;
  poster?: boolean;
  run?: number;
  code?: Code;
};

function escape(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Local-only. The check publisher must never receive video paths or video bytes.
export async function saveRecording(
  root: string,
  rows: Recording[],
  title: string,
  status: string,
  repeat = false,
  run = rows.length + 1,
  code?: Code,
) {
  const path = join(root, 'run-' + run, 'video.webm');
  const info = await lstat(path);
  if (!info.isFile() || info.size < 256) throw Error('Missing or incomplete recording.');
  const handle = await open(path, 'r');
  try {
    const header = Buffer.alloc(4);
    await handle.read(header);
    if (header.toString('hex') !== '1a45dfa3') throw Error('Expected a WebM recording.');
  } finally {
    await handle.close();
  }
  const poster = await lstat(join(root, 'run-' + run, 'poster.jpg')).then(
    (s) => s.isFile(),
    () => false,
  );
  rows.push({ title, status, repeat, poster, run, code });
  const cards = rows.map((row, i) => {
    const dir = 'run-' + (row.run ?? i + 1);
    const previous = rows[i - 1];
    const label = row.repeat
      ? 'Reproduction'
      : previous?.status === 'repair' && previous.title === row.title
        ? 'Repaired driver'
        : 'First attempt';
    return `<article>
<header><span>Run ${String(row.run ?? i + 1).padStart(2, '0')} · ${label}</span><strong>${escape(row.status)}</strong></header>
<h2>${escape(row.title)}</h2>
<video controls playsinline preload="metadata" ${row.poster ? 'poster="' + dir + '/poster.jpg"' : ''} src="${dir}/video.webm"></video>
<footer><a href="${dir}/video.webm">Open video</a> <a href="${dir}/scenario.md">Markdown</a> <a href="${dir}/execution.json">Evidence</a></footer>
${
  row.code
    ? `<details><summary>Playwright driver</summary><pre>${escape(row.code.driver)}</pre></details>
<details><summary>Arex injection</summary><pre>${escape(row.code.injection)}</pre></details>`
    : ''
}
</article>`;
  });
  const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src 'self' file:; img-src 'self' file:; style-src 'unsafe-inline'">
<title>Twright QA recordings</title>
<style>
body{background:#f2f5f8;color:#14253a;font:16px/1.5 system-ui;max-width:1500px;margin:auto;padding:3vw}
h1{font-size:clamp(26px,3vw,40px);letter-spacing:-.04em;margin:.15em 0 .65em}
main{display:grid;gap:20px;grid-template-columns:repeat(auto-fit,minmax(min(510px,100%),1fr))}
article{background:#fff;box-shadow:0 2px 6px #1734520b;border:1px solid #dbe3ec;border-radius:15px;overflow:hidden;display:flex;flex-direction:column}
header,footer{display:flex;flex-wrap:wrap;gap:16px;padding:16px 20px;color:#51647b;font-size:14px}
header{justify-content:space-between;padding-bottom:0}strong{text-transform:capitalize;color:#713639}
h2{margin:8px 20px 20px;font-size:19px;line-height:1.35;letter-spacing:-.02em}
details{padding:0 20px 14px;min-width:0}summary{color:#1c529b;cursor:pointer;font-size:14px}pre{background:#eef3fa;padding:15px;border-radius:10px;white-space:pre-wrap;overflow-wrap:anywhere}
video{width:100%;background:#182031;margin-top:auto}
a{color:#1c529b;text-decoration-thickness:1px;text-underline-offset:4px}
</style><body><b>Twright QA</b><h1>Browser recordings</h1><main>${cards.join('\n')}</main></body></html>`;
  await writeFile(join(root, 'recordings.html'), html, { mode: 0o600 });
}
