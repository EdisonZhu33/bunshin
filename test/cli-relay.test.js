// `bunshin relay-pipe VIA HOST PORT` (the ssh ProxyCommand of a route with `via`): bytes through
// a real gate in tcp mode over the local transport, refusals, the operation id in the tcp
// argument and the "waiting for approval" line (CONTRACTS §E.2, §E.4).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BIN, addMachines, cli, clientAndTarget, installEnv } from './fixtures/ops-helpers.mjs';
import { errorText, relayOp, tcpArg, waitingLine } from '../src/cli/relay-pipe.js';

const skip = process.platform === 'win32';
const FAKE_RELAY = fileURLToPath(new URL('./fixtures/cli-fake-relay-ssh.mjs', import.meta.url));
const HOSTKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const OP_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** Run relay-pipe as installation E; resolves {code, stdout:Buffer, stderr:string}. */
function relayPipe(E, args, { input, extra = {}, until } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'relay-pipe', ...args], { env: { ...E.env, ...extra }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let outLen = 0;
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`relay-pipe did not end; stderr: ${err}`));
    }, 30000);
    child.stdout.on('data', (d) => {
      out.push(d);
      outLen += d.length;
      // Close our side once everything we sent came back, like ssh does when it is done.
      if (until !== undefined && outLen >= until) child.stdin.end();
    });
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: err });
    });
    if (input !== undefined) child.stdin.write(input);
    if (until === undefined) child.stdin.end();
  });
}

const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('the tcp argument: host, port and the operation id of this process tree', () => {
  const op = crypto.randomBytes(16).toString('base64url');
  assert.equal(relayOp({ BUNSHIN_OP: op }), op);
  assert.equal(relayOp({}), undefined);
  assert.equal(relayOp({ BUNSHIN_OP: 'short' }), undefined, 'not an operation id: treated as absent');
  assert.equal(relayOp({ BUNSHIN_OP: 'has space and $ signs!!' }), undefined);
  assert.deepEqual(tcpArg({ host: '192.0.2.10', port: 22 }, { BUNSHIN_OP: op }), { host: '192.0.2.10', port: 22, op });
  assert.deepEqual(tcpArg({ host: '192.0.2.10', port: 22 }, {}), { host: '192.0.2.10', port: 22 });
  assert.equal(waitingLine('relay1'), 'bunshin: waiting for approval on relay1 (about 30 s)');
  // signal lines are for the client, not part of the reason
  assert.equal(errorText('{"bunshin":"confirm","timeoutSec":60}\n{"ok":false,"error":"denied by the user"}\n'), 'denied by the user');
  assert.equal(errorText('{"bunshin":"confirm","timeoutSec":60}\nssh: connect to host 192.0.2.1 port 22: Connection refused\n'), 'ssh: connect to host 192.0.2.1 port 22: Connection refused');
  assert.equal(errorText('{"bunshin":"confirm","timeoutSec":60}\n'), '');
});

test('bytes go through the relay machine\'s real gate and come back', { skip, timeout: 120000 }, async () => {
  const t = clientAndTarget('bt-cli-relay-', { b: 'relay1', caps: 'full' });
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  try {
    const port = String(echo.address().port);
    const small = await relayPipe(t.A, ['relay1', '127.0.0.1', port], { input: 'SSH-2.0-test\r\n', until: 14 });
    assert.equal(small.code, 0, small.stderr);
    assert.equal(small.stdout.toString(), 'SSH-2.0-test\r\n');
    assert.equal(small.stderr, '', 'nothing but the byte stream');

    // binary data larger than the pipe buffers, byte for byte
    const blob = crypto.randomBytes(300 * 1024);
    const big = await relayPipe(t.A, ['relay1', '127.0.0.1', port], { input: blob, until: blob.length });
    assert.equal(big.code, 0, big.stderr);
    assert.ok(big.stdout.equals(blob), 'the stream is unchanged');

    // nothing listens there: the gate's own message, exit 255 (what ssh expects of a ProxyCommand)
    const closed = net.createServer();
    await new Promise((r) => closed.listen(0, '127.0.0.1', r));
    const deadPort = String(closed.address().port);
    await new Promise((r) => closed.close(r));
    const refused = await relayPipe(t.A, ['relay1', '127.0.0.1', deadPort], { input: 'x' });
    assert.equal(refused.code, 255);
    assert.match(refused.stderr, /^bunshin relay: relay1 → 127\.0\.0\.1:\d+: /);
    assert.equal(refused.stdout.length, 0);
  } finally {
    echo.close();
    t.cleanup();
  }
});

test('a peer without the capability gets exit 255 and the gate\'s message', { skip, timeout: 60000 }, async () => {
  const t = clientAndTarget('bt-cli-relayro-', { b: 'relay1', caps: 'readonly' });
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  try {
    const r = await relayPipe(t.A, ['relay1', '127.0.0.1', String(echo.address().port)], { input: 'x' });
    assert.equal(r.code, 255);
    assert.equal(r.stdout.length, 0, 'no byte reached the caller');
    assert.match(r.stderr, /^bunshin relay: relay1 → 127\.0\.0\.1:\d+: .*(forward|not allowed|denied)/i);
    assert.doesNotMatch(r.stderr, /\{"ok":false/, 'the reason is shown as text, not as the JSON line');
  } finally {
    echo.close();
    t.cleanup();
  }
});

test('an unknown relay, a relay that is itself behind a relay and a bad target are refused before any connection', { skip }, async () => {
  const E = installEnv('bt-cli-relaybad-');
  try {
    assert.equal(cli(E, ['init', '--id', 'alice-pc', '--no-admin']).status, 0);
    const log = path.join(E.root, 'relay.log');
    const extra = { BUNSHIN_SSH: FAKE_RELAY, FAKE_RELAY_LOG: log };
    addMachines(
      E,
      { id: 'relay1', name: 'relay1', os: 'linux', routes: [{ host: '192.0.2.1', port: 22, user: 'alice' }], hostKey: HOSTKEY },
      { id: 'inner1', name: 'inner1', os: 'linux', routes: [{ host: '192.0.2.50', port: 22, user: 'alice', via: 'relay1' }], hostKey: HOSTKEY },
    );
    let r = await relayPipe(E, ['nosuch', '192.0.2.10', '22'], { extra });
    assert.equal(r.code, 255);
    assert.match(r.stderr, /relay machine "nosuch" is not in machines\.json/);
    r = await relayPipe(E, ['inner1', '192.0.2.10', '22'], { extra });
    assert.equal(r.code, 255);
    assert.match(r.stderr, /inner1 is itself reached through a relay; chained relays are not supported/);
    r = await relayPipe(E, ['relay1', '-oProxyCommand=x', '22'], { extra });
    assert.equal(r.code, 255);
    assert.match(r.stderr, /Invalid route host/);
    r = await relayPipe(E, ['relay1', '192.0.2.10', '99999'], { extra });
    assert.equal(r.code, 255);
    assert.deepEqual(readLog(log), [], 'ssh was never started');
  } finally {
    E.cleanup();
  }
});

test('the tcp request carries the operation id; the approval wait is announced', { skip, timeout: 60000 }, async () => {
  const E = installEnv('bt-cli-relayop-');
  try {
    assert.equal(cli(E, ['init', '--id', 'alice-pc', '--no-admin']).status, 0);
    addMachines(E, { id: 'relay1', name: 'relay1', os: 'linux', routes: [{ host: '192.0.2.1', port: 22, user: 'alice' }], hostKey: HOSTKEY });
    const log = path.join(E.root, 'relay.log');
    const base = { BUNSHIN_SSH: FAKE_RELAY, FAKE_RELAY_LOG: log };

    // the id set by the process that started ssh (the gateway, or the CLI command) is passed on
    const op = crypto.randomBytes(16).toString('base64url');
    let r = await relayPipe(E, ['relay1', '192.0.2.10', '2222'], { input: 'hello', until: 5, extra: { ...base, BUNSHIN_OP: op } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.toString(), 'hello');
    assert.deepEqual(readLog(log), [{ mode: 'tcp', arg: { host: '192.0.2.10', port: 2222, op } }]);

    // started by hand (no id in the environment): the dispatcher makes one for this process
    fs.writeFileSync(log, '');
    r = await relayPipe(E, ['relay1', '192.0.2.10', '22'], { input: 'x', until: 1, extra: base });
    assert.equal(r.code, 0, r.stderr);
    const made = readLog(log)[0].arg;
    assert.match(made.op, OP_RE);
    assert.equal(made.op.length, 22, '16 random bytes, base64url');

    // a value that is not an operation id is not sent
    fs.writeFileSync(log, '');
    r = await relayPipe(E, ['relay1', '192.0.2.10', '22'], { input: 'x', until: 1, extra: { ...base, BUNSHIN_OP: 'not an id' } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(readLog(log)[0].arg, { host: '192.0.2.10', port: 22 });

    // the relay's gate opened a confirm dialog: one line says where the approval is needed,
    // and the failure names the 30 second limit instead of showing the signal line
    r = await relayPipe(E, ['relay1', '192.0.2.10', '22'], { extra: { ...base, BUNSHIN_OP: op, FAKE_RELAY_CONFIRM: '60', FAKE_RELAY_DENY: 'Nobody confirmed this relay request at relay1 within 60 s, so it was denied.' } });
    assert.equal(r.code, 255);
    const lines = r.stderr.trim().split('\n');
    assert.equal(lines[0], 'bunshin: waiting for approval on relay1 (about 30 s)');
    assert.equal(lines.filter((l) => l.includes('waiting for approval')).length, 1);
    assert.match(lines[lines.length - 1], /^bunshin relay: relay1 → 192\.0\.2\.10:22: Nobody confirmed this relay request at relay1 within 60 s, so it was denied\. \(the approval on relay1 has to be given within about 30 seconds\)$/);
    assert.doesNotMatch(r.stderr, /\{"bunshin"/);
    assert.equal(r.stdout.length, 0);

    // no dialog: no waiting line
    r = await relayPipe(E, ['relay1', '192.0.2.10', '22'], { extra: { ...base, FAKE_RELAY_DENY: 'relay is not allowed for alice-pc' } });
    assert.equal(r.code, 255);
    assert.equal(r.stderr, 'bunshin relay: relay1 → 192.0.2.10:22: relay is not allowed for alice-pc\n');
  } finally {
    E.cleanup();
  }
});
