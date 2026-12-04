// `tcp` mode: forward (to this machine) and relay (to another host) are told apart by the
// addresses a host resolves to; the pipe ends when access is withdrawn; no data is dropped
// when one side finishes first.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';
import { BIN, gateEnv, teardown, newKeyLine, runToEnd, spawnGate, readAudit, sleep, waitFor } from './fixtures/gate-harness.mjs';
import { encodeArg } from '../src/core/b64arg.js';
import { upsertPeer } from '../src/core/gatestore.js';
import { addressKind, looseIPv4, resolveTarget, runTcp } from '../src/gate/tcp.js';

const env = gateEnv('bt-gtcp-');
const servers = new Set();
after(async () => {
  for (const s of servers) s.close();
  await teardown(env.gate);
  env.cleanup();
});
upsertPeer({ id: 'alice', keys: { ai: newKeyLine('alice') }, caps: 'full' });
upsertPeer({ id: 'ro', keys: { ai: newKeyLine('ro') }, caps: 'readonly' });
upsertPeer({ id: 'relayonly', keys: { ai: newKeyLine('relayonly') }, caps: { relay: 'auto' } });
upsertPeer({ id: 'fwdonly', keys: { ai: newKeyLine('fwdonly') }, caps: { forward: 'auto' } });

/** A TCP server on 127.0.0.1; `onConn(socket)` per connection. Half-open so tests decide when to end. */
async function listen(onConn, host = '127.0.0.1') {
  const server = net.createServer({ allowHalfOpen: true }, (s) => {
    s.on('error', () => {});
    onConn(s);
  });
  servers.add(server);
  await new Promise((r) => server.listen(0, host, r));
  server.connections = 0;
  server.on('connection', () => server.connections++);
  return server;
}
const echo = () => listen((s) => s.pipe(s));
/** The promise's value, or null when it takes longer than `ms` (no timer is left behind). */
const within = (p, ms) => {
  let timer;
  return Promise.race([p, new Promise((r) => {
    timer = setTimeout(() => r(null), ms);
  })]).finally(() => clearTimeout(timer));
};
const stderrError = (text) => JSON.parse(text.trim().split('\n').filter((l) => l.startsWith('{"ok"')).pop());

// --- the real gate process -------------------------------------------------------------------

test('tcp: raw pipe to a loopback port; bad arguments, refused port, audit', async () => {
  const server = await echo();
  const port = server.address().port;
  const payload = crypto.randomBytes(300000);
  const r = await runToEnd(spawnGate({ peer: 'alice', mode: 'tcp', arg: { port } }), payload);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.out.equals(payload), 'echoed bytes');
  const bad = await runToEnd(spawnGate({ peer: 'alice', mode: 'tcp', arg: { port, host: 'bad host;x' } }));
  assert.equal(bad.code, 2);
  assert.equal(bad.out.length, 0, 'nothing on stdout');
  assert.match(stderrError(bad.stderr).error, /invalid host/);
  assert.equal(stderrError(bad.stderr).code, 'E_PARAMS');
  const noPort = await runToEnd(spawnGate({ peer: 'alice', mode: 'tcp', arg: { port: 70000 } }));
  assert.equal(noPort.code, 2);
  const denied = await runToEnd(spawnGate({ peer: 'ro', mode: 'tcp', arg: { port } }));
  assert.equal(denied.code, 3);
  assert.equal(denied.out.length, 0);
  assert.match(stderrError(denied.stderr).error, /forward is not granted to ro/);
  assert.equal(stderrError(denied.stderr).code, 'E_DENIED');
  const closed = net.createServer();
  await new Promise((res) => closed.listen(0, '127.0.0.1', res));
  const deadPort = closed.address().port;
  await new Promise((res) => closed.close(res));
  const refused = await runToEnd(spawnGate({ peer: 'alice', mode: 'tcp', arg: { port: deadPort } }));
  assert.equal(refused.code, 1);
  assert.match(stderrError(refused.stderr).error, /Cannot connect to 127\.0\.0\.1:\d+ on box \(ECONNREFUSED\)/);
  const e = readAudit(env.gate).find((x) => x.mode === 'tcp' && x.ok);
  assert.equal(e.cap, 'forward');
  assert.equal(e.bytesIn, payload.length);
  assert.equal(e.bytesOut, payload.length);
});

test('S6/S22: every spelling of this machine needs forward; another host needs relay', async () => {
  const server = await echo();
  const port = server.address().port;
  // A relay-only peer (this machine as a jump host) reaches none of the loopback aliases.
  for (const host of ['127.1', '2130706433', '0x7f.1', '0177.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', '0.0.0.0', '0', '::', '::1', '127.0.0.2', 'LOCALHOST', 'localhost']) {
    const r = await runToEnd(spawnGate({ peer: 'relayonly', mode: 'tcp', arg: { port, host } }), 'x');
    assert.equal(r.code, 3, `${host}: ${r.stderr}`);
    assert.equal(r.out.length, 0, host);
    assert.match(stderrError(r.stderr).error, /forward is not granted to relayonly/, host);
  }
  assert.equal(server.connections, 0, 'no alias reached the loopback service');
  // The same aliases work with forward and end at the loopback service.
  for (const host of ['127.1', '2130706433', '0x7f.1', '::ffff:127.0.0.1', 'LOCALHOST']) {
    const r = await runToEnd(spawnGate({ peer: 'fwdonly', mode: 'tcp', arg: { port, host } }), 'ping');
    assert.equal(r.code, 0, `${host}: ${r.stderr}`);
    assert.equal(r.out.toString(), 'ping', host);
  }
  // A forward-only peer cannot leave the machine.
  const out = await runToEnd(spawnGate({ peer: 'fwdonly', mode: 'tcp', arg: { port, host: '192.0.2.5' } }));
  assert.equal(out.code, 3);
  assert.match(stderrError(out.stderr).error, /relay is not granted to fwdonly/);
  assert.ok(readAudit(env.gate).some((x) => x.mode === 'tcp' && x.cap === 'relay' && x.ok === false && x.summary === `192.0.2.5:${port}`));
  // A peer with neither capability is refused before any name is looked up.
  const none = await runToEnd(spawnGate({ peer: 'ro', mode: 'tcp', arg: { port, host: 'gpu1.example.com' } }));
  assert.equal(none.code, 3);
  assert.match(stderrError(none.stderr).error, /relay is not granted to ro/);
});

test('C2: an open pipe is closed with exit 3 when the peer is suspended or the grant runs out', async () => {
  const server = await echo();
  const port = server.address().port;
  const open = async (peer) => {
    const child = spawnGate({ peer, mode: 'tcp', arg: { port }, env: { BUNSHIN_WATCH_MS: '100' } });
    const got = [];
    child.stdout.on('data', (d) => got.push(d));
    child.stdin.write('hello');
    await waitFor(() => Buffer.concat(got).toString() === 'hello', 5000, 'the echo');
    return child;
  };
  upsertPeer({ id: 'tmp1', keys: { ai: newKeyLine('tmp1') }, caps: 'full' });
  let child = await open('tmp1');
  upsertPeer({ id: 'tmp1', suspended: true });
  let done = await within(child.exited, 5000);
  assert.ok(done, 'the gate ended by itself');
  assert.equal(done.code, 3);
  let err = stderrError(child.stderrText);
  assert.match(err.error, /suspended/);
  assert.equal(err.code, 'E_DENIED');
  assert.ok(readAudit(env.gate).some((x) => x.mode === 'tcp' && x.peer === 'tmp1' && x.ok === false && /suspended/.test(x.error) && x.bytesIn === 5));

  // A temporary forward grant: the tunnel ends when `until` passes.
  upsertPeer({ id: 'tmp2', keys: { ai: newKeyLine('tmp2') }, caps: 'full', until: { forward: new Date(Date.now() + 1500).toISOString() } });
  child = await open('tmp2');
  done = await within(child.exited, 6000);
  assert.ok(done, 'the gate ended by itself');
  assert.equal(done.code, 3);
  err = stderrError(child.stderrText);
  assert.match(err.error, /forward grant for tmp2 expired/);
});

test('C10: nothing is dropped when one side finishes first', async () => {
  // The server sends 1 MB and closes at once.
  const big = crypto.randomBytes(1024 * 1024);
  const sender = await listen((s) => s.end(big));
  let child = spawnGate({ peer: 'alice', mode: 'tcp', arg: { port: sender.address().port } });
  const chunks = [];
  child.stdout.on('data', (d) => chunks.push(d));
  let done = await child.exited; // stdin stays open: the server's end finishes the pipe
  assert.equal(done.code, 0, child.stderrText);
  assert.ok(Buffer.concat(chunks).equals(big), 'all bytes arrived');

  // The client half-closes (stdin EOF) and still gets the reply the server sends afterwards.
  const late = await listen((s) => {
    const got = [];
    s.on('data', (d) => got.push(d));
    s.on('end', () => setTimeout(() => s.end(`got ${Buffer.concat(got).length} bytes`), 200));
  });
  const r = await runToEnd(spawnGate({ peer: 'alice', mode: 'tcp', arg: { port: late.address().port } }), crypto.randomBytes(50000));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.toString(), 'got 50000 bytes');

  // The server finishes first and keeps reading. Without `halfClose` the pipe ends there (a
  // caller that waits for the process to end must not wait forever) ...
  let received = 0;
  const banner = await listen((s) => {
    s.on('data', (d) => {
      received += d.length;
    });
    s.end('banner');
  });
  child = spawnGate({ peer: 'alice', mode: 'tcp', arg: { port: banner.address().port } });
  let text = '';
  child.stdout.on('data', (d) => {
    text += d;
  });
  done = await within(child.exited, 5000);
  assert.ok(done, 'the gate ended when the server did');
  assert.equal(text, 'banner');

  // ... with it the caller sees the end of the server's data and can still send.
  received = 0;
  child = spawnGate({ peer: 'alice', mode: 'tcp', arg: { port: banner.address().port, halfClose: true } });
  text = '';
  let ended = false;
  child.stdout.on('data', (d) => {
    text += d;
  });
  child.stdout.on('end', () => {
    ended = true;
  });
  await waitFor(() => ended, 5000, 'end of stdout while the gate keeps running');
  assert.equal(text, 'banner');
  assert.equal(child.exitCode, null, 'the gate is still there');
  child.stdin.write(Buffer.alloc(1000, 1));
  child.stdin.end();
  done = await child.exited;
  assert.equal(done.code, 0, child.stderrText);
  await waitFor(() => received === 1000, 3000, 'the data sent after the server finished');
});

test('C10: halfClose also works when stdout is a plain pipe (what sshd gives a command)', { skip: process.platform === 'win32' }, async () => {
  let received = 0;
  const banner = await listen((s) => {
    s.on('data', (d) => {
      received += d.length;
    });
    s.end('banner');
  });
  // stdout of the gate is the write end of a FIFO; `cat` holds the read end.
  const fifo = path.join(env.tmp, 'out.fifo');
  execFileSync('mkfifo', [fifo]);
  const reader = spawn('cat', [fifo], { stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '';
  let ended = false;
  reader.stdout.on('data', (d) => {
    text += d;
  });
  reader.stdout.on('end', () => {
    ended = true;
  });
  const wfd = fs.openSync(fifo, 'w');
  const child = spawn(process.execPath, [BIN, 'gate', '--peer', 'alice', '--key', 'ai'], {
    env: { ...process.env, SSH_ORIGINAL_COMMAND: `bunshin tcp ${encodeArg({ port: banner.address().port, halfClose: true })}` },
    stdio: ['pipe', wfd, 'pipe'],
  });
  fs.closeSync(wfd);
  let errText = '';
  child.stderr.on('data', (d) => {
    errText += d;
  });
  const exited = new Promise((r) => child.once('exit', (code) => r(code)));
  try {
    await waitFor(() => ended, 5000, 'end of the pipe while the gate keeps running');
    assert.equal(text, 'banner');
    assert.equal(child.exitCode, null);
    child.stdin.end(Buffer.alloc(1000, 1));
    assert.equal(await exited, 0, errText);
    await waitFor(() => received === 1000, 3000, 'the data sent after the server finished');
    assert.ok(readAudit(env.gate).some((x) => x.mode === 'tcp' && x.ok && x.bytesIn === 1000 && x.bytesOut === 6), 'the audit entry was still written');
  } finally {
    child.kill();
    reader.kill();
  }
});

// --- runTcp with a spy context ---------------------------------------------------------------

/** A gate context that records what runTcp asks of it. caps: capability -> mode. */
function spyCtx(caps = { forward: 'auto', relay: 'auto' }) {
  const ctx = {
    machineId: 'box',
    peerId: 'alice',
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    asked: [],
    audits: [],
    activity: [],
    out: [],
    decide: (cap) => ({ mode: caps[cap] || 'deny', reason: `${cap} is not granted to alice` }),
    async authorize(req) {
      ctx.asked.push(req);
      const cap = req.caps[0];
      return caps[cap] === 'auto' ? { ok: true, decision: 'auto', paths: [] } : { ok: false, decision: 'deny', error: `${cap} is not granted to alice`, code: 'E_DENIED' };
    },
    audit: (e) => ctx.audits.push(e),
    activityWhile(text) {
      ctx.activity.push(text);
      return () => ctx.activity.push('stopped');
    },
  };
  ctx.stdout.on('data', (d) => ctx.out.push(d));
  return ctx;
}
function errSink() {
  const s = new PassThrough();
  s.text = '';
  s.on('data', (d) => {
    s.text += d;
  });
  s.last = () => JSON.parse(s.text.trim().split('\n').pop());
  return s;
}
const lookupOf = (...addresses) => {
  const fn = async (host, opts) => {
    fn.calls.push([host, opts]);
    return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  fn.calls = [];
  return fn;
};

test('address rules: literal spellings, mapped addresses, this machine\'s own addresses', async () => {
  assert.equal(looseIPv4('127.1'), '127.0.0.1');
  assert.equal(looseIPv4('2130706433'), '127.0.0.1');
  assert.equal(looseIPv4('0x7f.1'), '127.0.0.1');
  assert.equal(looseIPv4('0x7f000001'), '127.0.0.1');
  assert.equal(looseIPv4('0177.0.0.1'), '127.0.0.1');
  assert.equal(looseIPv4('192.0.2.5'), '192.0.2.5');
  for (const h of ['gpu1', '256.1.1.1', '1.2.3.4.5', '4294967296', '08', '1..2', '']) assert.equal(looseIPv4(h), null, h);
  for (const a of ['127.0.0.1', '127.255.0.9', '0.0.0.0', '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:0:0:1', '0:0::0']) assert.equal(addressKind(a), 'local', a);
  for (const a of ['192.0.2.5', '::ffff:192.0.2.5', '2001:db8::1', 'fe80::1%eth0', '64:ff9b::7f00:1', '128.0.0.1']) assert.equal(addressKind(a), 'remote', a);
  assert.equal(addressKind('gpu1'), null);
  // IPv4-compatible IPv6 (withdrawn): where it ends depends on the system, so it is neither.
  for (const a of ['::127.0.0.1', '::7f00:1', '::192.0.2.5', '::2']) assert.equal(addressKind(a), null, a);
  await assert.rejects(resolveTarget('::127.0.0.1'), (e) => e.code === 'E_PARAMS' && /leads to ::127\.0\.0\.1, which is not an address bunshin connects to/.test(e.message));
  await assert.rejects(resolveTarget('gpu1', { lookup: async () => [{ address: '::7f00:1', family: 6 }] }), (e) => e.code === 'E_PARAMS');
  // An address of one of this machine's interfaces is this machine, in any spelling.
  const own = ['192.0.2.5', '2001:db8:0:0:0:0:0:1'];
  assert.equal(addressKind('192.0.2.5', { own }), 'local');
  assert.equal(addressKind('::ffff:192.0.2.5', { own }), 'local');
  assert.equal(addressKind('2001:db8::1', { own }), 'local');
  assert.equal(addressKind('192.0.2.6', { own }), 'remote');

  const interfaces = () => ({ eth0: [{ address: '198.51.100.7' }] });
  assert.deepEqual(await resolveTarget('db.example.com', { lookup: lookupOf('127.0.0.1'), interfaces }), { kind: 'local', addresses: ['127.0.0.1'], literal: false });
  assert.deepEqual(await resolveTarget('gpu1', { lookup: lookupOf('192.0.2.5', '192.0.2.5', '192.0.2.6'), interfaces }), { kind: 'remote', addresses: ['192.0.2.5', '192.0.2.6'], literal: false });
  assert.deepEqual(await resolveTarget('me.example.com', { lookup: lookupOf('198.51.100.7'), interfaces }), { kind: 'local', addresses: ['198.51.100.7'], literal: false });
  await assert.rejects(resolveTarget('both.example.com', { lookup: lookupOf('127.0.0.1', '192.0.2.5'), interfaces }), (e) => e.code === 'E_PARAMS' && /both\.example\.com.*127\.0\.0\.1.*192\.0\.2\.5/.test(e.message));
  await assert.rejects(resolveTarget('odd.example.com', { lookup: lookupOf('not-an-ip'), interfaces }), (e) => e.code === 'E_PARAMS');
  await assert.rejects(resolveTarget('none.example.com', { lookup: lookupOf(), interfaces }), (e) => e.code === 'ENOTFOUND');
  // A literal never goes to the resolver.
  const never = lookupOf('192.0.2.5');
  assert.deepEqual(await resolveTarget('127.1', { lookup: never, interfaces }), { kind: 'local', addresses: ['127.0.0.1'], literal: true });
  assert.equal(never.calls.length, 0);
});

test('runTcp decides the capability on the resolved addresses and connects to exactly those', async () => {
  const server = await echo();
  const port = server.address().port;
  const run = async (ctx, arg, opts = {}) => {
    const stderr = errSink();
    ctx.stdin.end('hi');
    const code = await runTcp(ctx, arg, { stderr, interfaces: () => ({}), ...opts });
    return { code, stderr };
  };

  // A name that resolves to 127.0.0.1 is this machine: a relay-only peer is refused, and
  // nothing is connected.
  let ctx = spyCtx({ relay: 'auto' });
  let connects = 0;
  const counting = (o) => {
    connects++;
    return net.connect(o);
  };
  let r = await run(ctx, { port, host: 'db.example.com' }, { lookup: lookupOf('127.0.0.1'), connect: counting });
  assert.equal(r.code, 3);
  assert.deepEqual(ctx.asked.map((q) => q.caps), [['forward']]);
  assert.deepEqual(r.stderr.last(), { ok: false, error: 'forward is not granted to alice', code: 'E_DENIED' });
  assert.equal(connects, 0);
  assert.equal(ctx.audits[0].cap, 'forward');

  // A name that leads both here and elsewhere is refused for every peer that has relay,
  // before any question. A peer without relay gets the relay refusal (see below).
  for (const caps of [{ relay: 'auto' }, { forward: 'auto', relay: 'auto' }]) {
    ctx = spyCtx(caps);
    r = await run(ctx, { port, host: 'both.example.com' }, { lookup: lookupOf('127.0.0.1', '192.0.2.5'), connect: counting });
    assert.equal(r.code, 2);
    assert.equal(r.stderr.last().code, 'E_PARAMS');
    assert.match(r.stderr.last().error, /both\.example\.com/);
    assert.equal(ctx.asked.length, 0);
  }
  assert.equal(connects, 0);

  // `localhost` often resolves to ::1 first while the service listens on 127.0.0.1 only.
  ctx = spyCtx({ forward: 'auto' });
  r = await run(ctx, { port, host: 'localhost' }, { lookup: lookupOf('::1', '127.0.0.1') });
  assert.equal(r.code, 0, r.stderr.text);
  assert.equal(Buffer.concat(ctx.out).toString(), 'hi');

  // The connection goes to the checked IP, never to the name (a second lookup could differ).
  ctx = spyCtx({ relay: 'auto' });
  const targets = [];
  const lookup = lookupOf('192.0.2.5');
  r = await run(ctx, { port, host: 'gpu1.example.com' }, {
    lookup,
    connect: (o) => {
      targets.push([o.host, o.port]);
      return net.connect({ ...o, host: '127.0.0.1' }); // stands in for the host at 192.0.2.5
    },
  });
  assert.equal(r.code, 0, r.stderr.text);
  assert.deepEqual(targets, [['192.0.2.5', port]]);
  assert.equal(lookup.calls.length, 1);
  assert.deepEqual(ctx.asked.map((q) => q.caps), [['relay']]);
  assert.equal(Buffer.concat(ctx.out).toString(), 'hi');
  assert.equal(ctx.audits.at(-1).cap, 'relay');

  // This machine's own LAN address is not "another host".
  ctx = spyCtx({ relay: 'auto' });
  r = await run(ctx, { port, host: '198.51.100.7' }, { interfaces: () => ({ eth0: [{ address: '198.51.100.7' }] }), connect: counting });
  assert.equal(r.code, 3);
  assert.deepEqual(ctx.asked.map((q) => q.caps), [['forward']]);

  // Neither capability: refused without asking the resolver.
  ctx = spyCtx({});
  const unused = lookupOf('192.0.2.5');
  r = await run(ctx, { port, host: 'gpu1.example.com' }, { lookup: unused });
  assert.equal(r.code, 3);
  assert.equal(unused.calls.length, 0);

  // A name that does not resolve.
  ctx = spyCtx();
  r = await run(ctx, { port, host: 'nope.example.com' }, {
    lookup: async () => {
      const e = new Error('getaddrinfo ENOTFOUND');
      e.code = 'ENOTFOUND';
      throw e;
    },
  });
  assert.equal(r.code, 1);
  assert.match(r.stderr.last().error, /Cannot resolve nope\.example\.com on box \(ENOTFOUND\)/);
});

test('C7: op reaches authorize as a one-shot request; the tray shows the tunnel while it is open', async () => {
  const server = await echo();
  const port = server.address().port;
  let ctx = spyCtx();
  const stderr = errSink();
  const running = runTcp(ctx, { port, op: 'op-0123456789abcdef' }, { stderr });
  await waitFor(() => ctx.activity.length === 1, 3000, 'activity');
  assert.deepEqual(ctx.activity, [`forward 127.0.0.1:${port}`], 'shown while the pipe is open');
  ctx.stdin.end('x');
  assert.equal(await running, 0);
  assert.deepEqual(ctx.activity, [`forward 127.0.0.1:${port}`, 'stopped']);
  assert.deepEqual(ctx.asked, [{ tool: 'tcp', caps: ['forward'], summary: `127.0.0.1:${port}`, op: 'op-0123456789abcdef', oneShot: true }]);

  ctx = spyCtx();
  ctx.stdin.end('x');
  await runTcp(ctx, { port, host: '192.0.2.5' }, { stderr: errSink(), connect: (o) => net.connect({ ...o, host: '127.0.0.1' }) });
  assert.deepEqual(ctx.activity, [`relay 192.0.2.5:${port}`, 'stopped']);

  // A denial: one JSON line with the code on stderr, exit 3, nothing shown in the tray.
  ctx = spyCtx({});
  const err = errSink();
  assert.equal(await runTcp(ctx, { port }, { stderr: err }), 3);
  assert.deepEqual(err.last(), { ok: false, error: 'forward is not granted to alice', code: 'E_DENIED' });
  assert.deepEqual(ctx.activity, []);
  // A context without activityWhile (older gate context) still works.
  ctx = spyCtx();
  delete ctx.activityWhile;
  ctx.stdin.end('x');
  assert.equal(await runTcp(ctx, { port }, { stderr: errSink() }), 0);
});

test('C2: runTcp stops the watch at the end; losing access closes the socket and reports it', async () => {
  let serverSide = null;
  const server = await listen((s) => {
    serverSide = s;
    s.pipe(s);
  });
  const port = server.address().port;
  const watches = [];
  const watch = (ctx, opts) => {
    const w = { opts, stopped: false, stop: () => { w.stopped = true; } };
    watches.push(w);
    return w;
  };
  // Normal end: the watch covers the capability that was authorized and is stopped.
  let ctx = spyCtx();
  ctx.stdin.end('x');
  assert.equal(await runTcp(ctx, { port }, { stderr: errSink(), watch }), 0);
  assert.deepEqual(watches[0].opts.caps, ['forward']);
  assert.equal(watches[0].stopped, true);

  // Access is lost while the pipe is open.
  ctx = spyCtx();
  const stderr = errSink();
  const running = runTcp(ctx, { port }, { stderr, watch });
  ctx.stdin.write('hello');
  await waitFor(() => Buffer.concat(ctx.out).toString() === 'hello', 3000, 'the echo');
  let closed = false;
  serverSide.on('close', () => {
    closed = true;
  });
  watches[1].opts.onLost('Access to box for alice is suspended.');
  assert.equal(await running, 3);
  assert.deepEqual(stderr.last(), { ok: false, error: 'Access to box for alice is suspended.', code: 'E_DENIED' });
  await waitFor(() => closed, 3000, 'the socket to be closed');
  assert.equal(watches[1].stopped, true);
  assert.equal(ctx.audits.at(-1).ok, false);
  assert.equal(ctx.audits.at(-1).bytesIn, 5);

  // Access is lost while still connecting (a host that never answers).
  ctx = spyCtx();
  const hanging = new net.Socket();
  let destroyed = false;
  hanging.destroy = () => {
    destroyed = true;
    return hanging;
  };
  const err2 = errSink();
  const pending = runTcp(ctx, { port, host: '192.0.2.5' }, { stderr: err2, watch, connect: () => hanging });
  await waitFor(() => watches.length === 3, 3000, 'the watch');
  await sleep(20);
  watches[2].opts.onLost('gone');
  assert.equal(await pending, 3);
  assert.equal(destroyed, true);
  assert.equal(err2.last().error, 'gone');
});

test('a peer without relay learns nothing about names: no such name, a timeout, a mixed name and another host all get the same refusal', async () => {
  const server = await echo();
  const port = server.address().port;
  const failing = (code) => async () => {
    const e = new Error(`getaddrinfo ${code}`);
    e.code = code;
    throw e;
  };
  const outcomes = [];
  for (const [what, lookup] of [
    ['another host', lookupOf('192.0.2.5')],
    ['no such name', failing('ENOTFOUND')],
    ['resolver timeout', failing('ETIMEDOUT')],
    ['empty answer', lookupOf()],
    ['here and elsewhere', lookupOf('127.0.0.1', '192.0.2.5')],
  ]) {
    for (const forward of ['auto', 'confirm']) {
      const ctx = spyCtx({ forward });
      const stderr = errSink();
      ctx.stdin.end('hi');
      const code = await runTcp(ctx, { port, host: 'internal.example.com' }, { stderr, lookup, interfaces: () => ({}), connect: () => assert.fail(`no connection for ${what}`) });
      assert.equal(code, 3, what);
      assert.deepEqual(ctx.asked.map((q) => q.caps), [['relay']], what);
      assert.equal(ctx.audits.length, 1, `audited once: ${what}`);
      assert.equal(ctx.audits[0].cap, 'relay');
      assert.equal(ctx.audits[0].decision, 'deny');
      outcomes.push(stderr.text);
    }
  }
  assert.equal(new Set(outcomes).size, 1, 'one and the same answer');
  assert.deepEqual(JSON.parse(outcomes[0]), { ok: false, error: 'relay is not granted to alice', code: 'E_DENIED' });

  // A name that resolves entirely to this machine still goes on to the forward check.
  const ctx = spyCtx({ forward: 'auto' });
  const stderr = errSink();
  ctx.stdin.end('hi');
  assert.equal(await runTcp(ctx, { port, host: 'me.example.com' }, { stderr, lookup: lookupOf('127.0.0.1'), interfaces: () => ({}) }), 0, stderr.text);
  assert.equal(Buffer.concat(ctx.out).toString(), 'hi');
  // A peer that has relay still hears why a name does not work.
  const withRelay = spyCtx({ relay: 'auto' });
  const err = errSink();
  withRelay.stdin.end('hi');
  assert.equal(await runTcp(withRelay, { port, host: 'nope.example.com' }, { stderr: err, lookup: failing('ENOTFOUND') }), 1);
  assert.match(err.last().error, /Cannot resolve nope\.example\.com/);
});

test('the tray notice of a tunnel never holds the connection up: no blocking probe; a record nobody verified recently is probed beside the data and the notice follows', { skip: process.platform === 'win32' }, async (t) => {
  // NEW-oneshot-helper-probe-delay + NEW-one-shot-tray-window-halved: no synchronous PowerShell
  // and no helper start from a tunnel process, but the notice is not lost either when nobody
  // verified the helper in the last minute.
  const dc = await import('../src/gate/desktop-client.js');
  const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  dc.useCachedHelperOnly(false);
  dc.resetDesktopCache();
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  let syncProbes = 0;
  let asyncProbes = 0;
  let restarts = 0;
  const events = [];
  let t0 = 0;
  // A probe as slow as a PowerShell start, and a record in RUN that nobody verified recently.
  dc.setHelperProbe(() => {
    syncProbes++;
    return null;
  }, {
    portOwner: () => process.pid,
    probeAsync: (i) => {
      asyncProbes++;
      events.push(['probe started', Date.now() - t0]);
      return new Promise((r) => setTimeout(() => {
        events.push(['probe answered', Date.now() - t0]);
        r({ owner: i.pid, image: path.win32.join(path.resolve(env.broot), 'app', 'desktop', 'bunshin-desktop.exe'), ownerSid: SID, sessionId: 1, created: '2026-12-03T09:00:00.0000000Z', consoleSessionId: 1 });
      }, 1500));
    },
  });
  dc.setHelperRestart(() => {
    restarts++;
  }, { waitMs: 100 });
  const helper = await listen((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        events.push(['helper ' + msg.method, msg.params?.text]);
        s.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
      }
    });
  });
  fs.mkdirSync(env.run, { recursive: true });
  const rec = path.join(env.run, 'desktop-9.json');
  fs.writeFileSync(rec, JSON.stringify({ port: helper.address().port, token: 'ab'.repeat(32), pid: process.pid, sessionId: 1 }));
  fs.writeFileSync(path.join(env.gate, 'install-state.json'), JSON.stringify({ userSid: SID }));
  for (const f of ['desktop-verified.json', 'desktop-probe.stamp']) fs.rmSync(path.join(env.gate, f), { force: true });
  t.after(() => {
    delete process.env.BUNSHIN_DESKTOP_ANY_OS;
    dc.setHelperProbe();
    dc.setHelperRestart();
    dc.useCachedHelperOnly(false);
    dc.resetDesktopCache();
    for (const f of [rec, ...['install-state.json', 'desktop-verified.json', 'desktop-probe.stamp'].map((n) => path.join(env.gate, n))]) fs.rmSync(f, { force: true });
  });
  const server = await listen((s) => {
    events.push(['connected', Date.now() - t0]);
    s.on('data', (d) => events.push(['data', String(d)]));
    s.pipe(s);
  });
  const port = server.address().port;
  const ctx = spyCtx();
  // What the gate context does for a notice (index.js activity): look the helper up, then send.
  ctx.activityWhile = (text) => {
    events.push(['activity', text]);
    dc.getDesktop().then((d) => {
      events.push(['helper', Boolean(d)]);
      d?.send('activity', { peer: 'alice', text });
    });
    return () => events.push(['stopped']);
  };
  t0 = Date.now();
  const running = runTcp(ctx, { port }, { stderr: errSink() });
  // Data flows while the probe is still running.
  await waitFor(() => events.some((e) => e[0] === 'probe started'), 3000, 'the background probe');
  ctx.stdin.write('x');
  await waitFor(() => Buffer.concat(ctx.out).toString() === 'x', 1000, 'the echo during the probe');
  assert.ok(!events.some((e) => e[0] === 'probe answered'), 'the echo came back before the probe answered');
  await waitFor(() => events.some((e) => e[0] === 'helper activity'), 4000, 'the notice after the probe');
  ctx.stdin.end('y');
  assert.equal(await running, 0);
  assert.deepEqual([syncProbes, asyncProbes, restarts], [0, 1, 0], 'one probe beside the data, no blocking probe, no helper start');
  const at = (name) => events.findIndex((e) => e[0] === name);
  assert.equal(events[0][0], 'connected', 'the lookup comes after the connection');
  assert.ok(events[0][1] < 1000, `connected after ${events[0][1]} ms`);
  assert.ok(at('data') < at('probe answered'));
  assert.ok(at('probe answered') < at('helper activity'));
  assert.deepEqual(events.find((e) => e[0] === 'helper activity'), ['helper activity', 'forward 127.0.0.1:' + port]);
  // The verification it wrote serves the next tunnels without a probe.
  assert.ok(JSON.parse(fs.readFileSync(path.join(env.gate, 'desktop-verified.json'), 'utf8')).entries[0].verifiedAt);
});

test('a tunnel in confirm mode asks the helper after a full, verified lookup; the tray notice reuses that client', { skip: process.platform === 'win32' }, async (t) => {
  // NEW-confirm-unavailable-in-tcp-transfer: cache-only lookups start only once the tunnel is
  // authorized; the confirmation itself verifies the helper (one probe) and finds it.
  const dc = await import('../src/gate/desktop-client.js');
  const { runGate } = await import('../src/gate/index.js');
  const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  dc.useCachedHelperOnly(false); // earlier in-process tunnels of this file switched it on
  dc.resetDesktopCache();
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  const calls = [];
  const helper = await listen((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        calls.push(msg.method);
        s.write(JSON.stringify({ id: msg.id, result: msg.method === 'confirm' ? { decision: 'allow' } : { user: 'alice' } }) + '\n');
      }
    });
  });
  fs.mkdirSync(env.run, { recursive: true });
  const rec = path.join(env.run, 'desktop-1.json');
  fs.writeFileSync(rec, JSON.stringify({ port: helper.address().port, token: 'cd'.repeat(32), pid: process.pid, sessionId: 1, started: new Date().toISOString() }));
  fs.writeFileSync(path.join(env.gate, 'install-state.json'), JSON.stringify({ userSid: SID }));
  fs.rmSync(path.join(env.gate, 'desktop-verified.json'), { force: true });
  let probes = 0;
  let restarts = 0;
  dc.setHelperProbe((i) => {
    probes++;
    return { owner: i.pid, image: path.win32.join(path.resolve(env.broot), 'app', 'desktop', 'bunshin-desktop.exe'), ownerSid: SID, sessionId: 1, created: '2026-12-03T09:00:00.0000000Z', consoleSessionId: 1 };
  }, { portOwner: () => process.pid });
  dc.setHelperRestart(() => {
    restarts++;
  }, { waitMs: 100 });
  t.after(() => {
    delete process.env.BUNSHIN_DESKTOP_ANY_OS;
    dc.setHelperProbe();
    dc.setHelperRestart();
    dc.useCachedHelperOnly(false);
    dc.resetDesktopCache();
    for (const f of [rec, path.join(env.gate, 'install-state.json'), path.join(env.gate, 'desktop-verified.json')]) fs.rmSync(f, { force: true });
  });
  upsertPeer({ id: 'askfwd', keys: { ai: newKeyLine('askfwd') }, caps: { forward: 'confirm' } });
  const echo = await listen((s) => s.pipe(s));
  const stdout = new PassThrough();
  const out = [];
  stdout.on('data', (d) => out.push(d));
  const stderr = errSink();
  const stdin = new PassThrough();
  const running = runGate({ peer: 'askfwd', key: 'ai', stdin, stdout, stderr, env: { SSH_ORIGINAL_COMMAND: `bunshin tcp ${encodeArg({ port: echo.address().port })}` } });
  await waitFor(() => calls.includes('activity'), 3000, 'the tray notice of the connected tunnel');
  stdin.end('ping');
  assert.equal(await running, 0, stderr.text);
  assert.equal(Buffer.concat(out).toString(), 'ping');
  assert.equal(probes, 1, 'one verification for the confirmation, none for the tray');
  assert.equal(restarts, 0);
  assert.deepEqual(calls.slice(0, 2), ['confirm', 'activity']);
});
