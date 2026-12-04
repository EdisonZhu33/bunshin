// Accessor-only onboarding (CONTRACTS §P): a code made on the machine that will be accessed;
// the machine that joins with it only connects out (no gate, no sshd, nobody's key on it).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addMachines, cli, installEnv, localMachine, readJsonFile, writeHostKey, REPO } from './fixtures/ops-helpers.mjs';
import { decodeCode, encodeCode } from '../src/core/pairing.js';
import { pairCommands, RAW_BASE } from '../src/ops/pair.js';
import { SECTIONS } from '../src/cli/help.js';

const skip = process.platform === 'win32';
const STUB_SSH = fileURLToPath(new URL('./fixtures/cli-stub-manage-ssh.mjs', import.meta.url));
const ok = (r) => {
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r;
};
const body = (line) => line.trim().split(/\s+/).slice(0, 2).join(' ');
const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/** The target: a gate, a host key and an sshd port; no client home. */
async function newTarget(prefix, id, port) {
  const T = installEnv(prefix);
  const hostKey = await writeHostKey(path.join(T.root, 'etc', 'hk.pub'));
  Object.assign(T.env, { BUNSHIN_SSHD_HOST_KEY: path.join(T.root, 'etc', 'hk.pub'), BUNSHIN_SSHD_PORT: String(port) });
  ok(cli(T, ['gate', 'init', '--id', id, '--name', 'GPU box']));
  return { T, hostKey };
}

/** `joinPair` as installation J in a child, the target reached over the local transport. */
function joinAs(J, code, T, opts = {}) {
  const override = { transport: 'local', local: { gateDir: T.gate, home: T.bhome, root: T.broot, runDir: T.run, env: { HOME: T.home, USERPROFILE: T.home, BUNSHIN_AUTHORIZED_KEYS: T.authKeys } } };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { joinPair } from ${JSON.stringify(path.join(REPO, 'src', 'ops', 'pair.js'))};
    try {
      const r = await joinPair(${JSON.stringify(code)}, { ...${JSON.stringify(opts)}, masterOverride: ${JSON.stringify(override)} });
      process.stdout.write(JSON.stringify(r));
    } catch (e) { process.stdout.write(JSON.stringify({ error: e.message, code: e.code })); process.exitCode = 1; }
  `], { env: J.env, encoding: 'utf8', timeout: 60000, cwd: REPO });
  let out = {};
  try {
    out = JSON.parse(r.stdout);
  } catch { /* reported through status */ }
  return { status: r.status, out, raw: r.stdout + r.stderr };
}

test('accessor commands: join, install-then-join one-liners, offline alternative', () => {
  const c = pairCommands('bunshin1.X', { accessor: true });
  assert.equal(c.join, 'bunshin pair join bunshin1.X');
  assert.equal(c.linux, `curl -fsSL ${RAW_BASE}/install.sh | sh && ~/.local/bin/bunshin pair join bunshin1.X`);
  // install.ps1 in client-only mode ($cl=1): no sshd, no gate; it joins with the code itself (see ops-pair)
  assert.equal(c.windows, `$c='bunshin1.X'; $cl=1; irm ${RAW_BASE}/install.ps1 | iex`);
  assert.doesNotMatch(c.linux, /--pair|\$c=/, 'the installer is not told to join as a target');
  assert.match(c.offline, /install\/install\.sh --from-dir \./);
  assert.match(c.offline, /-ClientOnly -Pair bunshin1\.X/);
  assert.match(c.offline, /bunshin pair join bunshin1\.X/);
  const m = pairCommands('bunshin1.X', { accessor: true, baseUrl: 'https://mirror.example.com/i' });
  assert.ok(m.linux.startsWith('curl -fsSL https://mirror.example.com/i/install.sh | BUNSHIN_INSTALL_BASE=https://mirror.example.com/i sh && '));
});

test('pair create --accessor: the help text names the default the code applies (full)', () => {
  // The test below checks that an accessor code made without --caps grants run=auto (full);
  // the help once said "默认 none", which would make people grant more than they meant to.
  const line = SECTIONS.pair.split('\n').find((l) => l.trim().startsWith('--accessor '));
  assert.ok(line, 'the --accessor option line exists');
  assert.match(line, /不写时为 full/);
  assert.doesNotMatch(line, /默认 none/);
});

test('pair create --accessor: needs a gate, makes an accessor record, never grants manage', { skip, timeout: 60000 }, async () => {
  const { T, hostKey } = await newTarget('bt-acc-create-', 'gpu1', 2401);
  const N = installEnv('bt-acc-nogate-');
  try {
    let r = ok(cli(T, ['pair', 'create', '--accessor', '--json']));
    const made = JSON.parse(r.stdout);
    assert.equal(made.kind, 'accessor');
    assert.equal(made.via, 'local');
    const d = decodeCode(made.code);
    assert.equal(d.kind, 'accessor');
    assert.equal(d.m.id, 'gpu1');
    assert.equal(d.m.name, 'GPU box');
    assert.equal(d.m.hostKey, hostKey);
    assert.equal(d.m.keys, undefined);
    assert.ok(d.m.user);
    assert.ok(d.m.routes.length > 0 && d.m.routes.every((x) => x.port === 2401 && !x.jump && !x.via));
    const rec = readJsonFile(path.join(T.gate, 'pair', `${d.t}.json`));
    assert.equal(rec.kind, 'accessor');
    assert.equal(rec.caps.run, 'auto');
    assert.equal(rec.caps.manage, 'deny');
    assert.match(fs.readFileSync(T.authKeys, 'utf8'), new RegExp(`gate --pair ${d.t}"`));
    // the text for people names the other side's command and the offline way
    r = ok(cli(T, ['pair', 'create', '--accessor', '--caps', 'readonly']));
    assert.match(r.stdout, /bunshin pair join bunshin1\./);
    assert.match(r.stdout, /不联网下载的做法/);
    assert.match(r.stdout, /不需要开 SSH 服务/);
    // Windows: the client-only installer one-liner, which never opens this machine's side
    assert.match(r.stdout, /还没装的 Windows（以管理员身份打开 PowerShell；只装访问别人用的部分，不开 SSH 服务）：\n {4}\$c='bunshin1\.[A-Za-z0-9_-]+'; \$cl=1; irm .*install\.ps1 \| iex\n/);

    // management is never handed out by a code
    r = ok(cli(T, ['pair', 'create', '--accessor', '--caps', 'full+manage', '--json']));
    const full = JSON.parse(r.stdout);
    assert.equal(full.caps.manage, 'deny');
    assert.equal(readJsonFile(path.join(T.gate, 'pair', `${decodeCode(full.code).t}.json`)).caps.manage, 'deny');
    r = ok(cli(T, ['pair', 'create', '--accessor', '--caps', 'readonly,manage=auto', '--json']));
    assert.equal(JSON.parse(r.stdout).caps.manage, 'deny');
    assert.equal(JSON.parse(r.stdout).caps.run, 'deny');
    assert.equal(cli(T, ['pair', 'create', '--accessor', '--caps', 'fly=auto']).status, 2);

    // no gate here: nothing to give access to
    r = cli(N, ['pair', 'create', '--accessor']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not set up to be accessed/);
  } finally {
    T.cleanup();
    N.cleanup();
  }
});

test('pair join with an accessor code: client home with an ai key only, target pinned, peer with the code caps', { skip, timeout: 120000 }, async () => {
  const { T, hostKey } = await newTarget('bt-acc-t-', 'gpu1', 2402);
  const J = installEnv('bt-acc-j-');
  try {
    const made = JSON.parse(ok(cli(T, ['pair', 'create', '--accessor', '--caps', 'full+manage', '--json'])).stdout);
    const d = decodeCode(made.code);
    assert.ok(!fs.existsSync(J.bhome), 'the joiner starts with nothing');

    const j = joinAs(J, made.code, T);
    assert.equal(j.status, 0, j.raw);
    assert.equal(j.out.kind, 'accessor');
    assert.equal(j.out.targetId, 'gpu1');

    // joiner: a client home with only an ai key, the target with its pinned host key, no gate
    const config = readJsonFile(path.join(J.bhome, 'config.json'));
    assert.equal(j.out.machineId, config.machineId);
    assert.ok(fs.existsSync(path.join(J.bhome, 'keys', 'ai.pub')));
    assert.ok(!fs.existsSync(path.join(J.bhome, 'keys', 'admin.pem')));
    assert.ok(!fs.existsSync(path.join(J.bhome, 'keys', 'admin.pub')));
    const machines = readJsonFile(path.join(J.bhome, 'machines.json')).machines;
    assert.equal(machines.length, 1);
    assert.equal(machines[0].id, 'gpu1');
    assert.equal(machines[0].name, 'GPU box');
    assert.equal(machines[0].hostKey, hostKey);
    assert.deepEqual(machines[0].routes, d.m.routes.map((r) => ({ host: r.host, port: 2402, user: d.m.user })));
    assert.ok(fs.readFileSync(path.join(J.bhome, 'known_hosts'), 'utf8').includes(`bunshin-gpu1 ${hostKey}`));
    assert.ok(!fs.existsSync(J.gate), 'no gate directory on the joiner');
    assert.ok(!fs.existsSync(J.authKeys), 'nobody got a key on the joiner');

    // target: the peer with the code's caps (no manage), and no machine entry
    const peers = readJsonFile(path.join(T.gate, 'peers.json')).peers;
    assert.equal(peers.length, 1);
    assert.equal(peers[0].id, config.machineId);
    assert.equal(body(peers[0].keys.ai), body(fs.readFileSync(path.join(J.bhome, 'keys', 'ai.pub'), 'utf8')));
    assert.ok(!peers[0].keys.admin);
    assert.equal(peers[0].caps.run, 'auto');
    assert.equal(peers[0].caps.manage, 'deny');
    assert.ok(!fs.existsSync(path.join(T.bhome, 'machines.json')), 'the target records no machine');
    const ak = fs.readFileSync(T.authKeys, 'utf8');
    assert.ok(ak.includes(`--peer ${config.machineId} --key ai`));
    assert.ok(!ak.includes('--pair'), 'the pairing line is gone');

    // hello from the joiner works (the same gate, reached over the local transport)
    addMachines(J, localMachine(T, { id: 'gpuloc', peer: config.machineId }));
    const hello = JSON.parse(ok(cli(J, ['hello', 'gpuloc', '--json'])).stdout);
    assert.equal(hello.ok, true);
    assert.equal(hello.machineId, 'gpu1');
    assert.equal(hello.peer, config.machineId);
    assert.equal(hello.caps.run, 'auto');
    assert.equal(hello.caps.manage, 'deny');

    // a code works once
    const K = installEnv('bt-acc-k-');
    try {
      const again = joinAs(K, made.code, T);
      assert.equal(again.status, 1, again.raw);
      assert.match(again.out.error, /refused the pairing/);
      // a refused joiner keeps its new home, but learns no machine
      assert.deepEqual(readJsonFile(path.join(K.bhome, 'machines.json')).machines, []);
    } finally {
      K.cleanup();
    }
    assert.equal(readJsonFile(path.join(T.gate, 'peers.json')).peers.length, 1);
  } finally {
    T.cleanup();
    J.cleanup();
  }
});

test('accessor join, joiner side: what is sent, and an existing machine id with another host key', { skip, timeout: 60000 }, async () => {
  // The pairing line is played by a stub, so this test does not depend on the gate's handler.
  const J = installEnv('bt-acc-stub-');
  const log = path.join(J.root, 'stub.log');
  const replies = path.join(J.root, 'replies.json');
  const hk1 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
  const hk2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDEVFDqHFUTOu6Ccs3KPMR5Pe7ptfO/8mPo7NMdtDnn7';
  const code = (hostKey, token = 'd'.repeat(32)) => encodeCode({
    v: 1, t: token, s: Buffer.alloc(32, 5).toString('base64'), e: Math.floor(Date.now() / 1000) + 600, k: 'a',
    m: { id: 'gpu9', name: 'GPU nine', os: 'linux', user: 'alice', routes: [{ host: '192.0.2.40', port: 2200 }, { host: '198.51.100.9', port: 2200 }], hostKey },
  });
  const env = { BUNSHIN_SSH: STUB_SSH, STUB_MANAGE_LOG: log, STUB_MANAGE_REPLIES: replies };
  try {
    fs.writeFileSync(replies, JSON.stringify({ pair: { ok: true, kind: 'accessor', machine: { id: 'gpu9', name: 'GPU nine', os: 'linux' } } }));
    let r = ok(cli(J, ['pair', 'join', code(hk1), '--json'], env));
    assert.equal(JSON.parse(r.stdout).targetId, 'gpu9');
    const sent = readLog(log).filter((e) => e.mode === 'pair');
    assert.equal(sent.length, 1);
    const config = readJsonFile(path.join(J.bhome, 'config.json'));
    assert.deepEqual(Object.keys(sent[0].arg).sort(), ['id', 'keys', 'kind', 'name', 'os']);
    assert.equal(sent[0].arg.kind, 'accessor');
    assert.equal(sent[0].arg.id, config.machineId);
    assert.deepEqual(Object.keys(sent[0].arg.keys), ['ai']);
    assert.equal(body(sent[0].arg.keys.ai), body(fs.readFileSync(path.join(J.bhome, 'keys', 'ai.pub'), 'utf8')));
    let m = readJsonFile(path.join(J.bhome, 'machines.json')).machines;
    assert.deepEqual(m[0].routes, [{ host: '192.0.2.40', port: 2200, user: 'alice' }, { host: '198.51.100.9', port: 2200, user: 'alice' }]);
    assert.equal(m[0].hostKey, hk1);
    assert.ok(!fs.existsSync(J.gate));

    // the same id with another host key: refused before anything is sent, unless --replace
    fs.rmSync(log);
    r = cli(J, ['pair', 'join', code(hk2, 'e'.repeat(32))], env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /already in this machine's list with a different host key/);
    assert.match(r.stderr, /--replace/);
    assert.equal(readLog(log).length, 0);
    assert.equal(readJsonFile(path.join(J.bhome, 'machines.json')).machines[0].hostKey, hk1);
    r = ok(cli(J, ['pair', 'join', code(hk2, 'e'.repeat(32)), '--replace'], env));
    assert.match(r.stdout, /本机现在可以访问 GPU nine（gpu9）/);
    m = readJsonFile(path.join(J.bhome, 'machines.json')).machines;
    assert.equal(m.length, 1);
    assert.equal(m[0].hostKey, hk2);

    // a target that answers like a join master (too old): nothing is recorded
    const J2 = installEnv('bt-acc-stub2-');
    try {
      fs.writeFileSync(replies, JSON.stringify({ pair: { ok: true, masterId: 'gpu9' } }));
      r = cli(J2, ['pair', 'join', code(hk1, 'f'.repeat(32))], env);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /update bunshin on gpu9/);
      assert.deepEqual(readJsonFile(path.join(J2.bhome, 'machines.json')).machines, []);
      // refused: the reason and the code are passed on
      fs.writeFileSync(replies, JSON.stringify({ pair: { ok: false, error: 'This pairing code was already used; create a new one.', code: 'E_USED' } }));
      r = cli(J2, ['pair', 'join', code(hk1, 'f'.repeat(32))], env);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /already used/);
      assert.deepEqual(readJsonFile(path.join(J2.bhome, 'machines.json')).machines, []);
    } finally {
      J2.cleanup();
    }
  } finally {
    J.cleanup();
  }
});
