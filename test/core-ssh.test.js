import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import {
  sshArgs, jumpProxyCommand, remoteCommand, spawnMode, oneShot, connectWithFallback, resetRouteCache,
  controlPath, hasHop, replyTimeoutMs, noteRouteFailure,
} from '../src/core/ssh.js';
import { openManage, unlockAdmin } from '../src/core/manage-client.js';
import { initClient, clientPaths, keyPaths, loadState, saveState } from '../src/core/clientstore.js';
import { encodeArg } from '../src/core/b64arg.js';

const env = setupTempEnv('bt-ssh-');
after(() => env.cleanup());

// Fake ssh binary: fixtures/fake-ssh.mjs is executable (#!/usr/bin/env node). It lives in the repo
// rather than a temp dir because /tmp may be mounted noexec.
process.env.BUNSHIN_SSH = fileURLToPath(new URL('./fixtures/fake-ssh.mjs', import.meta.url));
const sshLog = path.join(env.root, 'ssh.log');
process.env.FAKE_SSH_LOG = sshLog;
const skip = process.platform === 'win32';

const machine = (routes, id = 'box') => ({ id, name: id, os: 'linux', routes });
const DEAD = { host: '192.0.2.1', port: 22, user: 'alice' };
const LIVE = { host: '192.0.2.10', port: 2222, user: 'alice' };
const HANG = { host: '192.0.2.99', port: 22, user: 'alice' };
const BLACKHOLE = { host: '192.0.2.98', port: 22, user: 'alice' };
const NO_MUX = ['-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no'];
const sshCalls = () => fs.readFileSync(sshLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
/** True when `args` contains the three options that switch connection sharing off, in a row. */
const muxOff = (args) => args.some((_, i) => NO_MUX.every((v, j) => args[i + j] === v));

beforeEach(() => {
  resetRouteCache();
  saveState({ routes: {}, lastSeen: {} });
  fs.rmSync(sshLog, { force: true });
});

test('remoteCommand', () => {
  assert.equal(remoteCommand('hello'), 'bunshin hello');
  assert.equal(remoteCommand('get', { path: '/x' }), `bunshin get ${encodeArg({ path: '/x' })}`);
  assert.throws(() => remoteCommand('bad mode'), /Invalid mode/);
});

test('sshArgs: identity file, options order, jump, remote', () => {
  const m = machine([LIVE]);
  // (a jump that is not a plain alias keeps -J on every OS)
  const a = sshArgs(m, { ...LIVE, jump: 'me@gw.example' }, { remote: 'bunshin hello', identity: '/k/ai', knownHosts: '/kh' });
  assert.deepEqual(a, [
    '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=30', '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3', '-o', 'LogLevel=ERROR', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=/kh',
    '-o', 'HostKeyAlias=bunshin-box', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'PreferredAuthentications=publickey',
    '-o', 'IdentityAgent=none', '-i', '/k/ai', ...NO_MUX, '-p', '2222', '-J', 'me@gw.example', 'alice@192.0.2.10', 'bunshin hello',
  ]);
  // defaults: ai key of HOME_B, known_hosts of HOME_B
  const d = sshArgs(m, LIVE);
  assert.ok(d.includes(`UserKnownHostsFile=${clientPaths().knownHosts}`));
  assert.equal(d[d.indexOf('-i') + 1], keyPaths().ai);
  // spaces in paths are quoted for ssh's config parser
  assert.ok(sshArgs(m, LIVE, { knownHosts: '/a b/kh' }).includes('UserKnownHostsFile="/a b/kh"'));
  // agent mode: POSIX names the socket (a -J jump keeps the user's own SSH_AUTH_SOCK);
  // Windows reads it from the environment (pipe paths do not survive ssh's config parser)
  const g = sshArgs(m, LIVE, { agentSock: '/tmp/s', identityFiles: ['/tmp/id-0.pub'] });
  assert.ok(g.includes(skip ? 'IdentityAgent=SSH_AUTH_SOCK' : 'IdentityAgent=/tmp/s'));
  assert.equal(g[g.indexOf('-i') + 1], '/tmp/id-0.pub');
  assert.ok(!g.includes('IdentityAgent=none'));
  // control master (POSIX): the socket is named by bunshin, never by ssh's %C
  const name = path.basename(controlPath('/x', m, LIVE));
  assert.match(name, /^[0-9a-f]{40}$/);
  const c = sshArgs(m, LIVE, { controlDir: '/h/.bunshin/cm' });
  if (!skip) {
    assert.ok(c.includes(`ControlPath=/h/.bunshin/cm/${name}`) && c.includes('ControlMaster=auto') && c.includes('ControlPersist=60'));
    assert.ok(!muxOff(c));
  }
  assert.ok(sshArgs(m, LIVE, { controlDir: '/h/100%/cm' }).includes(`ControlPath=/h/100%%/cm/${name}`) || skip);
  assert.ok(!sshArgs(m, LIVE, { controlDir: '/h/cm' }).some((x) => x.includes('%C')));
  // ssh's config parser: quotes, %-tokens (verified against OpenSSH 9.6 `ssh -G`)
  assert.ok(sshArgs(m, LIVE, { knownHosts: "/home/o'brien/kh" }).includes(`UserKnownHostsFile="/home/o'brien/kh"`));
  assert.ok(sshArgs(m, LIVE, { knownHosts: '/x/50%/kh' }).includes('UserKnownHostsFile=/x/50%%/kh'));
  const pct = sshArgs(m, LIVE, { identity: '/x/50%/ai', controlDir: '/h/a b/cm/' });
  assert.equal(pct[pct.indexOf('-i') + 1], '/x/50%%/ai');
  if (!skip) assert.ok(pct.includes(`ControlPath="/h/a b/cm/${name}"`));
  if (!skip) assert.ok(sshArgs(m, LIVE, { agentSock: "/t/o'b/s", identityFiles: ['/p'] }).includes(`IdentityAgent="/t/o'b/s"`));
  // validation
  assert.throws(() => sshArgs(m, { host: '-oProxyCommand=sh' }), /Invalid route host/);
  assert.throws(() => sshArgs(m, { host: 'h', jump: '-oX' }), /Invalid jump/);
  assert.throws(() => sshArgs({ id: 'Bad Id' }, LIVE), /Invalid machine id/);
  assert.equal(sshArgs(m, { host: 'h' }).slice(-1)[0], 'h');
  assert.ok(sshArgs(m, LIVE).includes('ConnectTimeout=8'));
});

test('stdin buffered for a slow ssh is delivered in full after the writer finishes', { skip }, async () => {
  const m = machine([LIVE]);
  const { proc } = await spawnMode(m, 'echo', { delayMs: 400 }, { connectWindowMs: 50 });
  const data = crypto.randomBytes(900 * 1024);
  const out = [];
  proc.stdout.on('data', (d) => out.push(d));
  const closed = new Promise((res) => proc.once('close', res));
  const { Readable } = await import('node:stream');
  const { pipeline } = await import('node:stream/promises');
  await pipeline(Readable.from((function* () {
    for (let i = 0; i < data.length; i += 65536) yield data.subarray(i, i + 65536);
  })()), proc.stdin);
  await closed;
  const reply = JSON.parse(Buffer.concat(out).toString('utf8'));
  assert.equal(reply.size, data.length);
  assert.equal(reply.sha256, crypto.createHash('sha256').update(data).digest('hex'));
});

test('sshArgs: an alias jump with jumpControlDir shares the jump connection', { skip }, () => {
  const m = machine([LIVE]);
  const a = sshArgs(m, { ...LIVE, jump: 'gw' }, { identity: '/k/ai', knownHosts: '/kh', jumpControlDir: '/h/cm/j' });
  assert.ok(!a.includes('-J'));
  const pc = a.find((x) => x.startsWith('ProxyCommand='));
  assert.equal(pc, `ProxyCommand=${jumpProxyCommand('gw', '/h/cm/j')}`);
  assert.match(pc, /-o ControlMaster=auto -o 'ControlPath=\/h\/cm\/j\/%%C' -o ControlPersist=60 .*-W '\[%h\]:%p' 'gw'$/);
  // user@host:port or chained jumps keep -J
  assert.ok(sshArgs(m, { ...LIVE, jump: 'me@gw:2200' }, { jumpControlDir: '/h/cm/j' }).includes('-J'));
  assert.ok(sshArgs(m, { ...LIVE, jump: 'a,b' }, { jumpControlDir: '/h/cm/j' }).includes('-J'));
  // jump sharing off (pair join or BUNSHIN_NO_JUMP_MUX):
  // plain -J, so the inner ssh is the user's own login to the jump host under the user's
  // config (their own master there, a 2FA or password prompt on a tty). The bunshin session
  // itself, the outer ssh, still never uses a master.
  const off = sshArgs(m, { ...LIVE, jump: 'gw' }, { identity: '/k/ai', knownHosts: '/kh' });
  assert.equal(off[off.indexOf('-J') + 1], 'gw');
  assert.ok(!off.some((x) => x.startsWith('ProxyCommand=')));
  assert.ok(muxOff(off.slice(0, off.indexOf('-J'))));
  // jumpProxyCommand without a dir is OpenSSH's own ProxyJump command: no BatchMode, no mux
  // options, so it neither forbids a prompt nor overrides the user's ControlMaster settings
  const pcOff = jumpProxyCommand('gw');
  assert.match(pcOff, /^'[^']+' -W '\[%h\]:%p' 'gw'$/);
  assert.ok(!pcOff.includes('BatchMode') && !pcOff.includes('Control'));
});

// What the real OpenSSH client makes of the arguments, with a user config that shares the
// connection to the jump host (`ssh -G` only prints the resolved configuration; it connects to
// nothing). Without jump sharing the jump stays a plain ProxyJump the user's config governs;
// the bunshin session itself never shares.
const realSsh = ['/usr/bin/ssh', '/bin/ssh', '/usr/local/bin/ssh'].find((f) => fs.existsSync(f));
test('ssh -G: without jump sharing the alias jump is a ProxyJump, the session has no master', { skip: skip || !realSsh }, () => {
  const cfg = path.join(env.root, 'user-ssh-config');
  fs.writeFileSync(cfg, 'Host gw\n  ControlMaster auto\n  ControlPath /nonexistent/cm-%C\nHost *\n  ControlMaster auto\n  ControlPath /nonexistent/cm-%C\n');
  const a = sshArgs(machine([LIVE]), { ...LIVE, jump: 'gw' }, { identity: '/k/ai', knownHosts: '/kh' });
  const r = spawnSync(realSsh, ['-F', cfg, '-G', ...a], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.ok(lines.includes('proxyjump gw'), r.stdout);
  assert.ok(!lines.some((l) => l.startsWith('proxycommand ')), r.stdout);
  assert.ok(lines.includes('controlmaster false'), r.stdout);
  assert.ok(lines.includes('controlpath none') || !lines.some((l) => l.startsWith('controlpath ')), r.stdout);
});

test('control sockets: one per machine, key kind and route; never from the user config', { skip }, async () => {
  const direct = { host: '192.0.2.20', port: 22, user: 'alice' };
  const nas = machine([direct], 'nas');
  const lab = machine([{ ...direct, via: 'win' }], 'lab');
  const gpu = machine([{ ...direct, jump: 'office' }], 'gpu');
  const paths = [
    controlPath('/cm', nas, nas.routes[0]),
    controlPath('/cm', lab, lab.routes[0]),
    controlPath('/cm', gpu, gpu.routes[0]),
    // same address under another machine id, another key kind, another hop
    controlPath('/cm', machine([direct], 'nas2'), direct),
    controlPath('/cm', nas, direct, 'admin'),
    controlPath('/cm', lab, { ...direct, via: 'other' }),
    controlPath('/cm', nas, { ...direct, port: 2222 }),
    controlPath('/cm', nas, { ...direct, user: 'bob' }),
  ];
  assert.equal(new Set(paths).size, paths.length, 'every session kind has its own socket');
  // stable: the same machine and route always gives the same path (a port left out is 22)
  assert.equal(controlPath('/cm', nas, direct), paths[0]);
  assert.equal(controlPath('/cm/', nas, { host: '192.0.2.20', user: 'alice' }), paths[0]);
  // the documented derivation
  const want = crypto.createHash('sha256').update(`lab\0ai\0${JSON.stringify(['192.0.2.20', 22, 'alice', '', 'win'])}`).digest('hex').slice(0, 40);
  assert.equal(paths[1], `/cm/${want}`);
  // the ssh arguments of the three machines name three different sockets
  const cps = [nas, lab, gpu].map((m) => sshArgs(m, m.routes[0], { controlDir: '/cm' }).find((x) => x.startsWith('ControlPath=')));
  assert.equal(new Set(cps).size, 3);
  assert.notEqual(
    sshArgs(nas, direct, { controlDir: '/cm', key: 'admin' }).find((x) => x.startsWith('ControlPath=')),
    sshArgs(nas, direct, { controlDir: '/cm' }).find((x) => x.startsWith('ControlPath=')),
  );

  // what is really spawned: an ai session to a POSIX target shares, a Windows target does not
  const cm = clientPaths().cm;
  const fits = Buffer.byteLength(cm) <= 44;
  await oneShot(machine([LIVE], 'lin'), 'hello');
  await oneShot({ id: 'winbox', name: 'winbox', os: 'windows', routes: [LIVE] }, 'hello');
  await oneShot(machine([LIVE], 'lin'), 'hello', null, { controlMaster: false });
  const [lin, win, noShare] = sshCalls();
  if (fits) {
    const cp = controlPath(cm, { id: 'lin' }, LIVE);
    assert.ok(lin.includes(`ControlPath=${cp}`) && lin.includes('ControlMaster=auto'));
    // ssh binds `<path>.<16 random characters>` first: that has to fit a unix socket path
    assert.ok(Buffer.byteLength(cp) + 17 < 104, `${cp.length} bytes`);
  }
  assert.ok(muxOff(win), 'Windows target: sharing off');
  assert.ok(!win.some((x) => x === 'ControlMaster=auto'));
  assert.ok(muxOff(noShare));
});

test('long client homes share through private, separate target and jump sockets', { skip }, async () => {
  const savedHome = process.env.BUNSHIN_HOME;
  process.env.BUNSHIN_HOME = path.join(env.root, 'a-rather-long-directory-name-for-a-home', '.bunshin');
  let short;
  try {
    assert.ok(Buffer.byteLength(clientPaths().cm) > 44);
    const linux = machine([{ ...LIVE, via: 'relay' }], 'lin');
    const windows = { ...machine([{ ...LIVE, jump: 'relay' }], 'winbox'), os: 'windows' };
    await oneShot(linux, 'hello');
    await oneShot(windows, 'hello');
    await oneShot(linux, 'status');
    await oneShot(linux, 'hello', null, { key: 'admin', identity: '/k/admin' });
    const [lin, win, again, admin] = sshCalls();
    const cp = lin.find((x) => x.startsWith('ControlPath='))?.slice('ControlPath='.length);
    assert.match(cp, /^\/tmp\/bunshin-[0-9a-f]{24}\/[0-9a-f]{40}$/);
    short = path.dirname(cp);
    const st = fs.lstatSync(short);
    assert.ok(st.isDirectory());
    assert.equal(st.uid, process.geteuid());
    assert.equal(st.mode & 0o777, 0o700);
    assert.ok(Buffer.byteLength(cp) + 17 < 104);
    assert.ok(again.includes(`ControlPath=${cp}`));
    assert.ok(muxOff(admin));
    assert.ok(muxOff(win));
    assert.ok(win.some((x) => x.startsWith('ProxyCommand=') && x.includes(`ControlPath=${short}/j/%%C`)));
    assert.ok(!fs.existsSync(clientPaths().cm));

    fs.rmSync(short, { recursive: true });
    fs.symlinkSync(env.root, short);
    fs.rmSync(sshLog);
    await oneShot(linux, 'hello');
    await oneShot(windows, 'hello');
    const [rejectedLinux, rejectedJump] = sshCalls();
    assert.ok(muxOff(rejectedLinux));
    assert.ok(rejectedJump.includes('-J'));
  } finally {
    if (short) fs.rmSync(short, { force: true, recursive: true });
    process.env.BUNSHIN_HOME = savedHome;
  }
});

test('hasHop / replyTimeoutMs follow the routes', () => {
  const direct = machine([LIVE, DEAD]);
  const jump = machine([LIVE, { ...LIVE, jump: 'gw' }]);
  const via = machine([{ ...LIVE, via: 'win' }]);
  assert.equal(hasHop(direct), false);
  assert.equal(hasHop(jump), true);
  assert.equal(hasHop(via), true);
  assert.equal(hasHop({ id: 'loc', transport: 'local' }), false);
  assert.equal(hasHop(null), false);
  assert.equal(replyTimeoutMs(direct, 15000), 15000);
  assert.equal(replyTimeoutMs(jump, 15000), 45000);
  assert.equal(replyTimeoutMs(via, 20000), 50000);
  assert.equal(replyTimeoutMs(via, 8000), 38000);
});

test('sshArgs: via route uses the relay-pipe ProxyCommand', () => {
  const m = machine([LIVE]);
  const a = sshArgs(m, { ...LIVE, via: 'win' }, { identity: '/k/ai', knownHosts: '/kh' });
  assert.ok(a.includes('ConnectTimeout=30'));
  assert.ok(!a.includes('-J'));
  const pc = a.find((x) => x.startsWith('ProxyCommand='));
  assert.ok(pc, 'ProxyCommand option present');
  if (!skip) {
    assert.ok(pc.endsWith(`'relay-pipe' 'win' '192.0.2.10' '2222'`), pc);
    assert.ok(pc.includes(`'${process.execPath.replace(/%/g, '%%')}'`));
  }
  assert.equal(a.slice(-1)[0], 'alice@192.0.2.10');
  assert.throws(() => sshArgs(m, { host: 'h', via: 'Bad Id' }), /Invalid relay machine id/);
  assert.throws(() => sshArgs(m, { host: 'h', via: 'win', jump: 'gw' }), /either jump .* or via/);
  assert.throws(() => sshArgs(m, { host: 'fe80::1%eth0', via: 'win' }), /cannot be used with via/);
});

test('oneShot falls back to the next route and remembers it', { skip }, async () => {
  const m = machine([DEAD, LIVE]);
  const r = await oneShot(m, 'hello', { x: '你好' });
  assert.equal(r.ok, true);
  assert.equal(r.host, '192.0.2.10');
  assert.deepEqual(r.arg, { x: '你好' });
  assert.equal(loadState().routes.box, 1);
  assert.ok(loadState().lastSeen.box);
  const calls = sshCalls();
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('alice@192.0.2.1'));
  // ai key uses the ControlMaster dir under HOME_B, one socket per route
  if (Buffer.byteLength(clientPaths().cm) <= 44) {
    assert.ok(calls[0].includes(`ControlPath=${controlPath(clientPaths().cm, m, DEAD)}`));
    assert.ok(calls[1].includes(`ControlPath=${controlPath(clientPaths().cm, m, LIVE)}`));
  }
  // next call starts with the remembered route directly
  fs.rmSync(sshLog);
  resetRouteCache();
  await oneShot(m, 'hello');
  assert.equal(fs.readFileSync(sshLog, 'utf8').trim().split('\n').length, 1);
});

test('stdin written before the connection is confirmed is replayed on fallback', { skip }, async () => {
  const m = machine([DEAD, DEAD, LIVE]);
  const { proc } = await spawnMode(m, 'echo', null);
  const routes = [];
  proc.on('connected', (i) => routes.push(i));
  const out = [];
  proc.stdout.on('data', (d) => out.push(d));
  proc.stdin.write('hello ');
  proc.stdin.end('world');
  const code = await new Promise((r) => proc.once('close', r));
  assert.equal(code, 0);
  const reply = JSON.parse(Buffer.concat(out).toString());
  assert.equal(reply.host, '192.0.2.10');
  assert.equal(reply.input, 'hello world');
  assert.deepEqual(routes, [2]);
  assert.equal(proc.routeIndex, 2);
});

test('all routes failing -> ECONNECT with a per-route summary', { skip }, async () => {
  const m = machine([DEAD, { ...DEAD, port: 2200 }]);
  await assert.rejects(oneShot(m, 'hello'), (err) => {
    assert.equal(err.code, 'ECONNECT');
    assert.match(err.message, /^Cannot reach box: route 2 \(alice@192\.0\.2\.1:2200\): ssh: connect to host/);
    assert.match(err.stderr, /route 1 \(alice@192\.0\.2\.1:22\)/);
    return true;
  });
  const { proc } = await connectWithFallback(m, { remote: 'bunshin hello', noFallback: true });
  const code = await new Promise((r) => proc.once('close', r));
  assert.equal(code, 255);
});

test('oneShot: gate error line, no reply, timeout', { skip }, async () => {
  const m = machine([LIVE]);
  assert.deepEqual(await oneShot(m, 'gateerr'), { ok: false, error: 'Peer x is suspended' });
  await assert.rejects(oneShot(m, 'silent'), (err) => err.code === 'EPROTO' && /exit 7/.test(err.message) && /boom/.test(err.message));
  const h = machine([HANG], 'slow');
  const t0 = Date.now();
  await assert.rejects(oneShot(h, 'hello', null, { timeoutMs: 300 }), (err) => err.code === 'ETIMEDOUT');
  assert.ok(Date.now() - t0 < 3000);
});

test('admin key requires the agent; openManage + unlockAdmin over the agent', { skip }, async () => {
  const m = machine([DEAD, LIVE]);
  await assert.rejects(spawnMode(m, 'manage', null, { key: 'admin' }), /admin key is locked/);
  initClient({ id: 'master', passphrase: 'pw' });
  await assert.rejects(unlockAdmin('nope'), /wrong passphrase/);
  const unlocked = await unlockAdmin('pw');
  try {
    assert.equal(unlocked.publicLine, fs.readFileSync(keyPaths().adminPub, 'utf8').trim());
    const mg = await openManage(m, { agentSock: unlocked.sock });
    try {
      const r = await mg.call('peers.list');
      assert.deepEqual(r, { method: 'peers.list', params: {}, host: '192.0.2.10' });
      assert.deepEqual((await mg.call('notes.set', { content: '说明' })).params, { content: '说明' });
      await assert.rejects(mg.call('fail'), (err) => err.code === -32010);
    } finally {
      mg.close();
    }
    const calls = fs.readFileSync(sshLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const last = calls[calls.length - 1];
    assert.ok(last.includes(`IdentityAgent=${unlocked.sock}`));
    assert.equal(last[last.indexOf('-i') + 1], unlocked.agent.pubFiles[0]);
    assert.ok(muxOff(last) && !last.includes('ControlMaster=auto'), 'admin connections never use ControlMaster, the user config included');
    // the user's own SSH_AUTH_SOCK is left alone (a -J jump host authenticates with it)
    const saved = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = '/run/user-agent.sock';
    try {
      const hello = await oneShot(machine([LIVE]), 'hello', null, { agentSock: unlocked.sock });
      assert.equal(hello.authSock, '/run/user-agent.sock');
    } finally {
      if (saved === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = saved;
    }
  } finally {
    await unlocked.close();
  }
});

test('openManage surfaces a gate error line', { skip }, async () => {
  const m = machine([{ host: '192.0.2.50', port: 22, user: 'alice' }], 'refuser');
  const unlocked = await unlockAdmin('pw');
  try {
    const mg = await openManage(m, { agentSock: unlocked.sock });
    await assert.rejects(mg.call('info'), /Peer x is suspended/);
    mg.close();
  } finally {
    await unlocked.close();
  }
});

test('openManage: a call waiting through a route fallback keeps its whole time on the next route', { skip }, async () => {
  // route 1 swallows 1.5 s, the answer on route 2 takes 1.5 s; each call may take 2 s
  process.env.FAKE_SSH_BLACKHOLE_MS = '1500';
  process.env.FAKE_SSH_MANAGE_DELAY_MS = '1500';
  const unlocked = await unlockAdmin('pw');
  try {
    const mg = await openManage(machine([BLACKHOLE, LIVE], 'mfar'), { agentSock: unlocked.sock, timeoutMs: 2000 });
    try {
      const t0 = Date.now();
      assert.equal((await mg.call('info')).host, '192.0.2.10');
      assert.ok(Date.now() - t0 >= 2800);
      // without a fallback the limit is the plain one
      const mg2 = await openManage(machine([LIVE], 'mnear'), { agentSock: unlocked.sock, timeoutMs: 300 });
      await assert.rejects(mg2.call('info'), (err) => err.code === 'ETIMEDOUT');
      mg2.close();
    } finally {
      mg.close();
    }
  } finally {
    delete process.env.FAKE_SSH_BLACKHOLE_MS;
    delete process.env.FAKE_SSH_MANAGE_DELAY_MS;
    await unlocked.close();
  }
});

test('a recently good route that dies falls back instead of failing until the cache expires', { skip }, async () => {
  assert.equal((await oneShot(machine([LIVE, DEAD]), 'hello')).host, '192.0.2.10');
  // same machine id, but its first route is now unreachable (laptop changed networks)
  const moved = machine([DEAD, LIVE]);
  for (let i = 0; i < 3; i++) {
    const r = await oneShot(moved, 'hello');
    assert.equal(r.host, '192.0.2.10', `call ${i}`);
  }
  assert.equal(loadState().routes.box, 1);
  // stdin written to the fast path is replayed on fallback too
  const { proc } = await spawnMode(machine([LIVE, DEAD]), 'echo', null);
  const out = [];
  proc.stdout.on('data', (d) => out.push(d));
  proc.stdin.end('payload');
  assert.equal(await new Promise((r) => proc.once('close', r)), 0);
  const reply = JSON.parse(Buffer.concat(out).toString());
  assert.equal(reply.host, '192.0.2.10');
  assert.equal(reply.input, 'payload');
});

test('fast path streams more than the 1 MB record limit without waiting for the connect window', { skip }, async () => {
  const m = machine([LIVE]);
  await oneShot(m, 'hello'); // route 0 is now "recently good"
  const big = Buffer.alloc(3 * 1024 * 1024, 0x61);
  const t0 = Date.now();
  const { proc } = await spawnMode(m, 'echo', null);
  const out = [];
  proc.stdout.on('data', (d) => out.push(d));
  proc.stdin.end(big);
  assert.equal(await new Promise((r) => proc.once('close', r)), 0);
  const reply = JSON.parse(Buffer.concat(out).toString());
  assert.equal(reply.size, big.length);
  assert.equal(reply.sha256, crypto.createHash('sha256').update(big).digest('hex'));
  assert.ok(Date.now() - t0 < 8000, 'stdin was not held back for the 12 s connect window');
});


test('a reply timeout is measured from the latest attempt, not from the first spawn', { skip }, async () => {
  // route 1 swallows the connection for 1.5 s before ssh gives up, route 2 answers after
  // 1.5 s: 3 s in all, yet each route stays inside the 2 s it is allowed
  process.env.FAKE_SSH_BLACKHOLE_MS = '1500';
  try {
    const m = machine([BLACKHOLE, LIVE], 'far');
    const t0 = Date.now();
    const r = await oneShot(m, 'hello', { delayMs: 1500 }, { timeoutMs: 2000 });
    assert.equal(r.host, '192.0.2.10');
    assert.ok(Date.now() - t0 >= 2900, 'both routes were waited for');
    assert.equal(loadState().routes.far, 1);
    // one route alone still gets no more than its time
    await assert.rejects(oneShot(machine([LIVE], 'slowbox'), 'hello', { delayMs: 1500 }, { timeoutMs: 400 }), (err) => err.code === 'ETIMEDOUT' && /400 ms/.test(err.message));
  } finally {
    delete process.env.FAKE_SSH_BLACKHOLE_MS;
  }
});

test("RoutedProcess: 'attempt' events, attemptAt and attempts", { skip }, async () => {
  const m = machine([DEAD, LIVE], 'att');
  const t0 = Date.now();
  const { proc } = await spawnMode(m, 'hello', null);
  // the first attempt was started before the caller got the process: its time is a property
  assert.equal(proc.attempts, 1);
  assert.ok(proc.attemptAt >= t0 && proc.attemptAt <= Date.now());
  const first = proc.attemptAt;
  const seen = [];
  proc.on('attempt', (k, idx) => seen.push([k, idx, proc.attemptAt]));
  proc.stdout.resume();
  proc.stdin.end();
  assert.equal(await new Promise((r) => proc.once('close', r)), 0);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].slice(0, 2), [1, 1]);
  assert.ok(seen[0][2] >= first);
  assert.equal(proc.attempts, 2);
});

test('a route that just failed is tried last for a minute', { skip }, async () => {
  // a caller with a short timeout never reaches route 2 itself ...
  const m = machine([HANG, LIVE], 'roam');
  await assert.rejects(oneShot(m, 'hello', null, { timeoutMs: 300 }), (err) => err.code === 'ETIMEDOUT');
  assert.equal(loadState().routes.roam, undefined);
  // ... but the next connection starts with the other route (before: the dead one again, for ever)
  fs.rmSync(sshLog);
  const r = await oneShot(m, 'hello', null, { timeoutMs: 5000 });
  assert.equal(r.host, '192.0.2.10');
  assert.deepEqual(sshCalls().map((c) => c[c.length - 2]), ['alice@192.0.2.10']);
  assert.equal(loadState().routes.roam, 1);

  // ssh exit 255 before anything arrived counts too (here without any success to remember)
  const dead = machine([DEAD, LIVE], 'roam1');
  const { proc: lost } = await connectWithFallback(dead, { remote: 'bunshin hello', noFallback: true });
  assert.equal(await new Promise((r) => lost.once('close', r)), 255);
  assert.equal(loadState().routes.roam1, undefined);
  fs.rmSync(sshLog);
  await oneShot(dead, 'hello');
  assert.deepEqual(sshCalls().map((c) => c[c.length - 2]), ['alice@192.0.2.10']);
  // ... but not when the caller ended it: a connected ssh that gets SIGTERM exits 255 as well,
  // and a cancel after a moment says nothing about the route
  const SILENT = { host: '192.0.2.97', port: 22, user: 'alice' };
  const quiet = machine([SILENT, LIVE], 'roam0');
  fs.rmSync(sshLog);
  for (let i = 0; i < 2; i++) {
    const { proc } = await spawnMode(quiet, 'hello', null);
    const closed = new Promise((r) => proc.once('close', r));
    proc.stdout.resume();
    // (until the fake ssh is up: it logs its call, then installs its SIGTERM handler)
    for (let w = 0; w < 100 && !(fs.existsSync(sshLog) && sshCalls().length > i); w++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 150));
    proc.kill();
    assert.equal(await closed, 255);
  }
  assert.deepEqual(sshCalls().map((c) => c[c.length - 2]), ['alice@192.0.2.97', 'alice@192.0.2.97']);

  // also for a route the state file remembers
  const n = machine([DEAD, LIVE], 'roam2');
  saveState({ routes: { roam2: 0 }, lastSeen: {} });
  await oneShot(n, 'hello');
  saveState({ routes: { roam2: 0 }, lastSeen: {} });
  resetRouteCache();
  noteRouteFailure(n, 0);
  fs.rmSync(sshLog);
  await oneShot(n, 'hello');
  assert.deepEqual(sshCalls().map((c) => c[c.length - 2]), ['alice@192.0.2.10']);
  // a route named by the caller is used whatever is remembered
  fs.rmSync(sshLog);
  await assert.rejects(oneShot(n, 'hello', null, { routeIndex: 0, noFallback: true }), (err) => err.code === 'ECONNECT');
  assert.deepEqual(sshCalls().map((c) => c[c.length - 2]), ['alice@192.0.2.1']);
  // when every route failed, the one that failed longest ago goes first
  const both = machine([DEAD, { ...DEAD, port: 2200 }], 'roam3');
  noteRouteFailure(both, 1);
  await new Promise((r) => setTimeout(r, 5));
  noteRouteFailure(both, 0);
  fs.rmSync(sshLog);
  await assert.rejects(oneShot(both, 'hello'), (err) => err.code === 'ECONNECT');
  assert.deepEqual(sshCalls().map((c) => c[c.indexOf('-p') + 1]), ['2200', '22']);
  // a success clears the mark: the failed route is the remembered one again
  resetRouteCache();
  const back = machine([LIVE, DEAD], 'roam4');
  noteRouteFailure(back, 0);
  fs.rmSync(sshLog);
  await oneShot(back, 'hello'); // route 2 is dead, falls back to the marked route 1
  fs.rmSync(sshLog);
  await oneShot(back, 'hello');
  assert.deepEqual(sshCalls().map((c) => c[c.length - 2]), ['alice@192.0.2.10']);
});

test('the gate\'s confirm line on stderr confirms the connection and extends the timeout', { skip }, async () => {
  const m = machine([LIVE, DEAD], 'ask');
  // delivered at once: long before the reply, and not held until the connect window (12 s) ends
  const { proc } = await spawnMode(m, 'confirm', { delayMs: 1500, timeoutSec: 2 });
  let lineAt = 0;
  let connectedAt = 0;
  let replyAt = 0;
  let err = '';
  proc.stderr.on('data', (d) => {
    err += d;
    if (!lineAt && err.includes('\n')) lineAt = Date.now();
  });
  proc.on('connected', () => { connectedAt = Date.now(); });
  const out = [];
  proc.stdout.on('data', (d) => {
    replyAt = replyAt || Date.now();
    out.push(d);
  });
  proc.stdin.end();
  assert.equal(await new Promise((r) => proc.once('close', r)), 0);
  assert.deepEqual(JSON.parse(err.trim()), { bunshin: 'confirm', timeoutSec: 2 });
  assert.ok(lineAt && replyAt - lineAt >= 1000, `stderr line ${replyAt - lineAt} ms before the reply`);
  assert.ok(connectedAt && replyAt - connectedAt >= 1000, 'the route counts as connected from that line on');
  assert.equal(JSON.parse(Buffer.concat(out).toString()).mode, 'confirm');
  assert.equal(loadState().routes.ask, 0);

  // oneShot: the answer comes 3 s later than a 1 s timeout allows, and is still accepted
  const t1 = Date.now();
  const r = await oneShot(m, 'confirm', { delayMs: 3000, timeoutSec: 60 }, { timeoutMs: 1000 });
  assert.deepEqual(r, { ok: true, host: '192.0.2.10', mode: 'confirm' });
  assert.ok(Date.now() - t1 >= 2900);
  // a bogus timeoutSec cannot shorten the wait (it counts as the default)
  const r2 = await oneShot(m, 'confirm', { delayMs: 1500, timeoutSec: -5 }, { timeoutMs: 1000 });
  assert.equal(r2.ok, true);
});

test('repeated confirm lines extend a one-shot by a bounded total only', { skip }, async () => {
  const m = machine([LIVE], 'nag');
  const late = () => (err) => err.code === 'ETIMEDOUT';
  // a gate that repeats the line every 100 ms: only the cap is added, once
  let t = Date.now();
  await assert.rejects(oneShot(m, 'confirm', { delayMs: 20000, timeoutSec: 0, confirmEveryMs: 100 }, { timeoutMs: 500, confirmExtendMaxMs: 1000 }), late());
  let took = Date.now() - t;
  assert.ok(took >= 1400 && took < 4000, `ended after ${took} ms`);
  // hello and status never open a dialog: their limit is a hard one by default
  t = Date.now();
  await assert.rejects(oneShot(m, 'hello', { delayMs: 20000, confirmEveryMs: 100 }, { timeoutMs: 500 }), late());
  took = Date.now() - t;
  assert.ok(took < 2500, `hello ended after ${took} ms`);
  // ... unless the caller asks for it; a legitimate single line still extends as before
  const r = await oneShot(m, 'hello', { delayMs: 1200, timeoutSec: 0, confirmEveryMs: 100 }, { timeoutMs: 500, confirmExtendMaxMs: 15000 });
  assert.equal(r.ok, true);
  const r2 = await oneShot(m, 'confirm', { delayMs: 1200, timeoutSec: 1 }, { timeoutMs: 500 });
  assert.equal(r2.ok, true);
});

test('giving up on a connected but silent route does not try it last; a blackholed one still is', { skip }, async () => {
  // A route is judged by a give-up only while ssh could still be connecting: from 5 s until its
  // ConnectTimeout (8 s here). An ssh alive after that is connected; only the gate is silent.
  const SILENT = { host: '192.0.2.97', port: 22, user: 'alice' };
  const quiet = machine([SILENT, LIVE], 'busy');
  const dark = machine([BLACKHOLE, LIVE], 'dark');
  const giveUp = async (m, afterMs) => {
    const { proc } = await spawnMode(m, 'echo', null);
    proc.stdout.resume();
    proc.stderr.resume();
    const closed = new Promise((r) => proc.once('close', r));
    await new Promise((r) => setTimeout(r, afterMs));
    assert.equal(proc.confirmed, false);
    proc.kill();
    await closed;
  };
  await Promise.all([giveUp(quiet, 8500), giveUp(dark, 5500)]);
  // the silent route keeps its place: the next call starts on it again
  fs.rmSync(sshLog);
  await assert.rejects(oneShot(quiet, 'hello', null, { timeoutMs: 300 }), (err) => err.code === 'ETIMEDOUT');
  assert.deepEqual(sshCalls().map((c) => c[c.length - 2]), ['alice@192.0.2.97']);
  // the blackholed one goes last
  fs.rmSync(sshLog);
  const r = await oneShot(dark, 'hello', null, { timeoutMs: 3000 });
  assert.equal(r.host, '192.0.2.10');
  assert.deepEqual(sshCalls().map((c) => c[c.length - 2]), ['alice@192.0.2.10']);
});

test('the confirm line is not shown as the reason of a failure', { skip }, async () => {
  // a gate that asked, was refused and ended without a JSON reply: the reason is the text line
  await assert.rejects(oneShot(machine([LIVE], 'deny'), 'refused'), (err) => {
    assert.equal(err.code, 'EPROTO');
    assert.equal(err.status, 3);
    assert.match(err.message, /denied by the person at the machine$/);
    assert.equal(err.stderr, 'denied by the person at the machine');
    return true;
  });
});

test('an ssh binary that is missing or cannot be run is a connection error, not a crash', { skip }, async () => {
  const saved = process.env.BUNSHIN_SSH;
  const m = machine([LIVE, { ...LIVE, port: 2223 }], 'nossh');
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    process.env.BUNSHIN_SSH = path.join(env.root, 'no-such-dir', 'ssh');
    await assert.rejects(connectWithFallback(m, { remote: 'bunshin hello' }), /ssh not found \(.*no-such-dir.*\); install the OpenSSH client/);
    await assert.rejects(oneShot(m, 'hello'), /ssh not found/);
    await assert.rejects(spawnMode(m, 'mcp', null), /ssh not found/);
    // exists but is not executable
    const plain = path.join(env.root, 'not-executable-ssh');
    fs.writeFileSync(plain, 'not a program', { mode: 0o644 });
    process.env.BUNSHIN_SSH = plain;
    await assert.rejects(oneShot(m, 'hello'), /EACCES/);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onUncaught);
    process.env.BUNSHIN_SSH = saved;
  }
});

test('Windows, started inside an ssh session: the guard rejects instead of throwing in a microtask', () => {
  // isWindows is fixed when the module loads, so this runs in a child that claims to be win32.
  const mod = new URL('../src/core/ssh.js', import.meta.url).href;
  const src = `
Object.defineProperty(process, 'platform', { value: 'win32' });
const { connectWithFallback, oneShot } = await import(${JSON.stringify(mod)});
const m = { id: 'box', os: 'linux', routes: [{ host: '192.0.2.10', port: 22, user: 'alice' }, { host: '192.0.2.11', port: 22, user: 'alice' }] };
const out = { uncaught: [] };
process.on('uncaughtException', (e) => out.uncaught.push(String(e.code || e.message)));
const settle = (p) => Promise.race([p.then(() => 'resolved', (e) => 'rejected:' + e.code), new Promise((r) => setTimeout(() => r('pending'), 1500))]);
delete process.env.BUNSHIN_SSH;
delete process.env.BUNSHIN_ALLOW_SSH_IN_SSHD;
process.env.SSH_CONNECTION = '198.51.100.7 50000 192.0.2.10 22';
out.guard = await settle(connectWithFallback(m, { remote: 'bunshin hello' }));
out.oneShot = await settle(oneShot(m, 'hello'));
// the check passed when the call was made and fails when the attempt runs (the path every
// later route takes): it must end in a rejection too
process.env.BUNSHIN_ALLOW_SSH_IN_SSHD = '1';
const late = connectWithFallback(m, { remote: 'bunshin hello' });
delete process.env.BUNSHIN_ALLOW_SSH_IN_SSHD;
out.late = await settle(late);
await new Promise((r) => setTimeout(r, 50));
process.stdout.write(JSON.stringify(out));
`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], { encoding: 'utf8', env: { ...process.env }, timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { uncaught: [], guard: 'rejected:ESSHINSSHD', oneShot: 'rejected:ESSHINSSHD', late: 'rejected:ESSHINSSHD' });
});

test('routeFallbackMs: ConnectTimeout of up to two direct routes in front of the last one', async () => {
  const { routeFallbackMs } = await import('../src/core/ssh.js');
  const r = (host, extra = {}) => ({ host, port: 22, user: 'alice', ...extra });
  assert.equal(routeFallbackMs({ routes: [r('192.0.2.1')] }), 0);
  assert.equal(routeFallbackMs({ routes: [r('192.0.2.1'), r('198.51.100.1')] }), 8000);
  assert.equal(routeFallbackMs({ routes: [r('192.0.2.1'), r('198.51.100.1'), r('2001:db8::1'), r('203.0.113.1')] }), 16000);
  assert.equal(routeFallbackMs({ routes: [r('192.0.2.1', { via: 'office' }), r('198.51.100.1')] }), 0);
  assert.equal(routeFallbackMs({}), 0);
});
