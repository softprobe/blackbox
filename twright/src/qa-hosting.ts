import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export const dashboardId = (repository: string, head: string, run: string) =>
  digest([repository, head, run].join('/')).slice(0, 32);

export async function publisherConfig(repository: string, file: string) {
  const info = await lstat(file);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid!())
    throw Error('Use an owner-only recording publisher file.');
  return z
    .strictObject({
      repository: z.literal(repository),
      origin: z.string().refine((s) => URL.canParse(s) && new URL(s).protocol === 'https:' && new URL(s).origin === s),
      token: z.string().regex(/^[\w-]{32,128}$/),
    })
    .parse(JSON.parse(await readFile(file, 'utf8')));
}
export type LocalPublisher = {
  origin: string;
  token: string;
  request: (url: string, init: RequestInit) => Promise<Response>;
};
export async function hostVideos(directory: string, repository: string, file: string | LocalPublisher) {
  const { origin, token, request } =
    typeof file === 'string' ? { ...(await publisherConfig(repository, file)), request: fetch } : file;
  const links = [];
  const manifest = join(directory, 'videos.json');
  const saved = z.array(z.object({ run: z.number(), url: z.string(), published: z.number().optional() })).parse(
    JSON.parse(
      await readFile(manifest, 'utf8').catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return '[]';
        throw err;
      }),
    ),
  );

  const runs = (await readdir(directory, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && /^run-[1-9]\d*$/.test(d.name))
    .sort((a, b) => Number(a.name.slice(4)) - Number(b.name.slice(4)));
  for (const run of runs) {
    const path = join(directory, run.name, 'video.webm');
    const stat = await lstat(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (!stat) continue;
    if (!stat.isFile() || stat.size < 256 || stat.size > 24 * 1024 * 1024) throw Error('Unsupported recording.');
    const data = await readFile(path);
    if (data.readUInt32BE() !== 0x1a45dfa3) throw Error('Invalid recording.');
    const url = origin + '/watch/' + digest(data);
    for (const target of [url, url + '.webm']) {
      const response = await request(target, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (response.status !== 401) throw Error('Recording host must require sign-in.');
    }
    const n = Number(run.name.slice(4));
    const prior = saved.find((v) => v.url === url && v.run === n);
    if (prior?.published && Date.now() - prior.published < 3600000) {
      links.push(prior);
      continue;
    }
    const result = await request(url + '.webm', {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'video/webm' },
      body: new Uint8Array(data),
      redirect: 'error',
      signal: AbortSignal.timeout(90000),
    });
    if (result.status !== 201) throw Error('Recording upload failed (' + result.status + ').');
    links.push({ run: n, url, published: Date.now() });
  }
  await writeFile(manifest, JSON.stringify(links, null, 2) + '\n', { mode: 0o600 });
  return links.map(({ run, url }) => ({ run, url }));
}
