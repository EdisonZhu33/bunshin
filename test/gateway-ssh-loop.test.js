// The gateway over core's ssh transport (RoutedProcess: route fallback, stdin record/replay,
// connect window) with a loopback ssh (fixtures/loop-ssh.mjs) that runs the stub gate locally.
// The machine's first route is dead, so every connection falls back to the second one.

import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupGatewayEnv, startGatewayProcess, startLoopSshd, pubLine, text } from './fixtures/gw-env.mjs';
import { transfer, parseEndpoint } from '../src/gateway/transfer.js';
import { ForwardManager } from '../src/gateway/forward.js';
import { resetRouteCache } from '../src/core/ssh.js';
import { saveState } from '../src/core/clientstore.js';
import { upsertPeer } from '../src/core/gatestore.js';
import { queryAudit } from '../src/core/log.js';

const skip = process.platform === 'win32';
const env = setupGatewayEnv('bt-gwloop-');
process.env.BUNSHIN_SSH = fileURLToPath(new URL('./fixtures/loop-ssh.mjs', import.meta.url));
process.env.LOOP_SSH_PEER = 'master';
const sshLog = path.join(env.root, 'loop-ssh.log');
process.env.LOOP_SSH_LOG = sshLog;
process.env.STUB_GATE_PIDFILE = env.pidFile;
const routes = [{ host: '192.0.2.1', port: 22, user: 'alice' }, { host: '192.0.2.10', port: 22, user: 'alice' }];
env.setMachines([{ id: 'lp', name: 'loop', os: 'linux', routes }]);
let gw;

before(() => {
  if (!skip) gw = startGatewayProcess({ ...process.env });
});
after(async () => {
  if (gw) await gw.stop();
  env.cleanup();
});

const forget = () => {
  resetRouteCache();
  saveState({ routes: {}, lastSeen: {} });
};

test('MCP session falls back to the live route and remembers it', { skip }, async () => {
  const r = await gw.call('run', { machine: 'lp', command: 'echo over-ssh' });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /over-ssh/);
  const m = await gw.call('machines', { refresh: true });
  assert.match(text(m), /## lp — 测试机 \(linux\) — online via alice@192\.0\.2\.10:22/);
  const log = fs.readFileSync(sshLog, 'utf8').trim().split('\n');
  assert.equal(log[0], 'alice@192.0.2.1');
  assert.equal(log[1], 'alice@192.0.2.10');
});

test('transfer of 3 MB both ways through the ssh transport, also after route fallback', { skip }, async () => {
  const data = crypto.randomBytes(3 * 1024 * 1024);
  const src = path.join(env.work, 'big.bin');
  fs.writeFileSync(src, data);
  for (const round of [1, 2]) {
    forget(); // no remembered route: stat, put and get start on the dead route and fall back
    const dst = path.join(env.work, `remote-${round}`, 'big.bin');
    const t0 = Date.now();
    const up = await transfer({ from: `local:${src}`, to: `lp:${dst}` });
    assert.ok(up.ok, up.text);
    assert.ok(Date.now() - t0 < 10000, 'no long stall at the 1 MB replay limit');
    assert.ok(fs.readFileSync(dst).equals(data));
    const back = path.join(env.work, `back-${round}.bin`);
    const down = await transfer({ from: `lp:${dst}`, to: `local:${back}` });
    assert.ok(down.ok, down.text);
    assert.ok(fs.readFileSync(back).equals(data));
  }
});

test('a put on a route not used recently is held at most ~3 s at the 1 MB replay limit', { skip }, async () => {
  forget();
  const data = crypto.randomBytes(2 * 1024 * 1024);
  const dst = path.join(env.work, 'held.bin');
  const end = parseEndpoint(`lp:${dst}`);
  const t0 = Date.now();
  const w = await end.openWrite(dst, { offset: 0, size: data.length, mtime: Date.now(), overwrite: false });
  w.stream.end(data);
  const r = await w.done;
  const ms = Date.now() - t0;
  assert.ok(r.ok, r.error);
  assert.ok(ms >= 2500 && ms < 9000, `took ${ms} ms`);
  assert.ok(fs.readFileSync(dst).equals(data));
});

test('forward through the ssh transport', { skip }, async () => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const fm = new ForwardManager();
  try {
    forget();
    const { localPort } = await fm.start({ machine: 'lp', remotePort: echo.address().port });
    const payload = crypto.randomBytes(200000);
    const got = await new Promise((resolve, reject) => {
      const c = net.connect(localPort, '127.0.0.1');
      const chunks = [];
      c.on('data', (d) => {
        chunks.push(d);
        if (Buffer.concat(chunks).length >= payload.length) c.end();
      });
      c.on('end', () => resolve(Buffer.concat(chunks)));
      c.on('error', reject);
      c.write(payload);
    });
    assert.ok(got.equals(payload));
  } finally {
    await fm.closeAll();
    echo.close();
  }
});

test('reconnect over ssh after the gate dies', { skip }, async () => {
  await gw.call('run', { machine: 'lp', command: 'true' });
  const pid = Number(fs.readFileSync(env.pidFile, 'utf8'));
  process.kill(pid, 'SIGKILL');
  await new Promise((r) => setTimeout(r, 300));
  const r = await gw.call('run', { machine: 'lp', command: 'echo again' });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /again/);
});

// ---- a machine behind a relay (route with `via`) ----
// far -> ssh with ProxyCommand `bunshin relay-pipe rl <host> <port>` -> ssh to rl -> the REAL
// gate in tcp mode -> the loop sshd (fixtures/gw-env.mjs) -> the stub gate of `far`.

test('a machine behind a relay: tool calls and a transfer go through the relay machine\'s gate', { skip }, async () => {
  const sshd = await startLoopSshd({ env: { STUB_GATE_PIDFILE: path.join(env.root, 'far.pid') } });
  const g2env = { ...process.env, LOOP_SSH_REAL: '192.0.2.30', LOOP_SSHD_TOKEN: sshd.token };
  env.setMachines([
    { id: 'lp', name: 'loop', os: 'linux', routes },
    { id: 'rl', name: 'relay', os: 'linux', routes: [{ host: '192.0.2.30', port: 22, user: 'alice' }] },
    { id: 'far', name: 'far', os: 'linux', routes: [{ host: '127.0.0.1', port: sshd.port, user: 'alice', via: 'rl' }] },
  ]);
  forget();
  const g2 = startGatewayProcess(g2env);
  try {
    const t0 = Date.now();
    const r = await g2.call('run', { machine: 'far', command: 'echo through-the-relay' });
    assert.ok(!r.isError, text(r) + g2.stderr());
    assert.match(text(r), /exit=0[\s\S]*through-the-relay/);
    assert.ok(Date.now() - t0 < 15000);
    // The session is the far machine's own gate's: the relay only carried bytes.
    assert.deepEqual(sshd.commands, ['bunshin mcp']);
    // a second call reuses the session: no new connection through the relay
    assert.match(text(await g2.call('run', { machine: 'far', command: 'echo twice' })), /twice/);
    assert.equal(sshd.commands.length, 1);
    const m = await g2.call('machines', { refresh: true });
    assert.match(text(m), /## far — 测试机 \(linux\) — online via .*127\.0\.0\.1/);
    // bytes both ways through the relay: a 1 MB file there and back
    const data = crypto.randomBytes(1024 * 1024);
    const src = path.join(env.work, 'relay-src.bin');
    fs.writeFileSync(src, data);
    const there = path.join(env.work, 'relay-there', 'f.bin');
    const up = await g2.call('transfer', { from: `local:${src}`, to: `far:${there}` });
    assert.ok(!up.isError, text(up));
    assert.match(text(up), /sha256 verified/);
    assert.ok(fs.readFileSync(there).equals(data));
    const back = path.join(env.work, 'relay-back.bin');
    const down = await g2.call('transfer', { from: `far:${there}`, to: `local:${back}` });
    assert.ok(!down.isError, text(down));
    assert.ok(fs.readFileSync(back).equals(data));
    assert.ok(sshd.commands.some((c) => c.startsWith('bunshin put ')) && sshd.commands.some((c) => c.startsWith('bunshin get ')));
    // The relay machine's gate wrote each connection it carried into its audit log (when the
    // connection ended): tcp mode, for the peer of this client, to the far machine's address.
    assert.equal(await g2.stop(), 0);
    let carried = [];
    for (let i = 0; i < 100 && carried.length < sshd.commands.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      carried = queryAudit({ limit: 500 }).filter((e) => e.mode === 'tcp');
    }
    assert.equal(carried.length, sshd.commands.length, 'one tcp connection on the relay per ssh connection to the far machine');
    for (const e of carried) {
      assert.equal(e.ok, true);
      assert.equal(e.peer, 'master');
      assert.equal(e.summary, `127.0.0.1:${sshd.port}`);
    }
  } finally {
    await g2.stop();
    await sshd.close();
    env.setMachines([{ id: 'lp', name: 'loop', os: 'linux', routes }]);
  }
});

test('a relay machine that does not grant relay: its gate\'s refusal is the error the AI gets', { skip }, async () => {
  // `limited` may read and transfer on the relay machine, nothing else.
  upsertPeer({ id: 'limited', keys: { ai: pubLine('bunshin:limited:ai') }, caps: 'readonly' });
  const sshd = await startLoopSshd();
  const g2env = {
    ...process.env,
    LOOP_SSH_REAL: '192.0.2.31',
    LOOP_SSH_PEERS: JSON.stringify({ '192.0.2.31': 'limited' }),
    LOOP_SSHD_TOKEN: sshd.token,
  };
  env.setMachines([
    { id: 'rl2', name: 'relay2', os: 'linux', routes: [{ host: '192.0.2.31', port: 22, user: 'alice' }] },
    // another host from the relay's point of view (a documentation address): needs `relay`
    { id: 'far2', name: 'far2', os: 'linux', routes: [{ host: '192.0.2.5', port: 22, user: 'alice', via: 'rl2' }] },
  ]);
  forget();
  const g2 = startGatewayProcess(g2env);
  try {
    const r = await g2.call('run', { machine: 'far2', command: 'echo never' });
    assert.equal(r.isError, true);
    const t = text(r);
    assert.match(t, /^Cannot reach far2 \(/);
    assert.match(t, /bunshin relay: rl2 → 192\.0\.2\.5:22: .*relay is not granted to limited/, t);
    assert.doesNotMatch(t, /\{"bunshin"|\{"ok"/, 'the reason is text, not the gate\'s raw line');
    assert.match(t, /Attempt 1\./);
    assert.deepEqual(sshd.commands, [], 'nothing reached the machine behind the relay');
    const m = await g2.call('machines', { refresh: true });
    assert.match(text(m), /## far2 .*offline: .*relay is not granted to limited/);
  } finally {
    await g2.stop();
    await sshd.close();
    env.setMachines([{ id: 'lp', name: 'loop', os: 'linux', routes }]);
  }
});

test('the loop sshd drops a connection that does not know its token', { skip }, async () => {
  const sshd = await startLoopSshd();
  try {
    const got = await new Promise((resolve) => {
      const c = net.connect(sshd.port, '127.0.0.1', () => c.write(JSON.stringify({ token: 'guess', command: 'bunshin hello' }) + '\n'));
      const chunks = [];
      c.on('data', (d) => chunks.push(d));
      c.on('close', () => resolve(Buffer.concat(chunks)));
      c.on('error', () => {});
    });
    assert.equal(got.length, 0);
    assert.deepEqual(sshd.commands, []);
  } finally {
    await sshd.close();
  }
});
