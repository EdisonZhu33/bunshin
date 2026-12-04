// Route fallback with the real default timings (slow on purpose: ssh's ConnectTimeout for a
// direct route is 8 s and oneShot's default reply timeout is 15 s). The scaled-down versions of
// the same rules are in core-ssh.test.js.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { oneShot, spawnMode, resetRouteCache } from '../src/core/ssh.js';
import { loadState, saveState } from '../src/core/clientstore.js';

const env = setupTempEnv('bt-sshr-');
after(() => env.cleanup());

process.env.BUNSHIN_SSH = fileURLToPath(new URL('./fixtures/fake-ssh.mjs', import.meta.url));
const sshLog = path.join(env.root, 'ssh.log');
process.env.FAKE_SSH_LOG = sshLog;
delete process.env.FAKE_SSH_BLACKHOLE_MS;
const skip = process.platform === 'win32';

const machine = (routes, id) => ({ id, name: id, os: 'linux', routes });
const LIVE = { host: '192.0.2.10', port: 2222, user: 'alice' };
const HANG = { host: '192.0.2.99', port: 22, user: 'alice' };
const BLACKHOLE = { host: '192.0.2.98', port: 22, user: 'alice' };
/** Destinations of the ssh calls made for one machine, in order. */
const destinations = (id) => fs.readFileSync(sshLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  .filter((c) => c.includes(`HostKeyAlias=bunshin-${id}`)).map((c) => c[c.length - 2]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('default timings: a blackholed first route does not starve the second; giving up late demotes a route', { skip, timeout: 60000 }, async () => {
  resetRouteCache();
  saveState({ routes: {}, lastSeen: {} });

  // Route 1 answers nothing until ssh's ConnectTimeout (8 s), route 2 needs 7.5 s to reply:
  // 15.5 s in all, more than the 15 s default, which now counts per route.
  const starved = (async () => {
    const m = machine([BLACKHOLE, LIVE], 'away');
    const t0 = Date.now();
    const r = await oneShot(m, 'hello', { delayMs: 7500 });
    assert.equal(r.host, '192.0.2.10');
    assert.ok(Date.now() - t0 > 15000, `took ${Date.now() - t0} ms`);
    assert.deepEqual(destinations('away'), ['alice@192.0.2.98', 'alice@192.0.2.10']);
    assert.ok(fs.readFileSync(sshLog, 'utf8').includes('ConnectTimeout=8'));
    assert.equal(loadState().routes.away, 1);
    // the next connection starts with route 2
    await oneShot(m, 'hello');
    assert.deepEqual(destinations('away').slice(2), ['alice@192.0.2.10']);
  })();

  // A caller with its own timer (the gateway) kills the process: after 5 s without a byte the
  // route is taken for dead and the next connection tries the other one first.
  const demoted = (async () => {
    const m = machine([HANG, LIVE], 'gone');
    const { proc } = await spawnMode(m, 'hello', null);
    proc.stdin.end();
    await sleep(5200);
    assert.equal(proc.confirmed, false);
    proc.kill();
    await new Promise((r) => proc.once('close', r));
    const r = await oneShot(m, 'hello');
    assert.equal(r.host, '192.0.2.10');
    assert.deepEqual(destinations('gone'), ['alice@192.0.2.99', 'alice@192.0.2.10']);
  })();

  // Cancelled right away (the user aborted): says nothing about the route, the order stays.
  const kept = (async () => {
    const m = machine([HANG, LIVE], 'quick');
    const { proc } = await spawnMode(m, 'hello', null);
    proc.stdin.end();
    await sleep(300);
    proc.kill();
    await new Promise((r) => proc.once('close', r));
    const { proc: again } = await spawnMode(m, 'hello', null);
    await sleep(300); // (the fake ssh needs a moment to write its log line)
    again.kill();
    await new Promise((r) => again.once('close', r));
    assert.deepEqual(destinations('quick'), ['alice@192.0.2.99', 'alice@192.0.2.99']);
  })();

  // (wait for all three even when one fails: none may still be writing when the temp dir goes)
  const results = await Promise.allSettled([starved, demoted, kept]);
  for (const r of results) if (r.status === 'rejected') throw r.reason;
});
