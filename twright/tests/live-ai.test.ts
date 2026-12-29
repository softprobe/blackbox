import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { runE2E } from '../src/e2e-runner.js';
import { configSchema } from '../src/model.js';
import { loadWorkspace } from '../src/workspace.js';

const liveAI = process.env.UWRIGHT_LIVE_AI;

describe.skipIf(!liveAI)('live AI flows', () => {
  async function fixture(body: () => string, flow: string, run: (root: string) => Promise<void>) {
    const root = await mkdtemp(path.join(tmpdir(), 'uwright-live-test-'));
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(body());
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Fixture server did not start');
      const target = { baseUrl: `http://127.0.0.1:${address.port}` };
      if (!liveAI) throw new Error('Set UWRIGHT_LIVE_AI to run live AI tests');
      const ai = configSchema.parse({ target, ai: JSON.parse(liveAI) }).ai;
      await mkdir(path.join(root, 'flows'));
      await writeFile(
        path.join(root, 'uwright.config.yaml'),
        stringify({
          version: '2',
          flowsDir: './flows',
          lockDir: './locks',
          artifactsDir: './artifacts',
          target,
          ai,
          execution: { runtime: 'e2e', mode: 'heal' },
        }),
      );
      await writeFile(path.join(root, 'flows', 'test.flow.md'), flow);
      await run(root);
    } finally {
      if (server.listening)
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      await rm(root, { recursive: true, force: true });
    }
  }

  it('executes actions and checks and replays them without navigation model calls', async () => {
    await fixture(
      () =>
        '<label>Message <input id="message"></label><button id="continue">Continue</button><p id="state">Not submitted</p><script>document.querySelector("#continue").onclick=()=>document.querySelector("#state").textContent="Done"</script>',
      '---\nname: Actions and checks\n---\n## Steps\n1. Enter `hello` into the Message field.\n2. Verify the page displays Not submitted.\n3. Click the Continue button and verify that Done appears.\n## Expected Outcome\n- The page displays Done.\n',
      async (root) => {
        const ws = await loadWorkspace(root);
        const result = await runE2E(ws, ws.flows[0]!, 'heal');
        expect(result.passed).toBe(true);
        expect(result.judgments).toBeGreaterThanOrEqual(3);
        expect(result.compilerCalls).toBeGreaterThan(0);
        expect(result.navigationModelCalls).toBeGreaterThan(0);
        const replay = await runE2E(ws, ws.flows[0]!, 'strict');
        expect(replay).toMatchObject({ passed: true, compilerCalls: 0, navigationModelCalls: 0 });
        expect(replay.judgments).toBeGreaterThanOrEqual(3);
      },
    );
  }, 180_000);

  it('compares a captured value on replay and rejects a changed value', async () => {
    let changeRecord = false;
    await fixture(
      () =>
        `<h1>Record 27</h1><button id="switch">Switch view</button><p id="view">First view</p><script>document.querySelector('#switch').onclick=()=>{document.querySelector('#view').textContent='Second view';${changeRecord ? "document.querySelector('h1').textContent='Record 99';" : ''}}</script>`,
      '---\nname: Compare a record across views\n---\n## Steps\n1. Remember the text of the only heading as record.\n2. Click Switch view.\n3. Verify the text of the only heading equals the remembered record.\n## Expected Outcome\n- The page says Second view.\n',
      async (root) => {
        const ws = await loadWorkspace(root);
        expect((await runE2E(ws, ws.flows[0]!, 'heal')).passed).toBe(true);
        const planPath = path.join(root, 'locks/e2e/test.flow.md.recordings/plan.json');
        const plan = await readFile(planPath, 'utf8');
        expect(plan).not.toContain('Record 27');
        expect(await runE2E(ws, ws.flows[0]!, 'strict')).toMatchObject({ passed: true, navigationModelCalls: 0 });
        changeRecord = true;
        await expect(runE2E(ws, ws.flows[0]!, 'strict')).rejects.toMatchObject({
          code: 'VALUE_MISMATCH',
          artifacts: { outcome: { verdict: 'failed', cause: 'value_mismatch' } },
        });
        expect(await readFile(planPath, 'utf8')).toBe(plan);
      },
    );
  }, 180_000);
});
