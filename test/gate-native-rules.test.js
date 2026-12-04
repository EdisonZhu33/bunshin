// Capability rules of the native tools (src/gate/tools-native.js) as a Windows gate applies
// them: which session `run` uses, what needs `admin`, what an elevated desktop helper changes,
// `input` with a screenshot, and whose jobs a peer without `admin` may see. The context is a
// real GateContext (real policy and authorization) with its OS set to Windows and a stand-in
// for the desktop helper, so these branches run on any OS.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gateEnv, newKeyLine, readAudit } from './fixtures/gate-harness.mjs';
import { getPeer, loadGate, saveGate, upsertPeer } from '../src/core/gatestore.js';
import { GateContext } from '../src/gate/index.js';
import { callTool, toolCaps, visibleTools } from '../src/gate/mcp-session.js';
import { nativeRule, runSession } from '../src/gate/tools-native.js';

process.env.BUNSHIN_JOB_NOTIFY_CMD = 'off';
const env = gateEnv('bt-gnrules-');
after(() => env.cleanup());

const full = { read: 'auto', write: 'auto', run: 'auto', admin: 'auto', screen: 'auto', input: 'auto', transfer: 'auto' };
upsertPeer({ id: 'boss', keys: { ai: newKeyLine('boss') }, caps: full });
upsertPeer({ id: 'user', keys: { ai: newKeyLine('user') }, caps: { ...full, admin: 'deny' } });
upsertPeer({ id: 'blind', keys: { ai: newKeyLine('blind') }, caps: { ...full, admin: 'deny', screen: 'deny' } });
upsertPeer({ id: 'reader', keys: { ai: newKeyLine('reader') }, caps: { read: 'auto' } });

/** A stand-in for the desktop helper client: records calls, answers from `replies`. */
function fakeDesktop(replies = {}) {
  const calls = [];
  return {
    calls,
    info: { elevated: false },
    async call(method, params, opts) {
      calls.push({ method, params, opts });
      const r = replies[method];
      if (r instanceof Error) throw r;
      return typeof r === 'function' ? r(params) : r ?? {};
    },
  };
}

const SHOT = { width: 800, height: 450, scale: 0.5, source: { x: 0, y: 0, width: 1600, height: 900 }, data: 'AAAA', mime: 'image/jpeg' };

/** A context for `peerId` on a Windows gate. `elevated`: what the helper says about itself. */
function winCtx(peerId, { desktop = fakeDesktop(), elevated = false, os = 'windows' } = {}) {
  const ctx = new GateContext({ gate: loadGate(), peer: getPeer(peerId), peerId, key: 'ai', mode: 'mcp' });
  ctx.os = os;
  ctx.desktop = async () => desktop;
  ctx.desktopInfo = async () => (desktop ? { available: true, elevated } : { available: false });
  const started = [];
  ctx.runs = {
    started,
    async start(a) {
      started.push(a);
      return { text: `exit=0 (1 ms)\nservice: ${a.command}`, running: false, id: 'r1', code: 0 };
    },
  };
  return ctx;
}

const text = (r) => (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const names = (ctx) => visibleTools(ctx).map((t) => t.name);

async function withFeatures(patch, fn) {
  const gate = loadGate();
  saveGate({ ...gate, features: { ...gate.features, ...patch } });
  try {
    return await fn();
  } finally {
    saveGate(gate);
  }
}

// --- B4: Windows routing -----------------------------------------------------------------------

test('Windows: run goes to the service session with admin, else to the desktop session', async () => {
  const boss = winCtx('boss');
  const user = winCtx('user');
  assert.equal(runSession({}, boss), 'service');
  assert.equal(runSession({ session: 'auto' }, boss), 'service');
  assert.equal(runSession({ session: 'desktop' }, boss), 'desktop');
  assert.equal(runSession({}, user), 'desktop');
  assert.equal(runSession({ session: 'service' }, user), 'service');
  assert.equal(runSession({ session: 'desktop' }, winCtx('boss', { os: 'linux' })), 'service', 'no sessions off Windows');
  assert.deepEqual(toolCaps(boss, 'run', {}), ['run', 'admin']);
  assert.deepEqual(toolCaps(boss, 'run', { session: 'desktop' }), ['run']);
  assert.deepEqual(toolCaps(user, 'run', {}), ['run']);
  assert.deepEqual(toolCaps(user, 'run', { session: 'service' }), ['run', 'admin']);
  assert.deepEqual(toolCaps(winCtx('boss', { os: 'linux' }), 'run', { session: 'service' }), ['run']);

  // auto with admin: the gate's own (elevated) session, nothing goes to the helper.
  const r1 = await callTool(boss, { name: 'run', arguments: { command: 'whoami' } });
  assert.equal(text(r1), 'exit=0 (1 ms)\nservice: whoami');
  assert.equal(boss.runs.started.length, 1);
  assert.equal((await boss.desktop()).calls.length, 0);

  // auto without admin: the desktop helper runs it.
  const d = fakeDesktop({ run: { exitCode: 3, stdout: 'hi\n', stderr: '', timedOut: false } });
  const u = winCtx('user', { desktop: d });
  const r2 = await callTool(u, { name: 'run', arguments: { command: 'whoami', timeout_s: 5 } });
  assert.match(text(r2), /^exit=3 \(\d+ ms\)\nhi$/);
  assert.equal(u.runs.started.length, 0);
  assert.deepEqual(d.calls.map((c) => c.method), ['run']);

  // session "service" without admin is refused before anything runs.
  const r3 = await callTool(u, { name: 'run', arguments: { command: 'whoami', session: 'service' } });
  assert.equal(r3.isError, true);
  assert.match(text(r3), /Permission denied on box: admin is not granted to user/);
  assert.equal(u.runs.started.length, 0);
  assert.equal(d.calls.length, 1);
  const e = readAudit(env.gate).filter((x) => x.tool === 'run' && x.peer === 'user');
  assert.deepEqual(e.map((x) => [x.cap, x.decision, x.ok]), [['run', 'auto', true], ['run+admin', 'deny', false]]);
});

test('Windows: job_start and the engine process tools need admin; without it they are not listed', async () => {
  const boss = winCtx('boss');
  const user = winCtx('user');
  assert.deepEqual(toolCaps(boss, 'job_start', {}), ['run', 'admin']);
  assert.deepEqual(toolCaps(winCtx('boss', { os: 'linux' }), 'job_start', {}), ['run']);
  assert.deepEqual(toolCaps(boss, 'start_process', {}), ['run', 'admin']);
  const r = await callTool(user, { name: 'job_start', arguments: { command: 'whoami' } });
  assert.equal(r.isError, true);
  assert.match(text(r), /admin is not granted to user/);
  assert.equal(fs.existsSync(path.join(env.gate, 'jobs')) ? fs.readdirSync(path.join(env.gate, 'jobs')).filter((n) => /^\d{8}-/.test(n)).length : 0, 0);
  const b = names(boss);
  const u = names(user);
  for (const n of ['run', 'run_output', 'job_start', 'job_list', 'start_process', 'screenshot', 'input', 'clipboard', 'notify', 'desktop_windows']) assert.ok(b.includes(n), n);
  for (const n of ['run', 'run_output', 'job_list', 'job_output', 'screenshot', 'input', 'notify']) assert.ok(u.includes(n), n);
  for (const n of ['job_start', 'start_process']) assert.ok(!u.includes(n), n);
  const ro = names(winCtx('reader'));
  for (const n of ['run', 'job_list', 'screenshot', 'input', 'notify']) assert.ok(!ro.includes(n), n);
  assert.ok(ro.includes('notes_get') && ro.includes('status'));
  // notify exists on Windows only.
  const off = await callTool(winCtx('boss', { os: 'linux' }), { name: 'notify', arguments: { title: 't', message: 'm' } });
  assert.match(text(off), /only available on Windows machines/);
});

// --- B2: an elevated helper needs admin ---------------------------------------------------------

test('elevated desktop helper: desktop-session run and input need admin', async () => {
  // Not elevated: allowed as before.
  const d0 = fakeDesktop({ run: { exitCode: 0, stdout: 'ok', stderr: '' }, input: { done: 1 } });
  const plain = winCtx('user', { desktop: d0, elevated: false });
  assert.match(text(await callTool(plain, { name: 'run', arguments: { command: 'whoami', session: 'desktop' } })), /^exit=0/);
  assert.match(text(await callTool(plain, { name: 'input', arguments: { actions: [{ type: 'key', keys: 'enter' }] } })), /done 1 action/);
  assert.deepEqual(d0.calls.map((c) => c.method), ['run', 'input']);

  // Elevated (the helper says so): the first call finds out and is refused by the handler ...
  const d1 = fakeDesktop({ run: { exitCode: 0, stdout: 'ok', stderr: '' }, input: { done: 1 } });
  const user = winCtx('user', { desktop: d1, elevated: true });
  assert.deepEqual(toolCaps(user, 'run', { session: 'desktop' }), ['run'], 'not known before the helper was asked');
  const r1 = await callTool(user, { name: 'run', arguments: { command: 'whoami', session: 'desktop' } });
  assert.equal(r1.isError, true);
  assert.match(text(r1), /Permission denied on box: admin is not granted to user/);
  // ... and from then on the capability list says it, so the call is refused before the handler.
  assert.deepEqual(toolCaps(user, 'run', { session: 'desktop' }), ['run', 'admin']);
  assert.deepEqual(toolCaps(user, 'run', {}), ['run', 'admin'], 'auto falls to the desktop session, which is elevated');
  assert.deepEqual(toolCaps(user, 'input', { actions: [] }), ['input', 'admin']);
  const r2 = await callTool(user, { name: 'input', arguments: { actions: [{ type: 'launch', path: 'cmd.exe' }] } });
  assert.equal(r2.isError, true);
  assert.match(text(r2), /admin is not granted to user/);
  assert.equal(d1.calls.length, 0, 'nothing reached the helper');
  assert.ok(!names(user).includes('input') && !names(user).includes('run'));
  // screenshot, the window list and the clipboard are unchanged.
  for (const n of ['screenshot', 'desktop_windows', 'clipboard']) assert.ok(names(user).includes(n), n);

  // A fresh session asks again: input is refused on its first call too.
  const d2 = fakeDesktop({ input: { done: 1 } });
  const r3 = await callTool(winCtx('user', { desktop: d2, elevated: true }), { name: 'input', arguments: { actions: [{ type: 'key', keys: 'a' }] } });
  assert.match(text(r3), /admin is not granted to user/);
  assert.equal(d2.calls.length, 0);

  // With admin both work, elevated or not. `admin` is authorized exactly once per call: by the
  // handler while the capability list does not know yet, by the normal check afterwards (in
  // confirm mode a second authorization would be a second dialog).
  const d3 = fakeDesktop({ run: { exitCode: 0, stdout: 'ok', stderr: '' }, input: { done: 1 } });
  const boss = winCtx('boss', { desktop: d3, elevated: true });
  const asked = [];
  const authorize = boss.authorize.bind(boss);
  boss.authorize = (req) => {
    asked.push(req.caps.join('+'));
    return authorize(req);
  };
  assert.match(text(await callTool(boss, { name: 'run', arguments: { command: 'whoami', session: 'desktop' } })), /^exit=0/);
  assert.deepEqual(asked.splice(0), ['run', 'admin']);
  assert.match(text(await callTool(boss, { name: 'input', arguments: { actions: [{ type: 'key', keys: 'a' }] } })), /done 1/);
  assert.deepEqual(asked.splice(0), ['input+admin']);
  assert.match(text(await callTool(boss, { name: 'run', arguments: { command: 'whoami', session: 'desktop' } })), /^exit=0/);
  assert.deepEqual(asked.splice(0), ['run+admin']);
  assert.deepEqual(d3.calls.map((c) => c.method), ['run', 'input', 'run']);
});

test('the desktopElevated switch counts as elevated without asking; a silent helper is not assumed unelevated', async () => {
  await withFeatures({ desktopElevated: true }, async () => {
    const d = fakeDesktop({ run: { exitCode: 0, stdout: '', stderr: '' } });
    const user = winCtx('user', { desktop: d, elevated: false });
    assert.deepEqual(toolCaps(user, 'run', { session: 'desktop' }), ['run', 'admin']);
    assert.deepEqual(toolCaps(user, 'input', { actions: [] }), ['input', 'admin']);
    const r = await callTool(user, { name: 'run', arguments: { command: 'whoami' } });
    assert.match(text(r), /admin is not granted to user/);
    assert.equal(d.calls.length, 0);
    // Called past the capability check, the handler still refuses.
    const direct = await nativeRule('input').handler(user, { actions: [{ type: 'key', keys: 'a' }] });
    assert.equal(direct.isError, true);
    assert.equal(d.calls.length, 0);
  });
  // The helper is there but does not answer the question: the call fails and can be retried.
  const d = fakeDesktop({ run: { exitCode: 0, stdout: '', stderr: '' } });
  const user = winCtx('user', { desktop: d });
  user.desktopInfo = async () => ({ available: false });
  const r = await callTool(user, { name: 'run', arguments: { command: 'whoami' } });
  assert.equal(r.isError, true);
  assert.match(text(r), /did not answer when asked whether it runs elevated; try again/);
  assert.equal(d.calls.length, 0);
});

// --- B3: a screenshot is a screenshot -----------------------------------------------------------

test('input with screenshot_after needs screen as well', async () => {
  const d = fakeDesktop({ input: { done: 1 }, screenshot: SHOT });
  const blind = winCtx('blind', { desktop: d });
  assert.deepEqual(toolCaps(blind, 'input', { actions: [] }), ['input']);
  assert.deepEqual(toolCaps(blind, 'input', { actions: [], screenshot_after: true }), ['input', 'screen']);
  assert.deepEqual(toolCaps(blind, 'input', { actions: [], screenshot_after: false }), ['input']);
  const denied = await callTool(blind, { name: 'input', arguments: { actions: [{ type: 'wait', ms: 1 }], screenshot_after: true } });
  assert.equal(denied.isError, true);
  assert.match(text(denied), /Permission denied on box: screen is not granted to blind/);
  assert.equal(d.calls.length, 0, 'nothing was sent to the helper, not even the actions');
  // Without the flag the call goes through, and no screenshot is taken.
  const ok = await callTool(blind, { name: 'input', arguments: { actions: [{ type: 'wait', ms: 1 }] } });
  assert.equal(text(ok), 'done 1 action(s)');
  assert.deepEqual(d.calls.map((c) => c.method), ['input']);
  assert.ok(!names(blind).includes('screenshot') && names(blind).includes('input'));
  // With screen the image comes back.
  const d2 = fakeDesktop({ input: { done: 1 }, screenshot: SHOT });
  const r = await callTool(winCtx('user', { desktop: d2 }), { name: 'input', arguments: { actions: [{ type: 'wait', ms: 1 }], screenshot_after: true } });
  assert.deepEqual(r.content.map((c) => c.type), ['text', 'image', 'text']);
  assert.deepEqual(d2.calls.map((c) => c.method), ['input', 'screenshot']);
  const e = readAudit(env.gate).filter((x) => x.tool === 'input' && x.peer === 'blind');
  assert.deepEqual(e.map((x) => [x.cap, x.decision]), [['input+screen', 'deny'], ['input', 'auto']]);
});

// --- B7: jobs of other accessors on Windows -----------------------------------------------------

test('Windows: without admin a peer sees, reads and stops only the jobs it started', async () => {
  const jobs = path.join(env.gate, 'jobs');
  const mk = (id, peer, exit) => {
    const dir = path.join(jobs, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id, name: `job of ${peer}`, command: 'secret --token x', cwd: 'C:\\', peer, started: new Date().toISOString(), pid: 999999999, startKey: '1', node: 'node.exe', env: {} }));
    fs.writeFileSync(path.join(dir, 'out.log'), `output of ${peer}\n`);
    if (exit) fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify(exit));
    return id;
  };
  const bossJob = mk('20260102-000000-aaaa', 'boss', { code: 0, ended: Date.now(), notified: 'none' });
  const userJob = mk('20260102-000001-bbbb', 'user', { code: 2, ended: Date.now(), notified: 'none' });
  const user = winCtx('user');
  const boss = winCtx('boss');

  assert.deepEqual(toolCaps(user, 'job_output', { id: userJob }), ['run']);
  assert.deepEqual(toolCaps(user, 'job_output', { id: bossJob }), ['run', 'admin']);
  assert.deepEqual(toolCaps(user, 'job_stop', { id: bossJob }), ['run', 'admin']);
  assert.deepEqual(toolCaps(user, 'job_output', { id: 'nonsense' }), ['run']);
  assert.deepEqual(toolCaps(winCtx('user', { os: 'linux' }), 'job_output', { id: bossJob }), ['run'], 'elsewhere jobs are not elevated');

  const list = text(await callTool(user, { name: 'job_list', arguments: {} }));
  assert.match(list, new RegExp(`${userJob}\\s+finished exit=2`));
  assert.ok(!list.includes(bossJob) && !list.includes('job of boss'));
  assert.match(list, /\(1 job started by other accessors not shown: seeing them needs admin on box\.\)$/);
  assert.match(text(await callTool(user, { name: 'job_output', arguments: { id: userJob } })), /finished exit=2[\s\S]*output of user/);
  const denied = await callTool(user, { name: 'job_output', arguments: { id: bossJob } });
  assert.equal(denied.isError, true);
  assert.match(text(denied), /admin is not granted to user/);
  assert.ok(!text(denied).includes('output of boss'));
  const stop = await callTool(user, { name: 'job_stop', arguments: { id: bossJob } });
  assert.match(text(stop), /admin is not granted to user/);
  // Called past the capability check, the handlers still refuse.
  const direct = await nativeRule('job_output').handler(user, { id: bossJob });
  assert.equal(direct.isError, true);
  assert.equal((await nativeRule('job_stop').handler(user, { id: bossJob })).isError, true);
  // Unknown ids are reported as such, not as a permission problem.
  assert.match(text(await callTool(user, { name: 'job_output', arguments: { id: '../x' } })), /Invalid job id/);
  assert.match(text(await callTool(user, { name: 'job_output', arguments: { id: '20200101-000000-abcd' } })), /No job with id/);

  // With admin: everything.
  const all = text(await callTool(boss, { name: 'job_list', arguments: {} }));
  assert.ok(all.includes(bossJob) && all.includes(userJob) && !/not shown/.test(all));
  assert.match(text(await callTool(boss, { name: 'job_output', arguments: { id: userJob } })), /output of user/);
  assert.match(text(await callTool(boss, { name: 'job_stop', arguments: { id: userJob } })), new RegExp(`^job ${userJob}: finished exit=2$`));
  // A peer with nothing of its own.
  assert.match(text(await callTool(winCtx('blind'), { name: 'job_list', arguments: {} })), /^No jobs\.\n\(2 jobs started by other accessors not shown/);
  // Off Windows the list is not filtered.
  const posix = text(await callTool(winCtx('user', { os: 'linux' }), { name: 'job_list', arguments: {} }));
  assert.ok(posix.includes(bossJob) && posix.includes(userJob));
});

test('job_output pages through a log with offset and never names the log path', async () => {
  const id = '20260103-000000-cccc';
  const dir = path.join(env.gate, 'jobs', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id, name: 'long', command: 'x', cwd: '/', peer: 'boss', started: new Date().toISOString(), pid: 999999999, startKey: '1', node: 'node', env: {} }));
  let expected = '';
  for (let i = 0; i < 30000; i++) expected += `行 ${i}\n`;
  fs.writeFileSync(path.join(dir, 'out.log'), expected);
  fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({ code: 0, ended: Date.now(), notified: 'none' }));
  const total = Buffer.byteLength(expected);
  const ctx = winCtx('boss', { os: 'linux' });
  const texts = [];
  const tail = text(await callTool(ctx, { name: 'job_output', arguments: { id, tail_lines: 3 } }));
  texts.push(tail);
  assert.match(tail, new RegExp(`^job ${id}: finished exit=0 ended \\S+ \\(started \\S+\\)\\n\\[\\.\\.\\. earlier output omitted; the log has ${total} bytes, read any part of it with job_output and offset \\.\\.\\.\\]\\n行 29997\\n行 29998\\n行 29999$`));
  let offset = 0;
  let got = '';
  for (;;) {
    const t = text(await callTool(ctx, { name: 'job_output', arguments: { id, offset, length: 100001 } }));
    texts.push(t);
    const m = /\n\[bytes (\d+)-(\d+) of (\d+); (?:next_offset=(\d+)|end of output)\]$/.exec(t);
    assert.ok(m, t.slice(-200));
    assert.equal(Number(m[1]), offset);
    assert.equal(Number(m[3]), total);
    assert.ok(Number(m[2]) - offset <= 102400, 'at most 100 KB per call');
    assert.ok(!t.includes('\uFFFD'), 'no page ends inside a character');
    got += t.slice(t.indexOf('\n') + 1, m.index);
    if (m[4] === undefined) break;
    offset = Number(m[4]);
  }
  assert.equal(got, expected);
  for (const t of texts) assert.ok(!t.includes(env.gate) && !t.includes('out.log'), t.slice(0, 200));
  assert.match(text(await callTool(ctx, { name: 'job_output', arguments: { id, offset: 1.5 } })), /offset must be a non-negative whole number/);
  assert.match(text(await callTool(ctx, { name: 'job_output', arguments: { id, offset: 0, length: 0 } })), /length must be a positive whole number/);
});
