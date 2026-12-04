// End to end over a REAL OpenSSH server, opt-in (both must be set):
//   BUNSHIN_TEST_SSHD=/usr/sbin/sshd BUNSHIN_TEST_ENGINE_DIR=<engine npm prefix> node --test test/e2e-sshd.test.js
// gateway (`bin/bunshin.mjs gateway`) -> ssh (`-F /dev/null`, fixtures/ssh-noconfig.sh) -> a
// throwaway unprivileged sshd on 127.0.0.1 (temp host key, AuthorizedKeysFile = the temp file
// bunshin manages) -> forced command from bunshin's own authorized_keys block (the repo's dev
// launcher) -> the real gate -> the real engine. sshd's SetEnv points HOME and every BUNSHIN_*
// path of the gate at the temp tree; the first call checks that before anything else runs.
// Nothing under the real ~/.ssh is read or written.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { startGatewayProcess, text } from './fixtures/gw-env.mjs';
import { initClient, readClientKeys, saveMachines, pinHostKey, getMachine } from '../src/core/clientstore.js';
import { initGate, upsertPeer } from '../src/core/gatestore.js';
import { syncAuthorizedKeys } from '../src/core/authkeys.js';
import { openManage, unlockAdmin } from '../src/core/manage-client.js';
import { currentUser } from '../src/core/platform.js';

const SSHD = process.env.BUNSHIN_TEST_SSHD;
const ENGINE_DIR = process.env.BUNSHIN_TEST_ENGINE_DIR;
const skip = !SSHD || !ENGINE_DIR ? 'set BUNSHIN_TEST_SSHD and BUNSHIN_TEST_ENGINE_DIR to run the real-sshd end-to-end test' : process.platform === 'win32';
const SSH_NOCONFIG = fileURLToPath(new URL('./fixtures/ssh-noconfig.sh', import.meta.url));
const PASS = 'e2e passphrase';

let env;
let sshd;
let sshdErr = '';
let port;
let gw;
let work;

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function waitListening(p, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise((resolve) => {
      const c = net.connect(p, '127.0.0.1', () => {
        c.destroy();
        resolve(true);
      });
      c.on('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`sshd did not start: ${sshdErr.trim()}`);
}

async function call(name, args, { expectError = false } = {}) {
  const r = await gw.call(name, args);
  if (expectError) assert.equal(r.isError, true, `${name} should fail: ${text(r)}`);
  else assert.ok(!r.isError, `${name} failed: ${text(r)}`);
  return text(r);
}

before(async () => {
  if (skip) return;
  env = setupTempEnv('bt-e2essh-');
  process.env.BUNSHIN_SSH = SSH_NOCONFIG;
  work = path.join(env.root, 'work');
  fs.mkdirSync(work, { recursive: true });
  port = await freePort();
  const t = env.root;
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(t, 'hostkey')]).status, 0);

  initClient({ id: 'master', name: 'master', passphrase: PASS });
  initGate({ id: 'target1', name: 'target1' });
  upsertPeer({ id: 'master', keys: readClientKeys(), caps: 'full+manage' });
  syncAuthorizedKeys(); // forced command: the repo's dev launcher (bin/bunshin) + gate
  pinHostKey('target1', fs.readFileSync(path.join(t, 'hostkey.pub'), 'utf8'));
  saveMachines({ version: 1, machines: [{ id: 'target1', name: 'target1', os: 'linux', routes: [{ host: '127.0.0.1', port, user: currentUser() }], hostKey: fs.readFileSync(path.join(t, 'hostkey.pub'), 'utf8').split(' ').slice(0, 2).join(' ') }] });
  pinHostKey('target1', fs.readFileSync(path.join(t, 'hostkey.pub'), 'utf8'));

  // The gate's environment inside the sshd session: the temp tree only.
  const gateEnv = {
    ...env.env,
    BUNSHIN_ENGINE_DIR: path.resolve(ENGINE_DIR),
    BUNSHIN_NODE: process.execPath,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
  };
  const cfg = path.join(t, 'sshd_config');
  fs.writeFileSync(cfg, [
    `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${t}/hostkey`, `AuthorizedKeysFile ${env.authKeys}`,
    `PidFile ${t}/sshd.pid`, 'StrictModes no', 'UsePAM no', 'PasswordAuthentication no',
    'KbdInteractiveAuthentication no', 'PubkeyAuthentication yes', 'LogLevel ERROR',
    `SetEnv ${Object.entries(gateEnv).map(([k, v]) => `${k}="${v}"`).join(' ')}`,
  ].join('\n') + '\n');
  sshd = spawn(SSHD, ['-D', '-e', '-f', cfg], { stdio: ['ignore', 'ignore', 'pipe'] });
  sshd.stderr.on('data', (d) => {
    sshdErr += d;
  });
  await waitListening(port);
  gw = startGatewayProcess({ PATH: process.env.PATH, ...env.env, BUNSHIN_SSH: SSH_NOCONFIG });
});

after(async () => {
  if (skip) return;
  if (gw) await gw.stop();
  // close the ControlMasters (one socket per machine, key kind and route), then the server
  let sockets = [];
  try {
    sockets = fs.readdirSync(path.join(env.bhome, 'cm')).filter((n) => /^[0-9a-f]{40}$/.test(n));
  } catch { /* no connection was shared */ }
  for (const n of sockets) {
    spawnSync('ssh', ['-F', '/dev/null', '-o', `ControlPath=${path.join(env.bhome, 'cm', n)}`, '-O', 'exit', '-p', String(port), '127.0.0.1'], { stdio: 'ignore' });
  }
  if (sshd) {
    sshd.kill();
    await new Promise((r) => (sshd.exitCode === null ? sshd.once('exit', r) : r()));
  }
  delete process.env.BUNSHIN_SSH;
  env.cleanup();
});

test('the gate runs inside the sshd session with the temp HOME only', { skip }, async () => {
  const t = await call('run', { machine: 'target1', command: 'printf "%s|%s|%s" "$HOME" "$BUNSHIN_GATE_DIR" "$SSH_ORIGINAL_COMMAND"' });
  const [home, gateDir, orig] = t.split('\n')[1].split('|');
  assert.equal(home, env.home, 'sshd SetEnv must override HOME (otherwise stop: the engine would write to the real home)');
  assert.equal(gateDir, env.gate);
  assert.equal(orig, 'bunshin mcp');
});

test('machines, engine file tools, run and transfer over real ssh', { skip }, async () => {
  const m = await call('machines', { refresh: true });
  assert.match(m, /target1/);
  assert.match(m, new RegExp(`online via [^\\n]*127\\.0\\.0\\.1:${port}`));
  const f = path.join(work, 'note.txt');
  await call('write_file', { machine: 'target1', path: f, content: 'over ssh\n' });
  assert.match(await call('read_file', { machine: 'target1', path: f }), /over ssh/);
  assert.match(await call('run', { machine: 'target1', command: 'echo ok-$((2+2))' }), /^exit=0 \(\d+ ms\)\nok-4/);
  const data = crypto.randomBytes(2 * 1024 * 1024 + 7);
  const src = path.join(env.root, 'src.bin');
  fs.writeFileSync(src, data);
  const remote = path.join(work, 'copy.bin');
  assert.match(await call('transfer', { from: `local:${src}`, to: `target1:${remote}` }), /sha256 verified/);
  const back = path.join(env.root, 'back.bin');
  assert.match(await call('transfer', { from: `target1:${remote}`, to: `local:${back}` }), /sha256 verified/);
  assert.ok(fs.readFileSync(back).equals(data));
  const denied = await call('read_file', { machine: 'target1', path: path.join(env.bhome, 'keys', 'ai') }, { expectError: true });
  assert.match(denied, /protected/);
});

test('manage with the admin key served by the in-process agent; suspend reaches the AI', { skip }, async () => {
  const unlocked = await unlockAdmin(PASS);
  const m = await openManage(getMachine('target1'), { agentSock: unlocked.sock });
  try {
    assert.equal((await m.call('info')).machineId, 'target1');
    await m.call('peers.upsert', { peer: { id: 'master', suspended: true }, force: true });
  } finally {
    m.close();
    await unlocked.close();
  }
  const block = fs.readFileSync(env.authKeys, 'utf8');
  assert.ok(!block.includes('--peer master'), 'the suspended peer has no authorized_keys line');
  // The open MCP session ends with the gate's message.
  const first = await call('run', { machine: 'target1', command: 'true' }, { expectError: true });
  assert.match(first, /suspended/);
  // A call racing the session's exit gets the same reason (the gate's final {ok:false} line).
  const second = await call('run', { machine: 'target1', command: 'true' }, { expectError: true });
  assert.match(second, /suspended/);
  // A new connection is refused: by the gate (over the still-open ssh master connection) or, once
  // that is gone, by sshd itself (the key's authorized_keys line was removed).
  const third = await call('run', { machine: 'target1', command: 'true' }, { expectError: true });
  assert.match(third, /suspended|Permission denied/);
});
