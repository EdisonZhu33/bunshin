// Session lifecycle of the gate: live sessions end when access is withdrawn (suspend, remove,
// expiry, key replaced), `run` withdrawn alone stops what it started, the key fingerprint in the
// forced command, the one-time rewrite of key lines written by an older version, the idle
// timeout after a silent network drop, tcp-mode errors on stderr, and the auto-update trigger.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { gateEnv, teardown, newKeyLine, oneLine, runToEnd, McpClient, spawnGate, alive, waitFor, readAudit, sleep } from './fixtures/gate-harness.mjs';
import { getPeer, loadGate, removePeer, upsertPeer } from '../src/core/gatestore.js';
import { fingerprint } from '../src/core/keys.js';
import { JsonRpcPeer } from '../src/core/mcp.js';
import { GateContext, accessProblem } from '../src/gate/index.js';
import { callTool, runMcp } from '../src/gate/mcp-session.js';
import { watchAccess } from '../src/gate/session-watch.js';

const env = gateEnv('bt-gsess-');
after(async () => {
  await teardown(env.gate);
  env.cleanup();
});

const WATCH = { BUNSHIN_WATCH_MS: '100' };
const peer = (id, caps = 'full', extra = {}) => upsertPeer({ id, keys: { ai: newKeyLine(id) }, caps, ...extra });
const fpOf = (id, kind = 'ai') => fingerprint(getPeer(id).keys[kind]);

/** Start `sleep 60` through `run`, leave a run_output call waiting on it; returns the shell pid. */
async function sleeper(c) {
  const run = await c.text('run', { command: 'echo pid=$$; sleep 60', timeout_s: 1 });
  assert.match(run.text, /status=running id=r[0-9a-f]+/);
  const pid = Number(/pid=(\d+)/.exec(run.text)[1]);
  const id = /id=(r[0-9a-f]+)/.exec(run.text)[1];
  assert.ok(alive(pid));
  const waiting = c.text('run_output', { id, wait_s: 60 }).catch((err) => ({ error: err }));
  return { pid, id, waiting };
}

async function jobPid(c) {
  const s = await c.text('job_start', { command: 'sleep 30', name: 'survivor' });
  const pid = Number(/pid (\d+)/.exec(s.text)?.[1]);
  assert.ok(pid > 0 && alive(pid), s.text);
  return pid;
}

const WITHDRAWALS = {
  suspended: { change: (id) => upsertPeer({ id, suspended: true }), reason: /suspended/ },
  removed: { change: (id) => removePeer(id), reason: /not allowed on box/ },
  // nothing is written when the time comes: only the watch's own clock can notice
  expired: { change: (id) => upsertPeer({ id, expires: new Date(Date.now() + 400).toISOString() }), reason: /expired at/ },
  'key replaced': { change: (id) => upsertPeer({ id, keys: { ai: newKeyLine(`${id}-new`) } }), reason: /This key is no longer authorized for .* on box \(it was replaced\)\./ },
};

for (const [what, w] of Object.entries(WITHDRAWALS)) {
  test(`an accessor that is ${what} loses its live session and the commands in it; jobs survive`, async () => {
    const id = `w-${what.replace(/\W+/g, '-')}`;
    peer(id);
    const c = await McpClient.open({ peer: id, fp: fpOf(id), env: WATCH });
    const job = await jobPid(c);
    const { pid, waiting } = await sleeper(c);
    const t0 = Date.now();
    w.change(id);
    const { code } = await c.child.exited;
    const took = Date.now() - t0;
    assert.equal(code, 3);
    assert.ok(took < 2000 + (what === 'expired' ? 400 : 0), `ended after ${took} ms`);
    await waitFor(() => !alive(pid), 2000, 'the running command to die');
    await waiting;
    assert.ok(alive(job), 'the job keeps running');
    const last = c.stray.find((m) => m.ok === false);
    assert.match(last?.error || '', w.reason, JSON.stringify(c.stray));
    assert.equal(last.code, 'E_DENIED');
    const entry = readAudit(env.gate).find((e) => e.peer === id && e.tool === 'session');
    assert.equal(entry?.result, 'revoked', JSON.stringify(entry));
    assert.match(entry.summary, w.reason);
  });
}

test('run withdrawn mid-session: its commands and the engine\'s processes stop, the session goes on', async () => {
  peer('runner');
  const pidFile = path.join(env.root, 'runner-engine.pid');
  fs.writeFileSync(path.join(env.work, 'r.txt'), 'still readable');
  const c = await McpClient.open({ peer: 'runner', env: { ...WATCH, FAKE_ENGINE_PIDFILE: pidFile } });
  assert.equal((await c.text('read_file', { path: path.join(env.work, 'r.txt') })).text, 'still readable');
  const enginePid = Number(fs.readFileSync(pidFile, 'utf8'));
  const job = await jobPid(c);
  const { pid, id, waiting } = await sleeper(c);
  upsertPeer({ id: 'runner', caps: { run: 'deny' } });
  await waitFor(() => !alive(pid), 2000, 'the running command to die');
  await waitFor(() => !alive(enginePid), 2000, 'the engine (it holds start_process sessions) to die');
  const out = await waiting;
  assert.ok(out.text !== undefined, 'the waiting call was answered');
  // the session answers, without the run tools
  const names = (await c.tools()).map((t) => t.name);
  assert.ok(names.includes('read_file') && !names.includes('run') && !names.includes('start_process'));
  assert.match((await c.text('run', { command: 'echo no' })).text, /run is not granted to runner/);
  assert.match((await c.text('run_output', { id })).text, /run is not granted/);
  // the engine starts again for the next engine call
  assert.equal((await c.text('read_file', { path: path.join(env.work, 'r.txt') })).text, 'still readable');
  assert.notEqual(Number(fs.readFileSync(pidFile, 'utf8')), enginePid);
  assert.ok(alive(job), 'the job keeps running');
  const entry = readAudit(env.gate).find((e) => e.peer === 'runner' && e.tool === 'session');
  assert.equal(entry.result, 'revoked');
  assert.match(entry.summary, /^run was withdrawn \(run is not granted to runner\); the commands started in this session were stopped$/);
  // granted again, and withdrawn again: the manager is still usable and the watch fires again
  upsertPeer({ id: 'runner', caps: { run: 'auto' } });
  await waitFor(async () => !(await c.text('run', { command: 'echo back' })).isError, 3000, 'run to work again');
  const second = await sleeper(c);
  upsertPeer({ id: 'runner', until: { run: new Date(Date.now() + 300).toISOString() } });
  await waitFor(() => !alive(second.pid), 2500, 'the command to die when the run grant lapses');
  await second.waiting;
  assert.equal((await c.text('notes_get')).isError, false, 'the session is still open');
  assert.equal((await c.close()).code, 0);
  assert.equal(readAudit(env.gate).filter((e) => e.peer === 'runner' && e.tool === 'session' && e.result === 'revoked').length, 2);
});

test('a capability switched off mid-session applies to the very next call', async () => {
  peer('shrink');
  const c = await McpClient.open({ peer: 'shrink' });
  const f = path.join(env.work, 'shrink.txt');
  assert.equal((await c.text('write_file', { path: f, content: 'one' })).isError, false);
  upsertPeer({ id: 'shrink', caps: { write: 'deny' } });
  assert.match((await c.text('write_file', { path: f, content: 'two' })).text, /write is not granted to shrink/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'one');
  await c.close();
});

test('the capabilities of a call are worked out from the refreshed peer record', async () => {
  // admin goes from deny to confirm between two calls: `run` (session auto) must be authorized
  // for the service session it will really use, not for the session of the stale record.
  let admin = 'deny';
  const asked = [];
  const ctx = {
    os: 'windows', machineId: 'box', peerId: 'alice', features: {},
    audit() {},
    refresh() {
      admin = 'confirm';
      return null;
    },
    decide: (cap) => ({ mode: cap === 'admin' ? admin : 'auto', reason: '' }),
    authorize: async (req) => {
      asked.push(req.caps);
      return { ok: false, decision: 'deny', error: 'stop here' };
    },
  };
  assert.equal((await callTool(ctx, { name: 'run', arguments: { command: 'whoami' } })).isError, true);
  assert.deepEqual(asked, [['run', 'admin']]);
  // a lost peer ends the call before anything else is looked at
  let exit = null;
  const lost = { ...ctx, refresh: () => 'gone', requestExit: (code, reason) => { exit = [code, reason]; } };
  const r = await callTool(lost, { name: 'no_such_tool', arguments: {} });
  assert.equal(r.content[0].text, 'gone');
  assert.deepEqual(exit, [3, 'gone']);
  assert.equal(asked.length, 1);
});

test('run: the session is chosen once, before authorize, and the handler uses that choice', async () => {
  // run=confirm, admin=deny: session auto means the desktop session. While the run dialog is
  // open the owner sets admin to confirm. Only `run` was authorized, so the command must not
  // move to the elevated service session.
  let admin = 'deny';
  const asked = [];
  const ran = [];
  const ctx = {
    os: 'windows', machineId: 'box', peerId: 'alice', features: {},
    audit() {},
    refresh: () => null,
    decide: (cap) => ({ mode: cap === 'admin' ? admin : 'confirm', reason: '' }),
    authorize: async (req) => {
      asked.push(req.caps);
      admin = 'confirm';
      return { ok: true, decision: 'confirm', paths: [] };
    },
    runs: { start: async () => { ran.push('service'); return { text: 'exit=0 (1 ms)\nservice' }; } },
    desktop: async () => ({ call: async (method) => { ran.push(`desktop:${method}`); return { exitCode: 0, stdout: 'desktop' }; } }),
    desktopInfo: async () => ({ available: true, elevated: false }),
  };
  const args = { command: 'whoami' };
  const r = await callTool(ctx, { name: 'run', arguments: args });
  assert.equal(r.isError, undefined, JSON.stringify(r));
  assert.deepEqual(asked, [['run']]);
  assert.deepEqual(ran, ['desktop:run']);
  assert.deepEqual(args, { command: 'whoami' }, 'the caller\'s arguments are not changed');
  // the other way round: admin allowed when the call came in, denied during the dialog. The
  // service session was authorized with admin; the handler does not fall back to another session.
  admin = 'confirm';
  asked.length = 0;
  ran.length = 0;
  ctx.authorize = async (req) => {
    asked.push(req.caps);
    admin = 'deny';
    return { ok: true, decision: 'confirm', paths: [] };
  };
  await callTool(ctx, { name: 'run', arguments: { command: 'whoami' } });
  assert.deepEqual(asked, [['run', 'admin']]);
  assert.deepEqual(ran, ['service']);
  // POSIX: the arguments are passed on as they came (no session field is added)
  const seen = [];
  const posix = { ...ctx, os: 'linux', authorize: async () => ({ ok: true, decision: 'auto', paths: [] }), runs: { start: async (a) => { seen.push(a); return { text: 'ok' }; } } };
  await callTool(posix, { name: 'run', arguments: { command: 'id' } });
  assert.deepEqual(seen, [{ command: 'id' }]);
});

test('authorize decides everything again after the confirm dialog', async () => {
  const mk = (id) => {
    const ctx = new GateContext({ gate: loadGate(), peer: getPeer(id), peerId: id, key: 'ai', mode: 'mcp', stdin: new PassThrough(), stdout: new PassThrough() });
    return ctx;
  };
  // peers.json is rewritten inside the helper's confirm call; make sure its mtime moves
  const change = (id, patch) => {
    upsertPeer({ id, ...patch });
    const f = path.join(env.gate, 'peers.json');
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(f, t, t);
  };
  const helper = (onConfirm, decision = 'allow') => async () => ({
    call: async (method) => {
      assert.equal(method, 'confirm');
      onConfirm?.();
      return { decision };
    },
  });

  // run withdrawn (or "cut off the AI") while the dialog is open, then someone clicks allow
  peer('rc1', { run: 'confirm' });
  const a = mk('rc1');
  a.desktop = helper(() => change('rc1', { caps: { run: 'deny' } }));
  const r1 = await a.authorize({ tool: 'run', caps: ['run'], summary: 'echo hi' });
  assert.equal(r1.ok, false);
  assert.equal(r1.cap, 'run');
  assert.match(r1.error, /Permission denied on box/);

  // the peer is suspended while the dialog is open: the loss is fatal, as before the dialog
  peer('rc2', { run: 'confirm' });
  const b = mk('rc2');
  b.desktop = helper(() => change('rc2', { suspended: true }));
  const r2 = await b.authorize({ tool: 'run', caps: ['run'], summary: 'echo hi' });
  assert.equal(r2.ok, false);
  assert.equal(r2.fatal, true);
  assert.match(r2.error, /suspended/);

  // a capability that was auto turns to confirm during the dialog of another one: that
  // dialog did not cover it
  peer('rc3', { run: 'confirm', admin: 'auto' });
  const c = mk('rc3');
  c.os = 'windows';
  c.desktop = helper(() => change('rc3', { caps: { run: 'confirm', admin: 'confirm' } }));
  const r3 = await c.authorize({ tool: 'run', caps: ['run', 'admin'], summary: 'echo hi' });
  assert.equal(r3.ok, false);
  assert.equal(r3.cap, 'admin');
  assert.match(r3.error, /changed while the confirmation dialog was open/);

  // a write path that a new paths.write no longer covers is refused after the dialog
  peer('rc4', { write: 'confirm' });
  const d = mk('rc4');
  const target = path.join(env.work, 'rc4.txt');
  d.desktop = helper(() => change('rc4', { caps: { write: 'confirm' }, paths: { write: [path.join(env.work, 'elsewhere')] } }));
  const r4 = await d.authorize({ tool: 'write_file', caps: ['write'], paths: [{ kind: 'write', path: target }], summary: target });
  assert.equal(r4.ok, false);
  assert.match(r4.error, /outside|not allowed|paths/i);

  // nothing changed: allowed, and an allow_session answer is kept for the session
  peer('rc5', { run: 'confirm' });
  const e = mk('rc5');
  e.desktop = helper(null, 'allow_session');
  const r5 = await e.authorize({ tool: 'run', caps: ['run'], summary: 'echo hi' });
  assert.equal(r5.ok, true, JSON.stringify(r5));
  assert.equal(r5.decision, 'confirm');
  assert.ok(e.sessionAllowed.has('run'));
  // a permission raised to auto during the dialog is no reason to refuse
  peer('rc6', { run: 'confirm' });
  const g = mk('rc6');
  g.desktop = helper(() => change('rc6', { caps: { run: 'auto' } }));
  assert.equal((await g.authorize({ tool: 'run', caps: ['run'], summary: 'echo hi' })).ok, true);
});

test('the confirm dialog shows what will be typed; the audit log does not keep it', async () => {
  const asked = [];
  const audits = [];
  const ctx = {
    os: 'windows', machineId: 'box', peerId: 'alice', features: {},
    audit: (e) => audits.push(e),
    refresh: () => null,
    decide: () => ({ mode: 'auto', reason: '' }),
    authorize: async (req) => {
      asked.push(req);
      return { ok: false, decision: 'deny', error: 'stop here' };
    },
  };
  const r = await callTool(ctx, { name: 'input', arguments: { actions: [{ type: 'type', text: 'hunter2-secret' }, { type: 'key', keys: 'enter' }] } });
  assert.equal(r.isError, true);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].summary.includes('hunter2-secret'), asked[0].summary);
  assert.equal(audits.length, 1);
  assert.ok(!JSON.stringify(audits).includes('hunter2'), JSON.stringify(audits));
  assert.match(audits[0].summary, /type <14 chars>/);
  // tools without a dialog text of their own show their summary
  await callTool(ctx, { name: 'run', arguments: { command: 'echo shown' } });
  assert.equal(asked[1].summary, 'echo shown');
});

test('the forced command names the key: a wrong fingerprint is refused, none is not checked (S9)', async () => {
  peer('keyed');
  upsertPeer({ id: 'keyed', keys: { admin: newKeyLine('keyed-admin') }, caps: 'full+manage' });
  const good = fpOf('keyed');
  const other = fingerprint(newKeyLine('stolen'));
  assert.match(good, /^SHA256:[A-Za-z0-9+/]{43}$/);
  for (const mode of [undefined, 'hello', 'mcp', 'stat']) {
    const r = await oneLine({ peer: 'keyed', fp: other, mode, arg: mode === 'stat' ? { path: env.work } : undefined });
    assert.equal(r.code, 3, `${mode}: ${r.text}`);
    assert.equal(r.reply.error, 'This key is no longer authorized for keyed on box (it was replaced).');
    assert.equal(r.reply.code, 'E_DENIED');
  }
  // each key kind is bound to its own key
  assert.equal((await oneLine({ peer: 'keyed', key: 'admin', fp: good })).code, 3);
  assert.equal((await oneLine({ peer: 'keyed', key: 'admin', fp: fpOf('keyed', 'admin') })).code, 0);
  assert.equal((await oneLine({ peer: 'keyed', fp: 'SHA256:nonsense' })).code, 3);
  const ok = await oneLine({ peer: 'keyed', fp: good });
  assert.equal(ok.code, 0, ok.text);
  assert.equal(ok.reply.peer, 'keyed');
  assert.equal((await oneLine({ peer: 'keyed' })).code, 0, 'without --fp nothing is compared');
  assert.ok(readAudit(env.gate).some((e) => e.peer === 'keyed' && e.decision === 'deny' && /was replaced/.test(e.error)));
  // accessProblem: the fifth argument, and a stored line that cannot be parsed
  const p = getPeer('keyed');
  assert.equal(accessProblem(p, 'keyed', 'ai', 'box'), null);
  assert.equal(accessProblem(p, 'keyed', 'ai', 'box', good), null);
  assert.match(accessProblem(p, 'keyed', 'ai', 'box', other), /was replaced/);
  assert.match(accessProblem({ ...p, keys: { ai: 'not a key line' } }, 'keyed', 'ai', 'box', good), /was replaced/);
  assert.equal(accessProblem({ ...p, keys: { ai: 'not a key line' } }, 'keyed', 'ai', 'box'), null);
  assert.match(accessProblem({ ...p, suspended: true }, 'keyed', 'ai', 'box', other), /suspended/, 'the earlier reasons come first');
  // a new channel on a connection that authenticated with the old key, after a rotation
  upsertPeer({ id: 'keyed', keys: { ai: newKeyLine('keyed-rotated') } });
  assert.equal((await oneLine({ peer: 'keyed', fp: good })).code, 3);
  assert.equal((await oneLine({ peer: 'keyed', fp: fpOf('keyed') })).code, 0);
});

test('key lines written by an older version are rewritten once, on the first connection from sshd', async () => {
  peer('legacy');
  const SSHD = { SSH_CONNECTION: '192.0.2.1 50000 192.0.2.2 22' };
  const file = env.authKeys;
  const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('bunshin:legacy:')) : []);
  // not started by sshd: nothing is touched
  assert.equal((await oneLine({ peer: 'legacy' })).code, 0);
  assert.equal(fs.existsSync(file), false);
  // a connection that carries --fp needs no rewrite
  assert.equal((await oneLine({ peer: 'legacy', fp: fpOf('legacy'), env: SSHD })).code, 0);
  assert.equal(fs.existsSync(file), false);
  // a held lock: another process is doing it, this one skips and serves
  const lock = path.join(env.gate, 'authkeys-sync.lock');
  fs.writeFileSync(lock, '1');
  assert.equal((await oneLine({ peer: 'legacy', env: SSHD })).code, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(lock), true, 'someone else\'s lock is left alone');
  // a lock left behind by a killed process (older than 30 s) is taken over
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const r = await oneLine({ peer: 'legacy', env: SSHD });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.reply.peer, 'legacy', 'the session works');
  assert.equal(fs.existsSync(lock), false, 'the lock is removed afterwards');
  assert.equal(lines().length, 1);
  assert.ok(lines()[0].includes(` --peer legacy --key ai --fp ${fpOf('legacy')}"`), lines()[0]);
  // refused connections do not rewrite anything
  const before = fs.readFileSync(file, 'utf8');
  peer('legacy2');
  assert.equal((await oneLine({ peer: 'nobody-here', env: SSHD })).code, 3);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  // an mcp session over such a connection works too
  const c = await McpClient.open({ peer: 'legacy2', env: SSHD });
  assert.equal((await c.text('notes_get')).isError, false);
  await c.close();
  assert.match(fs.readFileSync(file, 'utf8'), /bunshin:legacy2:ai/);
  // a file that cannot be written does not stop the session
  const blocked = path.join(env.root, 'a-file');
  fs.writeFileSync(blocked, 'x');
  const u = await oneLine({ peer: 'legacy', env: { ...SSHD, BUNSHIN_AUTHORIZED_KEYS: path.join(blocked, 'sub', 'authorized_keys') } });
  assert.equal(u.code, 0, u.text);
  assert.equal(u.reply.ok, true);
  assert.equal(u.text.split('\n').filter(Boolean).length, 1, 'nothing about the rewrite is reported to the accessor');
  assert.equal(fs.existsSync(lock), false);
});

test('tcp mode: errors of the entry checks go to stderr, stdout stays empty', async () => {
  peer('tun');
  peer('tun-sus', 'full', { suspended: true });
  upsertPeer({ id: 'tun-adm', keys: { ai: newKeyLine('ta'), admin: newKeyLine('tb') }, caps: 'full+manage' });
  const arg = { port: 9 };
  const cases = [
    [{ peer: 'nobody', mode: 'tcp', arg }, 3, /not allowed on box/, 'E_DENIED'],
    [{ peer: 'tun-sus', mode: 'tcp', arg }, 3, /suspended/, 'E_DENIED'],
    [{ peer: 'tun', mode: 'tcp', arg, fp: fingerprint(newKeyLine('x')) }, 3, /was replaced/, 'E_DENIED'],
    [{ peer: 'tun-adm', key: 'admin', mode: 'tcp', arg }, 3, /only for manage and hello/, 'E_DENIED'],
    [{ peer: 'tun', raw: 'bunshin tcp !!notb64' }, 2, /Invalid argument encoding/, 'E_PARAMS'],
    [{ peer: 'tun', raw: 'bunshin tcp a b' }, 2, /Unknown command/, 'E_PARAMS'],
    [{ peer: 'Bad Peer', mode: 'tcp', arg }, 3, /Invalid --peer/, 'E_DENIED'],
  ];
  for (const [opts, code, re, ecode] of cases) {
    const r = await runToEnd(spawnGate(opts));
    assert.equal(r.code, code, JSON.stringify(opts));
    assert.equal(r.out.length, 0, `stdout must stay empty: ${r.out}`);
    const lines = r.stderr.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, r.stderr);
    const reply = JSON.parse(lines[0]);
    assert.equal(reply.ok, false);
    assert.match(reply.error, re);
    assert.equal(reply.code, ecode);
  }
  // no gate at all
  const none = await runToEnd(spawnGate({ peer: 'tun', mode: 'tcp', arg, env: { BUNSHIN_GATE_DIR: path.join(env.root, 'no-gate') } }));
  assert.equal(none.code, 3);
  assert.equal(none.out.length, 0);
  assert.match(JSON.parse(none.stderr.trim()).error, /not set up as a bunshin gate/);
  // the other modes keep answering on stdout
  const other = await oneLine({ peer: 'tun-sus', mode: 'stat', arg: { path: '/' } });
  assert.equal(other.code, 3);
  assert.match(other.reply.error, /suspended/);
  assert.equal(other.stderr, '');
});

const IDLE = { BUNSHIN_GATE_IDLE_MS: '300', BUNSHIN_GATE_IDLE_TICK_MS: '50' };

test('idle timeout: a client that never pings is never cut off', async () => {
  peer('quiet');
  const c = await McpClient.open({ peer: 'quiet', env: IDLE });
  await sleep(1000);
  assert.equal(c.child.exitCode, null, 'still up long after the limit');
  assert.equal((await c.text('notes_get')).isError, false);
  await sleep(600);
  assert.equal(c.child.exitCode, null, 'tool calls do not arm it either');
  assert.equal((await c.close()).code, 0);
});

test('idle timeout: after the first ping, silence ends the session and its commands', async () => {
  peer('dropped');
  const pidFile = path.join(env.root, 'dropped-engine.pid');
  fs.writeFileSync(path.join(env.work, 'd.txt'), 'd');
  const c = await McpClient.open({ peer: 'dropped', env: { ...IDLE, FAKE_ENGINE_PIDFILE: pidFile } });
  assert.equal((await c.text('read_file', { path: path.join(env.work, 'd.txt') })).text, 'd');
  const enginePid = Number(fs.readFileSync(pidFile, 'utf8'));
  const job = await jobPid(c);
  const { pid, waiting } = await sleeper(c);
  assert.deepEqual(await c.rpc.request('ping', {}), {});
  const t0 = Date.now();
  const { code } = await c.child.exited;
  const took = Date.now() - t0;
  assert.equal(code, 0);
  assert.ok(took >= 250 && took < 2500, `ended after ${took} ms`);
  await waiting;
  await waitFor(() => !alive(pid), 2000, 'the running command to die');
  await waitFor(() => !alive(enginePid), 2000, 'the engine to die');
  assert.ok(alive(job), 'the job keeps running');
  const entry = readAudit(env.gate).find((e) => e.peer === 'dropped' && e.tool === 'session');
  assert.equal(entry.result, 'idle');
  assert.match(entry.summary, /^no message from the gateway for \d+ s$/);
});

test('idle timeout: regular pings keep the session, and a call in flight does not replace them', async () => {
  peer('steady');
  const c = await McpClient.open({ peer: 'steady', env: IDLE });
  const timer = setInterval(() => c.rpc.request('ping', {}).catch(() => {}), 100);
  try {
    const { pid } = await sleeper(c);
    await sleep(1200);
    assert.equal(c.child.exitCode, null, 'pings keep it up');
    assert.ok(alive(pid));
    clearInterval(timer);
    // the long call is still waiting, but the gateway went silent
    const { code } = await c.child.exited;
    assert.equal(code, 0);
    await waitFor(() => !alive(pid), 2000, 'the running command to die');
  } finally {
    clearInterval(timer);
  }
  // BUNSHIN_GATE_IDLE_MS=0 switches it off
  const off = await McpClient.open({ peer: 'steady', env: { ...IDLE, BUNSHIN_GATE_IDLE_MS: '0' } });
  await off.rpc.request('ping', {});
  await sleep(700);
  assert.equal(off.child.exitCode, null);
  await off.close();
});

/** runMcp in this process, on in-memory streams. */
function inProcessSession(id, opts) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const ctx = new GateContext({ gate: loadGate(), peer: getPeer(id), peerId: id, key: 'ai', mode: 'mcp', stdin, stdout });
  const exited = runMcp(ctx, opts);
  const rpc = new JsonRpcPeer(stdout, stdin, { defaultTimeoutMs: 5000 });
  return { ctx, rpc, exited, end: () => stdin.end() };
}

test('auto-update: asked once per session, after initialize, and never in its way', async () => {
  peer('upd');
  const calls = [];
  const s = inProcessSession('upd', {
    // an update check that never comes back, as with a dead network
    autoUpdate: (o) => {
      calls.push(o);
      return new Promise(() => {});
    },
  });
  const t0 = Date.now();
  const init = await s.rpc.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(init.serverInfo.name, 'bunshin-gate');
  assert.equal(calls.length, 0, 'not before the answer is out');
  await waitFor(() => calls.length === 1, 2000, 'the trigger');
  assert.deepEqual(calls[0], { trigger: 'gate' });
  await s.rpc.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  await s.rpc.request('tools/list', {});
  await sleep(50);
  assert.equal(calls.length, 1, 'once per session');
  s.end();
  assert.equal(await s.exited, 0);

  // a trigger that throws or rejects changes nothing
  for (const autoUpdate of [() => { throw new Error('boom'); }, () => Promise.reject(new Error('offline'))]) {
    const t = inProcessSession('upd', { autoUpdate });
    await t.rpc.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    await sleep(30);
    assert.ok(Array.isArray((await t.rpc.request('tools/list', {})).tools));
    t.end();
    assert.equal(await t.exited, 0);
  }
  // the built-in trigger (module present or not, switch off by default) does not disturb a session
  const d = inProcessSession('upd');
  await d.rpc.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  await sleep(100);
  assert.ok(Array.isArray((await d.rpc.request('tools/list', {})).tools));
  d.end();
  assert.equal(await d.exited, 0);
});

test('watchAccess: lost once, per-capability withdrawals each time, stop', async () => {
  let lost = null;
  const state = { run: 'auto', forward: 'auto' };
  const ctx = {
    refresh: () => lost,
    decide: (cap) => ({ mode: state[cap], reason: `${cap} is not granted to x` }),
    denyMessage: (cap, reason) => `denied: ${reason}`,
  };
  const events = [];
  const w = watchAccess(ctx, { caps: ['forward'], watch: ['run'], intervalMs: 50, onLost: (m) => events.push(['lost', m]), onDenied: (c) => events.push(['denied', c]) });
  await sleep(130);
  assert.deepEqual(events, []);
  state.run = 'deny';
  await waitFor(() => events.length === 1, 1000);
  await sleep(130);
  assert.deepEqual(events, [['denied', 'run']], 'reported once while it stays denied');
  state.run = 'confirm';
  await sleep(130);
  state.run = 'deny';
  await waitFor(() => events.length === 2, 1000);
  assert.deepEqual(events[1], ['denied', 'run'], 'and again after it was allowed in between');
  // a capability the process was authorized for: the session is lost
  state.forward = 'deny';
  await waitFor(() => events.length === 3, 1000);
  assert.deepEqual(events[2], ['lost', 'denied: forward is not granted to x']);
  lost = 'gone';
  await sleep(150);
  assert.equal(events.length, 3, 'onLost is called once, then the watch stops');
  // refresh() reporting a loss; a throwing callback; stop()
  const e2 = [];
  const w2 = watchAccess({ ...ctx, refresh: () => 'suspended' }, { intervalMs: 50, onLost: (m) => { e2.push(m); throw new Error('cleanup failed'); } });
  await waitFor(() => e2.length === 1, 1000);
  await sleep(120);
  assert.deepEqual(e2, ['suspended']);
  const e3 = [];
  const w3 = watchAccess({ ...ctx, refresh: () => 'x' }, { intervalMs: 50, onLost: (m) => e3.push(m) });
  w3.stop();
  await sleep(120);
  assert.deepEqual(e3, []);
  // a capability that is already denied at the start is not a withdrawal
  const e4 = [];
  const w4 = watchAccess({ refresh: () => null, decide: () => ({ mode: 'deny', reason: '' }), denyMessage: () => '' }, { watch: ['run'], intervalMs: 50, onDenied: (c) => e4.push(c) });
  await sleep(130);
  assert.deepEqual(e4, []);
  for (const x of [w, w2, w4]) x.stop();
});

test('refresh() never throws and re-checks expiry and the key on every call', () => {
  peer('fresh');
  const mk = (extra = {}) => new GateContext({ gate: loadGate(), peer: getPeer('fresh'), peerId: 'fresh', key: 'ai', mode: 'mcp', stdin: new PassThrough(), stdout: new PassThrough(), ...extra });
  const ctx = mk({ fp: fpOf('fresh') });
  assert.equal(ctx.refresh(), null);
  // time alone: the record in memory expires without any file change
  ctx.peer = { ...ctx.peer, expires: new Date(Date.now() - 1000).toISOString() };
  assert.match(ctx.refresh(), /expired at/);
  // a replaced key is seen through the fingerprint
  const k = mk({ fp: fpOf('fresh') });
  upsertPeer({ id: 'fresh', keys: { ai: newKeyLine('fresh-2') } });
  assert.match(k.refresh(), /was replaced/);
  assert.equal(mk().refresh(), null, 'no fingerprint, no comparison');
  // an unreadable list fails closed, is read again when it is repaired, and nothing throws
  const peersJson = path.join(env.gate, 'peers.json');
  const good = fs.readFileSync(peersJson, 'utf8');
  const u = mk();
  fs.writeFileSync(peersJson, '{ not json');
  assert.match(u.refresh(), /cannot be read/);
  assert.match(u.refresh(), /cannot be read/);
  assert.equal(u.decide('read').mode, 'deny');
  fs.writeFileSync(peersJson, good);
  assert.equal(u.refresh(), null);
  assert.equal(u.decide('read').mode, 'auto');
});
