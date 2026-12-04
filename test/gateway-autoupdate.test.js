// features.autoUpdate (DESIGN §14), the gateway's trigger: src/gateway/autoupdate.js hands the
// check to src/ops/autoupdate.js (whose behavior is tested in test/ops-autoupdate.test.js), and
// the gateway runs it once after start without ever depending on its outcome. No network: the
// latest commit and the update start are injected.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { initGate, loadGate, saveGate } from '../src/core/gatestore.js';
import { initClient } from '../src/core/clientstore.js';
import { JsonRpcPeer } from '../src/core/mcp.js';
import { maybeAutoUpdate } from '../src/gateway/autoupdate.js';
import { startGateway } from '../src/gateway/index.js';

const env = setupTempEnv('bt-gwau-');
after(() => env.cleanup());
const skip = process.platform === 'win32';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('the options go to ops with trigger "gateway", and its answer comes back unchanged', async () => {
  const seen = [];
  const answer = { started: true, commit: SHA_B };
  const load = async () => ({
    maybeAutoUpdate: async (o) => {
      seen.push(o);
      return answer;
    },
  });
  const latest = async () => SHA_B;
  assert.equal(await maybeAutoUpdate({ now: 5, latest, force: true }, { load }), answer);
  assert.deepEqual(seen, [{ now: 5, latest, force: true, trigger: 'gateway' }]);
  // a caller cannot name another trigger
  await maybeAutoUpdate({ trigger: 'gate' }, { load });
  assert.equal(seen[1].trigger, 'gateway');
  await maybeAutoUpdate(undefined, { load });
  assert.deepEqual(seen[2], { trigger: 'gateway' });
});

test('a missing or unusable ops module is an answer, not an error', async () => {
  const gone = async () => {
    const e = new Error("Cannot find module '../ops/autoupdate.js'");
    e.code = 'ERR_MODULE_NOT_FOUND';
    throw e;
  };
  assert.deepEqual(await maybeAutoUpdate({}, { load: gone }), { started: false, reason: 'unavailable' });
  assert.deepEqual(await maybeAutoUpdate({}, { load: async () => ({}) }), { started: false, reason: 'unavailable' });
  assert.deepEqual(await maybeAutoUpdate({}, { load: async () => null }), { started: false, reason: 'unavailable' });
  // what ops itself rejects with is the caller's to handle (the gateway catches it)
  await assert.rejects(maybeAutoUpdate({}, { load: async () => ({ maybeAutoUpdate: async () => { throw new Error('boom'); } }) }), /boom/);
});

test('with the real ops module: off, then started for an installed copy behind main', { skip }, async () => {
  initClient({ id: 'm1', name: 'm1', passphrase: 'pw-for-test' });
  initGate({ id: 'm1', name: 'm1' });
  const app = path.join(env.broot, 'app');
  const started = [];
  const opts = (extra) => ({ root: env.broot, app, latest: async () => SHA_B, start: (root) => {
    started.push(root);
  }, os: 'linux', ...extra });
  const off = await maybeAutoUpdate(opts());
  assert.deepEqual(off, { started: false, reason: 'off' });
  const g = loadGate();
  g.features.autoUpdate = true;
  saveGate(g);
  assert.deepEqual(await maybeAutoUpdate(opts()), { started: false, reason: 'not-installed' });
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, '.bunshin-stamp.json'), JSON.stringify({ version: '0.1.0', source: 'github', commit: SHA_A }));
  const r = await maybeAutoUpdate(opts({ now: Date.parse('2026-12-03T12:00:00Z') }));
  assert.equal(r.started, true);
  assert.equal(r.commit, SHA_B);
  assert.deepEqual(started, [env.broot]);
  // the second trigger within a day does nothing
  assert.deepEqual(await maybeAutoUpdate(opts({ now: Date.parse('2026-12-03T13:00:00Z') })), { started: false, reason: 'recent' });
  assert.equal(started.length, 1);
});

/** An in-process gateway on a stream pair, with an MCP client on the other ends. */
async function gatewayWith(opts) {
  const toGw = new PassThrough();
  const fromGw = new PassThrough();
  const gw = await startGateway({ input: toGw, output: fromGw, log: false, ...opts });
  const client = new JsonRpcPeer(fromGw, toGw);
  return {
    gw,
    client,
    async stop() {
      client.close();
      toGw.end();
      await gw.close();
    },
  };
}

test('the gateway runs the check once after start', { skip }, async () => {
  let calls = 0;
  const g = await gatewayWith({ autoUpdateDelayMs: 20, autoUpdateFn: async () => {
    calls++;
    return { started: false, reason: 'off' };
  } });
  try {
    assert.equal(calls, 0, 'not during startup');
    await g.client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    await sleep(150);
    assert.equal(calls, 1);
    await g.client.request('tools/list', {});
    await sleep(100);
    assert.equal(calls, 1, 'once per gateway process');
  } finally {
    await g.stop();
  }
  // autoUpdate:false (tests, embedded use) never calls it
  let never = 0;
  const off = await gatewayWith({ autoUpdate: false, autoUpdateDelayMs: 5, autoUpdateFn: () => {
    never++;
  } });
  await sleep(60);
  await off.stop();
  assert.equal(never, 0);
});

test('a check that throws, rejects or has no module behind it does not stop the gateway', { skip }, async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const cases = [
      () => {
        throw new Error('sync throw');
      },
      async () => {
        throw new Error('rejected');
      },
      // the real function with a module that cannot be loaded
      () => maybeAutoUpdate({}, { load: async () => {
        throw new Error('Cannot find module');
      } }),
    ];
    for (const autoUpdateFn of cases) {
      const g = await gatewayWith({ autoUpdateDelayMs: 5, autoUpdateFn });
      try {
        await sleep(80);
        const r = await g.client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
        assert.equal(r.serverInfo.name, 'bunshin');
        assert.ok((await g.client.request('tools/list', {})).tools.length > 5);
      } finally {
        await g.stop();
      }
    }
    await sleep(20);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
