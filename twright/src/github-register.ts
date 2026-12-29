import { randomBytes } from 'node:crypto';
import { lstat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { z } from 'zod';

export function appManifest(name: string, callback: string) {
  return {
    name,
    url: 'https://github.com/softprobe/blackbox/tree/main/twright',
    public: false,
    description: 'Run reviewed Twright suites for PRs and manual revisions in isolated Actions workers.',
    redirect_url: callback,
    default_permissions: { pull_requests: 'write', checks: 'write', actions: 'write', contents: 'write' },
  };
}

export async function registerApp(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { owner: { type: 'string' }, name: { type: 'string' }, credentials: { type: 'string' } },
  });
  const owner = z
    .string()
    .regex(/^[a-zA-Z0-9-]+$/)
    .parse(values.owner);
  const name = z
    .string()
    .regex(/^[a-zA-Z0-9 -]{3,34}$/)
    .parse(values.name);
  const file = z.string().min(1).parse(values.credentials);
  await lstat(file).then(
    () => {
      throw Error('Use a new credentials path.');
    },
    (e) => {
      if (e.code !== 'ENOENT') throw e;
    },
  );
  const state = randomBytes(32).toString('hex');
  let origin = '',
    busy = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', origin);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; form-action https://github.com",
    );
    if (req.method !== 'GET' || 'http://' + req.headers.host !== origin || busy) {
      res.writeHead(403).end();
      return;
    }
    if (url.pathname === '/') {
      const manifest = JSON.stringify(appManifest(name, origin + '/finish'))
        .replaceAll('&', '&amp;')
        .replaceAll("'", '&#39;');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<h1>Register ' +
          name +
          '</h1><p>Private GitHub App for ' +
          owner +
          '</p><form action="https://github.com/organizations/' +
          owner +
          '/settings/apps/new?state=' +
          state +
          '" method="post"><input type="hidden" name="manifest" value=\'' +
          manifest +
          "'><button>Continue to GitHub</button></form>",
      );
      return;
    }
    const code = url.searchParams.get('code');
    if (url.pathname !== '/finish' || !code || url.searchParams.get('state') !== state) {
      res.writeHead(404).end();
      return;
    }
    busy = true;
    try {
      const reply = await fetch('https://api.github.com/app-manifests/' + encodeURIComponent(code) + '/conversions', {
        method: 'POST',
        headers: { 'User-Agent': 'Twright', Accept: 'application/vnd.github+json' },
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
      if (!reply.ok) throw Error('Registration failed.');
      const data = z
        .object({
          id: z.int(),
          slug: z.string().regex(/^[a-z0-9-]+$/),
          pem: z.string().min(100),
          owner: z.object({ login: z.string() }),
        })
        .parse(await reply.json());
      if (data.owner.login.toLowerCase() !== owner.toLowerCase()) throw Error('Unexpected owner.');
      await writeFile(file, JSON.stringify({ appId: data.id, slug: data.slug, key: data.pem }), {
        mode: 0o600,
        flag: 'wx',
      });
      const install = 'https://github.com/apps/' + data.slug + '/installations/new';
      process.stdout.write('Registered ' + data.slug + '. Install at ' + install + '\n');
      res.writeHead(303, { Location: install }).end();
    } catch {
      process.exitCode = 1;
      res.writeHead(500).end('Registration failed. Check GitHub App settings before retrying.');
    } finally {
      server.close();
    }
  });
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('Could not open registration callback.');
    origin = 'http://127.0.0.1:' + addr.port;
    process.stdout.write('Open ' + origin + '/ to register ' + name + '\n');
  });
  setTimeout(() => {
    if (!busy) {
      server.close();
      process.exitCode = 1;
    }
  }, 600000).unref();
}
