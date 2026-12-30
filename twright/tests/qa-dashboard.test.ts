import { expect, it } from 'vitest';
import worker from '../recordings/worker.mjs';
import { dashboardData } from '../src/qa-dashboard.js';
import { digest } from '../src/qa-hosting.js';

const origin = 'https://review.example';
const repository = 'shop/ota';
const viewer = 'Basic ' + btoa('owner:' + crypto.randomUUID());
const publisher = 'Bearer ' + crypto.randomUUID();
const id = '12'.repeat(16);
function setup() {
  const values = new Map<string, { value: string; metadata: unknown }>();
  const env = {
    REPOSITORY: repository,
    VIEWER_HASHES: JSON.stringify([digest(viewer)]),
    PUBLISHER_HASH: digest(publisher),
    RECORDINGS: {
      get: async (k: string) => values.get(k)?.value ?? null,
      put: async (k: string, value: string, opts: { metadata: unknown }) =>
        values.set(k, { value, metadata: opts.metadata }),
      delete: async (k: string) => values.delete(k),
      list: async ({ prefix }: { prefix: string }) => ({
        list_complete: true,
        keys: [...values]
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, v]) => ({ name, metadata: v.metadata })),
      }),
    },
  };
  const req = (url: string, method = 'GET', headers: Record<string, string> = {}, body?: unknown) =>
    worker.fetch(
      new Request(origin + url, {
        method,
        headers: { Origin: origin, ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    );
  return { req, env, values };
}
it('isolates published runs by repository, role and session, with immediate viewer revocation', async () => {
  const { req, env } = setup();
  const run = {
    id,
    repository,
    head: 'b'.repeat(40),
    started: 123,
    pr: 3,
    cases: [{ title: 'Test', failed: true, driver: 'private code' }],
  };
  const path = '/api/runs/' + id;
  expect((await req(path)).status).toBe(401);
  expect((await req('/api/runs')).status).toBe(401);
  expect((await req(path, 'PUT', { Authorization: viewer }, run)).status).toBe(403);
  expect((await req(path, 'PUT', { Authorization: publisher }, { ...run, repository: 'other/app' })).status).toBe(400);
  expect((await req(path, 'PUT', { Authorization: publisher }, run)).status).toBe(201);
  expect((await req(path, 'GET', { Authorization: publisher })).status).toBe(401);
  expect(await (await req('/api/runs', 'GET', { Authorization: viewer })).text()).not.toContain('private code');
  const auth = await req('/session', 'POST', { Authorization: viewer });
  const cookie = auth.headers.get('set-cookie')!;
  expect(cookie).toMatch(/HttpOnly/);
  expect(cookie).toMatch(/Secure/);
  expect(cookie).not.toContain(viewer);
  const headers = { Cookie: cookie.split(';')[0]! };
  expect(await (await req(path, 'GET', headers)).json()).toEqual(run);
  env.VIEWER_HASHES = '[]';
  expect((await req(path, 'GET', headers)).status).toBe(401);
});
it('binds CLI approval to a browser challenge and rejects unauthorized approvals', async () => {
  const { req } = setup();
  const issue = await req('/session/request', 'POST');
  const { code } = await issue.json();
  const cookie = issue.headers.get('set-cookie')!.split(';')[0]!;
  expect(cookie).not.toContain(code);
  expect((await req('/session/approve', 'POST', { Authorization: publisher }, { code })).status).toBe(403);
  expect((await req('/session/approve', 'POST', { Authorization: viewer }, { code })).status).toBe(204);
  expect((await req('/api/runs', 'GET', { Cookie: '__Host-twright=' + code })).status).toBe(401);
  expect((await req('/api/runs', 'GET', { Cookie: cookie })).status).toBe(200);
  expect((await req('/session/logout', 'POST', { Origin: 'https://other.test', Cookie: cookie })).status).toBe(403);
  expect((await req('/session/logout', 'POST', { Cookie: cookie })).status).toBe(204);
  expect((await req('/api/runs', 'GET', { Cookie: cookie })).status).toBe(401);
});
it('rejects unverified test data before a dashboard can be published', async () => {
  await expect(dashboardData('.', repository, { repository, entries: [] }, [])).rejects.toThrow();
});
