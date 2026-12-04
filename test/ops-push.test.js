import { VERSION } from '../src/core/version.js';
// bunshin push against a fake "remote" (a temp tree on this host reached through a fake ssh that
// runs commands locally and honors authorized_keys forced commands). DESIGN §9.1.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { installEnv, writeHostKey, REPO, testPath } from './fixtures/ops-helpers.mjs';
import { parseProbe, parseSshG, parseSshTarget, pushRoute, resolveUserSsh, userSshArgs, shq } from '../src/ops/push.js';

const bin = path.join(REPO, 'bin', 'bunshin.mjs');
const FAKE_SSH = path.join(REPO, 'test', 'fixtures', 'ops-fake-user-ssh.mjs');
const hasCli = ['gate.js', 'peer.js'].every((f) => fs.existsSync(path.join(REPO, 'src', 'cli', f)));
const skip = process.platform === 'win32' || !hasCli;

const M = installEnv('bt-ops-pushM-');
const T = installEnv('bt-ops-pushT-');
const N = installEnv('bt-ops-pushN-');
after(() => {
  M.cleanup();
  T.cleanup();
  N.cleanup();
});

test('an ssh alias is stored with the host and port the ssh configuration gives it', () => {
  const g = parseSshG('host gpu-box\nhostname 192.0.2.21\nuser alice\nport 2200\nproxyjump none\nidentityfile ~/.ssh/id_ed25519\n');
  assert.deepEqual(g, { proxy: false, hostname: '192.0.2.21', user: 'alice', port: 2200 });
  assert.deepEqual(pushRoute({ host: 'gpu-box' }, g, 'bob'), { host: '192.0.2.21', port: 2200, user: 'bob' });
  // --port given: the target is taken as typed
  assert.deepEqual(pushRoute({ host: 'gpu-box', port: 2222, user: 'carol' }, null, 'carol'), { host: 'gpu-box', port: 2222, user: 'carol' });
  // the alias goes through a hop of the configuration: only the alias keeps it
  const hop = parseSshG('hostname 198.51.100.7\nport 2200\nproxyjump gw.example\n');
  assert.equal(hop.proxy, true);
  assert.deepEqual(pushRoute({ host: 'gpu-box' }, hop, 'bob'), { host: 'gpu-box', port: 2200, user: 'bob' });
  assert.deepEqual(pushRoute({ host: 'gpu-box', jump: 'gw.example' }, null, 'bob'), { host: 'gpu-box', port: 22, user: 'bob', jump: 'gw.example' });
  // a host name bunshin cannot store keeps the alias; no answer keeps everything
  assert.deepEqual(pushRoute({ host: 'gpu-box' }, { hostname: '-oProxyCommand=x', port: 2200, proxy: false }, 'bob'), { host: 'gpu-box', port: 2200, user: 'bob' });
  assert.deepEqual(pushRoute({ host: 'gpu-box' }, null, 'bob'), { host: 'gpu-box', port: 22, user: 'bob' });
  // ssh that cannot answer -G
  assert.equal(resolveUserSsh({ host: 'gpu-box' }, { spawn: () => ({ status: 255, stdout: '' }) }), null);
  assert.equal(resolveUserSsh({ host: 'gpu-box' }, { spawn: () => { throw new Error('no ssh'); } }), null);
  let seen;
  const ok = resolveUserSsh({ host: 'gpu-box', user: 'alice' }, { spawn: (bin, args) => { seen = args; return { status: 0, stdout: 'hostname 192.0.2.21\nport 2200\n' }; } });
  assert.deepEqual(seen, ['-G', 'alice@gpu-box']);
  assert.deepEqual(ok, { proxy: false, hostname: '192.0.2.21', port: 2200 });
});

test('push helpers: target parsing, ssh args, probe parsing, quoting', () => {
  assert.deepEqual(parseSshTarget('alice@192.0.2.10'), { user: 'alice', host: '192.0.2.10' });
  assert.deepEqual(parseSshTarget('gpu-box'), { user: undefined, host: 'gpu-box' });
  assert.throws(() => parseSshTarget('alice@-oProxyCommand=x'), /Invalid route host/);
  const a = userSshArgs({ host: '192.0.2.10', user: 'alice', port: 2222, jump: 'gw.example' }, 'sh -s');
  assert.deepEqual(a.slice(-6), ['-p', '2222', '-J', 'gw.example', 'alice@192.0.2.10', 'sh -s']);
  assert.ok(a.includes('BatchMode=yes'));
  assert.deepEqual(parseProbe('os=Linux\narch=x86_64\nhome=/home/alice\nnode=v22.1.0\nfree=12345\njunk\nprobe=done\n'), { os: 'Linux', arch: 'x86_64', home: '/home/alice', node: 'v22.1.0', free: '12345', probe: 'done' });
  assert.equal(shq("it's"), `'it'\\''s'`);
  const r = spawnSync('sh', ['-c', `printf %s ${shq("a 'b' $HOME `x`")}`], { encoding: 'utf8' });
  assert.equal(r.stdout, "a 'b' $HOME `x`");
});

test('push installs on the target, grants the master, pins the host key and verifies', { skip, timeout: 300000 }, async () => {
  const hk = await writeHostKey(path.join(T.root, 'etc', 'ssh_host_ed25519_key.pub'));
  // The target account: default install root under its (temp) home; npm unavailable so the
  // engine install fails fast (non-fatal) instead of downloading.
  const targetEnv = {
    ...T.env,
    BUNSHIN_ROOT: path.join(T.home, '.local', 'share', 'bunshin'),
    BUNSHIN_NPM: 'false',
    PATH: testPath(),
  };
  const sshLog = path.join(M.root, 'ssh.log');
  const masterEnv = {
    ...M.env,
    BUNSHIN_SSH: FAKE_SSH,
    FAKE_TARGET_ENV: JSON.stringify(targetEnv),
    FAKE_TARGET_HOSTKEY: path.join(T.root, 'etc', 'ssh_host_ed25519_key.pub'),
    FAKE_SSH_LOG: sshLog,
  };
  const cli = (args, extra = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...masterEnv, ...extra }, encoding: 'utf8', timeout: 240000 });
  let r = cli(['init', '--id', 'master1', '--name', '主控', '--passphrase-env', 'TP'], { TP: 'pw' });
  assert.equal(r.status, 0, r.stderr);

  r = cli(['push', 'tgt1', '--ssh', 'alice@192.0.2.20', '--name', '目标机']);
  assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /\[1\/6\]/);
  assert.match(r.stdout, /\[6\/6\]/);
  assert.match(r.stdout, /已添加 tgt1/);

  // target: installed, gate initialized as tgt1, master is a full+manage peer
  const troot = targetEnv.BUNSHIN_ROOT;
  assert.ok(fs.existsSync(path.join(troot, 'app', 'bin', 'bunshin.mjs')));
  assert.ok(fs.existsSync(path.join(troot, 'incoming', `bunshin-${VERSION}.tgz`)));
  const gate = JSON.parse(fs.readFileSync(path.join(T.gate, 'gate.json'), 'utf8'));
  assert.equal(gate.machineId, 'tgt1');
  assert.equal(gate.name, '目标机');
  const peer = JSON.parse(fs.readFileSync(path.join(T.gate, 'peers.json'), 'utf8')).peers.find((p) => p.id === 'master1');
  assert.ok(peer);
  assert.equal(peer.caps.manage, 'auto');
  assert.ok(fs.readFileSync(T.authKeys, 'utf8').includes('--peer master1 --key ai'));
  // no admin key was created there (no terminal), the ai key was
  assert.ok(fs.existsSync(path.join(T.bhome, 'keys', 'ai')));

  // master: machine entry with the pinned host key
  const machines = JSON.parse(fs.readFileSync(path.join(M.bhome, 'machines.json'), 'utf8')).machines;
  const m = machines.find((x) => x.id === 'tgt1');
  assert.ok(m);
  assert.equal(m.hostKey, hk);
  assert.equal(m.os, 'linux');
  assert.deepEqual(m.routes, [{ host: '192.0.2.20', port: 22, user: 'alice' }]);
  assert.ok(fs.readFileSync(path.join(M.bhome, 'known_hosts'), 'utf8').includes(`bunshin-tgt1 ${hk}`));
  // the verification used the bunshin ai key with the pinned known_hosts
  const calls = fs.readFileSync(sshLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv);
  const verify = calls.find((a) => a.includes('HostKeyAlias=bunshin-tgt1'));
  assert.ok(verify && verify[verify.length - 1] === 'bunshin hello');
  assert.ok(verify.includes(path.join(M.bhome, 'keys', 'ai')));

  // pushing again (same id) works and keeps a single route; grants of unknown peers are refused
  r = cli(['push', 'tgt1', '--ssh', 'alice@192.0.2.20']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const again = JSON.parse(fs.readFileSync(path.join(M.bhome, 'machines.json'), 'utf8')).machines.find((x) => x.id === 'tgt1');
  assert.equal(again.routes.length, 1);
  assert.equal(again.name, '目标机');

  // an alias of the user's ssh configuration with its own Port: the stored route has the host
  // and port the configuration resolves to, and the verification connects to that port
  fs.writeFileSync(sshLog, '');
  r = cli(['push', 'tgt1', '--ssh', 'gpu-alias'], { FAKE_SSH_G: JSON.stringify({ hostname: '192.0.2.21', port: 2200 }) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const aliased = JSON.parse(fs.readFileSync(path.join(M.bhome, 'machines.json'), 'utf8')).machines.find((x) => x.id === 'tgt1');
  assert.equal(aliased.routes.length, 2);
  assert.equal(aliased.routes[0].host, '192.0.2.21');
  assert.equal(aliased.routes[0].port, 2200);
  const calls2 = fs.readFileSync(sshLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv);
  assert.deepEqual(calls2[0].slice(0, 1), ['-G']);
  assert.equal(calls2[0][calls2[0].length - 1], 'gpu-alias');
  const verify2 = calls2.find((a) => a.includes('HostKeyAlias=bunshin-tgt1'));
  assert.equal(verify2[verify2.indexOf('-p') + 1], '2200');
  assert.ok(!r.stdout.includes('No management key yet'), 'no warning with a management key');

  r = cli(['push', 'tgt2', '--ssh', 'alice@192.0.2.20', '--grant', 'nobody:full']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown peer "nobody"/);
});

test('push refuses bad input before connecting', { skip }, () => {
  const env = { ...M.env, BUNSHIN_SSH: '/nonexistent/ssh' };
  const run = (args) => spawnSync(process.execPath, [bin, 'push', ...args], { env, encoding: 'utf8' });
  assert.equal(run([]).status, 2);
  assert.equal(run(['x1', '--ssh', 'a@192.0.2.20', '--port', '99999']).status, 2);
  let r = run(['master1', '--ssh', 'a@192.0.2.20']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /own id/);
  r = run(['x1', '--ssh', 'a@192.0.2.20', '--caps', 'god']);
  assert.match(r.stderr, /Unknown preset/);
  r = run(['x1', '--ssh', 'a@192.0.2.20', '--grant', 'peer']);
  assert.match(r.stderr, /Invalid peer id/);
  r = run(['x1', '--ssh', 'a@192.0.2.20']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ssh not found/);
});

test('push without a management key says what will be missing', { skip }, () => {
  const env = { ...N.env, BUNSHIN_SSH: '/nonexistent/ssh' };
  let r = spawnSync(process.execPath, [bin, 'init', '--id', 'noadmin1', '--no-admin'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  r = spawnSync(process.execPath, [bin, 'push', 'x1', '--ssh', 'a@192.0.2.20'], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /No management key yet.*bunshin machine admin-key/);
  assert.match(r.stderr, /ssh not found/);
});
