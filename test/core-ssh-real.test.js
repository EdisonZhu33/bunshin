// Optional: bunshin's ssh arguments and authorized_keys block against a real OpenSSH server.
// Runs only when BUNSHIN_TEST_SSHD is the path of an sshd binary (e.g. /usr/sbin/sshd). The
// server runs unprivileged on 127.0.0.1 with a temp config, host key and AuthorizedKeysFile; the
// client runs with `-F /dev/null` (fixtures/ssh-noconfig.sh), or with a config file written by
// the test where it has to show what a user's own config cannot change. Nothing under ~/.ssh is used.
// The forced command is a tiny fake gate that reports its argv, SSH_ORIGINAL_COMMAND and stdin.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupTempEnv } from './fixtures/tmpenv.mjs';

const SSHD = process.env.BUNSHIN_TEST_SSHD;
const skip = !SSHD || process.platform === 'win32';

const env = setupTempEnv('bt-sshd-');
after(() => env.cleanup());

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitListening(port, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise((resolve) => {
      const c = net.connect(port, '127.0.0.1', () => { c.destroy(); resolve(true); });
      c.on('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('sshd did not start');
}

const GATE_SRC = `
const h = (await import('node:crypto')).createHash('sha256');
let n = 0;
const cmd = process.env.SSH_ORIGINAL_COMMAND || '';
const out = () => process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2), cmd, n, sha: h.digest('hex') }) + '\\n');
if (cmd.startsWith('bunshin echo')) {
  process.stdin.on('data', (d) => { h.update(d); n += d.length; });
  process.stdin.on('end', out);
} else out();
`;

test('real sshd: ai key + ControlMaster, route fallback with stdin replay, agent keys, expiry', { skip, timeout: 120000 }, async () => {
  process.env.BUNSHIN_SSH = fileURLToPath(new URL('./fixtures/ssh-noconfig.sh', import.meta.url));
  const { initClient, pinHostKey, readClientKeys } = await import('../src/core/clientstore.js');
  const { initGate, upsertPeer, savePair } = await import('../src/core/gatestore.js');
  const { syncAuthorizedKeys } = await import('../src/core/authkeys.js');
  const { shellQuotePath, currentUser } = await import('../src/core/platform.js');
  const { oneShot, spawnMode, resetRouteCache, controlPath, sshArgs } = await import('../src/core/ssh.js');
  const { fingerprint, keyFromSeed } = await import('../src/core/keys.js');
  const { keyPaths } = await import('../src/core/clientstore.js');
  const { unlockAdmin } = await import('../src/core/manage-client.js');
  const { startAgent } = await import('../src/core/agent.js');
  const { createPairSecret } = await import('../src/core/pairing.js');

  const t = env.root;
  const port = await freePort();
  const closedPort = await freePort();
  assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(t, 'hostkey')]).status, 0);
  // launcher path with a space and an apostrophe: exercises the forced-command quoting
  const gate = path.join(t, 'gate dir', "o'brien gate.mjs");
  fs.mkdirSync(path.dirname(gate));
  fs.writeFileSync(gate, GATE_SRC);
  const cfg = path.join(t, 'sshd_config');
  fs.writeFileSync(cfg, [
    `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${t}/hostkey`, `AuthorizedKeysFile ${env.authKeys}`,
    `PidFile ${t}/sshd.pid`, 'StrictModes no', 'UsePAM no', 'PasswordAuthentication no',
    'KbdInteractiveAuthentication no', 'PubkeyAuthentication yes', 'LogLevel ERROR',
  ].join('\n') + '\n');
  const sshd = spawn(SSHD, ['-D', '-e', '-f', cfg], { stdio: ['ignore', 'ignore', 'pipe'] });
  let sshdErr = '';
  sshd.stderr.on('data', (d) => { sshdErr += d; });
  const savedSock = process.env.SSH_AUTH_SOCK;
  try {
    await waitListening(port).catch((err) => {
      throw new Error(`${err.message}: ${sshdErr.trim()}`);
    });
    initClient({ id: 'master', passphrase: 'pw' });
    initGate({ id: 'box' });
    upsertPeer({ id: 'master', keys: readClientKeys(), caps: 'full+manage' });
    const pairKey = createPairSecret();
    savePair({ token: pairKey.token, expires: new Date(Date.now() + 600000).toISOString(), caps: 'none', used: false, publicLine: pairKey.publicLine });
    const expired = createPairSecret();
    const base = `${shellQuotePath(process.execPath)} ${shellQuotePath(gate)}`;
    syncAuthorizedKeys({ forcedCommandBase: base });
    // an expired grant written by hand (renderBlock itself never emits past expiries)
    fs.appendFileSync(env.authKeys, `restrict,expiry-time="202001010000",command="${base} --peer old --key ai" ${expired.publicLine}\n`);
    pinHostKey('box', fs.readFileSync(path.join(t, 'hostkey.pub'), 'utf8'));
    const route = { host: '127.0.0.1', port, user: currentUser() };
    const m = { id: 'box', os: 'linux', routes: [route] };
    const keys = readClientKeys();
    // the forced command names the key that authenticated (sshd passes it through unchanged)
    const aiArgv = ['--peer', 'master', '--key', 'ai', '--fp', fingerprint(keys.ai)];
    const sockets = () => fs.readdirSync(path.join(env.bhome, 'cm')).filter((n) => n !== 'j').sort();

    // ai key file, ControlMaster (second call goes through the mux)
    const r1 = await oneShot(m, 'hello', { x: 'é' });
    assert.deepEqual(r1.argv, aiArgv);
    assert.match(r1.cmd, /^bunshin hello [A-Za-z0-9_-]+$/);
    assert.deepEqual((await oneShot(m, 'hello')).argv, aiArgv);
    assert.deepEqual(sockets(), [path.basename(controlPath(path.join(env.bhome, 'cm'), m, route))]);

    // Another machine id with the same address, port and user never rides that master: its own
    // host key pin is checked. Here the pin is wrong on purpose, so the connection must fail
    // (with a socket named by ssh's %C it went through box's master without any key check).
    const twin = { id: 'twin', os: 'linux', routes: [route] };
    pinHostKey('twin', keyFromSeed(Buffer.alloc(32, 7)).publicLine); // certainly not the server's key
    await assert.rejects(oneShot(twin, 'hello'), (err) => err.code === 'ECONNECT' && /host key|verification failed/i.test(err.message + err.stderr));
    pinHostKey('twin', fs.readFileSync(path.join(t, 'hostkey.pub'), 'utf8'));
    assert.deepEqual((await oneShot(twin, 'hello')).argv, aiArgv);
    assert.equal(sockets().length, 2, 'one master per machine');

    // dead first route: ssh exits 255, 3 MB of stdin is replayed byte-exact on route 2
    resetRouteCache();
    const m2 = { id: 'box', routes: [{ ...route, port: closedPort }, route] };
    const data = crypto.randomBytes(3 * 1024 * 1024);
    // (echo answers only at EOF, so stdin past 1 MB waits for the connect window: keep it short)
    const { proc } = await spawnMode(m2, 'echo', null, { connectWindowMs: 2000 });
    const out = [];
    proc.stdout.on('data', (d) => out.push(d));
    proc.stdin.end(data);
    assert.equal(await new Promise((r) => proc.once('close', r)), 0);
    const echo = JSON.parse(Buffer.concat(out).toString());
    assert.equal(proc.routeIndex, 1);
    assert.equal(echo.n, data.length);
    assert.equal(echo.sha, crypto.createHash('sha256').update(data).digest('hex'));

    // admin key through the in-process agent; the user's own SSH_AUTH_SOCK is irrelevant
    process.env.SSH_AUTH_SOCK = path.join(t, 'no-such-agent.sock');
    const unlocked = await unlockAdmin('pw');
    const adminArgv = ['--peer', 'master', '--key', 'admin', '--fp', fingerprint(keys.admin)];
    try {
      assert.deepEqual((await oneShot(m, 'manage', null, { key: 'admin', agentSock: unlocked.sock })).argv, adminArgv);
      assert.equal(sockets().length, 2, 'no master for the admin key');

      // A user config that shares every connection (`Host *` + ControlMaster auto) must not
      // turn bunshin sessions into masters: an admin-key master would keep answering `manage`
      // after the passphrase-protected key is locked again.
      const ucm = path.join(t, 'ucm');
      fs.mkdirSync(ucm, { mode: 0o700 });
      const ucfg = path.join(t, 'user_ssh_config');
      fs.writeFileSync(ucfg, `Host *\n  ControlMaster auto\n  ControlPath ${ucm}/%C\n  ControlPersist 10m\n`);
      process.env.BUNSHIN_TEST_SSH_CONFIG = ucfg;
      try {
        // control: with this config a plain ssh call does leave a master behind
        const plain = sshArgs(m, route, { identity: keyPaths().ai, remote: 'bunshin hello' }).filter((a, i, all) => !/^Control(Master|Path|Persist)=/.test(a) && !/^Control(Master|Path|Persist)=/.test(all[i + 1] || ''));
        assert.ok(!plain.some((a) => a.startsWith('Control')));
        assert.equal(spawnSync(process.env.BUNSHIN_SSH, plain, { stdio: 'ignore', timeout: 30000 }).status, 0);
        assert.equal(fs.readdirSync(ucm).length, 1, 'the test config is in effect');
        spawnSync('ssh', ['-F', ucfg, '-O', 'exit', '-p', String(port), `${route.user}@127.0.0.1`], { stdio: 'ignore' });
        for (let i = 0; i < 50 && fs.readdirSync(ucm).length; i++) await new Promise((r) => setTimeout(r, 100));
        assert.deepEqual(fs.readdirSync(ucm), []);
        // bunshin's own sessions: admin key, ai key without sharing (Windows target), and a
        // shared ai session, which uses bunshin's socket and not the user's
        assert.deepEqual((await oneShot(m, 'manage', null, { key: 'admin', agentSock: unlocked.sock })).argv, adminArgv);
        assert.deepEqual((await oneShot({ ...m, id: 'box', os: 'windows' }, 'hello')).argv, aiArgv);
        assert.deepEqual((await oneShot(m, 'hello')).argv, aiArgv);
        assert.deepEqual(fs.readdirSync(ucm), [], 'no master socket from the user config');
        assert.equal(sockets().length, 2);
      } finally {
        delete process.env.BUNSHIN_TEST_SSH_CONFIG;
        // if a master was created after all, do not leave it running for its 10 minutes
        for (const n of fs.readdirSync(ucm)) spawnSync('ssh', ['-F', '/dev/null', '-o', `ControlPath=${path.join(ucm, n)}`, '-O', 'exit', '-p', String(port), '127.0.0.1'], { stdio: 'ignore' });
      }
    } finally {
      await unlocked.close();
    }
    // pairing key through an agent
    const pa = await startAgent([{ privateKey: pairKey.privateKey, publicLine: pairKey.publicLine }]);
    try {
      assert.deepEqual((await oneShot(m, 'pair', { id: 'x' }, { agentSock: pa.sock })).argv, ['--pair', pairKey.token]);
    } finally {
      await pa.close();
    }
    // expiry-time is enforced by sshd
    const ea = await startAgent([{ privateKey: expired.privateKey, publicLine: expired.publicLine }]);
    try {
      await assert.rejects(oneShot(m, 'hello', null, { agentSock: ea.sock }), (err) => err.code === 'ECONNECT' && /Permission denied/.test(err.message));
    } finally {
      await ea.close();
    }
  } finally {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = savedSock;
    // close the ai key's ControlMasters (sockets are named by bunshin, not by ssh's %C)
    for (const n of fs.existsSync(path.join(env.bhome, 'cm')) ? fs.readdirSync(path.join(env.bhome, 'cm')) : []) {
      if (/^[0-9a-f]{40}$/.test(n)) spawnSync('ssh', ['-F', '/dev/null', '-o', `ControlPath=${path.join(env.bhome, 'cm', n)}`, '-O', 'exit', '-p', String(port), '127.0.0.1'], { stdio: 'ignore' });
    }
    delete process.env.BUNSHIN_TEST_SSH_CONFIG;
    sshd.kill();
    await new Promise((r) => (sshd.exitCode === null ? sshd.once('exit', r) : r()));
    delete process.env.BUNSHIN_SSH;
  }
});
