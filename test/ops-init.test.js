// `bunshin init`: this machine as its own machine and peer (`--self`), and a management key
// that is created later than the rest (CONTRACTS §I).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addMachines, cli, installEnv, localMachine, readJsonFile, writeHostKey } from './fixtures/ops-helpers.mjs';

const skip = process.platform === 'win32';
const notRoot = process.getuid?.() !== 0;

async function newInstall(prefix, port = 2301) {
  const E = installEnv(prefix);
  const hostKey = await writeHostKey(path.join(E.root, 'etc', 'hk.pub'));
  Object.assign(E.env, { BUNSHIN_SSHD_HOST_KEY: path.join(E.root, 'etc', 'hk.pub'), BUNSHIN_SSHD_PORT: String(port) });
  return { E, hostKey };
}
const ok = (r) => {
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r;
};
const peersOf = (E) => readJsonFile(path.join(E.gate, 'peers.json')).peers;
const machinesOf = (E) => readJsonFile(path.join(E.bhome, 'machines.json')).machines;
const body = (line) => line.trim().split(/\s+/).slice(0, 2).join(' ');

test('init --self: self machine with the sshd host key and port, self peer with full+manage', { skip }, async () => {
  const { E, hostKey } = await newInstall('bt-init-self-', 2345);
  try {
    ok(cli(E, ['gate', 'init', '--id', 'box1']));
    const r = ok(cli(E, ['init', '--id', 'box1', '--name', 'Box One', '--no-admin', '--self', '--json']));
    const j = JSON.parse(r.stdout);
    assert.deepEqual(j.self, { machine: 'box1', peer: true, peerCreated: true, renamedFrom: null, keyMismatch: [] });
    const m = machinesOf(E);
    assert.equal(m.length, 1);
    assert.equal(m[0].id, 'box1');
    assert.equal(m[0].hostKey, hostKey);
    assert.equal(m[0].routes.length, 1);
    assert.equal(m[0].routes[0].host, '127.0.0.1');
    assert.equal(m[0].routes[0].port, 2345);
    assert.ok(m[0].routes[0].user);
    assert.ok(fs.readFileSync(path.join(E.bhome, 'known_hosts'), 'utf8').includes(`bunshin-box1 ${hostKey}`));
    const p = peersOf(E);
    assert.equal(p.length, 1);
    assert.equal(p[0].id, 'box1');
    assert.equal(p[0].caps.manage, 'auto');
    assert.equal(p[0].caps.run, 'auto');
    assert.equal(body(p[0].keys.ai), body(fs.readFileSync(path.join(E.bhome, 'keys', 'ai.pub'), 'utf8')));
    assert.ok(!p[0].keys.admin);
    assert.match(fs.readFileSync(E.authKeys, 'utf8'), /--peer box1 --key ai/);
    // --ssh-port wins over what the sshd configuration says
    ok(cli(E, ['init', '--no-admin', '--self', '--ssh-port', '2400']));
    assert.equal(machinesOf(E)[0].routes[0].port, 2400);
    assert.equal(cli(E, ['init', '--no-admin', '--self', '--ssh-port', '0']).status, 2);
    // without a gate only the machine entry is written
    const { E: F } = await newInstall('bt-init-self2-', 2346);
    try {
      const j2 = JSON.parse(ok(cli(F, ['init', '--id', 'box2', '--no-admin', '--self', '--json'])).stdout);
      assert.equal(j2.self.peer, false);
      assert.equal(machinesOf(F)[0].routes[0].port, 2346);
      assert.ok(!fs.existsSync(path.join(F.gate, 'peers.json')));
    } finally {
      F.cleanup();
    }
    // no host key: a clear error
    const bad = cli(E, ['init', '--no-admin', '--self'], { BUNSHIN_SSHD_HOST_KEY: path.join(E.root, 'missing.pub') });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /No ed25519 SSH host key/);
  } finally {
    E.cleanup();
  }
});

test('a management key created later reaches the self peer, and the other machines are listed', { skip, timeout: 60000 }, async () => {
  const { E } = await newInstall('bt-init-later-');
  try {
    ok(cli(E, ['init', '--id', 'box1', '--no-admin']));
    ok(cli(E, ['gate', 'init', '--id', 'box1']));
    ok(cli(E, ['init', '--no-admin', '--self']));
    assert.ok(!peersOf(E)[0].keys.admin);
    // two more machines, one of them this machine's own gate over the local transport
    addMachines(E,
      { id: 'gpu1', name: 'gpu1', os: 'linux', routes: [{ host: '192.0.2.10', port: 22, user: 'alice' }], hostKey: null, notes: '' },
      localMachine(E, { id: 'selfloc', peer: 'box1' }));

    const r = ok(cli(E, ['init', '--passphrase-env', 'TP'], { TP: 'pw-later' }));
    assert.match(r.stdout, /管理密钥：SHA256:\S+（新建）/);
    assert.match(r.stdout, /已把管理密钥登记到本机的权限表/);
    assert.match(r.stdout, /bunshin machine admin-key gpu1/);
    assert.match(r.stdout, /bunshin machine admin-key selfloc/);
    assert.match(r.stdout, /bunshin machine admin-key --all/);
    assert.doesNotMatch(r.stdout, /bunshin machine admin-key box1/, 'the own machine was done here');

    const adminPub = fs.readFileSync(path.join(E.bhome, 'keys', 'admin.pub'), 'utf8');
    const self = peersOf(E).find((p) => p.id === 'box1');
    assert.equal(body(self.keys.admin), body(adminPub));
    assert.equal(self.caps.manage, 'auto');
    assert.match(fs.readFileSync(E.authKeys, 'utf8'), /--peer box1 --key admin/);

    // a manage session to this machine works now
    const info = ok(cli(E, ['manage', 'selfloc', 'info', '--json', '--passphrase-env', 'TP'], { TP: 'pw-later' }));
    assert.equal(JSON.parse(info.stdout).machineId, 'box1');

    // running init again changes nothing and does not repeat the list
    const again = ok(cli(E, ['init', '--json']));
    const j = JSON.parse(again.stdout);
    assert.equal(j.selfAdminKey, 'present');
    assert.deepEqual(j.adminKeyMachines, []);
    assert.equal(j.created.admin, false);
  } finally {
    E.cleanup();
  }
});

test('a first init with a passphrase and --self gives the self peer both keys at once', { skip }, async () => {
  const { E } = await newInstall('bt-init-first-');
  try {
    ok(cli(E, ['gate', 'init', '--id', 'box1']));
    const j = JSON.parse(ok(cli(E, ['init', '--id', 'box1', '--self', '--json', '--passphrase-env', 'TP'], { TP: 'pw' })).stdout);
    assert.equal(j.created.admin, true);
    assert.deepEqual(j.adminKeyMachines, [], 'a fresh home has no other machines to tell');
    const self = peersOf(E)[0];
    assert.ok(self.keys.ai && self.keys.admin);
  } finally {
    E.cleanup();
  }
});

test('init --self again keeps what the owner set on the self peer', { skip }, async () => {
  const { E } = await newInstall('bt-init-keep-');
  try {
    ok(cli(E, ['gate', 'init', '--id', 'box1']));
    ok(cli(E, ['init', '--id', 'box1', '--no-admin', '--self']));
    ok(cli(E, ['peer', 'set', 'box1', '--caps', 'readonly', '--note', 'local AI may only look', '--read-paths', '/srv/data', '--until', 'read=30d']));
    ok(cli(E, ['peer', 'suspend', 'box1']));
    const before = peersOf(E)[0];

    const r = ok(cli(E, ['init', '--no-admin', '--self']));
    assert.match(r.stdout, /权限保持原样/);
    assert.doesNotMatch(r.stdout, /full\+manage/);
    const after = peersOf(E);
    assert.equal(after.length, 1);
    assert.deepEqual(after[0].caps, before.caps);
    assert.equal(after[0].caps.run, 'deny');
    assert.equal(after[0].suspended, true);
    assert.equal(after[0].note, 'local AI may only look');
    assert.deepEqual(after[0].paths, before.paths);
    assert.deepEqual(after[0].until, before.until);
    assert.doesNotMatch(fs.readFileSync(E.authKeys, 'utf8'), /--peer box1/, 'a suspended peer has no line');

    // a missing key is filled in, the settings still stay
    ok(cli(E, ['init', '--self', '--passphrase-env', 'TP'], { TP: 'pw' }));
    const filled = peersOf(E)[0];
    assert.ok(filled.keys.admin);
    assert.equal(filled.suspended, true);
    assert.equal(filled.caps.run, 'deny');

    // another key under the same id is reported, not overwritten
    const { newKeyLine } = await import('./fixtures/gate-harness.mjs');
    const other = newKeyLine('other');
    ok(cli(E, ['peer', 'set', 'box1', '--ai-key', other]));
    const j = JSON.parse(ok(cli(E, ['init', '--self', '--json'])).stdout);
    assert.deepEqual(j.self.keyMismatch, ['ai']);
    assert.equal(body(peersOf(E)[0].keys.ai), body(other));
  } finally {
    E.cleanup();
  }
});

test('init --self after the machine id changed: one self peer and one machine entry, settings kept', { skip }, async () => {
  const { E, hostKey } = await newInstall('bt-init-rename-');
  try {
    ok(cli(E, ['gate', 'init', '--id', 'old-name']));
    ok(cli(E, ['init', '--id', 'old-name', '--no-admin', '--self']));
    ok(cli(E, ['peer', 'set', 'old-name', '--caps', 'readonly', '--note', 'kept']));
    ok(cli(E, ['machine', 'set', 'old-name', '--notes', 'my own box']));
    // an unrelated machine and peer must not be touched
    const { newKeyLine } = await import('./fixtures/gate-harness.mjs');
    ok(cli(E, ['peer', 'add', 'laptop', '--ai-key', newKeyLine('laptop'), '--caps', 'full']));
    addMachines(E, { id: 'gpu1', name: 'gpu1', os: 'linux', routes: [{ host: '192.0.2.10', port: 22, user: 'alice' }], hostKey: null, notes: '' });

    // the installer is run again with another id
    ok(cli(E, ['gate', 'init', '--id', 'new-name']));
    const r = ok(cli(E, ['init', '--id', 'new-name', '--no-admin', '--self']));
    assert.match(r.stdout, /原来的「old-name」已改名为「new-name」/);

    const peers = peersOf(E);
    assert.deepEqual(peers.map((p) => p.id).sort(), ['laptop', 'new-name']);
    const self = peers.find((p) => p.id === 'new-name');
    assert.equal(self.caps.run, 'deny');
    assert.equal(self.caps.read, 'auto');
    assert.equal(self.note, 'kept');
    const ak = fs.readFileSync(E.authKeys, 'utf8');
    assert.match(ak, /--peer new-name --key ai/);
    assert.doesNotMatch(ak, /--peer old-name/);

    const machines = machinesOf(E);
    assert.deepEqual(machines.map((m) => m.id).sort(), ['gpu1', 'new-name']);
    const me = machines.find((m) => m.id === 'new-name');
    assert.equal(me.notes, 'my own box');
    assert.equal(me.hostKey, hostKey);
    const kh = fs.readFileSync(path.join(E.bhome, 'known_hosts'), 'utf8');
    assert.ok(kh.includes('bunshin-new-name '));
    assert.ok(!kh.includes('bunshin-old-name '));
  } finally {
    E.cleanup();
  }
});

test('init --self again leaves other loopback entries with the same host key alone', { skip }, async () => {
  // Another account on this computer and a tunnel to a local port share this sshd's host key
  // and a loopback route; they are not the self entry, and the installers run `init --self`
  // on every install and repair.
  const { E, hostKey } = await newInstall('bt-init-loopback-');
  const { E: F, hostKey: hostKeyF } = await newInstall('bt-init-loopback2-');
  try {
    const others = (key, me) => [
      { id: 'sandbox', name: 'sandbox', os: 'linux', routes: [{ host: '127.0.0.1', port: 2301, user: `${me}-sandbox` }], hostKey: key, notes: 'other account' },
      { id: 'tunnel', name: 'tunnel', os: 'linux', routes: [{ host: 'localhost', port: 2222, user: me }], hostKey: key, notes: 'tunnel' },
    ];
    const kept = (machines) => {
      const sandbox = machines.find((m) => m.id === 'sandbox');
      const tunnel = machines.find((m) => m.id === 'tunnel');
      assert.equal(sandbox?.notes, 'other account');
      assert.equal(tunnel?.notes, 'tunnel');
      assert.equal(tunnel.routes[0].port, 2222);
    };

    // with a gate
    ok(cli(E, ['gate', 'init', '--id', 'box1']));
    ok(cli(E, ['init', '--id', 'box1', '--no-admin', '--self']));
    const me = machinesOf(E)[0].routes[0].user;
    addMachines(E, ...others(hostKey, me));
    const r = ok(cli(E, ['init', '--no-admin', '--self', '--json']));
    assert.equal(JSON.parse(r.stdout).self.renamedFrom, null);
    assert.deepEqual(machinesOf(E).map((m) => m.id).sort(), ['box1', 'sandbox', 'tunnel']);
    kept(machinesOf(E));
    // and when the id changed: only the old self entry is renamed
    ok(cli(E, ['gate', 'init', '--id', 'box2']));
    const r2 = ok(cli(E, ['init', '--id', 'box2', '--no-admin', '--self', '--json']));
    assert.equal(JSON.parse(r2.stdout).self.renamedFrom, 'box1');
    assert.deepEqual(machinesOf(E).map((m) => m.id).sort(), ['box2', 'sandbox', 'tunnel']);
    kept(machinesOf(E));

    // without a gate: the loopback rule needs this user and this sshd port
    ok(cli(F, ['init', '--id', 'solo1', '--no-admin', '--self']));
    const meF = machinesOf(F)[0].routes[0].user;
    addMachines(F, ...others(hostKeyF, meF));
    const r3 = ok(cli(F, ['init', '--no-admin', '--self', '--json']));
    assert.equal(JSON.parse(r3.stdout).self.renamedFrom, null);
    assert.doesNotMatch(ok(cli(F, ['init', '--no-admin', '--self'])).stdout, /改名/);
    assert.deepEqual(machinesOf(F).map((m) => m.id).sort(), ['sandbox', 'solo1', 'tunnel']);
    kept(machinesOf(F));
    // the id changes: the old self entry (and only it) is renamed, its notes kept
    ok(cli(F, ['machine', 'set', 'solo1', '--notes', 'my own box']));
    const r4 = ok(cli(F, ['init', '--id', 'solo2', '--no-admin', '--self', '--json']));
    assert.equal(JSON.parse(r4.stdout).self.renamedFrom, 'solo1');
    const after = machinesOf(F);
    assert.deepEqual(after.map((m) => m.id).sort(), ['sandbox', 'solo2', 'tunnel']);
    assert.equal(after.find((m) => m.id === 'solo2').notes, 'my own box');
    kept(after);
  } finally {
    E.cleanup();
    F.cleanup();
  }
});

test('gate data this terminal may not write: init prints the command for an elevated terminal',{ skip: skip || !notRoot }, async () => {
  const { E } = await newInstall('bt-init-denied-');
  try {
    ok(cli(E, ['gate', 'init', '--id', 'box1']));
    ok(cli(E, ['init', '--id', 'box1', '--no-admin', '--self']));
    fs.chmodSync(E.gate, 0o000);
    let r;
    try {
      r = cli(E, ['init', '--passphrase-env', 'TP'], { TP: 'pw' });
    } finally {
      fs.chmodSync(E.gate, 0o700);
    }
    assert.equal(r.status, 0, r.stderr);
    const adminPub = fs.readFileSync(path.join(E.bhome, 'keys', 'admin.pub'), 'utf8');
    assert.match(r.stdout, /以管理员身份运行/);
    const m = /^\s+(\S+) peer set box1 --admin-key "(ssh-ed25519 \S+) bunshin-admin"$/m.exec(r.stdout);
    assert.ok(m, r.stdout);
    assert.equal(m[2], body(adminPub));
    assert.ok(!peersOf(E)[0].keys.admin, 'nothing was written');
    // the printed command does what it says
    ok(cli(E, ['peer', 'set', 'box1', '--admin-key', `${m[2]} bunshin-admin`]));
    assert.equal(JSON.parse(ok(cli(E, ['init', '--json'])).stdout).selfAdminKey, 'present');
  } finally {
    E.cleanup();
  }
});
