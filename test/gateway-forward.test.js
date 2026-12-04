// ForwardManager: local TCP listener -> gate `tcp` mode (stub gate, local transport) -> a local
// echo server, with binary data, concurrent connections, half-close, stop and permission checks.

import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { setupGatewayEnv, pubLine } from './fixtures/gw-env.mjs';
import { ForwardManager } from '../src/gateway/forward.js';
import { upsertPeer } from '../src/core/gatestore.js';
import { clearHelloCache } from '../src/gateway/conn.js';

const skip = process.platform === 'win32';
const env = setupGatewayEnv('bt-gwfwd-');
upsertPeer({ id: 'limited', keys: { ai: pubLine('bunshin:limited:ai') }, caps: 'readonly' });
env.setMachines([...env.machines, { id: 't3', name: 't3', os: 'linux', transport: 'local', local: env.local('limited') }]);

let echo;
let echoPort;
const fm = new ForwardManager();
before(async () => {
  // echo server that also reports half-close: after the client's FIN it sends "|bye" and ends
  echo = net.createServer({ allowHalfOpen: true }, (s) => {
    s.on('data', (d) => s.write(d));
    s.on('end', () => s.end('|bye'));
  });
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  echoPort = echo.address().port;
});
after(async () => {
  await fm.closeAll();
  echo?.close();
  env.cleanup();
});

function roundTrip(port, payload) {
  return new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1');
    const chunks = [];
    c.on('data', (d) => chunks.push(d));
    c.on('end', () => resolve(Buffer.concat(chunks)));
    c.on('error', reject);
    c.end(payload);
  });
}

test('round-trips bytes (1 MB binary) and propagates half-close', { skip }, async () => {
  const r = await fm.start({ machine: 't1', remotePort: echoPort });
  assert.equal(r.machine, 't1');
  assert.ok(r.localPort > 0);
  const payload = crypto.randomBytes(1024 * 1024);
  const got = await roundTrip(r.localPort, payload);
  assert.equal(got.length, payload.length + 4);
  assert.ok(got.subarray(0, payload.length).equals(payload));
  assert.equal(got.subarray(payload.length).toString(), '|bye');
  const list = fm.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].remotePort, echoPort);
  assert.equal(list[0].connections, 1);
  assert.equal(list[0].bytesOut, payload.length);
});

test('concurrent connections each get their own tcp session', { skip }, async () => {
  const { localPort } = fm.list()[0];
  const outs = await Promise.all([1, 2, 3, 4, 5].map((i) => roundTrip(localPort, `conn-${i}`)));
  outs.forEach((b, i) => assert.equal(b.toString(), `conn-${i + 1}|bye`));
});

test('stop closes the listener', { skip }, async () => {
  const { localPort } = fm.list()[0];
  assert.equal(fm.stop(localPort), true);
  assert.equal(fm.stop(localPort), false);
  assert.equal(fm.list().length, 0);
  await assert.rejects(roundTrip(localPort, 'x'), /ECONNREFUSED/);
});

test('fixed local port, port validation, busy port', { skip }, async () => {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const busy = probe.address().port;
  await assert.rejects(fm.start({ machine: 't1', remotePort: echoPort, localPort: busy }), /already in use/);
  probe.close();
  await new Promise((r) => setTimeout(r, 50));
  const r = await fm.start({ machine: 't1', remotePort: echoPort, localPort: busy });
  assert.equal(r.localPort, busy);
  assert.equal((await roundTrip(busy, 'fixed')).toString(), 'fixed|bye');
  fm.stop(busy);
  await assert.rejects(fm.start({ machine: 't1', remotePort: 0 }), /Invalid remote port/);
  await assert.rejects(fm.start({ machine: 't1', remotePort: 70000 }), /Invalid remote port/);
  await assert.rejects(fm.start({ machine: 'nope', remotePort: 80 }), /Unknown machine/);
});

test('refused, unreachable and not-granted machines fail at start', { skip }, async () => {
  clearHelloCache();
  await assert.rejects(fm.start({ machine: 't2', remotePort: echoPort }), /t2: Peer nobody is not known/);
  await assert.rejects(fm.start({ machine: 'dead', remotePort: echoPort }), /Cannot reach dead/);
  await assert.rejects(fm.start({ machine: 't3', remotePort: echoPort }), /forward is not granted to you on t3/);
  assert.equal(fm.list().length, 0);
});

test('a closed remote port ends the client connection', { skip }, async () => {
  const tmp = net.createServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  const closedPort = tmp.address().port;
  await new Promise((r) => tmp.close(r));
  const r = await fm.start({ machine: 't1', remotePort: closedPort });
  const got = await roundTrip(r.localPort, 'hello?');
  assert.equal(got.length, 0);
  await new Promise((res) => setTimeout(res, 100));
  assert.match(fm.list()[0].lastError || '', /ECONNREFUSED/);
  fm.stop(r.localPort);
});

// ---- closeAll waits for the gate processes; one operation id per forward ----

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(cond, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const tcpLog = () => {
  try {
    return fs.readFileSync(env.gateLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.mode === 'tcp');
  } catch {
    return [];
  }
};
/** A server that keeps every connection open whatever the client does (a hung service). */
async function stuckServer() {
  const socks = new Set();
  const srv = net.createServer({ allowHalfOpen: true }, (s) => {
    socks.add(s);
    s.on('error', () => {});
    s.on('data', (d) => s.write(d));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    port: srv.address().port,
    close: () => {
      for (const s of socks) s.destroy();
      srv.close();
    },
  };
}
function openClient(port) {
  return new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1', () => {
      c.write('ping');
      c.once('data', () => resolve(c));
    });
    c.on('error', reject);
  });
}

test('every connection of a forward carries the forward\'s operation id', { skip }, async () => {
  fs.rmSync(env.gateLog, { force: true });
  const m = new ForwardManager();
  const a = await m.start({ machine: 't1', remotePort: echoPort });
  const b = await m.start({ machine: 't1', remotePort: echoPort });
  await roundTrip(a.localPort, 'one');
  await roundTrip(a.localPort, 'two');
  await roundTrip(b.localPort, 'three');
  const log = tcpLog();
  assert.equal(log.length, 3);
  for (const e of log) assert.match(e.arg.op, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(log[0].arg.op, log[1].arg.op, 'one forward, one id: one confirmation covers its connections');
  assert.notEqual(log[0].arg.op, log[2].arg.op);
  assert.deepEqual({ port: log[0].arg.port, host: log[0].arg.host, halfClose: log[0].arg.halfClose }, { port: echoPort, host: '127.0.0.1', halfClose: true });
  await m.closeAll();
});

test('closeAll resolves only when no gate process of a forward is left', { skip }, async () => {
  const stuck = await stuckServer();
  try {
    fs.rmSync(env.gateLog, { force: true });
    const m = new ForwardManager();
    const r = await m.start({ machine: 't1', remotePort: stuck.port });
    const clients = [await openClient(r.localPort), await openClient(r.localPort)];
    for (const c of clients) c.on('error', () => {});
    const pids = tcpLog().map((e) => e.pid);
    assert.equal(pids.length, 2);
    assert.ok(pids.every(alive));
    const done = m.closeAll(200);
    assert.ok(typeof done.then === 'function', 'closeAll returns a promise');
    await done;
    // The far end never closes, so the processes had to be killed; none may be left now.
    assert.deepEqual(pids.filter(alive), []);
    assert.equal(m.list().length, 0);
    await assert.rejects(roundTrip(r.localPort, 'x'), /ECONNREFUSED/);
    // closing twice, or with nothing open, is fine
    await m.closeAll();
    await new ForwardManager().closeAll();
  } finally {
    stuck.close();
  }
});

test('a process that exits right after closeAll leaves no gate process behind', { skip }, async () => {
  const stuck = await stuckServer();
  try {
    fs.rmSync(env.gateLog, { force: true });
    const mod = new URL('../src/gateway/forward.js', import.meta.url).href;
    // Like `bunshin forward` on Ctrl-C: open a forward, serve a connection, close, exit.
    const code = `
      import net from 'node:net';
      import { ForwardManager } from ${JSON.stringify(mod)};
      const m = new ForwardManager();
      const r = await m.start({ machine: 't1', remotePort: ${stuck.port} });
      const c = net.connect(r.localPort, '127.0.0.1');
      c.on('error', () => {});
      await new Promise((resolve) => c.once('connect', resolve));
      c.write('ping');
      await new Promise((resolve) => c.once('data', resolve));
      await m.closeAll(200);
      process.exit(0);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env }, stdio: ['ignore', 'ignore', 'pipe'] });
    const err = [];
    child.stderr.on('data', (d) => err.push(d));
    const exit = await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(exit, 0, Buffer.concat(err).toString());
    const pids = tcpLog().map((e) => e.pid);
    assert.equal(pids.length, 1);
    assert.deepEqual(pids.filter(alive), [], 'the tcp gate process ended before the owner exited');
  } finally {
    stuck.close();
  }
});

test('a cancelled start opens nothing', { skip }, async () => {
  const m = new ForwardManager();
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(m.start({ machine: 't1', remotePort: echoPort, signal: stop.signal }), { code: 'EABORT' });
  assert.equal(m.list().length, 0);
});
