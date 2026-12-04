// features.autoUpdate: the one implementation behind the gate and gateway triggers
// (CONTRACTS §J.4). No network and no real update: `latest` and `start` are injected.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { initGate, loadGate, saveGate } from '../src/core/gatestore.js';
import { CHECK_INTERVAL_MS, RUN_LIMIT_MS, finishAutoUpdate, maybeAutoUpdate, updateLogFile, updateStateFile, updateStateLockFile } from '../src/ops/autoupdate.js';
import { updateLockFile } from '../src/ops/update.js';

const env = setupTempEnv('bt-ops-au-');
after(() => env.cleanup());

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const app = path.join(env.broot, 'app');
const started = [];
const opts = (extra) => ({ os: 'linux', root: env.broot, app, latest: async () => SHA_B, start: (root) => { started.push(root); return undefined; }, ...extra });
const stamp = (commit) => {
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, '.bunshin-stamp.json'), JSON.stringify({ version: '0.1.0', source: 'github', commit }));
};
const state = () => JSON.parse(fs.readFileSync(updateStateFile(), 'utf8'));
const switchOn = (on) => {
  const g = loadGate();
  g.features.autoUpdate = on;
  saveGate(g);
};
const T0 = Date.parse('2026-12-03T12:00:00Z');

test('no gate: off; a gate with the switch off (the default): off', async () => {
  assert.deepEqual(await maybeAutoUpdate(opts()), { started: false, reason: 'off' });
  initGate({ id: 'm1', name: 'm1' });
  stamp(SHA_A);
  assert.deepEqual(await maybeAutoUpdate(opts()), { started: false, reason: 'off' });
  assert.equal(started.length, 0);
  assert.ok(!fs.existsSync(updateStateFile()), 'nothing is recorded while the switch is off');
});

test('Windows: never, whatever the switch says', async () => {
  switchOn(true);
  assert.deepEqual(await maybeAutoUpdate(opts({ os: 'windows', now: T0 })), { started: false, reason: 'windows' });
  assert.equal(started.length, 0);
});

test('only an installed copy updates itself', async () => {
  // running from somewhere else than <root>/app (a source checkout, the test suite)
  assert.deepEqual(await maybeAutoUpdate(opts({ app: '/somewhere/else', now: T0 })), { started: false, reason: 'not-installed' });
  // the defaults of this very process: the repo checkout
  assert.deepEqual(await maybeAutoUpdate({ os: 'linux', latest: async () => SHA_B, start: () => { throw new Error('must not start'); } }), { started: false, reason: 'not-installed' });
  // <root>/app without an install stamp
  fs.rmSync(path.join(app, '.bunshin-stamp.json'));
  assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 })), { started: false, reason: 'not-installed' });
  stamp(SHA_A);
  assert.equal(started.length, 0);
});

test('on: starts once, records the check in the gate directory, not again within 24 h', async () => {
  const r = await maybeAutoUpdate(opts({ now: T0, trigger: 'gate' }));
  assert.deepEqual(r, { started: true, commit: SHA_B });
  assert.deepEqual(started, [env.broot]);
  assert.equal(path.dirname(updateStateFile()), env.gate);
  assert.equal(path.dirname(updateLogFile()), path.join(env.gate, 'logs'));
  assert.equal(state().checked, T0);
  assert.equal(state().commit, SHA_B);
  // the other trigger a moment later, and anything within a day
  assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 + 1000, trigger: 'gateway' })), { started: false, reason: 'recent' });
  assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 + CHECK_INTERVAL_MS - 1 })), { started: false, reason: 'recent' });
  assert.equal(started.length, 1);
  // force skips the limit
  assert.equal((await maybeAutoUpdate(opts({ now: T0 + 2000, force: true }))).started, true);
  assert.equal(started.length, 2);
});

test('not while the update that was started is still running', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: T0, pid: child.pid }));
    // a forced check too: two updates must never run at the same time
    assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 + 60000, force: true })), { started: false, reason: 'running' });
    assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 + RUN_LIMIT_MS - 1 })), { started: false, reason: 'running' });
    assert.equal(started.length, 2);
  } finally {
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
  }
  // the recorded process is gone: the check runs again, and the pid of the new start is kept
  const later = T0 + 3 * CHECK_INTERVAL_MS;
  const r = await maybeAutoUpdate(opts({ now: later, start: () => 4242 }));
  assert.equal(r.started, true);
  assert.equal(state().pid, 4242);
  assert.equal(state().checked, later);
});

test('a recorded pid older than an update can run is ignored (reboot, pid wrap-around)', async () => {
  // A live process that is not the update: this test process itself stands in for a
  // long-lived process that got the recorded number after a reboot.
  const foreign = process.pid;
  const checked = T0 - 30 * CHECK_INTERVAL_MS;
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked, pid: foreign, commit: SHA_A }));
  const n = started.length;
  const r = await maybeAutoUpdate(opts({ now: T0, start: () => 4343 }));
  assert.deepEqual(r, { started: true, commit: SHA_B });
  assert.equal(started.length, n);
  assert.equal(state().pid, 4343);
  // forced as well
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked, pid: foreign }));
  assert.equal((await maybeAutoUpdate(opts({ now: T0, force: true, start: () => 4344 }))).started, true);
  // within the limit a live pid still means "running", forced or not
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: T0 - RUN_LIMIT_MS + 60000, pid: foreign }));
  assert.deepEqual(await maybeAutoUpdate(opts({ now: T0, force: true })), { started: false, reason: 'running' });
  // a `checked` in the future (clock set back) does not keep a pid alive either
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: T0 + CHECK_INTERVAL_MS, pid: foreign }));
  assert.equal((await maybeAutoUpdate(opts({ now: T0, start: () => 4345 }))).started, true);
});

test('the update removes its own pid from the state when it ends, and only its own', () => {
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: T0, pid: 5151, commit: SHA_B }));
  assert.equal(finishAutoUpdate(5252), false);
  assert.equal(state().pid, 5151);
  assert.equal(finishAutoUpdate(5151), true);
  assert.deepEqual(state(), { checked: T0, commit: SHA_B });
  assert.equal(finishAutoUpdate(5151), false);
});

test('already at the newest commit: current; no answer from the network: unknown, no throw', async () => {
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: 0 }));
  stamp(SHA_B);
  assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 })), { started: false, reason: 'current', commit: SHA_B });
  stamp(SHA_A);
  assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 + 2 * CHECK_INTERVAL_MS, latest: async () => null })), { started: false, reason: 'unknown' });
  assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 + 4 * CHECK_INTERVAL_MS, latest: async () => { throw new Error('offline'); } })), { started: false, reason: 'unknown' });
  // the failed check counts as a check: the next one is a day later
  assert.equal(state().checked, T0 + 4 * CHECK_INTERVAL_MS);
  assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 + 4 * CHECK_INTERVAL_MS + 60000 })), { started: false, reason: 'recent' });
  // a start that throws does not reject either
  assert.deepEqual(await maybeAutoUpdate(opts({ now: T0 + 6 * CHECK_INTERVAL_MS, start: () => { throw new Error('spawn failed'); } })), { started: false, reason: 'unknown' });
  assert.equal(started.length, 2);
});

const AU_MODULE = new URL('../src/ops/autoupdate.js', import.meta.url).href;

/**
 * A trigger in another process: its latest() notes that it was called in `<barrier>.asking` and
 * answers once `barrier` exists; its start() appends a line to `marks`. Prints the result as JSON.
 */
function triggerProcess(barrier, marks, now) {
  const code = `
    import fs from 'node:fs';
    const { maybeAutoUpdate } = await import(${JSON.stringify(AU_MODULE)});
    const latest = () => new Promise((res) => {
      fs.appendFileSync(${JSON.stringify(barrier + '.asking')}, process.pid + '\\n');
      const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(barrier)})) { clearInterval(t); res(${JSON.stringify(SHA_B)}); } }, 5);
    });
    const r = await maybeAutoUpdate({ os: 'linux', root: ${JSON.stringify(env.broot)}, app: ${JSON.stringify(app)}, now: ${now}, latest,
      start: () => { fs.appendFileSync(${JSON.stringify(marks)}, process.pid + '\\n'); return undefined; } });
    process.stdout.write(JSON.stringify(r));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const done = new Promise((res) => child.once('exit', (c) => res({ code: c, result: out ? JSON.parse(out) : null })));
  return { child, done };
}

async function waitFor(cond, ms = 10000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('two triggers at the same moment in two processes start exactly one update', async () => {
  switchOn(true);
  stamp(SHA_A);
  const dir = fs.mkdtempSync(path.join(env.root, 'race-'));
  const marks = path.join(dir, 'marks');
  const now = T0 + 40 * CHECK_INTERVAL_MS;

  // Deterministic: one process is between its check and its start (waiting for the network);
  // a trigger in this process meanwhile, forced or not, does not start a second update.
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: 0 }));
  const children = [];
  try {
    const barrier1 = path.join(dir, 'go1');
    const p1 = triggerProcess(barrier1, marks, now);
    children.push(p1.child);
    await waitFor(() => fs.existsSync(`${barrier1}.asking`));
    const n = started.length;
    assert.deepEqual(await maybeAutoUpdate(opts({ now })), { started: false, reason: 'running' });
    assert.deepEqual(await maybeAutoUpdate(opts({ now, force: true })), { started: false, reason: 'running' });
    assert.equal(started.length, n);
    assert.ok(fs.existsSync(updateStateLockFile()), 'held while the network is asked');
    fs.writeFileSync(barrier1, '');
    const r1 = await p1.done;
    assert.deepEqual(r1.result, { started: true, commit: SHA_B });
    assert.equal(fs.readFileSync(marks, 'utf8').trim().split('\n').length, 1);
    assert.ok(!fs.existsSync(updateStateLockFile()), 'the lock is released after the start');
    assert.deepEqual(await maybeAutoUpdate(opts({ now: now + 1000 })), { started: false, reason: 'recent' });

    // Racing: both processes started together, both answers arrive together.
    fs.rmSync(marks);
    fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: 0 }));
    const barrier2 = path.join(dir, 'go2');
    const a = triggerProcess(barrier2, marks, now);
    const b = triggerProcess(barrier2, marks, now);
    children.push(a.child, b.child);
    await waitFor(() => fs.existsSync(`${barrier2}.asking`));
    await new Promise((r) => setTimeout(r, 300)); // let the other one run into the lock or the record
    fs.writeFileSync(barrier2, '');
    const results = [(await a.done).result, (await b.done).result];
    assert.equal(results.filter((r) => r.started).length, 1, JSON.stringify(results));
    assert.ok(['running', 'recent'].includes(results.find((r) => !r.started).reason));
    assert.equal(fs.readFileSync(marks, 'utf8').trim().split('\n').length, 1);
  } finally {
    // A failed assertion must not leave children waiting for their barrier (the run would hang).
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  }
});

test('state lock: a lock left by a dead process is taken over; an update of ROOT/app in progress means running', async () => {
  switchOn(true);
  stamp(SHA_A);
  const now = T0 + 50 * CHECK_INTERVAL_MS;
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: 0 }));
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(updateStateLockFile(), `${dead.stdout}\n`);
  const n = started.length;
  assert.deepEqual(await maybeAutoUpdate(opts({ now })), { started: true, commit: SHA_B });
  assert.equal(started.length, n + 1);
  assert.ok(!fs.existsSync(updateStateLockFile()));

  // `bunshin update` by hand holds ROOT/update.lock: no automatic one meanwhile, nothing recorded.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    fs.mkdirSync(env.broot, { recursive: true });
    fs.writeFileSync(updateLockFile(env.broot), `${child.pid}\n`);
    fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: 0 }));
    assert.deepEqual(await maybeAutoUpdate(opts({ now, force: true })), { started: false, reason: 'running' });
    assert.deepEqual(state(), { checked: 0 });
  } finally {
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(updateLockFile(env.broot), { force: true });
  }
  assert.equal(started.length, n + 1);
  // finishAutoUpdate leaves the record alone while another process holds the state lock.
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: now, pid: 6161 }));
  fs.writeFileSync(updateStateLockFile(), `${process.ppid}\n`);
  try {
    assert.equal(finishAutoUpdate(6161), false);
    assert.equal(state().pid, 6161);
  } finally {
    fs.rmSync(updateStateLockFile(), { force: true });
  }
  assert.equal(finishAutoUpdate(6161), true);
});

test('update --auto: no prompts, one dated line, exit code says whether it worked', () => {
  const bin = new URL('../bin/bunshin.mjs', import.meta.url).pathname;
  const run = (args, extra = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ...extra }, encoding: 'utf8', timeout: 60000, input: '' });
  // The download fails at once (nothing listens there): reported in one line, exit 1.
  const r = run(['update', '--auto'], { BUNSHIN_UPDATE_URL: 'http://127.0.0.1:9/none.tgz' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^\d{4}-\d\d-\d\dT[\d:.]+Z 自动更新失败：/);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  assert.equal(r.stderr, '');
  assert.equal(run(['update', '--auto', '--rollback']).status, 2);
  assert.equal(run(['update', '--auto', '--machine', 'x']).status, 2);
});

test('update --auto clears the pid the trigger recorded for it, also when it failed', async () => {
  const bin = new URL('../bin/bunshin.mjs', import.meta.url).pathname;
  const child = spawn(process.execPath, [bin, 'update', '--auto'], {
    env: { ...process.env, BUNSHIN_UPDATE_URL: 'http://127.0.0.1:9/none.tgz' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  // What maybeAutoUpdate writes right after the start (the child needs far longer to load).
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked: T0, pid: child.pid, commit: SHA_B }));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const code = await new Promise((r) => child.once('exit', r));
  assert.equal(code, 1, out);
  assert.match(out, /自动更新失败/);
  assert.deepEqual(state(), { checked: T0, commit: SHA_B });
});
