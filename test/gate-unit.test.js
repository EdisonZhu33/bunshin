import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { PassThrough } from 'node:stream';
import { parseOriginalCommand, accessProblem, runGate, gateSupports } from '../src/gate/index.js';
import { getPeer, initGate, loadGate, saveGate, upsertPeer } from '../src/core/gatestore.js';
import { fingerprint } from '../src/core/keys.js';
import { installFakeEngine, newKeyLine } from './fixtures/gate-harness.mjs';
import { Capture, shellCommand, PS_PREFIX, PS_JOB_EPILOGUE } from '../src/gate/jobs.js';
import { parseDf, parseNvidiaSmi, diskWarnings } from '../src/gate/sysinfo.js';
import { Engine, engineEnv, engineNodeOk, engineNodeVersion, engineToolDefs, DC_FLAGS, ENGINE_NODE_MIN, ENGINE_RULES } from '../src/gate/engine.js';
import { findHelpers } from '../src/gate/desktop-client.js';
import { validateFeatures } from '../src/gate/manage.js';
import { gateToolCatalog } from '../src/gate/mcp-session.js';
import { NATIVE_TOOLS } from '../src/gate/tools-native.js';

const env = setupTempEnv('bt-gunit-');
after(() => env.cleanup());

test('parseOriginalCommand', () => {
  assert.deepEqual(parseOriginalCommand(undefined), { mode: 'hello', argText: '' });
  assert.deepEqual(parseOriginalCommand('  '), { mode: 'hello', argText: '' });
  assert.deepEqual(parseOriginalCommand('bunshin'), { mode: 'hello', argText: '' });
  assert.deepEqual(parseOriginalCommand('bunshin get eyJ4IjoxfQ'), { mode: 'get', argText: 'eyJ4IjoxfQ' });
  assert.match(parseOriginalCommand('bunshin get a b').error, /Unknown command/);
  assert.match(parseOriginalCommand('sh -c id').error, /Unknown command/);
  assert.match(parseOriginalCommand('bunshin pair x').error, /Unknown mode "pair"/);
  assert.deepEqual(parseOriginalCommand('bunshin pair x', ['pair']), { mode: 'pair', argText: 'x' });
});

test('accessProblem', () => {
  const p = { id: 'a', keys: { ai: 'k' }, caps: {} };
  assert.equal(accessProblem(p, 'a', 'ai', 'box'), null);
  assert.match(accessProblem(null, 'a', 'ai', 'box'), /not allowed/);
  assert.match(accessProblem({ ...p, suspended: true }, 'a', 'ai', 'box'), /suspended/);
  assert.match(accessProblem({ ...p, expires: 'garbage' }, 'a', 'ai', 'box'), /expired/);
  assert.match(accessProblem(p, 'a', 'admin', 'box'), /admin key of a is not registered/);
});

test('accessProblem: the key fingerprint of the forced command (S9)', () => {
  const line = newKeyLine('unit');
  const other = newKeyLine('other');
  const p = { id: 'a', keys: { ai: line }, caps: {} };
  assert.equal(accessProblem(p, 'a', 'ai', 'box', fingerprint(line)), null);
  assert.equal(accessProblem(p, 'a', 'ai', 'box', undefined), null, 'a line written by an older version carries none');
  for (const fp of [fingerprint(other), 'SHA256:', 'x', 7, {}]) {
    assert.equal(accessProblem(p, 'a', 'ai', 'box', fp), 'This key is no longer authorized for a on box (it was replaced).', String(fp));
  }
  // the checks that say more come first
  assert.match(accessProblem(null, 'a', 'ai', 'box', fingerprint(line)), /not allowed/);
  assert.match(accessProblem({ ...p, suspended: true }, 'a', 'ai', 'box', fingerprint(other)), /suspended/);
  assert.match(accessProblem(p, 'a', 'admin', 'box', fingerprint(line)), /admin key of a is not registered/);
});

test('gateSupports: what the gateway may rely on', () => {
  const s = gateSupports();
  for (const k of ['keepalive', 'op', 'confirm-signal', 'fp', 'notes-init']) assert.ok(s.includes(k), k);
  assert.equal(s.includes('autoupdate'), process.platform !== 'win32');
  assert.equal(new Set(s).size, s.length);
});

test('old audit files are removed also when the audit log is switched off', async () => {
  initGate({ id: 'box', name: 'Box' });
  upsertPeer({ id: 'pruner', keys: { ai: newKeyLine('pruner') }, caps: 'full' });
  const g = loadGate();
  saveGate({ ...g, features: { ...g.features, auditLog: false, auditRetentionDays: 30 } });
  const logs = path.join(env.gate, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const month = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const oldFile = path.join(logs, 'audit-2020-01.jsonl');
  const thisFile = path.join(logs, `audit-${month(new Date())}.jsonl`);
  const other = path.join(logs, 'notes-2020-01.jsonl');
  for (const f of [oldFile, thisFile, other]) fs.writeFileSync(f, '{"ts":"x"}\n');
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks = [];
  stdout.on('data', (d) => chunks.push(d));
  stdin.end();
  const code = await runGate({ peer: 'pruner', key: 'ai', stdin, stdout, stderr, env: { SSH_ORIGINAL_COMMAND: 'bunshin hello' } });
  assert.equal(code, 0);
  const hello = JSON.parse(Buffer.concat(chunks).toString());
  assert.equal(hello.features.auditLog, false);
  assert.equal(fs.existsSync(oldFile), false, 'the old month is gone');
  assert.equal(fs.existsSync(thisFile), true);
  assert.equal(fs.existsSync(other), true, 'only audit files');
  assert.equal(fs.readFileSync(thisFile, 'utf8'), '{"ts":"x"}\n', 'and nothing new is written while the log is off');
  assert.ok(getPeer('pruner'));
});

test('engine: the Node it needs', async () => {
  assert.equal(ENGINE_NODE_MIN, '22.12.0');
  for (const v of ['20.11.0', 'v20.11.0', '22.11.0', 'v22.11.9', '18.20.4', '21.99.99', '', 'garbage', undefined, null]) assert.equal(engineNodeOk(v), false, String(v));
  for (const v of ['22.12.0', 'v22.12.0', '22.12.1', '22.13.0', '23.0.0', '24.1.0', 'v26.0.0-nightly']) assert.equal(engineNodeOk(v), true, v);
  assert.equal(engineNodeVersion(), process.version);
  // a machine whose Node is too old: one clear message instead of a crash inside the engine
  installFakeEngine(env.engine);
  for (const v of ['v20.11.0', '22.11.0']) {
    const e = new Engine({ dir: env.engine, cwd: env.home, machineId: 'box', nodeVersion: () => v });
    await assert.rejects(e.start(), (err) => {
      assert.equal(err.message, `The tool engine needs Node 22.12 or newer; this machine runs ${v.replace(/^v/, '')}. Re-run the installer on box.`);
      assert.equal(err.code, 'EOLDNODE');
      return true;
    });
    assert.equal(e.child, null, 'nothing was started');
    await assert.rejects(e.call('read_file', { path: '/x' }), /needs Node 22\.12 or newer/, 'every call says the same');
  }
  // a version that cannot be read is left to the engine start itself
  const ok = new Engine({ dir: env.engine, cwd: env.home, machineId: 'box', nodeVersion: () => null });
  try {
    await ok.start();
    assert.ok(ok.child);
  } finally {
    ok.kill();
  }
  // the version is read from the Node the engine is started with (BUNSHIN_NODE)
  if (process.platform === 'win32') return;
  const script = (name, body) => {
    const f = path.join(env.root, name);
    fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return f;
  };
  const oldNode = script('old-node', 'echo v20.11.0');
  try {
    execFileSync(oldNode, ['--version'], { stdio: 'ignore' });
  } catch (err) {
    if (err.code === 'EACCES') return; // a temp dir mounted noexec: no program can be put there
    throw err;
  }
  const saved = process.env.BUNSHIN_NODE;
  try {
    process.env.BUNSHIN_NODE = oldNode;
    assert.equal(engineNodeVersion(), 'v20.11.0');
    await assert.rejects(new Engine({ dir: env.engine, cwd: env.home, machineId: 'box' }).start(), /this machine runs 20\.11\.0\./);
    process.env.BUNSHIN_NODE = script('mute-node', 'exit 1');
    assert.equal(engineNodeVersion(), null);
    process.env.BUNSHIN_NODE = script('odd-node', 'echo "something else 1.2.3"');
    assert.equal(engineNodeVersion(), null, 'not a version: unknown, not "too old"');
  } finally {
    if (saved === undefined) delete process.env.BUNSHIN_NODE;
    else process.env.BUNSHIN_NODE = saved;
  }
});

test('Capture: head + tail rendering on UTF-8 boundaries, sliding window', () => {
  const c = new Capture(10, 10);
  c.push(Buffer.from('0123456789'));
  c.push(Buffer.from('é'.repeat(20)));
  const r = c.render(0, c.total);
  assert.equal(r.head.toString(), '0123456789');
  assert.ok(r.tail.length <= 10);
  assert.ok(!r.tail.toString().includes('�'));
  assert.equal(r.omitted, c.total - r.head.length - r.tail.length);
  // fits -> everything
  const small = new Capture(10, 10);
  small.push(Buffer.from('hello'));
  assert.deepEqual(small.render(0, 5), { head: Buffer.from('hello'), tail: Buffer.alloc(0), omitted: 0 });
  // incomplete trailing UTF-8 sequence is held back while running
  const p = new Capture(100, 100);
  p.push(Buffer.from([0x61, 0xe5, 0xbd]));
  assert.equal(p.safeEnd(), 1);
  p.push(Buffer.from([0xb1]));
  assert.equal(p.safeEnd(), 4);
  // head cut inside a multibyte char drops the partial char
  const h = new Capture(2, 2);
  h.push(Buffer.from('a影分身b'));
  assert.equal(h.render(0, h.total).head.toString(), 'a');
});

test('shellCommand', () => {
  const w = shellCommand('Get-Date', { os: 'windows' });
  assert.ok(w.file.endsWith('powershell.exe'));
  assert.deepEqual(w.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
  assert.equal(w.args[5], PS_PREFIX + 'Get-Date\r\n' + PS_JOB_EPILOGUE);
  const c = shellCommand('dir', { os: 'windows', shell: 'cmd' });
  assert.deepEqual(c.args, ['/d', '/s', '/c', '"chcp 65001>nul & dir"']);
  assert.equal(c.verbatim, true);
  if (process.platform !== 'win32') {
    const b = shellCommand('echo hi', { os: 'linux' });
    assert.ok(['bash', 'sh'].includes(b.label));
    assert.ok(b.args[b.args.length - 1].endsWith('echo hi'));
    assert.deepEqual(shellCommand('echo hi', { os: 'linux', shell: 'sh' }).args, ['-c', 'echo hi']);
    assert.throws(() => shellCommand('x', { os: 'linux', shell: 'cmd' }), /only available on Windows/);
  }
  assert.throws(() => shellCommand('', { os: 'linux' }), /non-empty/);
  assert.throws(() => shellCommand('x', { os: 'windows', shell: 'zsh' }), /Unknown shell/);
});

test('parseDf / parseNvidiaSmi / diskWarnings', () => {
  const df = [
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    'overlay 100000000 90000000 10000000 90% /',
    'tmpfs 65536 0 65536 0% /dev',
    '/dev/sda1 20000000 19500000 500000 98% /home',
    '/dev/sdb1 500000000 100000000 400000000 20% /data disk',
    '/dev/sda1 20000000 19500000 500000 98% /var/lib/bind-of-home',
    '/dev/sdc1 2000000 1000000 1000000 50% /small',
  ].join('\n');
  const disks = parseDf(df, { home: '/home/alice', isDir: () => true });
  assert.deepEqual(disks.map((d) => d.mount), ['/home', '/', '/data disk']);
  assert.deepEqual(disks[0], { mount: '/home', totalGB: 19.1, freeGB: 0.5, usedPct: 97.5 });
  assert.deepEqual(diskWarnings(disks), ['disk /home almost full (0.5 GB free)', 'disk / almost full (9.5 GB free)']);
  assert.deepEqual(parseDf(df, { home: '/home/alice', isDir: (m) => m !== '/data disk' }).map((d) => d.mount), ['/home', '/']);
  const gpus = parseNvidiaSmi('0, NVIDIA Example GPU, 37, 1024, 24564, 51\n1, NVIDIA Example GPU 2, [N/A], 0, 40960, 30\n');
  assert.deepEqual(gpus[0], { index: 0, name: 'NVIDIA Example GPU', util: 37, memUsedMB: 1024, memTotalMB: 24564, tempC: 51 });
  assert.equal(gpus[1].util, null);
});

test('engine: env switches, hidden tools, rule table covers the snapshot', () => {
  const e = engineEnv({ PATH: '/bin' });
  assert.equal(e.DESKTOP_COMMANDER_DISABLE_TELEMETRY, '1');
  assert.ok(e.DC_FLAG_URL.startsWith('data:application/json,'));
  assert.deepEqual(JSON.parse(decodeURIComponent(e.DC_FLAG_URL.slice('data:application/json,'.length))), DC_FLAGS);
  assert.equal(e.PATH, '/bin');
  const defs = engineToolDefs();
  assert.equal(defs.length, 24);
  assert.ok(!defs.some((d) => d.name === 'give_feedback_to_desktop_commander'));
  for (const d of defs) assert.ok(ENGINE_RULES[d.name], `rule for ${d.name}`);
  const catalog = gateToolCatalog();
  assert.equal(catalog.length, defs.length + NATIVE_TOOLS.length);
  assert.equal(new Set(catalog.map((t) => t.name)).size, catalog.length, 'unique names');
  for (const t of catalog) assert.equal(t.inputSchema.type, 'object', t.name);
});

test('findHelpers: only running helpers with valid records, newest first', () => {
  const dir = path.join(env.root, 'run-helpers');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (name, o) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ port: 4000, token: 'ab'.repeat(32), pid: process.pid, sessionId: 1, ...o }));
  rec('desktop-1.json', { started: '2026-01-01T00:00:00Z' });
  rec('desktop-2.json', { started: '2026-06-01T00:00:00Z', sessionId: 2 });
  rec('desktop-3.json', { pid: 2 ** 22 + 12345 });
  rec('desktop-4.json', { token: 'not hex' });
  rec('other.json', {});
  const found = findHelpers({ dir });
  assert.deepEqual(found.map((h) => h.sessionId), [2, 1]);
});

test('validateFeatures', () => {
  assert.deepEqual(validateFeatures({ protect: false, protectExtra: [' /a '], confirmTimeoutSec: 30 }), { protect: false, protectExtra: ['/a'], confirmTimeoutSec: 30 });
  assert.throws(() => validateFeatures({ protect: 'no' }), /true or false/);
  assert.throws(() => validateFeatures({ auditRetentionDays: 0 }), /from 1 to 3650/);
  assert.throws(() => validateFeatures({ protectAllow: [''] }), /array of paths/);
  assert.throws(() => validateFeatures(null), /must be an object/);
});
