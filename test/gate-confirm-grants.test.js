// One confirmation per operation in the one-shot gate modes (transfer steps, tcp tunnels):
// each step is its own gate process, the answer of the person at the machine is remembered in
// GATE/confirm-grants.json and only one process of an operation shows a dialog.

import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { gateEnv, teardown, newKeyLine, oneLine, runToEnd, spawnGate, waitFor, readAudit, sleep, alive } from './fixtures/gate-harness.mjs';
import { getPeer, upsertPeer } from '../src/core/gatestore.js';
import { jsonLine, lineReader } from '../src/core/jsonl.js';
import { findGrant, peerStamp, recordGrant, touchGrant, tryDialogLock, breakDialogLock, validOp, grantLimits, pruneDialogLocks } from '../src/gate/confirm-grants.js';
import { confirmCaps } from '../src/gate/confirm.js';

const env = gateEnv('bt-gconf-');
const helpers = new Set();
after(async () => {
  await teardown(env.gate);
  env.cleanup();
});
afterEach(() => {
  for (const h of helpers) h.close();
});

const ANY = { BUNSHIN_DESKTOP_ANY_OS: '1' };
const grantsFile = () => path.join(env.gate, 'confirm-grants.json');
const grants = () => (fs.existsSync(grantsFile()) ? JSON.parse(fs.readFileSync(grantsFile(), 'utf8')).grants : []);
const newOp = () => crypto.randomBytes(16).toString('hex');
let n = 0;
/** A fresh accessor per test (grants are per accessor). */
function peer(caps, extra = {}) {
  const id = `p${++n}`;
  upsertPeer({ id, name: `客人${n}`, keys: { ai: newKeyLine(id) }, caps: { transfer: 'auto', ...caps }, ...extra });
  return id;
}

/**
 * A fake desktop helper. `answer(msg, nth)` returns the decision of the nth dialog, a promise
 * of it, or nothing for "the dialog stays open".
 */
async function fakeHelper(answer = () => 'allow') {
  const token = crypto.randomBytes(32).toString('hex');
  const calls = [];
  const confirms = [];
  const socks = new Set();
  const server = net.createServer((sock) => {
    socks.add(sock);
    lineReader(sock, async (line) => {
      const msg = JSON.parse(line);
      if (msg.token !== token) return sock.destroy();
      calls.push(msg);
      let result = {};
      if (msg.method === 'ping') result = { version: 'test', sessionId: 1, user: 'alice', elevated: false, locked: false };
      else if (msg.method === 'confirm') {
        confirms.push(msg.params);
        const decision = await answer(msg.params, confirms.length);
        if (decision === undefined) return;
        result = { decision };
      }
      if (!sock.destroyed) sock.write(jsonLine({ id: msg.id, result }));
    });
    sock.on('error', () => {});
    sock.on('close', () => socks.delete(sock));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fs.mkdirSync(env.run, { recursive: true });
  const file = path.join(env.run, 'desktop-1.json');
  fs.writeFileSync(file, JSON.stringify({ port: server.address().port, token, pid: process.pid, sessionId: 1, user: 'alice', elevated: false, version: 'test', started: new Date().toISOString() }));
  const h = {
    calls,
    confirms,
    close() {
      helpers.delete(h);
      for (const s of socks) s.destroy();
      server.close();
      fs.rmSync(file, { force: true });
    },
  };
  helpers.add(h);
  return h;
}

function tree(name) {
  const dir = path.join(env.work, name);
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'aaa');
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'bbb');
  return dir;
}

const step = (id, mode, arg, envExtra = {}, input) => oneLine({ peer: id, mode, arg, env: { ...ANY, ...envExtra } }, input);

test('the steps of one transfer show one dialog; outside its root or with another id they ask again', async () => {
  const id = peer({ read: 'confirm' });
  const dir = tree('src1');
  const outside = path.join(env.tmp, 'outside1.txt');
  fs.writeFileSync(outside, 'out');
  const h = await fakeHelper();
  const op = newOp();
  const o = { op, opRoot: dir, opCaps: ['transfer', 'read'] };
  let r = await step(id, 'stat', { path: dir, ...o });
  assert.equal(r.code, 0, r.text);
  assert.equal(h.confirms.length, 1);
  for (const [mode, p] of [['list', dir], ['stat', path.join(dir, 'a.txt')], ['get', path.join(dir, 'a.txt')], ['hash', path.join(dir, 'sub', 'b.txt')], ['get', path.join(dir, 'sub', 'b.txt')]]) {
    r = await step(id, mode, { path: p, ...o });
    assert.equal(r.code, 0, `${mode} ${p}: ${r.text}`);
    assert.equal(r.reply.ok, true);
  }
  assert.equal(h.confirms.length, 1, 'one dialog for the whole transfer');
  // the dialog says who, what, and what each button covers
  assert.equal(h.confirms[0].title, `bunshin：客人${n} 请求读文件`);
  assert.ok(h.confirms[0].message.startsWith(`stat: ${dir}`), h.confirms[0].message);
  assert.ok(h.confirms[0].message.includes(`「允许一次」＝本次传输中 ${dir} 下的全部请求`), h.confirms[0].message);
  assert.match(h.confirms[0].message, /「本次连接都允许」＝客人\d+ 的这类请求 30 分钟内不再询问。$/);
  // the parent of the root is looked at by `stat` only (destination checks), nothing else
  r = await step(id, 'stat', { path: env.work, ...o });
  assert.equal(r.code, 0);
  assert.equal(h.confirms.length, 1);
  r = await step(id, 'list', { path: env.work, ...o });
  assert.equal(h.confirms.length, 2, 'listing the parent is a new question');
  // a path outside the root
  r = await step(id, 'get', { path: outside, ...o });
  assert.equal(r.code, 0);
  assert.equal(h.confirms.length, 3);
  assert.ok(h.confirms[2].message.includes(`本次传输中 ${outside} 下的全部请求`), 'a root that does not contain the request is not shown');
  // another operation
  r = await step(id, 'stat', { path: dir, ...o, op: newOp() });
  assert.equal(r.code, 0);
  assert.equal(h.confirms.length, 4);
  // no id (an older gateway): one dialog per process, nothing remembered
  const before = grants().length;
  await step(id, 'stat', { path: dir });
  await step(id, 'stat', { path: dir });
  assert.equal(h.confirms.length, 6);
  assert.equal(h.confirms[5].message, `stat: ${dir}`);
  assert.equal(grants().length, before);
  // an id that is not one is treated as absent
  await step(id, 'stat', { path: dir, op: 'short' });
  await step(id, 'stat', { path: dir, op: 'short' });
  await step(id, 'stat', { path: dir, op: { a: 1 } });
  assert.equal(h.confirms.length, 9);
  // every step is in the audit log as a confirmed request, asked or remembered
  const audit = readAudit(env.gate).filter((e) => e.peer === id);
  assert.equal(audit.length, 15);
  assert.ok(audit.every((e) => e.decision === 'confirm' && e.ok === true), JSON.stringify(audit));
  // the file: private, and the id is not stored in clear
  if (process.platform !== 'win32') assert.equal(fs.statSync(grantsFile()).mode & 0o777, 0o600);
  const text = fs.readFileSync(grantsFile(), 'utf8');
  assert.ok(!text.includes(op));
  const g = grants().find((x) => x.target === dir);
  assert.deepEqual({ scope: g.scope, peer: g.peer, key: g.key, caps: g.caps, targetKind: g.targetKind }, { scope: 'op', peer: id, key: 'ai', caps: ['read'], targetKind: 'path' });
  assert.equal(g.stamp, peerStamp(getPeer(id)));
  assert.ok(g.lastUsed >= g.created);
});

test('"allow for this session" covers other operations of the same kind for a while, then expires', async () => {
  const id = peer({ read: 'confirm', write: 'confirm' });
  const dir = tree('src2');
  const h = await fakeHelper((m, i) => (i === 1 ? 'allow_session' : 'allow'));
  const short = { BUNSHIN_GRANT_SESSION_MS: '1500' };
  let r = await step(id, 'stat', { path: dir, op: newOp() }, short);
  assert.equal(r.code, 0, r.text);
  assert.equal(h.confirms.length, 1);
  assert.match(h.confirms[0].message, /这类请求 1 分钟内不再询问/);
  // another operation, another path, even without an id
  r = await step(id, 'get', { path: path.join(dir, 'a.txt'), op: newOp() }, short);
  assert.equal(r.code, 0);
  r = await step(id, 'list', { path: env.work, op: newOp() }, short);
  assert.equal(r.code, 0);
  assert.equal(h.confirms.length, 1);
  // not for a capability the dialog did not name
  r = await step(id, 'put', { path: path.join(env.work, 'made2'), dir: true, op: newOp() }, short);
  assert.equal(r.code, 0, r.text);
  assert.equal(h.confirms.length, 2);
  assert.equal(h.confirms[1].title, `bunshin：客人${n} 请求写文件`);
  // and not for another accessor
  const other = peer({ read: 'confirm' });
  await step(other, 'stat', { path: dir, op: newOp() }, short);
  assert.equal(h.confirms.length, 3);
  // it is not extended by use
  await sleep(1600);
  r = await step(id, 'stat', { path: dir, op: newOp() }, short);
  assert.equal(r.code, 0);
  assert.equal(h.confirms.length, 4, 'asked again after the time is over');
  const s = grants().find((x) => x.peer === id && x.scope === 'session');
  assert.equal(s, undefined, 'expired entries are dropped on the next write');
});

test('any change to the accessor\'s record forgets the remembered answers', async () => {
  const dir = tree('src3');
  const changes = [
    (id) => upsertPeer({ id, caps: { run: 'auto' } }),
    (id) => upsertPeer({ id, keys: { ai: newKeyLine('rotated') } }),
    (id) => upsertPeer({ id, expires: new Date(Date.now() + 3600000).toISOString() }),
    (id) => upsertPeer({ id, until: { read: new Date(Date.now() + 3600000).toISOString() } }),
    (id) => upsertPeer({ id, paths: { read: [env.work], write: [] } }),
  ];
  for (const change of changes) {
    const id = peer({ read: 'confirm' });
    const h = await fakeHelper((m, i) => (i === 1 ? 'allow_session' : 'allow'));
    const op = newOp();
    await step(id, 'stat', { path: dir, op: newOp() });
    await step(id, 'stat', { path: dir, op });
    assert.equal((await step(id, 'stat', { path: dir, op })).code, 0);
    assert.equal(h.confirms.length, 1);
    const stampBefore = peerStamp(getPeer(id));
    change(id);
    assert.notEqual(peerStamp(getPeer(id)), stampBefore);
    assert.equal((await step(id, 'stat', { path: dir, op })).code, 0);
    assert.equal(h.confirms.length, 2, `asked again after ${change}`);
    assert.ok(grants().filter((g) => g.peer === id).every((g) => g.stamp === peerStamp(getPeer(id))), 'the stale answers are removed');
    h.close();
  }
  // a change that access does not depend on keeps them
  const id = peer({ read: 'confirm' });
  const h = await fakeHelper();
  const op = newOp();
  await step(id, 'stat', { path: dir, op });
  upsertPeer({ id, name: 'renamed' });
  await step(id, 'stat', { path: dir, op });
  assert.equal(h.confirms.length, 1);
});

test('a "deny" stops the whole operation at once, and only that operation', async () => {
  const id = peer({ read: 'confirm' });
  const dir = tree('src4');
  const h = await fakeHelper((m, i) => (i === 1 ? 'deny' : i === 2 ? 'timeout' : 'allow'));
  const op = newOp();
  let r = await step(id, 'stat', { path: dir, op });
  assert.equal(r.code, 3);
  assert.equal(r.reply.error, `The user at box denied this read request.`);
  assert.equal(r.reply.code, 'E_DENIED');
  r = await step(id, 'get', { path: path.join(dir, 'a.txt'), op });
  assert.equal(r.code, 3);
  assert.equal(r.reply.error, 'The user at box denied this read request. (The answer applies to the whole operation.)');
  assert.equal(r.stderr, '', 'no dialog, no signal');
  assert.equal(h.confirms.length, 1);
  // no answer in time counts the same
  const op2 = newOp();
  r = await step(id, 'stat', { path: dir, op: op2 });
  assert.equal(r.code, 3);
  assert.match(r.reply.error, /Nobody confirmed this read request at box within 60 s/);
  r = await step(id, 'stat', { path: dir, op: op2 });
  assert.equal(r.code, 3);
  assert.equal(h.confirms.length, 2);
  // another operation is asked
  r = await step(id, 'stat', { path: dir, op: newOp() });
  assert.equal(r.code, 0);
  assert.equal(h.confirms.length, 3);
  const d = grants().filter((g) => g.peer === id && g.scope === 'deny');
  assert.equal(d.length, 2);
  assert.ok(d.every((g) => g.target === undefined));
});

test('processes of one operation started together show one dialog', async () => {
  const id = peer({ read: 'confirm' });
  const dir = tree('src5');
  let answerIt;
  const h = await fakeHelper(() => new Promise((r) => { answerIt = r; }));
  const op = newOp();
  const arg = { op, opRoot: dir };
  const procs = [
    step(id, 'get', { path: path.join(dir, 'a.txt'), ...arg }),
    step(id, 'get', { path: path.join(dir, 'sub', 'b.txt'), ...arg }),
    step(id, 'hash', { path: path.join(dir, 'a.txt'), ...arg }),
    step(id, 'list', { path: dir, ...arg }),
  ];
  await waitFor(() => h.confirms.length >= 1, 5000, 'the dialog');
  await sleep(700);
  assert.equal(h.confirms.length, 1, 'the others wait for the answer');
  assert.equal(fs.readdirSync(path.join(env.gate, 'confirm')).length, 1);
  answerIt('allow');
  const done = await Promise.all(procs);
  assert.deepEqual(done.map((r) => r.code), [0, 0, 0, 0], done.map((r) => r.text).join('|'));
  assert.equal(h.confirms.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(env.gate, 'confirm')), [], 'the lock is released');
  // and all of them fail together on a deny
  let denyIt;
  h.close();
  const h2 = await fakeHelper(() => new Promise((r) => { denyIt = r; }));
  const op2 = newOp();
  const procs2 = [0, 1, 2].map(() => step(id, 'stat', { path: dir, op: op2 }));
  await waitFor(() => h2.confirms.length >= 1, 5000, 'the dialog');
  await sleep(400);
  denyIt('deny');
  const done2 = await Promise.all(procs2);
  assert.deepEqual(done2.map((r) => r.code), [3, 3, 3]);
  assert.equal(h2.confirms.length, 1);
});

test('the holder of the dialog dies without an answer: the waiting process asks itself', async () => {
  const id = peer({ read: 'confirm' });
  const dir = tree('src6');
  const h = await fakeHelper((m, i) => (i === 1 ? undefined : 'allow'));
  const op = newOp();
  const first = spawnGate({ peer: id, mode: 'stat', arg: { path: dir, op }, env: ANY });
  first.stdin.end();
  await waitFor(() => h.confirms.length === 1, 5000, 'the first dialog');
  const second = step(id, 'stat', { path: dir, op });
  await sleep(600);
  assert.equal(h.confirms.length, 1, 'the second waits');
  first.kill('SIGKILL');
  await first.exited;
  const r = await second;
  assert.equal(r.code, 0, r.text);
  assert.equal(r.reply.ok, true);
  assert.equal(h.confirms.length, 2, 'it never continues without an answer of its own');
  assert.deepEqual(fs.readdirSync(path.join(env.gate, 'confirm')), []);
  // a lock file without a readable owner is not an answer either
  const op2 = newOp();
  const ctx = { peerId: id, key: 'ai', peer: getPeer(id), os: 'linux' };
  const t = tryDialogLock(ctx, op2);
  assert.equal(typeof t.release, 'function');
  const lockFile = path.join(env.gate, 'confirm', fs.readdirSync(path.join(env.gate, 'confirm'))[0]);
  fs.writeFileSync(lockFile, '');
  const longAgo = new Date(Date.now() - 10000);
  fs.utimesSync(lockFile, longAgo, longAgo); // empty for a while: its creator is gone
  const r2 = await step(id, 'stat', { path: dir, op: op2 });
  assert.equal(r2.code, 0);
  assert.equal(h.confirms.length, 3);
  t.release();
});

test('a lock that was created this instant and is still empty counts as held', async () => {
  // Creating the lock and writing the pid into it are two steps. A process that looked in
  // between used to read "no holder", remove the lock and ask as well: two dialogs for
  // processes of one transfer that started together (seen when the machine was busy).
  const id = peer({ read: 'confirm' });
  const dir = tree('src6b');
  const h = await fakeHelper();
  const op = newOp();
  const ctx = { peerId: id, key: 'ai', peer: getPeer(id), os: 'linux' };
  const mine = tryDialogLock(ctx, op);
  assert.equal(typeof mine.release, 'function');
  const lockFile = path.join(env.gate, 'confirm', fs.readdirSync(path.join(env.gate, 'confirm'))[0]);
  fs.writeFileSync(lockFile, ''); // the state between the two steps
  assert.deepEqual(tryDialogLock(ctx, op), { holder: null, filling: true });
  breakDialogLock(ctx, op, null);
  assert.ok(fs.existsSync(lockFile), 'not removed');
  const waiting = step(id, 'stat', { path: dir, op });
  await sleep(700);
  assert.equal(h.confirms.length, 0, 'the other process waits instead of asking too');
  assert.ok(fs.existsSync(lockFile));
  // The creator finishes writing and answers: the waiting process goes on with that answer.
  fs.writeFileSync(lockFile, String(process.pid));
  await sleep(400);
  assert.equal(h.confirms.length, 0);
  recordGrant(ctx, { scope: 'op', caps: ['read'], op, target: { path: dir } });
  mine.release();
  const r = await waiting;
  assert.equal(r.code, 0, r.text);
  assert.equal(h.confirms.length, 0, 'no dialog of its own');
  // Empty for longer than a creator needs: abandoned, and only then removed.
  const op3 = newOp();
  const t3 = tryDialogLock(ctx, op3);
  const lock3 = path.join(env.gate, 'confirm', fs.readdirSync(path.join(env.gate, 'confirm'))[0]);
  fs.writeFileSync(lock3, '');
  const old = new Date(Date.now() - 5000);
  fs.utimesSync(lock3, old, old);
  assert.deepEqual(tryDialogLock(ctx, op3), { holder: null });
  breakDialogLock(ctx, op3, null);
  assert.ok(!fs.existsSync(lock3));
  t3.release();
});

test('the gateway is told that a dialog is open: one stderr line, before the answer, only with an id', async () => {
  const id = peer({ read: 'confirm', forward: 'confirm' }, { name: 'sig' });
  const dir = tree('src7');
  let answerIt;
  const h = await fakeHelper(() => new Promise((r) => { answerIt = r; }));
  const child = spawnGate({ peer: id, mode: 'stat', arg: { path: dir, op: newOp() }, env: ANY });
  const out = runToEnd(child);
  await waitFor(() => h.confirms.length === 1, 5000, 'the dialog');
  await waitFor(() => child.stderrText.includes('\n'), 2000, 'the signal');
  assert.equal(child.stderrText, '{"bunshin":"confirm","timeoutSec":60}\n');
  assert.equal(child.exitCode, null, 'the dialog is still open');
  answerIt('allow');
  const r = await out;
  assert.equal(r.code, 0);
  assert.equal(r.stderr, '{"bunshin":"confirm","timeoutSec":60}\n');
  assert.equal(JSON.parse(r.out.toString()).ok, true);
  h.close();
  // without an id nothing is written: an older gateway shows stderr as the failure reason
  const h2 = await fakeHelper(() => 'deny');
  const old = await step(id, 'stat', { path: dir });
  assert.equal(old.code, 3);
  assert.equal(old.stderr, '');
  assert.equal(h2.confirms.length, 1);
  // a remembered answer opens no dialog and sends no signal
  h2.close();
  const h3 = await fakeHelper();
  const op = newOp();
  assert.equal((await step(id, 'stat', { path: dir, op })).stderr, '{"bunshin":"confirm","timeoutSec":60}\n');
  assert.equal((await step(id, 'stat', { path: dir, op })).stderr, '');
  assert.equal(h3.confirms.length, 1);
  h3.close();
  // nobody to ask: no signal, the documented message, and nothing is remembered
  const op3 = newOp();
  const none = await step(id, 'stat', { path: dir, op: op3 });
  assert.equal(none.code, 3);
  assert.equal(none.stderr, '');
  assert.match(none.reply.error, /needs confirmation at box but nobody is there to confirm/);
  const h4 = await fakeHelper();
  assert.equal((await step(id, 'stat', { path: dir, op: op3 })).code, 0, 'asked as soon as somebody is there');
  assert.equal(h4.confirms.length, 1);
});

test('the confirm timeout of the machine is what the signal and the dialog carry', async () => {
  const id = peer({ read: 'confirm' });
  const dir = tree('src7b');
  const gateJson = path.join(env.gate, 'gate.json');
  const saved = fs.readFileSync(gateJson, 'utf8');
  const g = JSON.parse(saved);
  g.features = { ...(g.features || {}), confirmTimeoutSec: 25 };
  fs.writeFileSync(gateJson, JSON.stringify(g));
  try {
    const h = await fakeHelper();
    const r = await step(id, 'stat', { path: dir, op: newOp() });
    assert.equal(r.code, 0, r.text);
    assert.equal(r.stderr, '{"bunshin":"confirm","timeoutSec":25}\n');
    assert.equal(h.confirms[0].timeoutSec, 25);
  } finally {
    fs.writeFileSync(gateJson, saved);
  }
});

test('a destination: looking (read) then writing shows one dialog when the operation names its capabilities', async () => {
  const dest = path.join(env.work, 'dest8');
  fs.mkdirSync(dest);
  const id = peer({ read: 'confirm', write: 'confirm' });
  const h = await fakeHelper();
  const op = newOp();
  const o = { op, opRoot: dest, opCaps: ['transfer', 'read', 'write'] };
  // the gateway looks at the parent of the destination first
  let r = await step(id, 'stat', { path: path.dirname(dest), ...o });
  assert.equal(r.code, 0, r.text);
  assert.equal(h.confirms.length, 1);
  assert.equal(h.confirms[0].title, `bunshin：客人${n} 请求读文件、写文件`);
  assert.ok(h.confirms[0].message.includes(`本次传输中 ${dest} 下的全部请求`));
  r = await step(id, 'stat', { path: dest, ...o });
  assert.equal(r.code, 0);
  r = await step(id, 'put', { path: path.join(dest, 'sub'), dir: true, ...o });
  assert.equal(r.code, 0, r.text);
  r = await step(id, 'put', { path: path.join(dest, 'sub', 'f.txt'), size: 3, ...o }, {}, Buffer.from('abc'));
  assert.equal(r.code, 0, r.text);
  assert.equal(fs.readFileSync(path.join(dest, 'sub', 'f.txt'), 'utf8'), 'abc');
  r = await step(id, 'hash', { path: path.join(dest, 'sub', 'f.txt'), ...o });
  assert.equal(r.code, 0);
  assert.equal(h.confirms.length, 1, 'one dialog for reading and writing');
  // writing outside the root is a new question, also a file next to it
  r = await step(id, 'put', { path: dest + '-other', dir: true, ...o });
  assert.equal(h.confirms.length, 2);
  // a file upload never rides on the "parent directory" rule
  const op3 = newOp();
  await step(id, 'stat', { path: path.join(dest, 'deep', 'er'), op: op3, opRoot: path.join(dest, 'deep', 'er'), opCaps: o.opCaps });
  assert.equal(h.confirms.length, 3);
  r = await step(id, 'put', { path: path.join(dest, 'deep'), size: 1, op: op3, opRoot: path.join(dest, 'deep', 'er'), opCaps: o.opCaps }, {}, Buffer.from('x'));
  assert.equal(h.confirms.length, 4, 'a file at an ancestor of the granted root needs its own answer');
  // without opCaps: one dialog per capability
  const h2calls = h.confirms.length;
  const op2 = newOp();
  const dest2 = path.join(env.work, 'dest8b');
  fs.mkdirSync(dest2);
  await step(id, 'stat', { path: dest2, op: op2, opRoot: dest2 });
  r = await step(id, 'put', { path: path.join(dest2, 'sub'), dir: true, op: op2, opRoot: dest2 });
  assert.equal(r.code, 0);
  assert.equal(h.confirms.length, h2calls + 2);
  assert.equal(h.confirms[h2calls].title, `bunshin：客人${n} 请求读文件`);
  assert.equal(h.confirms[h2calls + 1].title, `bunshin：客人${n} 请求写文件`);
});

test('naming a capability in the operation never grants it: denied stays denied, auto is not asked', async () => {
  const dest = path.join(env.work, 'dest9');
  fs.mkdirSync(dest);
  const id = peer({ read: 'confirm', write: 'deny' });
  const h = await fakeHelper();
  const op = newOp();
  const o = { op, opRoot: dest, opCaps: ['transfer', 'read', 'write', 'run', 'admin', 'manage', 'nonsense', 7] };
  let r = await step(id, 'stat', { path: dest, ...o });
  assert.equal(r.code, 0, r.text);
  assert.equal(h.confirms.length, 1);
  assert.equal(h.confirms[0].title, `bunshin：客人${n} 请求读文件`, 'only what can be confirmed is named');
  assert.deepEqual(grants().find((g) => g.peer === id).caps, ['read']);
  r = await step(id, 'put', { path: path.join(dest, 'sub'), dir: true, ...o });
  assert.equal(r.code, 3);
  assert.match(r.reply.error, /write is not granted to/);
  assert.equal(fs.existsSync(path.join(dest, 'sub')), false);
  assert.equal(h.confirms.length, 1);
  // write switched to confirm afterwards: the record changed, everything is asked again
  upsertPeer({ id, caps: { write: 'confirm' } });
  r = await step(id, 'put', { path: path.join(dest, 'sub'), dir: true, ...o });
  assert.equal(r.code, 0);
  assert.equal(h.confirms.length, 2);
  // a grant never reaches a protected path
  const keys = path.join(env.home, '.ssh', 'id_demo');
  fs.mkdirSync(path.dirname(keys), { recursive: true });
  fs.writeFileSync(keys, 'secret');
  const op2 = newOp();
  await step(id, 'stat', { path: env.home, op: op2, opRoot: env.home, opCaps: ['read'] });
  r = await step(id, 'get', { path: keys, op: op2, opRoot: env.home, opCaps: ['read'] });
  assert.equal(r.code, 3);
  assert.match(r.reply.error, /protected path/);
});

test('tunnels: one dialog for the connections of one forward, per target', async () => {
  const id = peer({ forward: 'confirm' });
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.end('hi');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const other = net.createServer((s) => s.end('yo'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  try {
    const h = await fakeHelper();
    const op = newOp();
    const tcp = (arg) => runToEnd(spawnGate({ peer: id, mode: 'tcp', arg, env: ANY }), '');
    let r = await tcp({ port, op });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out.toString(), 'hi');
    assert.equal(r.stderr, '{"bunshin":"confirm","timeoutSec":60}\n');
    assert.equal(h.confirms.length, 1);
    assert.equal(h.confirms[0].title, `bunshin：客人${n} 请求端口转发`);
    assert.ok(h.confirms[0].message.includes(`「允许一次」＝这一条隧道（127.0.0.1:${port}）的全部连接`), h.confirms[0].message);
    for (let i = 0; i < 3; i++) {
      r = await tcp({ port, op });
      assert.equal(r.out.toString(), 'hi');
      assert.equal(r.stderr, '');
    }
    assert.equal(h.confirms.length, 1);
    // another port under the same id, and the same port written differently
    r = await tcp({ port: other.address().port, op });
    assert.equal(r.out.toString(), 'yo');
    assert.equal(h.confirms.length, 2);
    r = await tcp({ port, host: 'localhost', op });
    assert.equal(h.confirms.length, 3);
    // a tunnel answer does not open files, a file answer does not open tunnels
    upsertPeer({ id, caps: { read: 'confirm' } });
    await tcp({ port, op });
    assert.equal(h.confirms.length, 4);
    r = await step(id, 'stat', { path: env.work, op });
    assert.equal(h.confirms.length, 5);
    assert.equal(h.confirms[4].title, `bunshin：客人${n} 请求读文件`);
    const g = grants().filter((x) => x.peer === id);
    assert.deepEqual(g.map((x) => x.targetKind).sort(), ['path', 'text']);
  } finally {
    server.close();
    other.close();
  }
});

test('grant store: coverage rules, lifetimes, and a file that cannot be trusted', async () => {
  const id = peer({ read: 'confirm', write: 'confirm' });
  const ctx = { peerId: id, key: 'ai', peer: getPeer(id), os: 'linux' };
  const op = newOp();
  assert.equal(validOp(op), op);
  for (const bad of ['', 'abc', 'x'.repeat(65), 'has space 1234567890', '../../../etc/passwd00', null, 7, {}]) assert.equal(validOp(bad), null);
  assert.equal(findGrant(ctx, { caps: ['read'], op, target: { path: '/data/x' } }), null);
  recordGrant(ctx, { scope: 'op', caps: ['read'], op, target: { path: '/data/x' } });
  const hit = (o) => findGrant(ctx, { caps: ['read'], op, ...o });
  assert.deepEqual(hit({ target: { path: '/data/x' } }), { scope: 'op' });
  assert.deepEqual(hit({ target: { path: '/data/x/deep/file' } }), { scope: 'op' });
  assert.equal(hit({ target: { path: '/data/xy' } }), null, 'a name that only starts the same');
  assert.equal(hit({ target: { path: '/data' } }), null);
  assert.deepEqual(hit({ target: { path: '/data', ancestorOk: true } }), { scope: 'op' });
  assert.equal(hit({ target: { path: '/other', ancestorOk: true } }), null);
  assert.equal(hit({ target: { text: '/data/x' } }), null, 'kinds do not mix');
  assert.equal(hit({}), null);
  assert.equal(findGrant(ctx, { caps: ['read', 'write'], op, target: { path: '/data/x' } }), null, 'every capability must be covered');
  assert.equal(findGrant(ctx, { caps: ['read'], op: newOp(), target: { path: '/data/x' } }), null);
  assert.equal(findGrant({ ...ctx, key: 'admin' }, { caps: ['read'], op, target: { path: '/data/x' } }), null);
  assert.equal(findGrant({ ...ctx, peerId: 'someone' }, { caps: ['read'], op, target: { path: '/data/x' } }), null);
  // Windows paths compare without case
  const w = { ...ctx, os: 'windows' };
  const wop = newOp();
  recordGrant(w, { scope: 'op', caps: ['read'], op: wop, target: { path: 'C:\\Data\\X' } });
  assert.deepEqual(findGrant(w, { caps: ['read'], op: wop, target: { path: 'c:\\data\\x\\File.txt' } }), { scope: 'op' });
  // unknown capability names are not stored; invalid scopes and ids are ignored
  recordGrant(ctx, { scope: 'session', caps: ['write', 'everything'] });
  assert.deepEqual(grants().find((g) => g.peer === id && g.scope === 'session').caps, ['write']);
  const count = grants().length;
  recordGrant(ctx, { scope: 'forever', caps: ['read'], op });
  recordGrant(ctx, { scope: 'op', caps: ['read'], op: 'bad', target: { path: '/' } });
  recordGrant(ctx, { scope: 'deny', caps: ['read'] });
  assert.equal(grants().length, count);
  // lifetimes: idle, absolute, future-dated entries
  const lim = grantLimits();
  assert.deepEqual([lim.idleMs, lim.maxMs, lim.sessionMs, lim.denyMs], [30 * 60000, 12 * 3600000, 30 * 60000, 60000]);
  const edit = (fn) => {
    const d = JSON.parse(fs.readFileSync(grantsFile(), 'utf8'));
    for (const g of d.grants) if (g.peer === id && g.target === '/data/x') fn(g);
    fs.writeFileSync(grantsFile(), JSON.stringify(d));
  };
  const now = Date.now();
  edit((g) => { g.lastUsed = now - 31 * 60000; g.created = now - 40 * 60000; });
  assert.equal(hit({ target: { path: '/data/x' } }), null, 'unused for more than 30 minutes');
  edit((g) => { g.lastUsed = now - 20 * 60000; });
  assert.deepEqual(hit({ target: { path: '/data/x' } }), { scope: 'op' });
  // use refreshes it (at most every few seconds), so a long transfer keeps its answer
  touchGrant(ctx, { op });
  assert.ok(grants().find((g) => g.target === '/data/x').lastUsed >= now);
  edit((g) => { g.created = now - 13 * 3600000; g.lastUsed = now; });
  assert.equal(hit({ target: { path: '/data/x' } }), null, 'never longer than 12 hours');
  edit((g) => { g.created = now + 3600000; g.lastUsed = now + 3600000; });
  assert.equal(hit({ target: { path: '/data/x' } }), null, 'an entry from the future is not believed');
  // a deny wins over an allow of the same operation; a later allow replaces the deny
  const op2 = newOp();
  recordGrant(ctx, { scope: 'op', caps: ['read'], op: op2, target: { path: '/d' } });
  recordGrant(ctx, { scope: 'deny', caps: ['read'], op: op2 });
  assert.deepEqual(findGrant(ctx, { caps: ['read'], op: op2, target: { path: '/d' } }), { scope: 'deny' });
  recordGrant(ctx, { scope: 'op', caps: ['read'], op: op2, target: { path: '/d' } });
  assert.deepEqual(findGrant(ctx, { caps: ['read'], op: op2, target: { path: '/d' } }), { scope: 'op' });
  // a corrupt file is no memory, and is replaced by the next answer
  fs.writeFileSync(grantsFile(), '{"grants": [null, 5, {"scope":"op"}');
  assert.equal(findGrant(ctx, { caps: ['read'], op: op2, target: { path: '/d' } }), null);
  fs.writeFileSync(grantsFile(), JSON.stringify({ grants: [null, 5, 'x', { scope: 'session', peer: id, key: 'ai', caps: 'read', created: now, stamp: peerStamp(ctx.peer) }] }));
  assert.equal(findGrant(ctx, { caps: ['read'], op: op2, target: { path: '/d' } }), null, 'malformed entries match nothing');
  recordGrant(ctx, { scope: 'session', caps: ['read'] });
  assert.deepEqual(findGrant(ctx, { caps: ['read'] }), { scope: 'session' });
  // a stale file lock (left by a killed process) does not block answers forever
  fs.writeFileSync(grantsFile() + '.lock', '1');
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(grantsFile() + '.lock', old, old);
  recordGrant(ctx, { scope: 'op', caps: ['write'], op, target: { text: 'h:1' } });
  assert.deepEqual(findGrant(ctx, { caps: ['write'], op, target: { text: 'h:1' } }), { scope: 'op' });
  assert.equal(fs.existsSync(grantsFile() + '.lock'), false);
  // dialog lock: one holder, release only by the owner, break only the lock that was seen
  const a = tryDialogLock(ctx, op);
  assert.equal(typeof a.release, 'function');
  assert.deepEqual(tryDialogLock(ctx, op), { holder: process.pid });
  assert.equal(typeof tryDialogLock(ctx, newOp()).release, 'function', 'per operation');
  breakDialogLock(ctx, op, 999999);
  assert.deepEqual(tryDialogLock(ctx, op), { holder: process.pid }, 'someone else\'s lock is not broken by mistake');
  a.release();
  const b = tryDialogLock(ctx, op);
  assert.equal(typeof b.release, 'function');
  b.release();
});

test('grant store: dialog locks left by killed holders are pruned, live and recent ones are kept', async () => {
  const id = peer({ read: 'confirm' });
  const ctx = { peerId: id, key: 'ai', peer: getPeer(id), os: 'linux' };
  const dir = path.join(env.gate, 'confirm');
  fs.mkdirSync(dir, { recursive: true });
  const lock = (name, text, ageMin) => {
    const f = path.join(dir, `${name}.lock`);
    fs.writeFileSync(f, text);
    const t = new Date(Date.now() - ageMin * 60000);
    fs.utimesSync(f, t, t);
    return f;
  };
  // a pid that is certainly gone: a child that has exited
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const files = {
    deadOld: lock('a'.repeat(16), String(dead), 20),
    emptyOld: lock('b'.repeat(16), '', 20),
    deadRecent: lock('c'.repeat(16), String(dead), 5), // its waiters may still come
    liveOld: lock('d'.repeat(16), String(process.pid), 20), // a holder that still exists
    liveAncient: lock('e'.repeat(16), String(process.pid), 25 * 60), // older than any dialog: a reused pid
    other: lock('not-a-dialog-lock', String(dead), 20), // not ours to judge
  };
  pruneDialogLocks();
  const left = () => Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.existsSync(f)]));
  assert.deepEqual(left(), { deadOld: false, emptyOld: false, deadRecent: true, liveOld: true, liveAncient: false, other: true });
  // writing an answer prunes as well, and so does taking a dialog lock
  const again = lock('f'.repeat(16), String(dead), 20);
  recordGrant(ctx, { scope: 'session', caps: ['read'] });
  assert.equal(fs.existsSync(again), false, 'pruned when the grants file is written');
  const third = lock('0'.repeat(16), String(dead), 20);
  const mine = tryDialogLock(ctx, newOp());
  assert.equal(typeof mine.release, 'function');
  assert.equal(fs.existsSync(third), false, 'pruned by the process that takes a dialog lock');
  mine.release();
  // the threshold follows the longest dialog; the variable exists for tests
  process.env.BUNSHIN_DIALOG_LOCK_STALE_MS = '1000';
  try {
    const short = lock('1'.repeat(16), String(dead), 1 / 30);
    pruneDialogLocks();
    assert.equal(fs.existsSync(short), false);
  } finally {
    delete process.env.BUNSHIN_DIALOG_LOCK_STALE_MS;
  }
  for (const f of Object.values(files)) fs.rmSync(f, { force: true });
});

test('confirmCaps in a one-shot process: no id means no memory and no signal; mcp sessions are unchanged', async () => {
  const id = peer({ read: 'confirm' });
  const asked = [];
  const signals = [];
  const answers = ['allow', 'allow', 'allow_session', 'deny'];
  const mk = () => ({
    machineId: 'box', peerId: id, key: 'ai', peer: getPeer(id), peerName: 'P', os: 'linux', features: {}, sessionAllowed: new Set(),
    signalConfirm: (i) => signals.push(i),
    desktop: async () => ({ call: async (m, p) => { asked.push(p); return { decision: answers.shift() }; } }),
  });
  let r = await confirmCaps(mk(), ['read'], 'stat: /x', { oneShot: true, target: { path: '/x' } });
  assert.deepEqual([r.allowed, r.decision], [true, 'allow']);
  assert.equal(signals.length, 0);
  r = await confirmCaps(mk(), ['read'], 'stat: /x', { oneShot: true, target: { path: '/x' } });
  assert.equal(asked.length, 2);
  // mcp: the signal goes out, "allow for this session" stays in the process only
  const s = mk();
  r = await confirmCaps(s, ['read'], 'read: /x');
  assert.equal(r.decision, 'allow_session');
  assert.deepEqual(signals, [{ timeoutSec: 60, caps: ['read'] }]);
  assert.equal((await confirmCaps(s, ['read'], 'read: /y')).decision, 'session');
  assert.equal(asked.length, 3);
  assert.equal(grants().filter((g) => g.peer === id).length, 0, 'nothing of this reaches the grants file');
  r = await confirmCaps(mk(), ['read'], 'read: /x');
  assert.equal(r.allowed, false);
  // nothing in confirm mode: nothing to ask
  assert.deepEqual(await confirmCaps(mk(), [], 'x', { oneShot: true, op: newOp() }), { allowed: true, decision: 'session' });
  // a helper that fails mid-dialog is "nobody there", and is not remembered as a deny
  const op = newOp();
  const broken = { ...mk(), desktop: async () => ({ call: async () => { throw new Error('pipe closed'); } }) };
  r = await confirmCaps(broken, ['read'], 'stat: /x', { oneShot: true, op, target: { path: '/x' } });
  assert.equal(r.decision, 'unavailable');
  assert.equal(findGrant(broken, { caps: ['read'], op, target: { path: '/x' } }), null);
  assert.ok(alive(process.pid));
});
