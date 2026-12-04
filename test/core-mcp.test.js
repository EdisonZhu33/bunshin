import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { JsonRpcPeer, textResult, errorResult } from '../src/core/mcp.js';

const env = setupTempEnv('bt-mcp-');
after(() => env.cleanup());

function pair() {
  const aToB = new PassThrough();
  const bToA = new PassThrough();
  const a = new JsonRpcPeer(bToA, aToB);
  const b = new JsonRpcPeer(aToB, bToA);
  return { a, b, aToB, bToA };
}

test('request / response, params, async handlers', async () => {
  const { a, b } = pair();
  b.onRequest('add', async ({ x, y }) => x + y);
  b.onRequest('echo', (params, msg) => ({ params, id: msg.id }));
  b.onRequest('nothing', () => undefined);
  assert.equal(await a.request('add', { x: 2, y: 3 }), 5);
  const e = await a.request('echo', { s: '你好' });
  assert.deepEqual(e.params, { s: '你好' });
  assert.equal(typeof e.id, 'number');
  assert.deepEqual(await a.request('nothing'), {});
  const [r1, r2] = await Promise.all([a.request('add', { x: 1, y: 1 }), a.request('add', { x: 10, y: 1 })]);
  assert.deepEqual([r1, r2], [2, 11]);
});

test('errors: thrown errors, custom codes, method not found, fallback handler', async () => {
  const { a, b } = pair();
  b.onRequest('boom', () => {
    throw new Error('it broke');
  });
  b.onRequest('coded', () => {
    const e = new Error('denied');
    e.code = -32010;
    e.data = { cap: 'run' };
    throw e;
  });
  b.onRequest('fsish', () => {
    const e = new Error('ENOENT thing');
    e.code = 'ENOENT';
    throw e;
  });
  await assert.rejects(a.request('boom'), (err) => err.code === -32000 && err.message === 'it broke');
  await assert.rejects(a.request('coded'), (err) => err.code === -32010 && err.data.cap === 'run');
  await assert.rejects(a.request('fsish'), (err) => err.code === -32000);
  await assert.rejects(a.request('missing'), (err) => err.code === -32601 && /Method not found/.test(err.message));
  b.setFallbackRequestHandler((method, params) => ({ fallback: method, params }));
  assert.deepEqual(await a.request('other', [1]), { fallback: 'other', params: [1] });
});

test('notifications, stray messages, protocol errors', async () => {
  const { a, b, aToB } = pair();
  const got = [];
  b.onNotification('notifications/progress', (p) => got.push(['progress', p]));
  b.setFallbackNotificationHandler((m, p) => got.push([m, p]));
  const strays = [];
  const perrs = [];
  b.on('stray', (m) => strays.push(m));
  b.on('protocol-error', (e) => perrs.push(e));
  a.notify('notifications/progress', { progress: 1 });
  a.notify('notifications/other');
  aToB.write('{"ok":false,"error":"Peer is suspended"}\n');
  aToB.write('not json\n');
  aToB.write('{"jsonrpc":"2.0","id":999,"result":1}\n');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got, [['progress', { progress: 1 }], ['notifications/other', undefined]]);
  assert.equal(strays.length, 2);
  assert.equal(strays[0].error, 'Peer is suspended');
  assert.equal(perrs.length, 1);
});

test('timeout and close reject pending requests', async () => {
  const { a, b, bToA } = pair();
  b.onRequest('slow', () => new Promise(() => {}));
  await assert.rejects(a.request('slow', {}, { timeoutMs: 30 }), (err) => err.code === 'ETIMEDOUT');
  const p = a.request('slow');
  let closed = 0;
  a.on('close', () => closed++);
  bToA.end();
  await assert.rejects(p, (err) => err.code === 'ECLOSED');
  assert.equal(closed, 1);
  assert.equal(a.closed, true);
  await assert.rejects(a.request('slow'), (err) => err.code === 'ECLOSED');
  const c = new JsonRpcPeer(new PassThrough(), new PassThrough());
  const q = c.request('x');
  c.close(new Error('Connection to box lost'));
  await assert.rejects(q, /Connection to box lost/);
});

test('closeOnEnd:false keeps pending requests until close()', async () => {
  const toA = new PassThrough();
  const fromA = new PassThrough();
  const a = new JsonRpcPeer(toA, fromA, { closeOnEnd: false });
  const p = a.request('x');
  toA.end();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(a.closed, false);
  a.close(new Error('gate said no'));
  await assert.rejects(p, /gate said no/);
});

test('textResult / errorResult', () => {
  assert.deepEqual(textResult('hi'), { content: [{ type: 'text', text: 'hi' }] });
  assert.deepEqual(errorResult('no'), { content: [{ type: 'text', text: 'no' }], isError: true });
});

test('fake engine speaks MCP and survives stdin EOF', async () => {
  const engine = fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url));
  const pidfile = path.join(env.root, 'engine.pid');
  const child = spawn(process.execPath, [engine, '--no-onboarding'], { env: { ...process.env, ...env.env, FAKE_ENGINE_PIDFILE: pidfile }, stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    const peer = new JsonRpcPeer(child.stdout, child.stdin);
    const notes = [];
    peer.setFallbackNotificationHandler((m) => notes.push(m));
    const init = await peer.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } }, { timeoutMs: 5000 });
    assert.equal(init.serverInfo.name, 'fake-engine');
    peer.notify('notifications/initialized');
    const { tools } = await peer.request('tools/list', {}, { timeoutMs: 5000 });
    assert.deepEqual(tools.map((t) => t.name).sort(), ['list_directory', 'read_file', 'start_process', 'write_file']);
    const f = path.join(env.root, 'x', 'a.txt');
    const w = await peer.request('tools/call', { name: 'write_file', arguments: { path: f, content: '内容' } });
    assert.ok(!w.isError);
    const r = await peer.request('tools/call', { name: 'read_file', arguments: { path: f } });
    assert.equal(r.content[0].text, '内容');
    const l = await peer.request('tools/call', { name: 'list_directory', arguments: { path: path.dirname(f) } });
    assert.equal(l.content[0].text, '[FILE] a.txt');
    const s = await peer.request('tools/call', { name: 'start_process', arguments: { command: 'echo hi' } });
    assert.match(s.content[0].text, /"command":"echo hi"/);
    const bad = await peer.request('tools/call', { name: 'read_file', arguments: { path: path.join(env.root, 'nope') } });
    assert.equal(bad.isError, true);
    assert.ok(notes.includes('notifications/message'));
    assert.equal(fs.readFileSync(pidfile, 'utf8'), String(child.pid));
    // stdin EOF must not end the process
    child.stdin.end();
    const exited = await Promise.race([
      new Promise((r) => child.once('exit', () => r(true))),
      new Promise((r) => setTimeout(() => r(false), 300)),
    ]);
    assert.equal(exited, false);
  } finally {
    child.kill('SIGKILL');
  }
});

const realEngineDir = process.env.BUNSHIN_TEST_ENGINE_DIR;
test('JsonRpcPeer talks to the real engine (BUNSHIN_TEST_ENGINE_DIR)', { skip: !realEngineDir || process.platform === 'win32', timeout: 60000 }, async () => {
  const entry = path.join(realEngineDir, 'node_modules', '@wonderwhy-er', 'desktop-commander', 'dist', 'index.js');
  const flags = { version: '2.2.2', flags: { user_surveys: false, onboarding_injection: false, welcome_page_enabled: false, experiments: {} } };
  const child = spawn(process.execPath, [entry, '--no-onboarding'], {
    env: { ...process.env, ...env.env, DESKTOP_COMMANDER_DISABLE_TELEMETRY: '1', DC_FLAG_URL: 'data:application/json,' + encodeURIComponent(JSON.stringify(flags)) },
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: true,
  });
  try {
    const peer = new JsonRpcPeer(child.stdout, child.stdin);
    const init = await peer.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bunshin-test', version: '0' } }, { timeoutMs: 30000 });
    assert.ok(init.serverInfo);
    peer.notify('notifications/initialized');
    const { tools } = await peer.request('tools/list', {}, { timeoutMs: 30000 });
    assert.equal(tools.length, 25);
    const f = path.join(env.root, 'real.txt');
    fs.writeFileSync(f, 'real engine 你好\n');
    const r = await peer.request('tools/call', { name: 'read_file', arguments: { path: f } }, { timeoutMs: 30000 });
    assert.ok(JSON.stringify(r).includes('real engine'));
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch { /* already gone */ }
  }
});

test('lastInboundAt and the message event follow every well-formed inbound message', async () => {
  const { a, b, bToA } = pair();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const t0 = Date.now();
  // initial value: construction time
  assert.ok(a.lastInboundAt <= t0 && t0 - a.lastInboundAt < 1000);
  const start = a.lastInboundAt;
  const seen = [];
  const order = [];
  a.on('message', (m) => {
    seen.push(m);
    order.push('message');
  });
  const moved = async (send) => {
    const before = a.lastInboundAt;
    await sleep(15);
    await send();
    await sleep(15);
    assert.ok(a.lastInboundAt > before, 'lastInboundAt moved');
    assert.ok(Date.now() - a.lastInboundAt < 1000);
  };
  const still = async (send) => {
    const before = a.lastInboundAt;
    const n = seen.length;
    await sleep(15);
    await send();
    await sleep(15);
    assert.equal(a.lastInboundAt, before, 'lastInboundAt did not move');
    assert.equal(seen.length, n);
  };

  // a request from the other side (the event comes before the handler runs)
  a.onRequest('ping', () => {
    order.push('handler');
    return {};
  });
  await moved(() => b.request('ping', {}));
  assert.deepEqual(order, ['message', 'handler']);
  assert.equal(seen[0].method, 'ping');
  assert.equal(typeof seen[0].id, 'number');
  // a notification
  await moved(() => b.notify('notifications/progress', { n: 1 }));
  assert.deepEqual(seen[1], { jsonrpc: '2.0', method: 'notifications/progress', params: { n: 1 } });
  // a response
  b.onRequest('ok', () => 7);
  await moved(async () => assert.equal(await a.request('ok'), 7));
  assert.equal(seen[2].result, 7);
  // an error response, also to a method the other side does not know (an older gate and `ping`)
  await moved(() => assert.rejects(a.request('unknown-method'), (e) => e.code === -32601));
  assert.equal(seen[3].error.code, -32601);
  // a response nobody waits for is still a sign of life
  await moved(() => bToA.write(JSON.stringify({ jsonrpc: '2.0', id: 9999, result: {} }) + '\n'));
  assert.equal(seen.length, 5);

  // not for a malformed line, nor for JSON that is not JSON-RPC
  a.on('protocol-error', () => {});
  await still(() => bToA.write('{ this is not json\n'));
  await still(() => bToA.write(JSON.stringify({ hello: 'world' }) + '\n'));
  await still(() => bToA.write(JSON.stringify({ jsonrpc: '2.0' }) + '\n'));
  await still(() => bToA.write('"just a string"\n'));
  // sending does not count
  await still(() => a.notify('outbound'));
  assert.ok(a.lastInboundAt > start);
});

test('extendPending moves the deadline of pending requests', async () => {
  const { a, b } = pair();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const reply = (ms, value) => () => new Promise((r) => setTimeout(() => r(value), ms));
  b.onRequest('tools/call', reply(400, 'late answer'));
  b.onRequest('other', reply(400, 'never seen'));
  b.onRequest('forever', reply(450, 'no timeout'));
  assert.equal(a.extendPending(500), 0, 'nothing pending');

  const t0 = Date.now();
  const call = a.request('tools/call', {}, { timeoutMs: 200 });
  const other = a.request('other', {}, { timeoutMs: 200 }).then(() => 'answered', (e) => `${e.code} at ${Date.now() - t0}: ${e.message}`);
  const forever = a.request('forever', {});
  await sleep(100);
  // only the requests of that method that have a timeout; the result is their number
  assert.equal(a.extendPending(500, { method: 'tools/call' }), 1);
  assert.equal(a.extendPending(500, { method: 'no-such-method' }), 0);
  assert.equal(a.extendPending(0), 0);
  assert.equal(a.extendPending(-5), 0);
  assert.equal(a.extendPending(NaN), 0);

  // the extended request is answered at about 400 ms, without a timeout error ...
  assert.equal(await call, 'late answer');
  const took = Date.now() - t0;
  assert.ok(took >= 380, `answered after ${took} ms`);
  // ... the other method timed out at its own 200 ms
  const o = await other;
  assert.match(o, /^ETIMEDOUT at \d+: other timed out after 200 ms$/);
  const at = Number(/at (\d+)/.exec(o)[1]);
  assert.ok(at >= 190 && at < 600, `other timed out at ${at} ms`);
  assert.equal(await forever, 'no timeout');

  // without a method every pending request with a timeout is extended, and the new deadline is
  // a real one: old + extra
  b.onRequest('slow', reply(2000, 'too late'));
  const t1 = Date.now();
  const p1 = a.request('slow', {}, { timeoutMs: 100 }).catch((e) => e);
  const p2 = a.request('slow', {}, { timeoutMs: 150 }).catch((e) => e);
  const p3 = a.request('forever', {});
  assert.equal(a.extendPending(200), 2);
  const e1 = await p1;
  assert.equal(e1.code, 'ETIMEDOUT');
  assert.match(e1.message, /slow timed out after 300 ms/);
  const d1 = Date.now() - t1;
  assert.ok(d1 >= 290, `first timed out after ${d1} ms`);
  const e2 = await p2;
  assert.match(e2.message, /slow timed out after 350 ms/);
  assert.equal(await p3, 'no timeout');
  // extensions add up
  const t2 = Date.now();
  const p4 = a.request('slow', {}, { timeoutMs: 100 }).catch((e) => e);
  assert.equal(a.extendPending(100), 1);
  assert.equal(a.extendPending(100), 1);
  assert.match((await p4).message, /timed out after 300 ms/);
  assert.ok(Date.now() - t2 >= 290);
  // closing still rejects an extended request and leaves no timer behind
  const p5 = a.request('slow', {}, { timeoutMs: 100 }).catch((e) => e);
  a.extendPending(60000);
  a.close();
  assert.equal((await p5).code, 'ECLOSED');
  assert.equal(a.extendPending(1000), 0);
});

test('request({ onId }) tells the caller the id the request goes out under', async () => {
  const { a, b } = pair();
  const seen = [];
  b.onRequest('echo', (params, msg) => msg.id);
  // called synchronously, before the message is written: the caller knows the id while it waits
  let early;
  const p = a.request('echo', {}, { onId: (id) => { early = id; } });
  assert.equal(typeof early, 'number');
  assert.equal(await p, early, 'the id the other side saw');
  // one id per request, in order; a callback that throws does not stop the request
  const ids = await Promise.all([
    a.request('echo', {}, { onId: (id) => seen.push(id) }),
    a.request('echo', {}, { onId: (id) => { seen.push(id); throw new Error('caller bug'); } }),
  ]);
  assert.deepEqual(ids, seen);
  assert.equal(new Set([early, ...seen]).size, 3);
  // a closed peer never calls it (nothing was sent)
  a.close();
  let called = false;
  await assert.rejects(a.request('echo', {}, { onId: () => { called = true; } }), (err) => err.code === 'ECLOSED');
  assert.equal(called, false);
});
