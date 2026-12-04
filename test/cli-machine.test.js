// `bunshin machine`: `set` on existing routes, route option checks, `admin-key` against a real
// gate over the local transport; `bunshin manage ... suspend-all` keeping the caller.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BIN, cli, clientAndTarget, installEnv, readJsonFile } from './fixtures/ops-helpers.mjs';
import { newKeyLine, readAudit } from './fixtures/gate-harness.mjs';
import { patchRoutes } from '../src/cli/machine.js';

const skip = process.platform === 'win32';
const STUB_SSH = fileURLToPath(new URL('./fixtures/cli-stub-manage-ssh.mjs', import.meta.url));
const HOSTKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const ok = (r) => {
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r;
};
const machine = (E, id) => readJsonFile(path.join(E.bhome, 'machines.json')).machines.find((m) => m.id === id);
const peer = (E, id) => readJsonFile(path.join(E.gate, 'peers.json')).peers.find((p) => p.id === id);
const body = (line) => line.trim().split(/\s+/).slice(0, 2).join(' ');
const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('machine set: --port / --user / --jump / --via without --host change the existing routes', { skip }, () => {
  const E = installEnv('bt-cli-mset-');
  try {
    ok(cli(E, ['init', '--id', 'alice-pc', '--no-admin']));
    ok(cli(E, ['machine', 'add', 'relay1', '--host', '192.0.2.1', '--user', 'alice', '--hostkey', HOSTKEY]));
    ok(cli(E, ['machine', 'add', 'gpu1', '--host', '192.0.2.10', '--user', 'alice', '--route', 'alice@198.51.100.7:2022', '--hostkey', HOSTKEY]));
    assert.deepEqual(machine(E, 'gpu1').routes, [{ host: '192.0.2.10', port: 22, user: 'alice' }, { host: '198.51.100.7', port: 2022, user: 'alice' }]);

    let r = ok(cli(E, ['machine', 'set', 'gpu1', '--port', '2222', '--user', 'bob']));
    assert.match(r.stdout, /已更新 gpu1（.*2222/);
    assert.deepEqual(machine(E, 'gpu1').routes, [{ host: '192.0.2.10', port: 2222, user: 'bob' }, { host: '198.51.100.7', port: 2222, user: 'bob' }]);

    ok(cli(E, ['machine', 'set', 'gpu1', '--via', 'relay1']));
    assert.ok(machine(E, 'gpu1').routes.every((x) => x.via === 'relay1' && !x.jump && x.port === 2222));
    ok(cli(E, ['machine', 'set', 'gpu1', '--jump', 'bastion']));
    assert.ok(machine(E, 'gpu1').routes.every((x) => x.jump === 'bastion' && !x.via), 'a jump host replaces the relay');
    ok(cli(E, ['machine', 'set', 'gpu1', '--jump', 'none']));
    assert.deepEqual(machine(E, 'gpu1').routes, [{ host: '192.0.2.10', port: 2222, user: 'bob' }, { host: '198.51.100.7', port: 2222, user: 'bob' }]);

    // --host still replaces all routes; name-only changes leave them alone
    ok(cli(E, ['machine', 'set', 'gpu1', '--host', '192.0.2.11', '--via', 'relay1']));
    assert.deepEqual(machine(E, 'gpu1').routes, [{ host: '192.0.2.11', port: 22, via: 'relay1' }]);
    ok(cli(E, ['machine', 'set', 'gpu1', '--name', 'GPU box']));
    assert.equal(machine(E, 'gpu1').name, 'GPU box');
    assert.deepEqual(machine(E, 'gpu1').routes, [{ host: '192.0.2.11', port: 22, via: 'relay1' }]);

    // what cannot be done says so (exit 2) and changes nothing
    const before = JSON.stringify(machine(E, 'gpu1'));
    for (const args of [
      ['machine', 'set', 'gpu1', '--route', 'alice@192.0.2.20', '--via', 'relay1'],
      ['machine', 'set', 'gpu1', '--route', 'alice@192.0.2.20', '--jump', 'bastion'],
      ['machine', 'set', 'gpu1', '--via', 'relay1', '--jump', 'bastion'],
      ['machine', 'set', 'gpu1', '--via', 'nosuch'],
      ['machine', 'set', 'gpu1', '--port', '99999'],
      ['machine', 'set', 'gpu1'],
    ]) {
      r = cli(E, args);
      assert.equal(r.status, 2, args.join(' ') + ': ' + r.stderr);
      assert.equal(JSON.stringify(machine(E, 'gpu1')), before, args.join(' '));
    }
  } finally {
    E.cleanup();
  }
});

test('machine add: an unknown --via, --via with --jump and --route with a hop are rejected', { skip }, () => {
  const E = installEnv('bt-cli-madd-');
  try {
    ok(cli(E, ['init', '--id', 'alice-pc', '--no-admin']));
    ok(cli(E, ['machine', 'add', 'relay1', '--host', '192.0.2.1', '--hostkey', HOSTKEY]));
    let r = cli(E, ['machine', 'add', 'gpu2', '--host', '192.0.2.20', '--via', 'nosuch']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /中转机器 nosuch 还没添加/);
    r = cli(E, ['machine', 'add', 'gpu2', '--host', '192.0.2.20', '--via', 'relay1', '--jump', 'bastion']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--jump 和 --via 只能选一个/);
    r = cli(E, ['machine', 'add', 'gpu2', '--via', 'relay1', '--route', 'alice@192.0.2.20:22']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--route 只能写直连路线/);
    assert.equal(machine(E, 'gpu2'), undefined);
    ok(cli(E, ['machine', 'add', 'gpu2', '--host', '192.0.2.20', '--via', 'relay1']));
    assert.deepEqual(machine(E, 'gpu2').routes, [{ host: '192.0.2.20', port: 22, via: 'relay1' }]);
  } finally {
    E.cleanup();
  }
});

test('patchRoutes', () => {
  assert.deepEqual(patchRoutes([{ host: 'a', port: 22, jump: 'j' }], { via: 'relay1' }), [{ host: 'a', port: 22, via: 'relay1' }]);
  assert.deepEqual(patchRoutes([{ host: 'a', port: 22, via: 'r' }], { via: 'none', user: 'bob' }), [{ host: 'a', port: 22, user: 'bob' }]);
  assert.throws(() => patchRoutes([{ host: 'a', port: 22 }], { port: 'x' }), /Invalid route port/);
});

/** A launcher under the target's ROOT that records its arguments and runs the real CLI. */
function fakeLauncher(B) {
  const log = path.join(B.root, 'launcher.log');
  const file = path.join(B.broot, 'bin', 'bunshin');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n{ for a in "$@"; do printf '[%s]' "$a"; done; echo; } >> '${log}'\nexec '${process.execPath}' '${BIN}' "$@"\n`, { mode: 0o755 });
  return log;
}

test('machine admin-key: sets the key under the id the target knows us by, through the installed launcher', { skip, timeout: 120000 }, () => {
  // The target knows the caller as "laptop-x", not as the caller's own id "alice-pc".
  const T = clientAndTarget('bt-cli-akey-', { a: 'alice-pc', b: 'gpu1', peer: 'laptop-x', caps: 'full' });
  const { A, B } = T;
  try {
    const launcherLog = fakeLauncher(B);
    // without a management key there is nothing to register
    let r = cli(A, ['machine', 'admin-key', 'gpu1']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /还没有管理密钥/);
    ok(cli(A, ['init', '--passphrase-env', 'TP'], { TP: 'pw' }));
    const adminBody = body(fs.readFileSync(path.join(A.bhome, 'keys', 'admin.pub'), 'utf8'));
    assert.ok(!peer(B, 'laptop-x').keys.admin);
    // a manage session is refused before
    assert.notEqual(cli(A, ['manage', 'gpu1', 'info', '--passphrase-env', 'TP'], { TP: 'pw' }).status, 0);

    r = cli(A, ['machine', 'admin-key', 'gpu1', '--passphrase-env', 'TP'], { TP: 'pw' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^gpu1: ok$/m);
    assert.equal(body(peer(B, 'laptop-x').keys.admin), adminBody);
    assert.equal(peer(B, 'alice-pc'), undefined, 'no peer under the local id was made');
    assert.equal(peer(B, 'laptop-x').caps.manage, 'deny', 'the key alone grants nothing');
    assert.match(fs.readFileSync(B.authKeys, 'utf8'), /--peer laptop-x --key admin/);
    // the launcher under the target's ROOT was used (there is no `bunshin` on PATH here)
    const calls = fs.readFileSync(launcherLog, 'utf8').trim().split('\n');
    assert.deepEqual(calls, [`[peer][set][laptop-x][--admin-key][${adminBody} bunshin-admin]`]);
    const run = readAudit(B.gate).filter((e) => e.tool === 'run').pop();
    assert.ok(run, 'the run call was audited on the target');
    // hello over the admin key works now
    r = ok(cli(A, ['machine', 'admin-key', 'gpu1', '--json', '--passphrase-env', 'TP'], { TP: 'pw' }));
    assert.deepEqual(JSON.parse(r.stdout), [{ id: 'gpu1', ok: true, state: 'present', peer: 'laptop-x' }]);
    assert.equal(fs.readFileSync(launcherLog, 'utf8').trim().split('\n').length, 1, 'nothing was run the second time');

    // doctor, given the passphrase, asks each machine whether it accepts the management key
    r = cli(A, ['doctor', '--machine', 'gpu1', '--passphrase-env', 'TP'], { TP: 'pw' });
    assert.match(r.stdout, /^OK {3}gpu1: management key accepted$/m, r.stdout + r.stderr);
    ok(cli(B, ['peer', 'set', 'laptop-x', '--admin-key', 'none']));
    r = cli(A, ['doctor', '--machine', 'gpu1', '--passphrase-env', 'TP'], { TP: 'pw' });
    assert.match(r.stdout, /^WARN gpu1: the management key is (refused|not accepted) there .*\n {5}-> Run `bunshin machine admin-key gpu1`\.$/m, r.stdout + r.stderr);
    // without the passphrase that check is not made (the doctor never asks for it)
    r = cli(A, ['doctor', '--machine', 'gpu1']);
    assert.doesNotMatch(r.stdout, /management key/);
    assert.equal(cli(A, ['doctor', '--machine', 'gpu1', '--passphrase-env', 'UNSET_VAR_X']).status, 1);
    assert.equal(cli(A, ['doctor', '--local', '--passphrase-env', 'TP'], { TP: 'pw' }).status, 2);
    ok(cli(A, ['machine', 'admin-key', 'gpu1', '--passphrase-env', 'TP'], { TP: 'pw' }));

    // usage
    assert.equal(cli(A, ['machine', 'admin-key']).status, 2);
    assert.equal(cli(A, ['machine', 'admin-key', 'gpu1', '--all']).status, 2);
    assert.equal(cli(A, ['machine', 'admin-key', 'nosuch']).status, 1);
    r = cli(A, ['machine', 'admin-key', 'gpu1', '--passphrase-env', 'TP'], { TP: 'wrong' });
    assert.notEqual(r.status, 0);
  } finally {
    T.cleanup();
  }
});

test('machine admin-key: where run is not allowed it prints the command to run by hand', { skip, timeout: 120000 }, () => {
  const T = clientAndTarget('bt-cli-akey2-', { a: 'alice-pc', b: 'gpu2', peer: 'laptop-y', caps: 'readonly', passphrase: undefined });
  const { A, B } = T;
  try {
    const launcherLog = fakeLauncher(B);
    ok(cli(A, ['init', '--passphrase-env', 'TP'], { TP: 'pw' }));
    const adminBody = body(fs.readFileSync(path.join(A.bhome, 'keys', 'admin.pub'), 'utf8'));
    const r = cli(A, ['machine', 'admin-key', '--all', '--passphrase-env', 'TP'], { TP: 'pw' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /gpu2: 失败：.*run/);
    assert.ok(r.stdout.includes(`bunshin peer set laptop-y --admin-key "${adminBody} bunshin-admin"`), r.stdout);
    assert.ok(!fs.existsSync(launcherLog), 'nothing was run on the target');
    assert.ok(!peer(B, 'laptop-y').keys.admin);
    // the printed command, run on the target, does it
    ok(cli(B, ['peer', 'set', 'laptop-y', '--admin-key', `${adminBody} bunshin-admin`]));
    const j = JSON.parse(ok(cli(A, ['machine', 'admin-key', 'gpu2', '--json', '--passphrase-env', 'TP'], { TP: 'pw' })).stdout);
    assert.equal(j[0].state, 'present');
  } finally {
    T.cleanup();
  }
});

test('machine admin-key: a failing remote command is reported with the manual command', { skip, timeout: 120000 }, () => {
  const T = clientAndTarget('bt-cli-akey3-', { a: 'alice-pc', b: 'gpu3', peer: 'laptop-z', caps: 'full' });
  const { A, B } = T;
  try {
    // a launcher that fails: the exit code of the remote command decides, not its output
    const file = path.join(B.broot, 'bin', 'bunshin');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\necho "exit=0 looks fine"\necho "disk full" >&2\nexit 9\n', { mode: 0o755 });
    ok(cli(A, ['init', '--passphrase-env', 'TP'], { TP: 'pw' }));
    const r = cli(A, ['machine', 'admin-key', 'gpu3', '--passphrase-env', 'TP'], { TP: 'pw' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /gpu3: 失败：.*exit=9/);
    assert.match(r.stdout, /bunshin peer set laptop-z --admin-key "ssh-ed25519 \S+ bunshin-admin"/);
  } finally {
    T.cleanup();
  }
});

test('manage suspend-all keeps the caller (real gate), under the id the target knows it by', { skip, timeout: 120000 }, () => {
  const T = clientAndTarget('bt-cli-susp-', { a: 'alice-pc', b: 'gpu1', peer: 'laptop-x', caps: 'full+manage', passphrase: 'pw' });
  const { A, B } = T;
  try {
    for (const id of ['other1', 'other2', 'keepme']) ok(cli(B, ['peer', 'add', id, '--ai-key', newKeyLine(id), '--caps', 'readonly']));
    let r = ok(cli(A, ['manage', 'gpu1', 'suspend-all', '--except', 'keepme', '--passphrase-env', 'TP'], { TP: 'pw' }));
    assert.match(r.stdout, /已暂停 gpu1 上的 2 个访问者/);
    assert.equal(peer(B, 'other1').suspended, true);
    assert.equal(peer(B, 'other2').suspended, true);
    assert.ok(!peer(B, 'keepme').suspended);
    assert.ok(!peer(B, 'laptop-x').suspended, 'the caller still has access');
    // ... and can undo it
    ok(cli(A, ['manage', 'gpu1', 'peer-set', 'other1', '--resume', '--passphrase-env', 'TP'], { TP: 'pw' }));
    assert.ok(!peer(B, 'other1').suspended);
  } finally {
    T.cleanup();
  }
});

test('manage suspend-all: the request names the caller in `except`; --include-self does not; manage features replies', { skip, timeout: 60000 }, () => {
  const E = installEnv('bt-cli-susp2-');
  try {
    ok(cli(E, ['init', '--id', 'alice-pc', '--passphrase-env', 'TP'], { TP: 'pw' }));
    ok(cli(E, ['machine', 'add', 'gpu1', '--host', '192.0.2.10', '--user', 'alice', '--hostkey', HOSTKEY]));
    const log = path.join(E.root, 'stub.log');
    const replies = path.join(E.root, 'replies.json');
    fs.writeFileSync(replies, JSON.stringify({
      hello: { ok: true, machineId: 'gpu1', peer: 'known-as', key: 'admin' },
      methods: { 'peers.suspendAll': { result: { count: 3, kept: ['known-as', 'other'] } } },
    }));
    const env = { BUNSHIN_SSH: STUB_SSH, STUB_MANAGE_LOG: log, STUB_MANAGE_REPLIES: replies, TP: 'pw' };
    const sent = () => readLog(log).filter((e) => e.method === 'peers.suspendAll').map((e) => e.params);

    let r = ok(cli(E, ['manage', 'gpu1', 'suspend-all', '--except', 'other', '--passphrase-env', 'TP'], env));
    // A gate that knows nothing of includeSelf keeps the caller too: it is in the list.
    assert.deepEqual(sent(), [{ except: ['known-as', 'other'] }]);
    assert.match(r.stdout, /保留 known-as、other/);
    fs.rmSync(log);
    ok(cli(E, ['manage', 'gpu1', 'suspend-all', '--passphrase-env', 'TP'], env));
    assert.deepEqual(sent(), [{ except: ['known-as'] }]);
    fs.rmSync(log);
    r = ok(cli(E, ['manage', 'gpu1', 'suspend-all', '--except', 'other', '--include-self', '--passphrase-env', 'TP'], env));
    assert.deepEqual(sent(), [{ except: ['other'], includeSelf: true }]);
    assert.match(r.stdout, /本机的访问也已暂停/);

    // manage features: a current gate answers {...features, features, applied}, an older one
    // with the features alone; both print as the features
    const feats = { protect: false, desktopElevated: true };
    fs.writeFileSync(replies, JSON.stringify({ methods: { 'features.set': { result: { ...feats, features: feats, applied: { desktopElevated: 'Highest' } } } } }));
    r = ok(cli(E, ['manage', 'gpu1', 'features', 'desktopElevated=true', '--json', '--passphrase-env', 'TP'], env));
    assert.deepEqual(JSON.parse(r.stdout), feats);
    r = ok(cli(E, ['manage', 'gpu1', 'features', 'desktopElevated=true', '--passphrase-env', 'TP'], env));
    assert.deepEqual(JSON.parse(r.stdout.slice(0, r.stdout.lastIndexOf('}') + 1)), feats);
    assert.match(r.stdout, /gpu1 桌面助手的运行级别已改为 Highest/);
    fs.writeFileSync(replies, JSON.stringify({ methods: { 'features.set': { result: feats } } }));
    r = ok(cli(E, ['manage', 'gpu1', 'features', 'protect=false', '--json', '--passphrase-env', 'TP'], env));
    assert.deepEqual(JSON.parse(r.stdout), feats);
    // a side effect that failed on the target: nothing was saved there, the reason is shown
    fs.writeFileSync(replies, JSON.stringify({ methods: { 'features.set': { error: { code: -32002, message: 'set-run-level failed: Access is denied' } } } }));
    r = cli(E, ['manage', 'gpu1', 'features', 'desktopElevated=true', '--passphrase-env', 'TP'], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /set-run-level failed: Access is denied/);

    // A target that does not say who we are: nothing is sent.
    fs.rmSync(log);
    fs.writeFileSync(replies, JSON.stringify({ hello: { ok: true, machineId: 'gpu1' } }));
    r = cli(E, ['manage', 'gpu1', 'suspend-all', '--passphrase-env', 'TP'], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Nothing was changed/);
    assert.deepEqual(sent(), []);
  } finally {
    E.cleanup();
  }
});
