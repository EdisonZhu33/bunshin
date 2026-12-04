// Conn / ConnPool / oneShotGate (src/gateway/conn.js) against the stub gate over the local
// transport: the keepalive that notices a dead link, connection failures counted once per
// event, deadlines that wait for a confirmation dialog, what a session asks of the gate, and
// cancelled calls.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setupGatewayEnv, text } from './fixtures/gw-env.mjs';
import {
  Conn, ConnPool, oneShotGate, helloMachine, clearHelloCache, lastHello, confirmFallbackMs, confirmExtraMs,
  collectStderr, exitReason, isDenied, replyTimeout, hasHop, newOp, noteConnectFailure, noteConnectSuccess,
  keepaliveMs, keepaliveDeadMs, CONFIRM_EXTRA_MAX_MS,
} from '../src/gateway/conn.js';

const skip = process.platform === 'win32';
const env = setupGatewayEnv('bt-gwconn-');
after(() => env.cleanup());

let seq = 0;
/** A local-transport machine with its own id, pid file and logs. */
function machine(extra = {}, over = {}) {
  const id = `c${++seq}`;
  const pidFile = path.join(env.root, `${id}.pid`);
  const mcpLog = path.join(env.root, `${id}.mcp.log`);
  const gateLog = path.join(env.root, `${id}.gate.log`);
  return {
    id, name: id, os: 'linux', transport: 'local',
    local: { peer: 'master', gateDir: env.gate, env: { STUB_GATE_PIDFILE: pidFile, STUB_GATE_MCP_LOG: mcpLog, STUB_GATE_LOG: gateLog, ...extra } },
    ...over,
    pidFile, mcpLog,
  };
}
const lines = (file) => {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const pidOf = (m) => Number(fs.readFileSync(m.pidFile, 'utf8'));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(cond, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}
/** Run `fn` with env variables set, then restore them. */
async function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ---- keepalive (CONTRACTS §A.2) ----

test('keepalive settings come from the environment', async () => {
  await withEnv({ BUNSHIN_KEEPALIVE_MS: '', BUNSHIN_KEEPALIVE_DEAD_MS: '' }, () => {
    assert.equal(keepaliveMs(), 30000);
    assert.equal(keepaliveDeadMs(), 90000);
  });
  await withEnv({ BUNSHIN_KEEPALIVE_MS: '0', BUNSHIN_KEEPALIVE_DEAD_MS: '250' }, () => {
    assert.equal(keepaliveMs(), 0);
    assert.equal(keepaliveDeadMs(), 250);
  });
  await withEnv({ BUNSHIN_KEEPALIVE_MS: 'soon', BUNSHIN_KEEPALIVE_DEAD_MS: '-5' }, () => {
    assert.equal(keepaliveMs(), 30000);
    assert.equal(keepaliveDeadMs(), 90000);
  });
});

test('a link that went silent: pending calls fail with "Connection lost", the child is killed, the next call reconnects', { skip }, async () => {
  const m = machine({ STUB_GATE_SILENT: '1' });
  const conn = new Conn(m);
  await withEnv({ BUNSHIN_KEEPALIVE_MS: '100', BUNSHIN_KEEPALIVE_DEAD_MS: '400' }, async () => {
    const t0 = Date.now();
    const calls = [1, 2, 3].map(() => conn.call('run', { command: 'echo never' }));
    const first = await Promise.race([calls[0], sleep(5000).then(() => null)]);
    assert.ok(first, 'the call ended although the gate never answered');
    const waited = Date.now() - t0;
    assert.ok(waited >= 400 && waited < 3000, `gave up after ${waited} ms`);
    for (const r of await Promise.all(calls)) {
      assert.equal(r.isError, true);
      assert.match(text(r), /^Connection to c\d+ lost \(no message from c\d+ for \d+ s\)\. The next call reconnects\.$/);
    }
    const pid = pidOf(m);
    assert.ok(await waitFor(() => !alive(pid), 4000), 'the gate (ssh) process of the dead session is gone');
    assert.equal(conn.connected, false);
    // One lost session is one connection failure, not one per waiting call.
    assert.equal(noteConnectFailure(m.id), 2);
    noteConnectSuccess(m.id);
    // The machine answers again: the next call opens a new session.
    conn.machine = { ...m, local: { ...m.local, env: { ...m.local.env, STUB_GATE_SILENT: '' } } };
    const r = await conn.call('run', { command: 'echo back' });
    assert.match(text(r), /exit=0[\s\S]*back/);
    assert.equal(conn.connects, 2);
    assert.notEqual(pidOf(m), pid);
  });
  await conn.close();
});

test('a healthy session survives idle time and long calls well past the dead limit', { skip }, async () => {
  const m = machine();
  const conn = new Conn(m);
  // (limits wide enough that a loaded test machine does not look like a dead link)
  await withEnv({ BUNSHIN_KEEPALIVE_MS: '100', BUNSHIN_KEEPALIVE_DEAD_MS: '500' }, async () => {
    assert.match(text(await conn.call('run', { command: 'echo one' })), /one/);
    const pid = pidOf(m);
    await sleep(1600);
    assert.equal(conn.connected, true);
    // A call that produces nothing for 3x the limit: the pings keep answering.
    const r = await conn.call('run', { command: 'sleep 1.6; echo slept' });
    assert.match(text(r), /exit=0[\s\S]*slept/);
    assert.equal(conn.connects, 1);
    assert.equal(pidOf(m), pid);
    assert.ok(alive(pid));
  });
  await conn.close();
});

test('a result that takes longer than the dead limit to arrive keeps its session while bytes flow', { skip }, async () => {
  // The result trickles in for 2 s; the ping answers wait behind it in the same stream.
  const m = machine({ STUB_GATE_TRICKLE: '2000' });
  const conn = new Conn(m);
  try {
    await withEnv({ BUNSHIN_KEEPALIVE_MS: '100', BUNSHIN_KEEPALIVE_DEAD_MS: '600' }, async () => {
      const t0 = Date.now();
      const r = await conn.call('run', { command: 'echo slow-result' });
      assert.ok(!r.isError, text(r));
      assert.match(text(r), /exit=0[\s\S]*slow-result/);
      const took = Date.now() - t0;
      assert.ok(took >= 1200, `the result took ${took} ms, well past the dead limit`);
      assert.equal(conn.connects, 1);
      assert.equal(conn.connected, true);
    });
  } finally {
    await conn.close(500);
  }
});

test('keepalive 0 switches the check off', { skip }, async () => {
  const m = machine({ STUB_GATE_SILENT: '1' });
  const conn = new Conn(m);
  await withEnv({ BUNSHIN_KEEPALIVE_MS: '0', BUNSHIN_KEEPALIVE_DEAD_MS: '100' }, async () => {
    const r = await conn.call('run', { command: 'echo x' }, { timeoutMs: 700 });
    assert.match(text(r), /No answer from c\d+ for run within \d+ s\./);
    assert.equal(conn.connected, true, 'only the call timed out');
  });
  await conn.close(200);
});

// ---- failures in a row ----

test('calls waiting on one failed connection attempt count one failure', { skip }, async () => {
  const dead = { id: `dead${++seq}`, name: 'dead', os: 'linux', routes: [{ host: '192.0.2.1', port: 22, user: 'alice' }] };
  const conn = new Conn(dead);
  const round = async () => (await Promise.all([1, 2, 3, 4, 5].map(() => conn.call('run', { command: 'true' })))).map(text);
  const one = await round();
  for (const t of one) assert.match(t, new RegExp(`^Cannot reach ${dead.id} \\(.*Connection refused.*\\)\\. Attempt 1\\.$`));
  const two = await round();
  for (const t of two) assert.match(t, /Attempt 2\.$/);
  const three = await round();
  for (const t of three) {
    assert.match(t, /Attempt 3\. bunshin failed to connect to dead\d+ 3 times in a row/);
    assert.match(t, /desktop-commander-remote/);
  }
  assert.equal(conn.connects, 3);
});

// ---- confirmation dialogs on the other side (CONTRACTS §E.3, §E.4, §K.2) ----

test('timeouts follow the route', () => {
  const direct = { id: 'x', routes: [{ host: '198.51.100.7', user: 'alice' }] };
  const jump = { id: 'y', routes: [{ host: '198.51.100.7', user: 'alice' }, { host: '198.51.100.8', user: 'alice', jump: { host: '192.0.2.10', user: 'alice' } }] };
  const via = { id: 'z', routes: [{ host: '198.51.100.9', user: 'alice', via: 'x' }] };
  assert.equal(hasHop(direct), false);
  assert.equal(hasHop(jump), true);
  assert.equal(hasHop(via), true);
  assert.equal(replyTimeout(direct, 15000), 15000);
  assert.equal(replyTimeout(jump, 15000), 45000);
  assert.equal(replyTimeout(via, 20000), 50000);
  assert.equal(confirmExtraMs(3), 18000);
  assert.equal(confirmExtraMs(undefined), 75000);
  assert.equal(confirmExtraMs(1e9), 615000, 'a value from the other side is held to what a dialog can have');
  assert.match(newOp(), /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(newOp(), newOp());
});

test('signal lines on stderr are read as they come and never shown as a reason', () => {
  const stderr = new PassThrough();
  const seen = [];
  const read = collectStderr({ stderr }, { onSignal: (s) => seen.push(s) });
  stderr.write('{"bunshin":"confi');
  stderr.write('rm","timeoutSec":30}\nWarning: something\n{"bunshin":"other"}\r\n{"bunshin":broken\n');
  stderr.write('{"ok":false,"error":"the real reason"}\n');
  return new Promise((resolve) => setImmediate(() => {
    assert.deepEqual(seen, [{ bunshin: 'confirm', timeoutSec: 30 }, { bunshin: 'other' }]);
    assert.equal(exitReason(1, null, read()), 'Warning: something; the real reason');
    assert.equal(exitReason(3, null, '{"bunshin":"confirm","timeoutSec":30}\n'), 'gate process exited with code 3');
    assert.equal(isDenied({ ok: false, code: 'E_DENIED' }, 1), true);
    assert.equal(isDenied({ ok: false, code: 'E_BUSY' }, 3), false, 'the code decides when there is one');
    assert.equal(isDenied({ ok: false, error: 'x' }, 3), true);
    assert.equal(isDenied({ ok: false, error: 'x' }, 1), false);
    resolve();
  }));
});

test('a one-shot waits for an announced dialog past its own timeout', { skip }, async () => {
  const src = path.join(env.work, 'stat-me.txt');
  fs.writeFileSync(src, 'x');
  // A 3 s dialog answered after 2.5 s, with 1 s allowed for the reply itself.
  const asked = machine({ STUB_GATE_CONFIRM: 'stat:3:2500' });
  const t0 = Date.now();
  const { reply } = await oneShotGate(asked, 'stat', { path: src, op: newOp() }, { timeoutMs: 1000 });
  assert.equal(reply.ok, true);
  assert.equal(reply.exists, true);
  assert.ok(Date.now() - t0 >= 2400);
  // The same wait without the announcement runs into the timeout, and the process is killed.
  const quiet = machine({ STUB_GATE_DELAY: 'stat:2500' });
  await assert.rejects(oneShotGate(quiet, 'stat', { path: src }, { timeoutMs: 600 }), (err) => err.code === 'ETIMEDOUT' && /No stat reply from c\d+ within 1 s/.test(err.message));
  const pid = lines(quiet.local.env.STUB_GATE_LOG)[0].pid;
  assert.ok(await waitFor(() => !alive(pid), 3000));
  // The dialog was declined: the refusal comes back as a reply, the signal line is not in it.
  const no = machine({ STUB_GATE_CONFIRM: 'stat:3:100', STUB_GATE_DENY: 'stat' });
  const r = await oneShotGate(no, 'stat', { path: src, op: newOp() }, { timeoutMs: 1000 });
  assert.deepEqual(r.reply, { ok: false, error: 'Permission denied on tgate: the user declined', code: 'E_DENIED', confirm: 'deny' });
});

test('an older gate that announces nothing: the last hello tells how long a dialog may take', { skip }, async () => {
  const src = path.join(env.work, 'stat-me.txt');
  const old = machine({
    STUB_GATE_DELAY: 'stat:1500',
    STUB_GATE_HELLO_EXTRA: JSON.stringify({ caps: { transfer: 'confirm', read: 'auto', write: 'auto' }, features: { confirmTimeoutSec: 20 } }),
  });
  assert.equal(confirmFallbackMs(old, ['transfer', 'read']), 0, 'nothing known yet');
  assert.equal(lastHello(old), null);
  assert.equal((await helloMachine(old)).ok, true);
  assert.equal(lastHello(old).caps.transfer, 'confirm');
  assert.equal(confirmFallbackMs(old, ['transfer', 'read']), 35000);
  assert.equal(confirmFallbackMs(old, ['read']), 0, 'no capability of this request needs a confirmation');
  const { reply } = await oneShotGate(old, 'stat', { path: src }, { timeoutMs: 500, confirmCaps: ['transfer', 'read'] });
  assert.equal(reply.ok, true);
  await assert.rejects(oneShotGate(old, 'stat', { path: src }, { timeoutMs: 500 }), { code: 'ETIMEDOUT' });
  // A gate that sends the signal needs no guess.
  const current = machine({ STUB_GATE_HELLO_EXTRA: JSON.stringify({ caps: { transfer: 'confirm', read: 'auto' }, supports: ['confirm-signal'] }) });
  assert.equal((await helloMachine(current)).ok, true);
  assert.equal(confirmFallbackMs(current, ['transfer', 'read']), 0);
  clearHelloCache(old.id);
  assert.equal(lastHello(old), null);
});

test('announced dialogs extend a one-shot only up to a total', { skip }, async () => {
  assert.equal(CONFIRM_EXTRA_MAX_MS, 2 * 615000);
  const src = path.join(env.work, 'stat-me.txt');
  fs.writeFileSync(src, 'x');
  // A gate that announces a dialog every 100 ms and never answers.
  const nagging = machine({ STUB_GATE_CONFIRM: 'stat:1:60000', STUB_GATE_CONFIRM_REPEAT: '100' });
  const t0 = Date.now();
  await assert.rejects(oneShotGate(nagging, 'stat', { path: src, op: newOp() }, { timeoutMs: 500, confirmMaxMs: 1000 }), (err) => {
    assert.equal(err.code, 'ETIMEDOUT');
    assert.match(err.message, /^No stat reply from c\d+ within 2 s$/);
    return true;
  });
  const waited = Date.now() - t0;
  assert.ok(waited >= 1400 && waited < 4000, `gave up after ${waited} ms`);
  const pid = lines(nagging.local.env.STUB_GATE_LOG)[0].pid;
  assert.ok(await waitFor(() => !alive(pid), 3000));
});

test('announced dialogs extend a tool call only up to a total', { skip }, async () => {
  const conn = new Conn(machine({ STUB_GATE_CONFIRM: 'tool/run:1:60000', STUB_GATE_CONFIRM_REPEAT: '100' }), { confirmMaxMs: 1000 });
  try {
    const t0 = Date.now();
    const r = await conn.call('run', { command: 'echo never' }, { timeoutMs: 500 });
    const waited = Date.now() - t0;
    assert.equal(r.isError, true);
    assert.match(text(r), /^No answer from c\d+ for run within [12] s\.$/);
    assert.ok(waited >= 1400 && waited < 4000, `gave up after ${waited} ms`);
  } finally {
    await conn.close(500);
  }
});

test('a tool call waits for an announced dialog past its own timeout', { skip }, async () => {
  const asked = machine({ STUB_GATE_CONFIRM: 'tool/run:3:1500' });
  const conn = new Conn(asked);
  // Without the announcement the same wait ends at the call's own limit.
  const quiet = new Conn(machine());
  try {
    const t0 = Date.now();
    const r = await conn.call('run', { command: 'echo allowed' }, { timeoutMs: 500 });
    assert.match(text(r), /exit=0[\s\S]*allowed/);
    assert.ok(Date.now() - t0 >= 1400);
    const r2 = await quiet.call('run', { command: 'sleep 1.5; echo late' }, { timeoutMs: 500 });
    assert.equal(r2.isError, true);
    assert.match(text(r2), /^No answer from c\d+ for run within [01] s\.$/);
  } finally {
    await Promise.all([conn.close(500), quiet.close(500)]);
  }
});

// ---- what a session asks of the gate (CONTRACTS §F.3, §Q) ----

test('pooled connections ask for job notices, a plain Conn does not; the gate\'s notes are kept', { skip }, async () => {
  const a = machine({ STUB_GATE_BUNSHIN: '1' });
  const pool = new ConnPool({ jobNotices: true });
  const pc = pool.get(a);
  assert.match(text(await pc.call('run', { command: 'echo pooled' })), /pooled/);
  const init = lines(a.mcpLog).find((e) => e.event === 'initialize').params;
  assert.deepEqual(init.capabilities, { experimental: { bunshin: { jobNotices: true } } });
  assert.equal(init.clientInfo.name, 'bunshin-gateway');
  assert.equal(pc.gateInfo.machineId, 'tgate');
  assert.equal(typeof pc.gateInfo.notes, 'string');
  assert.ok(pc.gateInfo.notes.length > 0);
  assert.deepEqual(pc.gateInfo.supports, ['confirm-signal']);

  const b = machine();
  const plain = new Conn(b);
  assert.match(text(await plain.call('run', { command: 'echo plain' })), /plain/);
  assert.deepEqual(lines(b.mcpLog).find((e) => e.event === 'initialize').params.capabilities, {});
  assert.equal(plain.gateInfo, null, 'an older gate sends no bunshin object');
  // A pool without the option behaves like a plain Conn (the UI and the CLI use such pools).
  const c = machine();
  const pool2 = new ConnPool();
  await pool2.get(c).call('run', { command: 'true' });
  assert.deepEqual(lines(c.mcpLog).find((e) => e.event === 'initialize').params.capabilities, {});

  const pids = [pidOf(a), pidOf(c)];
  await Promise.all([pool.closeAll(), pool2.closeAll(), plain.close()]);
  for (const pid of pids) assert.equal(alive(pid), false, 'closeAll resolves after the gate processes have exited');
});

test('editing a machine\'s name or note keeps the pooled connection; a changed route replaces it', { skip }, async () => {
  const m = machine();
  const pool = new ConnPool();
  const conn = pool.get(m);
  await conn.call('run', { command: 'true' });
  const pid = pidOf(m);
  const edited = { ...m, name: 'renamed', notes: 'a new local note', tags: ['x'] };
  const again = pool.get(edited);
  assert.equal(again, conn);
  assert.equal(conn.machine.notes, 'a new local note', 'the entry itself is the current one');
  await again.call('run', { command: 'true' });
  assert.equal(conn.connects, 1);
  assert.equal(pidOf(m), pid);
  const moved = pool.get({ ...edited, local: { ...m.local, key: 'ai' } });
  assert.notEqual(moved, conn);
  assert.equal(conn.closed, true);
  assert.ok(await waitFor(() => !alive(pid), 4000));
  await pool.closeAll();
});

// ---- cancelled calls (CONTRACTS §M.4) ----

test('a cancelled call returns at once, tells the gate, and is never sent when it had not started', { skip }, async () => {
  const m = machine();
  const conn = new Conn(m);
  await conn.call('run', { command: 'true' });
  const stop = new AbortController();
  const t0 = Date.now();
  const p = conn.call('run', { command: 'sleep 3; echo done' }, { signal: stop.signal });
  await waitFor(() => lines(m.mcpLog).filter((e) => e.event === 'call').length === 2);
  stop.abort();
  const r = await p;
  assert.equal(r.cancelled, true);
  assert.ok(Date.now() - t0 < 2000);
  assert.ok(await waitFor(() => lines(m.mcpLog).some((e) => e.event === 'cancelled')), 'the gate was told');
  const note = lines(m.mcpLog).find((e) => e.event === 'cancelled').params;
  const sent = lines(m.mcpLog).filter((e) => e.event === 'call')[1];
  assert.equal(sent.arguments.command, 'sleep 3; echo done');
  assert.equal(note.requestId, sent.id, 'the id is the one the gate knows the request by');
  // The session is still good for the next call.
  assert.match(text(await conn.call('run', { command: 'echo next' })), /next/);
  assert.equal(conn.connects, 1);
  // Aborted before the session is open: nothing is sent.
  const slow = machine({ STUB_GATE_INIT_DELAY: '400' });
  const conn2 = new Conn(slow);
  const stop2 = new AbortController();
  const p2 = conn2.call('run', { command: 'echo never' }, { signal: stop2.signal });
  await sleep(100);
  stop2.abort();
  assert.equal((await p2).cancelled, true);
  await sleep(200);
  assert.equal(lines(slow.mcpLog).filter((e) => e.event === 'call').length, 0);
  const gone = new AbortController();
  gone.abort();
  assert.equal((await conn2.call('run', { command: 'echo never' }, { signal: gone.signal })).cancelled, true);
  await Promise.all([conn.close(500), conn2.close(500)]);
});

test('a cancelled one-shot kills its gate process', { skip }, async () => {
  const m = machine({ STUB_GATE_DELAY: 'hello:5000' });
  const stop = new AbortController();
  const p = oneShotGate(m, 'hello', null, { signal: stop.signal });
  p.catch(() => {});
  assert.ok(await waitFor(() => lines(m.local.env.STUB_GATE_LOG).length === 1));
  const pid = lines(m.local.env.STUB_GATE_LOG)[0].pid;
  stop.abort();
  await assert.rejects(p, { code: 'EABORT' });
  assert.ok(await waitFor(() => !alive(pid), 3000));
});
