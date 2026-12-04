// Exclusive pid lock files (src/ops/lockfile.js), used by the auto-update check and the swap of
// ROOT/app.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { acquireLock, lockOwner, pidAlive, takeoverGuardFile, GUARD_STALE_MS } from '../src/ops/lockfile.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-ops-lock-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
const others = () => fs.readdirSync(dir).filter((n) => n.includes('.stale-'));

test('take, refuse while held, release only its own lock', () => {
  const file = path.join(dir, 'sub', 'a.lock');
  const l = acquireLock(file);
  assert.ok(l.release);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), String(process.pid));
  assert.equal(lockOwner(file), process.pid);
  // the same process (another trigger in it) or any other live process: held
  assert.deepEqual(acquireLock(file), { held: process.pid });
  assert.deepEqual(acquireLock(file, { pid: 77 }), { held: process.pid });
  l.release();
  assert.ok(!fs.existsSync(file));
  assert.equal(lockOwner(file), null);
  // a release after the lock went to someone else leaves theirs alone
  const l2 = acquireLock(file, { pid: 1234, alive: () => true });
  fs.writeFileSync(file, `${process.ppid}\n`);
  l2.release();
  assert.equal(fs.readFileSync(file, 'utf8').trim(), String(process.ppid));
  fs.rmSync(file);
});

test('stale locks: dead owner, too old, junk; an empty lock being written right now is held', () => {
  const file = path.join(dir, 'b.lock');
  const dead = deadPid();
  assert.equal(pidAlive(dead), false);
  fs.writeFileSync(file, `${dead}\n`);
  assert.equal(lockOwner(file), null);
  let l = acquireLock(file);
  assert.ok(l.release, 'a dead owner is taken over');
  l.release();

  fs.writeFileSync(file, `${process.pid}\n`);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file, old, old);
  assert.equal(lockOwner(file, { staleMs: 30000 }), null);
  assert.deepEqual(acquireLock(file), { held: process.pid }, 'no age limit: a live pid holds');
  l = acquireLock(file, { staleMs: 30000 });
  assert.ok(l.release, 'older than staleMs: taken over although the pid lives (reused number)');
  l.release();

  fs.writeFileSync(file, '');
  assert.deepEqual(acquireLock(file), { held: -1 }, 'created but not written yet: held');
  fs.utimesSync(file, old, old);
  l = acquireLock(file);
  assert.ok(l.release, 'an empty lock left behind long ago is junk');
  l.release();
  assert.deepEqual(others(), []);
});

test('a live lock that replaced the stale one in between is neither moved nor removed', () => {
  const file = path.join(dir, 'c.lock');
  fs.writeFileSync(file, '4321\n');
  // Between this call's look at the stale lock and its takeover, another process took the lock
  // over (removed the stale file and created its own, pid 5678).
  let calls = 0;
  const r = acquireLock(file, {
    alive: (p) => {
      if (calls++ === 0) {
        fs.rmSync(file);
        fs.writeFileSync(file, '5678\n');
        return false;
      }
      return p === 5678;
    },
  });
  assert.deepEqual(r, { held: 5678 });
  assert.equal(fs.readFileSync(file, 'utf8').trim(), '5678');
  assert.deepEqual(others(), []);
  assert.ok(!fs.existsSync(takeoverGuardFile(file)));
  fs.rmSync(file);
});

test('release() while another process is taking over a stale lock leaves no lock behind', () => {
  const file = path.join(dir, 'd.lock');
  const dead = deadPid();
  fs.writeFileSync(file, `${dead}\n`);
  // A looks at the stale lock; before it takes it over, B does so and gets the lock; while A is
  // still busy, B finishes and releases it. (Round 3 moved B's lock aside here and A put it back
  // after B's release had found nothing: a lock naming a live pid stayed for staleMs.)
  let b = null;
  let calls = 0;
  const moved = [];
  const r = acquireLock(file, {
    pid: 999001,
    alive: (p) => {
      calls++;
      if (calls === 1) {
        b = acquireLock(file);
        assert.ok(b.release, 'B takes over the stale lock');
        return false; // A decided "stale" from what it read before B
      }
      if (b && !fs.existsSync(file)) moved.push(p);
      if (calls === 2) b.release();
      return p === process.pid;
    },
  });
  assert.deepEqual(moved, [], 'B\'s live lock was never moved away from its path');
  assert.ok(!r.release || r.pid === 999001);
  r.release?.();
  assert.ok(!fs.existsSync(file), 'no lock is left once both have released');
  assert.deepEqual(others(), []);
});

test('a takeover guard left by a dead process is cleared; a live one makes others wait, then held', () => {
  const file = path.join(dir, 'e.lock');
  const guard = takeoverGuardFile(file);
  assert.equal(guard, path.join(dir, 'e.takeover.lock'));
  fs.writeFileSync(file, `${deadPid()}\n`);
  fs.writeFileSync(guard, `${deadPid()} x\n`);
  let l = acquireLock(file);
  assert.ok(l.release, 'dead guard owner: cleared and the stale lock taken over');
  assert.ok(!fs.existsSync(guard));
  l.release();

  fs.writeFileSync(file, `${deadPid()}\n`);
  fs.writeFileSync(guard, `${process.ppid} x\n`); // a live process is replacing the stale lock
  const t0 = Date.now();
  assert.deepEqual(acquireLock(file, { guardWaitMs: 150 }), { held: -1 });
  assert.ok(Date.now() - t0 >= 140, 'waited for the takeover to finish');
  assert.equal(fs.readFileSync(guard, 'utf8'), `${process.ppid} x\n`, 'a live guard is left alone');
  const old = new Date(Date.now() - GUARD_STALE_MS - 5000);
  fs.utimesSync(guard, old, old);
  l = acquireLock(file);
  assert.ok(l.release, 'a guard older than GUARD_STALE_MS is cleared although its pid lives');
  l.release();
  assert.ok(!fs.existsSync(guard));
  assert.deepEqual(others(), []);
});

test('many processes racing on a dead-pid lock: exactly one holds it at any time', { timeout: 120000 }, async () => {
  const N = 8;
  const ROUNDS = 6;
  const child = path.join(dir, 'lock-child.mjs');
  fs.writeFileSync(child, `
import fs from 'node:fs';
const { acquireLock } = await import(${JSON.stringify(new URL('../src/ops/lockfile.js', import.meta.url).href)});
const [file, barrier, out] = process.argv.slice(2);
fs.appendFileSync(out + '.ready', 'x');
while (!fs.existsSync(barrier)) await new Promise((r) => setTimeout(r, 1));
const l = acquireLock(file);
if (l.release) {
  const t0 = performance.timeOrigin + performance.now();
  await new Promise((r) => setTimeout(r, 200));
  const t1 = performance.timeOrigin + performance.now();
  l.release();
  fs.appendFileSync(out, 'got ' + t0 + ' ' + t1 + '\\n');
} else fs.appendFileSync(out, 'held ' + l.held + '\\n');
`);
  const rd = fs.mkdtempSync(path.join(dir, 'race-'));
  for (let round = 0; round < ROUNDS; round++) {
    const file = path.join(rd, `r${round}.lock`);
    const barrier = path.join(rd, `b${round}`);
    const out = path.join(rd, `o${round}`);
    fs.writeFileSync(file, `${deadPid()}\n`);
    const exits = [];
    for (let i = 0; i < N; i++) {
      const c = spawn(process.execPath, [child, file, barrier, out], { stdio: 'ignore' });
      exits.push(new Promise((r) => c.on('exit', r)));
    }
    const until = Date.now() + 20000;
    while ((fs.existsSync(`${out}.ready`) ? fs.readFileSync(`${out}.ready`, 'utf8').length : 0) < N && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 10));
    }
    fs.writeFileSync(barrier, '');
    await Promise.all(exits);
    const lines = fs.readFileSync(out, 'utf8').trim().split('\n');
    assert.equal(lines.length, N, `round ${round}: every child reported`);
    const got = lines.filter((l) => l.startsWith('got ')).map((l) => l.split(' ').slice(1).map(Number)).sort((a, b) => a[0] - b[0]);
    assert.ok(got.length >= 1, `round ${round}: someone took the stale lock over`);
    for (let i = 1; i < got.length; i++) assert.ok(got[i][0] >= got[i - 1][1], `round ${round}: two holders at once: ${lines.join(' | ')}`);
    assert.ok(!fs.existsSync(file), `round ${round}: no lock left behind`);
    assert.ok(!fs.existsSync(takeoverGuardFile(file)), `round ${round}: no guard left behind`);
    assert.deepEqual(fs.readdirSync(rd).filter((n) => n.includes('.stale-')), []);
  }
});
