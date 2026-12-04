import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { makeFakeEngineDir, makeTgz } from './fixtures/ops-helpers.mjs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkEngine, installEngine, installedEngineVersion, engineEntry, expectedToolNames, engineEnv } from '../src/ops/engine-install.js';
import { ENGINE_MARKER, ENGINE_STATE_PATHS, enginePinFiles, engineStateCandidates, readEngineMarker, shippedLockSha256 } from '../src/ops/engine.js';
import { ENGINE } from '../src/core/version.js';

const FAKE_NPM = fileURLToPath(new URL('./fixtures/fake-npm.mjs', import.meta.url));
const BIN = fileURLToPath(new URL('../bin/bunshin.mjs', import.meta.url));
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const env = setupTempEnv('bt-ops-engine-');
after(() => env.cleanup());
const skipWin = process.platform === 'win32';

test('expected tool names come from the pinned snapshot', () => {
  const names = expectedToolNames();
  assert.equal(names.length, 25);
  assert.ok(names.includes('read_file') && names.includes('start_process'));
});

test('engineEnv turns telemetry and remote flags off', () => {
  const e = engineEnv({ X: '1' });
  assert.equal(e.X, '1');
  assert.equal(e.DESKTOP_COMMANDER_DISABLE_TELEMETRY, '1');
  assert.ok(e.DC_FLAG_URL.startsWith('data:application/json,'));
  const flags = JSON.parse(decodeURIComponent(e.DC_FLAG_URL.slice('data:application/json,'.length)));
  assert.equal(flags.flags.welcome_page_enabled, false);
});

test('checkEngine reports a missing engine', async () => {
  const r = await checkEngine({ dir: path.join(env.root, 'nothing') });
  assert.equal(r.ok, false);
  assert.equal(r.version, null);
  assert.match(r.error, /not installed/);
});

test('installEngine --from tarball, then skip when already good', { skip: skipWin }, async () => {
  const tgz = makeTgz(makeFakeEngineDir(path.join(env.root, 'fake1')), path.join(env.root, 'fake1.tgz'));
  const msgs = [];
  const r = await installEngine({ from: tgz, onProgress: (m) => msgs.push(m) });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, false);
  assert.equal(r.tools, 25);
  assert.equal(r.version, ENGINE.version);
  assert.equal(r.dir, env.engine);
  assert.ok(fs.existsSync(engineEntry()));
  assert.equal(installedEngineVersion(), ENGINE.version);
  assert.ok(msgs.some((m) => m.includes('引擎就绪')));
  // no staging / old dirs left next to the engine dir
  assert.deepEqual(fs.readdirSync(path.dirname(env.engine)).filter((n) => n.startsWith('engine.')), []);
  const c = await checkEngine();
  assert.equal(c.ok, true);
  assert.deepEqual(c.missing, []);
  const again = await installEngine({ from: tgz });
  assert.equal(again.skipped, true);
});

test('a broken new engine never replaces a working one', { skip: skipWin }, async () => {
  const bad = makeFakeEngineDir(path.join(env.root, 'fake-bad'), { tools: [{ name: 'read_file', inputSchema: { type: 'object' } }] });
  const tgz = makeTgz(bad, path.join(env.root, 'bad.tgz'));
  await assert.rejects(installEngine({ from: tgz, force: true }), /missing tools/);
  const c = await checkEngine();
  assert.equal(c.ok, true, 'previous engine still in place');
  assert.deepEqual(fs.readdirSync(path.dirname(env.engine)).filter((n) => n.startsWith('engine.')), []);
});

test('installEngine accepts a tarball with a top directory and reports a wrong version', { skip: skipWin }, async () => {
  const wrap = path.join(env.root, 'wrap');
  makeFakeEngineDir(path.join(wrap, 'engine'));
  const tgz = makeTgz(wrap, path.join(env.root, 'wrap.tgz'));
  const dir = path.join(env.root, 'other-engine');
  const r = await installEngine({ from: tgz, dir });
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(engineEntry(dir)));
  const old = makeTgz(makeFakeEngineDir(path.join(env.root, 'fake-old'), { version: '0.3.3' }), path.join(env.root, 'old.tgz'));
  await assert.rejects(installEngine({ from: old, dir, force: true }), /version 0\.3\.3/);
  await assert.rejects(installEngine({ from: path.join(env.root, 'missing.tgz'), dir, force: true }), /not found/);
});

test('engine CLI: check exits 0 / 1', { skip: skipWin }, async () => {
  const { spawnSync } = await import('node:child_process');
  const bin = new URL('../bin/bunshin.mjs', import.meta.url).pathname;
  const ok = spawnSync(process.execPath, [bin, 'engine', 'check', '--json'], { env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).tools, 25);
  const bad = spawnSync(process.execPath, [bin, 'engine', 'check'], { env: { ...process.env, BUNSHIN_ENGINE_DIR: path.join(env.root, 'none') }, encoding: 'utf8', timeout: 60000 });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /FAIL/);
  const usage = spawnSync(process.execPath, [bin, 'engine', 'frobnicate'], { env: { ...process.env }, encoding: 'utf8' });
  assert.equal(usage.status, 2);
});

const realEngineDir = process.env.BUNSHIN_TEST_ENGINE_DIR;
test('checkEngine against the real engine (BUNSHIN_TEST_ENGINE_DIR)', { skip: !realEngineDir || skipWin, timeout: 90000 }, async () => {
  const r = await checkEngine({ dir: realEngineDir, timeoutMs: 60000 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.tools, 25);
  assert.equal(r.version, ENGINE.version);
});

test('the shipped lockfile pins every dependency of the engine to the public registry with a checksum', () => {
  const pin = enginePinFiles();
  assert.deepEqual(JSON.parse(fs.readFileSync(pin.manifest, 'utf8')), { name: 'bunshin-engine', private: true, dependencies: { [ENGINE.pkg]: ENGINE.version } });
  const text = fs.readFileSync(pin.lock, 'utf8');
  const lock = JSON.parse(text);
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(lock.packages[''].dependencies, { [ENGINE.pkg]: ENGINE.version });
  assert.equal(lock.packages[`node_modules/${ENGINE.pkg}`].version, '0.3.4');
  const entries = Object.entries(lock.packages).filter(([k]) => k !== '');
  assert.ok(entries.length > 100);
  for (const [name, e] of entries) {
    assert.ok(typeof e.resolved === 'string' && e.resolved.startsWith('https://registry.npmjs.org/'), `${name}: resolved ${e.resolved}`);
    assert.ok(typeof e.integrity === 'string' && /^sha(512|256|1)-/.test(e.integrity), `${name}: integrity`);
    assert.ok(!e.link, `${name}: no links`);
  }
  // nothing of the machine that generated it
  assert.doesNotMatch(text, /file:|git\+|\/home\/|\/Users\/|[A-Za-z]:\\\\|localhost|127\.0\.0\.1/);
  assert.match(shippedLockSha256(), /^[0-9a-f]{64}$/);
});

test('npm install: `npm ci --ignore-scripts` in a directory holding the two shipped files; marker and pinned', { skip: skipWin }, async () => {
  const dir = path.join(env.root, 'pinned-engine');
  const log = path.join(env.root, 'npm.log');
  const fake = makeFakeEngineDir(path.join(env.root, 'npm-src'));
  Object.assign(process.env, { BUNSHIN_NPM: FAKE_NPM, FAKE_NPM_LOG: log, FAKE_NPM_ENGINE: fake });
  try {
    // engine state: one path exists before the first install, the other does not
    const [cfg, logs] = engineStateCandidates(env.home);
    assert.deepEqual(ENGINE_STATE_PATHS, ['.claude-server-commander', '.claude-server-commander-logs']);
    fs.mkdirSync(cfg, { recursive: true });
    fs.rmSync(logs, { recursive: true, force: true });

    const r = await installEngine({ dir });
    assert.equal(r.ok, true);
    assert.equal(r.source, 'npm');
    assert.equal(r.pinned, true);
    const calls = readLog(log);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv, ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error']);
    assert.equal(calls[0].env.PUPPETEER_SKIP_DOWNLOAD, '1');
    const pin = enginePinFiles();
    assert.equal(calls[0].files['package.json'], sha256(pin.manifest), 'package.json is the shipped manifest, byte for byte');
    assert.equal(calls[0].files['package-lock.json'], sha256(pin.lock), 'package-lock.json is the shipped lockfile, byte for byte');
    assert.ok(path.basename(calls[0].cwd).startsWith('pinned-engine.staging-'), 'npm ran in the staging directory');
    assert.equal(sha256(path.join(dir, 'package-lock.json')), sha256(pin.lock));

    const marker = readEngineMarker(dir);
    assert.equal(marker.version, ENGINE.version);
    assert.equal(marker.lockSha256, sha256(pin.lock));
    assert.ok(Date.parse(marker.installed) > 0);
    assert.deepEqual(marker.stateCreated, [logs], 'only what did not exist before the install');
    assert.equal((await checkEngine({ dir })).pinned, true);

    // --force later: the engine has created its state by now; the recorded list stays
    fs.mkdirSync(logs, { recursive: true });
    await installEngine({ dir, force: true });
    assert.deepEqual(readEngineMarker(dir).stateCreated, [logs]);
    assert.equal(readLog(log).length, 2);
    // without force a good engine is kept and npm is not run
    const kept = await installEngine({ dir });
    assert.equal(kept.skipped, true);
    assert.equal(kept.pinned, true);
    assert.equal(readLog(log).length, 2);

    // pinned turns false when the marker differs or is missing
    const file = path.join(dir, ENGINE_MARKER);
    fs.writeFileSync(file, JSON.stringify({ ...marker, lockSha256: '0'.repeat(64) }));
    let c = await checkEngine({ dir });
    assert.equal(c.ok, true);
    assert.equal(c.pinned, false);
    fs.rmSync(file);
    c = await checkEngine({ dir });
    assert.equal(c.ok, true);
    assert.equal(c.pinned, false);
    assert.equal((await checkEngine({ dir: path.join(env.root, 'nothing') })).pinned, false);

    // a failing npm leaves the working engine alone and says which npm command failed
    process.env.FAKE_NPM_EXIT = '1';
    await assert.rejects(installEngine({ dir, force: true }), /npm ci failed \(exit 1\).*simulated/);
    delete process.env.FAKE_NPM_EXIT;
    assert.equal((await checkEngine({ dir })).ok, true);
    assert.deepEqual(fs.readdirSync(env.root).filter((n) => n.startsWith('pinned-engine.')), []);
  } finally {
    for (const k of ['BUNSHIN_NPM', 'FAKE_NPM_LOG', 'FAKE_NPM_ENGINE', 'FAKE_NPM_EXIT']) delete process.env[k];
  }
});

test('--from a tarball is recorded as not pinned', { skip: skipWin }, async () => {
  const tgz = makeTgz(makeFakeEngineDir(path.join(env.root, 'fake-from')), path.join(env.root, 'fake-from.tgz'));
  const dir = path.join(env.root, 'from-engine');
  const r = await installEngine({ from: tgz, dir });
  assert.equal(r.source, 'tarball');
  assert.equal(r.pinned, false);
  const marker = readEngineMarker(dir);
  assert.equal(marker.lockSha256, null);
  assert.equal(marker.version, ENGINE.version);
  assert.ok(Array.isArray(marker.stateCreated));
  const c = await checkEngine({ dir });
  assert.equal(c.ok, true);
  assert.equal(c.pinned, false);
});

test('engine install refuses a Node older than 22.12 before npm runs', { skip: skipWin }, async () => {
  const log = path.join(env.root, 'npm-old.log');
  Object.assign(process.env, { BUNSHIN_NPM: FAKE_NPM, FAKE_NPM_LOG: log, BUNSHIN_FAKE_NODE_VERSION: '20.11.0' });
  try {
    await assert.rejects(installEngine({ dir: path.join(env.root, 'old-node-engine') }), /Node 20\.11\.0 is older than 22\.12; the tool engine needs 22\.12 or newer\. Re-run the installer to get it\./);
    assert.equal(readLog(log).length, 0);
    assert.ok(!fs.existsSync(path.join(env.root, 'old-node-engine')));
  } finally {
    for (const k of ['BUNSHIN_NPM', 'FAKE_NPM_LOG', 'BUNSHIN_FAKE_NODE_VERSION']) delete process.env[k];
  }
});

test('engine install --json: stdout is one JSON document, progress goes to stderr', { skip: skipWin }, () => {
  const dir = path.join(env.root, 'json-engine');
  const fake = makeFakeEngineDir(path.join(env.root, 'npm-src2'));
  const run = (args) => spawnSync(process.execPath, [BIN, ...args], {
    env: { ...process.env, BUNSHIN_ENGINE_DIR: dir, BUNSHIN_NPM: FAKE_NPM, FAKE_NPM_ENGINE: fake }, encoding: 'utf8', timeout: 60000,
  });
  const r = run(['engine', 'install', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.pinned, true);
  assert.equal(j.dir, dir);
  assert.match(r.stderr, /npm ci/);
  assert.match(r.stderr, /引擎就绪/);
  // without --json the progress is on stdout as before
  const t = run(['engine', 'install', '--force']);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /引擎就绪/);
  const c = run(['engine', 'check', '--json']);
  assert.equal(JSON.parse(c.stdout).pinned, true);
  assert.doesNotMatch(run(['engine', 'check']).stdout, /WARN/);
  fs.rmSync(path.join(dir, ENGINE_MARKER));
  assert.match(run(['engine', 'check']).stdout, /WARN .*bunshin engine install --force/);
});
