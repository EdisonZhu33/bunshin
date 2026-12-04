// The doctor (src/gateway/doctor.js): every line is the result of a check that was really
// made. Local checks run against a temp tree with replaced inputs (Node version, gate access,
// disk, launcher, engine); machine checks run against the stub gate and the loop ssh.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupGatewayEnv, pubLine } from './fixtures/gw-env.mjs';
import { installFakeEngine } from './fixtures/gate-harness.mjs';
import { initClient, readClientKeys, loadConfig } from '../src/core/clientstore.js';
import { upsertPeer, removePeer, gatePaths, gateAccess } from '../src/core/gatestore.js';
import { engineEntry, engineEnv } from '../src/gate/engine.js';
import { ENGINE } from '../src/core/version.js';
import { clearHelloCache } from '../src/gateway/conn.js';
import {
  runDoctor, formatDoctor, localChecks, machineChecks, probeEngine, runLauncher, nodeOlderThan,
} from '../src/gateway/doctor.js';
import { ENGINE_MARKER, writeEngineMarker, shippedLockSha256 } from '../src/ops/engine.js';

const skip = process.platform === 'win32';
const env = setupGatewayEnv('bt-gwdoc-');
after(() => env.cleanup());
const LOOP_SSH = fileURLToPath(new URL('./fixtures/loop-ssh.mjs', import.meta.url));
const DEV_LAUNCHER = fileURLToPath(new URL('../bin/bunshin', import.meta.url));

/** Collect the lines of a check function. */
async function collect(fn, ...args) {
  const lines = [];
  await fn(...args.slice(0, -1), (level, text, hint) => lines.push({ level, text, hint }), args[args.length - 1]);
  return lines;
}
const local = (deps = {}) => collect(localChecks, {
  // Not what these tests look at, and slow or machine-dependent when real:
  runLauncher: async () => ({ ok: true }),
  probeEngine: async () => ({ ok: true, ms: 5, tools: 24, download: null }),
  enginePinned: () => true,
  statfs: () => ({ bsize: 4096, blocks: 1e9, bavail: 5e7 }),
  ...deps,
});
const machine = (m, deps = {}) => collect(machineChecks, m, deps);
const find = (lines, re) => lines.find((l) => re.test(`${l.level} ${l.text}`));
const all = (lines) => lines.map((l) => `${l.level} ${l.text}${l.hint ? ` -> ${l.hint}` : ''}`).join('\n');

test('nodeOlderThan', () => {
  assert.equal(nodeOlderThan('v22.11.0', [22, 12, 0]), true);
  assert.equal(nodeOlderThan('v22.12.0', [22, 12, 0]), false);
  assert.equal(nodeOlderThan('22.12.1', [22, 12, 0]), false);
  assert.equal(nodeOlderThan('v20.19.5', [22, 12, 0]), true);
  assert.equal(nodeOlderThan('v24.0.0', [22, 12, 0]), false);
  assert.equal(nodeOlderThan('v9.99.99', [20, 0, 0]), true);
  assert.equal(nodeOlderThan('', [22, 12, 0]), false, 'unknown is not reported as old');
  assert.equal(nodeOlderThan(undefined, [22, 12, 0]), false);
});

test('local Node: fine, too old for the tool engine, too old for bunshin', { skip }, async () => {
  assert.ok(find(await local({ nodeVersion: 'v22.12.0' }), /^OK node v22\.12\.0 /));
  const warn = find(await local({ nodeVersion: 'v22.11.0' }), /node v22\.11\.0/);
  assert.equal(warn.level, 'WARN');
  assert.match(warn.text, /older than 22\.12\.0: bunshin runs, but the tool engine \(file tools\) needs 22\.12 or newer/);
  assert.match(warn.hint, /installer/);
  assert.equal(find(await local({ nodeVersion: 'v20.5.0' }), /node v20\.5\.0/).level, 'WARN');
  const fail = find(await local({ nodeVersion: 'v18.20.4' }), /node v18\.20\.4/);
  assert.equal(fail.level, 'FAIL');
});

test('gate data this terminal cannot read is not reported as "no gate"', { skip }, async () => {
  const denied = await local({ gateAccess: () => 'denied', windows: true });
  const line = find(denied, /^WARN gate /);
  assert.match(line.text, /exists but this terminal cannot read it/);
  assert.match(line.hint, /elevated terminal/);
  assert.ok(!find(denied, /gate role not set up/), all(denied));
  assert.match(line.text, /the gate, engine and desktop helper were not checked/);
  assert.ok(!find(denied.filter((l) => l !== line), /engine|launcher|authorized_keys|desktop helper/), 'nothing is claimed about what could not be looked at');
  assert.match(find(await local({ gateAccess: () => 'denied', windows: false }), /^WARN gate /).hint, /account that owns the gate data/);
  const missing = await local({ gateAccess: () => 'missing' });
  assert.ok(find(missing, /^OK gate role not set up/));
  assert.ok(!find(missing, /cannot read/));
  // the real check on a directory without permissions (root can read anything: skipped there)
  if (process.getuid?.() !== 0) {
    const dir = gatePaths().dir;
    fs.chmodSync(dir, 0o000);
    try {
      assert.equal(gateAccess(), 'denied');
      const real = await local({ gateAccess: undefined });
      assert.ok(find(real, /^WARN gate .* exists but this terminal cannot read it/), all(real));
      assert.ok(!find(real, /gate role not set up/));
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  }
  assert.ok(find(await local({ gateAccess: undefined }), /^OK gate .*\(machine id tgate, \d+ peer\(s\)\)/));
});

test('launcher: a file that cannot be executed fails every connection, and the doctor says so', { skip }, async () => {
  const bin = path.join(env.root, 'launchers');
  fs.mkdirSync(bin, { recursive: true });
  const good = path.join(bin, 'good');
  fs.writeFileSync(good, '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 });
  const noexec = path.join(bin, 'noexec');
  fs.writeFileSync(noexec, '#!/bin/sh\necho 0.1.0\n', { mode: 0o644 });
  const broken = path.join(bin, 'broken');
  fs.writeFileSync(broken, '#!/bin/sh\necho "node: not found" >&2\nexit 127\n', { mode: 0o755 });
  // Some systems mount the temp directory noexec: then even the good script cannot be started
  // there, which is the very case the check exists for.
  let tempRuns = true;
  try {
    execFileSync(good, ['version'], { stdio: 'ignore' });
  } catch {
    tempRuns = false;
  }
  if (tempRuns) {
    assert.deepEqual(await runLauncher(good), { ok: true });
    assert.match((await runLauncher(broken)).error, /node: not found/);
  } else {
    assert.match((await runLauncher(good)).error, /mounted noexec/);
  }
  const r = await runLauncher(noexec);
  assert.equal(r.ok, false);
  assert.match(r.error, /permission denied: it is not executable, or its directory is mounted noexec/);
  assert.match((await runLauncher(path.join(bin, 'missing'))).error, /does not exist/);
  // the launcher of this checkout runs (`bunshin version` against the temp tree)
  assert.deepEqual(await runLauncher(DEV_LAUNCHER), { ok: true });
  // through the doctor, with the real check
  const old = process.env.BUNSHIN_LAUNCHER;
  process.env.BUNSHIN_LAUNCHER = noexec;
  try {
    const lines = await local({ runLauncher: undefined });
    const fail = find(lines, /^FAIL launcher /);
    assert.ok(fail, all(lines));
    assert.match(fail.text, /noexec cannot be executed \(permission denied.*\): every ssh connection to this machine starts it and will fail/);
    assert.match(fail.hint, /noexec/);
    process.env.BUNSHIN_LAUNCHER = DEV_LAUNCHER;
    assert.ok(find(await local({ runLauncher: undefined }), /^OK launcher runs \(.*bunshin\)/));
  } finally {
    if (old === undefined) delete process.env.BUNSHIN_LAUNCHER;
    else process.env.BUNSHIN_LAUNCHER = old;
  }
});

test('local disk: free space of the directories bunshin writes to', { skip }, async () => {
  const seen = [];
  const low = await local({ statfs: (dir) => {
    seen.push(dir);
    return { bsize: 4096, blocks: 1e8, bavail: 100000 };
  } });
  const warn = find(low, /^WARN disk: /);
  assert.match(warn.text, /only 0\.4 GB free where the .*gate data.* live/);
  assert.ok(seen.includes(gatePaths().dir));
  assert.ok(find(await local({ statfs: () => ({ bsize: 4096, blocks: 1e9, bavail: 5e7 }) }), /^OK disk: 190\.7 GB free \(/));
  // two volumes: each its own line
  const two = await local({ statfs: (dir) => (dir === gatePaths().dir ? { bsize: 4096, blocks: 5e6, bavail: 1000 } : { bsize: 4096, blocks: 1e9, bavail: 5e7 }) });
  assert.match(find(two, /^WARN disk: /).text, /only 0\.0 GB free where the gate data lives/);
  assert.ok(find(two, /^OK disk: /));
  // a platform without statfs, or a failing call: no line at all
  assert.ok(!find(await local({ statfs: null }), /disk/));
  assert.ok(!find(await local({ statfs: () => {
    throw new Error('ENOSYS');
  } }), /disk/));
  // the real call works here
  assert.ok(find(await local({ statfs: fs.statfsSync }), /disk: /));
});

test('engine: pinned lockfile, start, telemetry and downloads are each really looked at', { skip }, async () => {
  // not installed: FAIL, and nothing is claimed about a start
  const none = await local({ probeEngine: undefined, enginePinned: undefined });
  assert.ok(find(none, /^FAIL engine not installed/));
  assert.ok(!find(none, /engine starts/));
  installFakeEngine(env.engine);
  const ok = await local();
  assert.ok(find(ok, new RegExp(`^OK engine ${ENGINE.pkg.replace('/', '\\/')}@${ENGINE.version.replaceAll('.', '\\.')}`)), all(ok));
  assert.ok(find(ok, /^OK engine starts \(initialize 5 ms, 24 tools\)/));
  assert.ok(find(ok, /^OK engine telemetry off, no browser download \(checked: engine environment, preload hook, a test start\)/));
  assert.equal(engineEnv({}).PUPPETEER_SKIP_DOWNLOAD, undefined, 'the real engine environment has no PUPPETEER_SKIP_DOWNLOAD, and doctor is OK with it');
  assert.ok(!find(ok, /pinned/));
  // installed some other way than from the lockfile
  const loose = find(await local({ enginePinned: () => false }), /pinned/);
  assert.equal(loose.level, 'WARN');
  assert.match(loose.text, /engine dependencies were not installed from the pinned lockfile; run "bunshin engine install --force"/);
  assert.ok(!find(await local({ enginePinned: () => null }), /pinned/), 'a build that cannot tell says nothing');
  // the environment the gate hands the engine
  const noEnv = find(await local({ engineEnv: () => ({}) }), /engine telemetry/);
  assert.equal(noEnv.level, 'FAIL');
  assert.match(noEnv.text, /lacks DESKTOP_COMMANDER_DISABLE_TELEMETRY=1/);
  assert.match(noEnv.text, /DC_FLAG_URL is not local/);
  assert.doesNotMatch(noEnv.text, /PUPPETEER_SKIP_DOWNLOAD/, 'the gate does not set it on purpose');
  const remoteFlags = find(await local({ engineEnv: (b) => ({ ...engineEnv(b), DC_FLAG_URL: 'https://example.com/flags.json' }) }), /engine telemetry/);
  assert.equal(remoteFlags.level, 'FAIL');
  assert.doesNotMatch(remoteFlags.text, /lacks/);
  // the hook file is gone
  const noHook = find(await local({ hookFiles: [path.join(env.root, 'engine-hooks.js')] }), /engine telemetry/);
  assert.equal(noHook.level, 'FAIL');
  assert.match(noHook.text, /engine-hooks\.js is missing/);
  // a download directory showed up during the test start
  const dl = find(await local({ probeEngine: async () => ({ ok: true, ms: 5, tools: 24, download: '/home/alice/.cache/puppeteer' }) }), /engine telemetry/);
  assert.equal(dl.level, 'FAIL');
  assert.match(dl.text, /a browser download directory appeared while the engine started \(\/home\/alice\/\.cache\/puppeteer\)/);
  // an engine that does not start
  const dead = await local({ probeEngine: async () => ({ ok: false, error: 'exit 1' }) });
  assert.ok(find(dead, /^FAIL engine does not start: exit 1/));
  assert.match(find(dead, /engine telemetry/).text, /checked: engine environment, preload hook\)$/);
});

test('an engine that was not installed from the shipped lockfile is reported', { skip }, async () => {
  const pinnedLine = async () => find(await local({ enginePinned: undefined }), /pinned/);
  // the fake engine was copied in by hand: no install marker
  assert.equal(fs.existsSync(path.join(env.engine, ENGINE_MARKER)), false);
  const none = await pinnedLine();
  assert.equal(none.level, 'WARN');
  assert.equal(none.text, 'engine dependencies were not installed from the pinned lockfile; run "bunshin engine install --force"');
  // installed from a tarball or with another lockfile
  writeEngineMarker(env.engine, { version: ENGINE.version, lockSha256: null });
  assert.equal((await pinnedLine()).level, 'WARN');
  writeEngineMarker(env.engine, { version: ENGINE.version, lockSha256: 'f'.repeat(64) });
  assert.equal((await pinnedLine()).level, 'WARN');
  // installed from the lockfile of this app
  assert.match(shippedLockSha256(), /^[0-9a-f]{64}$/);
  writeEngineMarker(env.engine, { version: ENGINE.version, lockSha256: shippedLockSha256() });
  assert.equal(await pinnedLine(), undefined);
  fs.rmSync(path.join(env.engine, ENGINE_MARKER));
});

test('probeEngine sees a browser download directory that appears after the engine started', { skip }, async () => {
  // the fake engine downloads nothing
  const quiet = await probeEngine({ dir: env.engine, home: env.home, settleMs: 300 });
  assert.equal(quiet.ok, true, quiet.error);
  assert.equal(quiet.download, null);
  assert.ok(quiet.tools >= 4);
  // an engine that does what the real one does unhindered: after `initialized` it makes its cache
  const dir = path.join(env.root, 'engine-dl');
  const entry = engineEntry(dir);
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(entry), '..', 'package.json'), JSON.stringify({ name: ENGINE.pkg, version: ENGINE.version, type: 'module' }));
  fs.writeFileSync(entry, `
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import readline from 'node:readline';
    const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    readline.createInterface({ input: process.stdin }).on('line', (l) => {
      const m = JSON.parse(l);
      if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'dl', version: '0' } } });
      else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [] } });
      else if (m.method === 'notifications/initialized') setTimeout(() => fs.mkdirSync(path.join(os.homedir(), '.claude-server-commander', 'puppeteer-cache', 'chrome'), { recursive: true }), 150);
    });
  `);
  const noisy = await probeEngine({ dir, home: env.home, settleMs: 3000 });
  assert.equal(noisy.ok, true, noisy.error);
  assert.equal(noisy.download, path.join(env.home, '.claude-server-commander', 'puppeteer-cache'));
  // a cache that was already there and does not change is not news
  const again = await probeEngine({ dir: env.engine, home: env.home, settleMs: 300 });
  assert.equal(again.download, null);
  assert.deepEqual(await probeEngine({ dir: path.join(env.root, 'no-engine') }), { ok: false, error: 'not installed' });
});

test('management key: this machine\'s own entry on its gate', { skip }, async () => {
  initClient({ id: 'me', name: 'me', passphrase: 'pw-for-test' });
  const mine = readClientKeys().admin;
  assert.equal(loadConfig().machineId, 'me');
  assert.ok(!find(await local(), /management key/), 'no own entry: nothing to say');
  // the entry exists without a management key (installed before a passphrase was set)
  upsertPeer({ id: 'me', name: 'me', keys: { ai: readClientKeys().ai }, caps: 'full' });
  const none = find(await local(), /management key/);
  assert.equal(none.level, 'WARN');
  assert.match(none.text, /own entry on its gate \(peer me\) has no management key: it cannot be managed from here/);
  assert.match(none.hint, /`bunshin init --self`/);
  // Windows: elevated, with the full path of the launcher
  const win = find(await local({ windows: true }), /management key/);
  assert.match(win.hint, /^Run in an elevated terminal: `\S*bunshin(\.cmd)? init --self`\.$/);
  assert.ok(win.hint.includes(DEV_LAUNCHER) || /[\\/]bin[\\/]bunshin/.test(win.hint), 'the full path of the launcher');
  // another key
  upsertPeer({ id: 'me', name: 'me', keys: { ai: readClientKeys().ai, admin: pubLine('bunshin:other:admin') }, caps: 'full' });
  const other = find(await local(), /management key/);
  assert.match(other.text, /has another management key/);
  assert.ok(other.hint.includes(`bunshin peer set me --admin-key "${mine.split(' ').slice(0, 2).join(' ')} bunshin-admin"`), other.hint);
  // the right key: no line
  upsertPeer({ id: 'me', name: 'me', keys: { ai: readClientKeys().ai, admin: mine }, caps: 'full' });
  assert.ok(!find(await local(), /management key/));
  removePeer('me');
});

// ---- machines ----

test('a machine\'s hello: old Node, a gate that is not elevated', { skip }, async () => {
  const stub = (extra) => ({ id: 'w1', name: 'w1', os: 'windows', transport: 'local', local: env.local('master', { STUB_GATE_HELLO_EXTRA: JSON.stringify(extra) }) });
  const lines = await machine(stub({ os: 'windows', node: 'v20.11.1', service: { elevated: false }, desktop: { available: true, user: 'alice' } }));
  const node = find(lines, /Node\.js/);
  assert.equal(node.level, 'WARN');
  assert.match(node.text, /^w1: Node\.js v20\.11\.1 there is older than 22\.12\.0: bunshin runs, but the tool engine \(file tools\) needs 22\.12 or newer$/);
  assert.match(node.hint, /installer on w1/);
  const el = find(lines, /elevated/);
  assert.equal(el.level, 'WARN');
  assert.match(el.text, /^w1: the gate there does not run elevated: `run` with session "service" has no administrator rights, and permission changes and updates on that machine will fail$/);
  assert.match(el.hint, /administrator/);
  assert.ok(find(lines, /^OK w1: desktop helper available \(alice\)/));
  // elevated, current Node: neither line; an older gate that reports neither field: neither line
  for (const extra of [{ os: 'windows', node: 'v22.12.0', service: { elevated: true } }, { os: 'windows' }]) {
    const fine = await machine(stub(extra));
    assert.ok(!find(fine, /Node\.js|elevated/), all(fine));
    assert.ok(find(fine, /^OK w1: reachable via local transport/));
  }
  // a POSIX machine has no service session
  const posix = await machine({ id: 'p1', name: 'p1', os: 'linux', transport: 'local', local: env.local('master', { STUB_GATE_HELLO_EXTRA: JSON.stringify({ service: { elevated: false } }) }) });
  assert.ok(!find(posix, /elevated/));
});

test('the management key is tried on each machine when it is unlocked', { skip }, async () => {
  const m = (extra = {}) => ({ id: 'k1', name: 'k1', os: 'linux', transport: 'local', local: env.local('master', extra) });
  // without an unlocked key the check is not made and nothing is said
  assert.ok(!find(await machine(m()), /management key/));
  assert.ok(find(await machine(m(), { agentSock: '/nonexistent/agent.sock' }), /^OK k1: management key accepted/));
  const refused = find(await machine(m({ STUB_GATE_ADMIN_REFUSE: '1' }), { agentSock: '/nonexistent/agent.sock' }), /management key/);
  assert.equal(refused.level, 'WARN');
  assert.match(refused.text, /^k1: the management key is refused there \(Peer master has no management key on this machine\)$/);
  assert.equal(refused.hint, 'Run `bunshin machine admin-key k1`.');
  // runDoctor passes the socket on
  env.setMachines([m({ STUB_GATE_ADMIN_REFUSE: '1' })]);
  try {
    const r = await runDoctor({ machineId: 'k1', agentSock: '/nonexistent/agent.sock' });
    assert.match(formatDoctor(r), /^WARN k1: the management key is refused there .*\n {5}-> Run `bunshin machine admin-key k1`\.$/m);
    assert.doesNotMatch(formatDoctor(await runDoctor({ machineId: 'k1' })), /management key/);
  } finally {
    env.setMachines(env.machines);
  }
});

test('a machine behind a relay gets the time its route needs', { skip }, async () => {
  // hello takes 20 s there (two handshakes on a slow link); everything is scaled by 1/10
  const timeScale = 0.1;
  const saved = { ssh: process.env.BUNSHIN_SSH, delay: process.env.STUB_GATE_HELLO_DELAY };
  process.env.BUNSHIN_SSH = LOOP_SSH;
  process.env.STUB_GATE_HELLO_DELAY = String(20000 * timeScale);
  try {
    clearHelloCache();
    const far = { id: 'far', name: 'far', os: 'linux', routes: [{ host: '198.51.100.20', port: 22, user: 'alice', via: 't1' }] };
    const lines = await machine(far, { timeScale });
    assert.ok(find(lines, /^OK far: reachable via .*198\.51\.100\.20/), all(lines));
    assert.ok(!find(lines, /cannot reach/));
    assert.ok(find(lines, /^WARN far: disk \/ almost full/), 'status was asked too');
    // the same answer time on a direct route is past its limit: the route decides, not luck
    const near = { id: 'near', name: 'near', os: 'linux', routes: [{ host: '198.51.100.21', port: 22, user: 'alice' }] };
    const direct = await machine(near, { timeScale });
    assert.match(find(direct, /^FAIL near: /).text, /cannot reach \(No hello reply from near within 2 s\)/);
  } finally {
    for (const [k, v] of [['BUNSHIN_SSH', saved.ssh], ['STUB_GATE_HELLO_DELAY', saved.delay]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearHelloCache();
  }
});

test('runDoctor: one machine, all machines, unknown machine', { skip }, async () => {
  const one = await runDoctor({ machineId: 't1' });
  assert.ok(one.ok, formatDoctor(one));
  assert.ok(one.lines.every((l) => l.text.startsWith('t1 ')), 'only that machine, no local checks');
  const bad = await runDoctor({ machineId: 'zz' });
  assert.equal(bad.ok, false);
  assert.match(formatDoctor(bad), /^FAIL unknown machine "zz"/m);
  const every = await runDoctor({}, { runLauncher: async () => ({ ok: true }), probeEngine: async () => ({ ok: true, ms: 1, tools: 24, download: null }) });
  const text = formatDoctor(every);
  assert.match(text, /^OK {3}node v\d+/m);
  assert.match(text, /^FAIL dead: cannot reach/m);
  assert.match(text, /^FAIL t2: the gate refused: Peer nobody is not known/m);
  assert.match(text, /^OK {3}t1 \(测试机\): status|^WARN t1 \(测试机\): disk/m);
  // only this machine: no machine is contacted
  fs.rmSync(env.gateLog, { force: true });
  const here = await runDoctor({ local: true, machines: false }, { runLauncher: async () => ({ ok: true }), probeEngine: async () => ({ ok: true, ms: 1, tools: 24, download: null }) });
  assert.match(formatDoctor(here), /^OK {3}node v\d+/m);
  assert.doesNotMatch(formatDoctor(here), /t1|t2|dead/);
  assert.equal(fs.existsSync(env.gateLog), false, 'no gate was started');
});
