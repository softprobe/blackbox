import { expect, it } from 'vitest';
import worker from '../recordings/worker.mjs';
import { digest } from '../src/qa-hosting.js';

it('enforces separate publisher and viewer rights on HTML, ranges and raw bytes', async () => {
  const data = Buffer.alloc(512);
  data.writeUInt32BE(0x1a45dfa3);
  const key = digest(data);
  const url = 'https://review.example/watch/' + key;
  const publisher = 'Bearer ' + crypto.randomUUID(),
    viewer = 'Basic ' + btoa('reviewer:' + crypto.randomUUID());
  let recording: ArrayBuffer | null = null;
  const env = {
    PUBLISHER_HASH: digest(publisher),
    VIEWER_HASHES: JSON.stringify([digest(viewer)]),
    RECORDINGS: {
      get: async (id: string) => (id === key ? recording : null),
      put: async (id: string, value: ArrayBuffer, meta: { expirationTtl: number }) => {
        expect(id).toBe(key);
        expect(meta.expirationTtl).toBe(604800);
        recording = value;
      },
    },
  };
  const get = (suffix: string, auth: string, range = '') =>
    worker.fetch(new Request(url + suffix, { headers: { Authorization: auth, Range: range } }), env);
  const put = (auth: string, bytes: Buffer) =>
    worker.fetch(
      new Request(url + '.webm', {
        method: 'PUT',
        body: new Uint8Array(bytes),
        headers: { Authorization: auth, 'Content-Type': 'video/webm', 'Content-Length': String(bytes.length) },
      }),
      env,
    );
  expect((await get('', viewer)).status).toBe(404);
  expect((await put(viewer, data)).status).toBe(403);
  expect((await put(publisher, Buffer.alloc(512))).status).toBe(400);
  expect((await put(publisher, Buffer.concat([data, data]))).status).toBe(400);
  expect((await put(publisher, data)).status).toBe(201);
  for (const path of ['', '.webm'])
    for (const identity of ['', publisher, 'Basic bad']) {
      const denied = await get(path, identity, 'bytes=0-3');
      expect(denied.status).toBe(401);
      expect(denied.headers.get('www-authenticate')).toMatch(/^Basic/);
    }
  const html = await get('', viewer);
  expect(html.headers.get('cache-control')).toContain('no-store');
  expect(await html.text()).toContain('/watch/' + key + '.webm');
  const part = await get('.webm', viewer, 'bytes=0-3');
  expect(part.status).toBe(206);
  expect(part.headers.get('content-range')).toBe('bytes 0-3/512');
  expect(Buffer.from(await part.arrayBuffer())).toEqual(data.subarray(0, 4));
  expect((await get('.webm', viewer, 'bytes=-8')).headers.get('content-range')).toBe('bytes 504-511/512');
  expect((await get('.webm', viewer, 'bytes=512-')).status).toBe(416);
  expect((await get('.webm', viewer, 'bytes=-')).status).toBe(416);
  expect((await get('.webm', viewer, 'bytes=0-2,11-19')).status).toBe(416);
});
