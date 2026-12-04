import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { backupFileList, createBackup, planRestore, readBackup, restoreBackup } from '../src/ops/backup.js';
import { initClient, upsertMachine, keyPaths, clientPaths } from '../src/core/clientstore.js';
import { initGate, upsertPeer, gatePaths, writeNotes } from '../src/core/gatestore.js';
import { syncAuthorizedKeys } from '../src/core/authkeys.js';
import { appendAudit } from '../src/core/log.js';
import { generateAdminKey } from '../src/core/keys.js';

const env = setupTempEnv('bt-ops-backup-');
after(() => env.cleanup());
const PASS = 'correct horse battery';

/** Point the bunshin dirs at a fresh place (simulates another machine / a wiped one). */
function switchDirs(name) {
  const base = path.join(env.root, name);
  process.env.BUNSHIN_HOME = path.join(base, 'home');
  process.env.BUNSHIN_GATE_DIR = path.join(base, 'gate');
  process.env.BUNSHIN_AUTHORIZED_KEYS = path.join(base, 'authorized_keys');
  return base;
}

function seed() {
  initClient({ id: 'alpha', name: 'Alpha', passphrase: PASS });
  initGate({ id: 'alpha', name: 'Alpha' });
  const other = generateAdminKey('x', 'bunshin:beta:admin').publicLine;
  upsertPeer({ id: 'beta', keys: { admin: other }, caps: 'readonly' });
  upsertMachine({ id: 'gpu1', name: '实验室 GPU', os: 'linux', routes: [{ host: '192.0.2.10', port: 22, user: 'alice' }], hostKey: other.split(' ').slice(0, 2).join(' ') });
  writeNotes('- notes 说明书\n');
  syncAuthorizedKeys();
  appendAudit({ peer: 'beta', key: 'ai', mode: 'mcp', tool: 'run', cap: 'run', decision: 'auto', ok: true, ms: 1, summary: 'ls' });
  fs.mkdirSync(path.join(gatePaths().jobs, 'j1'), { recursive: true });
  fs.writeFileSync(path.join(gatePaths().jobs, 'j1', 'out.log'), 'job output');
  fs.writeFileSync(gatePaths().installState, '{"version":1}');
}

const snapshot = (dir) => {
  const out = {};
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out[r] = fs.readFileSync(path.join(d, e.name), 'utf8');
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
};

test('backup without keys: content, exclusions, round trip', async () => {
  switchDirs('m1');
  seed();
  const list = backupFileList().map((x) => x.rel);
  assert.ok(list.includes('home/config.json'));
  assert.ok(list.includes('home/machines.json'));
  assert.ok(list.includes('home/known_hosts'));
  assert.ok(list.includes('gate/gate.json'));
  assert.ok(list.includes('gate/peers.json'));
  assert.ok(list.includes('gate/notes.md'));
  assert.ok(!list.some((r) => r.startsWith('home/keys/')), 'no keys without --with-keys');
  assert.ok(!list.some((r) => r.startsWith('gate/logs/') || r.startsWith('gate/jobs/')), 'no logs / jobs');
  assert.ok(!list.includes('gate/install-state.json'));

  const file = path.join(env.root, 'plain.json.gz');
  const r = createBackup(file);
  assert.equal(r.encrypted, false);
  assert.equal(r.files, list.length);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const head = readBackup(file);
  assert.equal(head.withKeys, false);
  assert.ok(!head.encrypted);
  const homeBefore = snapshot(clientPaths().dir);
  const gateBefore = snapshot(gatePaths().dir);

  switchDirs('m1-restored');
  const res = await restoreBackup(file);
  assert.equal(res.written.length, list.length);
  assert.deepEqual(res.conflicts, []);
  assert.equal(res.synced, true);
  const homeAfter = snapshot(clientPaths().dir);
  const gateAfter = snapshot(gatePaths().dir);
  for (const k of Object.keys(homeAfter)) assert.equal(homeAfter[k], homeBefore[k], k);
  assert.ok(!Object.keys(homeAfter).some((k) => k.startsWith('keys/')));
  for (const k of Object.keys(gateAfter)) assert.equal(gateAfter[k], gateBefore[k], k);
  assert.ok(fs.readFileSync(process.env.BUNSHIN_AUTHORIZED_KEYS, 'utf8').includes('--peer beta --key admin'), 'authorized_keys re-synced');
  // restoring the same backup again changes nothing
  const again = await restoreBackup(file);
  assert.equal(again.written.length, 0);
  assert.equal(again.unchanged, list.length);
});

test('restore asks before overwriting changed files', async () => {
  switchDirs('m2');
  seed();
  const file = path.join(env.root, 'm2.json.gz');
  createBackup(file);
  writeNotes('changed locally\n');
  await assert.rejects(restoreBackup(file), /would be overwritten/);
  assert.equal(fs.readFileSync(gatePaths().notes, 'utf8'), 'changed locally\n');
  let asked;
  await assert.rejects(restoreBackup(file, { confirm: (c) => { asked = c; return false; } }), /cancelled/);
  assert.deepEqual(asked, ['gate/notes.md']);
  const r = await restoreBackup(file, { confirm: async () => true });
  assert.deepEqual(r.written, ['gate/notes.md']);
  assert.equal(fs.readFileSync(gatePaths().notes, 'utf8'), '- notes 说明书\n');
});

test('backup with keys is encrypted with the management passphrase', async () => {
  switchDirs('m3');
  seed();
  const file = path.join(env.root, 'keys.json.gz');
  assert.throws(() => createBackup(file, { withKeys: true }), /passphrase/);
  assert.throws(() => createBackup(file, { withKeys: true, passphrase: 'wrong' }), /wrong passphrase/);
  const r = createBackup(file, { withKeys: true, passphrase: PASS });
  assert.equal(r.encrypted, true);
  const raw = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  assert.ok(!raw.includes('OPENSSH PRIVATE KEY') && !raw.includes('ENCRYPTED PRIVATE KEY') && !raw.includes('Alpha'), 'nothing readable without the passphrase');
  const head = readBackup(file);
  assert.equal(head.withKeys, true);
  assert.equal(head.encrypted.cipher.name, 'aes-256-gcm');
  const keysBefore = snapshot(clientPaths().keys);

  switchDirs('m3-restored');
  await assert.rejects(restoreBackup(file), /passphrase is needed/);
  await assert.rejects(restoreBackup(file, { passphrase: 'nope' }), /wrong passphrase/);
  const res = await restoreBackup(file, { passphrase: async () => PASS });
  assert.equal(res.withKeys, true);
  assert.ok(res.written.includes('home/keys/ai'));
  assert.deepEqual(snapshot(clientPaths().keys), keysBefore);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(keyPaths().ai).mode & 0o777, 0o600);
    assert.equal(fs.statSync(keyPaths().adminPem).mode & 0o777, 0o600);
    assert.equal(fs.statSync(clientPaths().keys).mode & 0o777, 0o700);
  }
});

test('restore refuses paths outside the bunshin dirs and foreign files', async () => {
  switchDirs('m4');
  const evil = path.join(env.root, 'evil.json.gz');
  const write = (files) => fs.writeFileSync(evil, zlib.gzipSync(JSON.stringify({ format: 'bunshin-backup', version: 1, created: new Date().toISOString(), files })));
  for (const rel of ['home/../../escape', '/etc/passwd', 'home/a/../../x', 'other/x', 'gate\\..\\x', 'home/']) {
    write({ [rel]: Buffer.from('x').toString('base64') });
    await assert.rejects(restoreBackup(evil), /invalid path/, rel);
  }
  assert.ok(!fs.existsSync(path.join(env.root, 'escape')));
  fs.writeFileSync(evil, zlib.gzipSync('{"hello":1}'));
  await assert.rejects(restoreBackup(evil), /not a bunshin backup/);
  fs.writeFileSync(evil, 'plain text');
  await assert.rejects(restoreBackup(evil), /not a bunshin backup/);
  await assert.rejects(restoreBackup(path.join(os.tmpdir(), 'no-such-bunshin-backup.gz')), /not found/);
});

test('restore never writes per-installation state or lock files, also from a backup that holds them', async () => {
  switchDirs('m4b');
  initGate({ id: 'beta', name: 'Beta' });
  const g = gatePaths().dir;
  const file = path.join(env.root, 'older.json.gz');
  const b64 = (t) => Buffer.from(t).toString('base64');
  // As a backup of an older version, or of a hand-made one, may hold them.
  const files = {
    'gate/notes.md': b64('- restored notes\n'),
    'gate/desktop-run-level.json': b64('{"elevated":true,"at":"2026-12-01T00:00:00Z"}'),
    'gate/install-state.json': b64('{"version":1}'),
    'gate/update-state.json': b64('{"checked":1}'),
    'gate/confirm-grants.json': b64('{"grants":[]}'),
    'gate/jobs/j1/out.log': b64('job output'),
    'gate/authkeys-sync.lock': b64('1'),
    [`gate/pair/${'b'.repeat(32)}.lock`]: b64('1'),
    'home/logs/gateway.jsonl': b64('{}'),
  };
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify({ format: 'bunshin-backup', version: 1, created: new Date().toISOString(), files })));
  const r = await restoreBackup(file, { confirm: () => true, syncGate: () => ({ ran: true, ok: true }) });
  assert.deepEqual(r.written, ['gate/notes.md']);
  assert.deepEqual(r.skipped.sort(), Object.keys(files).filter((k) => k !== 'gate/notes.md').sort());
  for (const name of ['desktop-run-level.json', 'install-state.json', 'update-state.json', 'confirm-grants.json', 'jobs/j1/out.log', 'authkeys-sync.lock']) {
    assert.ok(!fs.existsSync(path.join(g, name)), name);
  }
  assert.ok(!fs.existsSync(path.join(g, 'pair', `${'b'.repeat(32)}.lock`)));
});

test('planRestore shows what restoreBackup would do, with the same rules, and changes nothing', async () => {
  switchDirs('m4c');
  initGate({ id: 'beta', name: 'Beta' });
  const g = gatePaths().dir;
  fs.writeFileSync(path.join(g, 'notes.md'), '- local notes\n');
  fs.writeFileSync(path.join(g, 'install-state.json'), '{"version":1,"local":true}');
  fs.writeFileSync(path.join(g, 'desktop-run-level.json'), '{"elevated":false}');
  const file = path.join(env.root, 'plan.json.gz');
  const b64 = (t) => Buffer.from(t).toString('base64');
  const files = {
    'gate/notes.md': b64('- restored notes\n'),
    'gate/gate.json': b64(fs.readFileSync(path.join(g, 'gate.json'), 'utf8')),
    'home/config.json': b64('{"id":"beta"}'),
    // never written by a restore, although some exist here with other content
    'gate/desktop-run-level.json': b64('{"elevated":true}'),
    'gate/install-state.json': b64('{"version":1}'),
    'gate/runs/r1/out.log': b64('output'),
    'gate/authkeys-sync.lock': b64('1'),
    'home/logs/gateway.jsonl': b64('{}'),
  };
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify({ format: 'bunshin-backup', version: 1, created: '2026-12-01T00:00:00.000Z', bunshin: '0.3.0', files })));
  const before = snapshot(g);
  const plan = await planRestore(file);
  assert.deepEqual(snapshot(g), before, 'a dry run changes nothing');
  assert.equal(plan.needsPassphrase, false);
  assert.equal(plan.created, '2026-12-01T00:00:00.000Z');
  assert.equal(plan.bunshin, '0.3.0');
  assert.equal(plan.withKeys, false);
  const state = Object.fromEntries(plan.files.map((f) => [f.rel, f.state]));
  assert.deepEqual(state, { 'gate/notes.md': 'differs', 'gate/gate.json': 'same', 'home/config.json': 'new' });
  assert.deepEqual(plan.skipped.sort(), ['gate/authkeys-sync.lock', 'gate/desktop-run-level.json', 'gate/install-state.json', 'gate/runs/r1/out.log', 'home/logs/gateway.jsonl']);
  // the real restore agrees: the same conflicts, the same skipped entries
  let asked = null;
  const r = await restoreBackup(file, { confirm: (c) => { asked = c; return true; }, syncGate: () => ({ ran: true, ok: true }) });
  assert.deepEqual(asked, ['gate/notes.md']);
  assert.deepEqual(r.skipped.sort(), plan.skipped);
  assert.deepEqual(r.written.sort(), ['gate/notes.md', 'home/config.json']);
  assert.equal(fs.readFileSync(path.join(g, 'install-state.json'), 'utf8'), '{"version":1,"local":true}');

  // the same path checks as a restore
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify({ format: 'bunshin-backup', version: 1, files: { 'home/../../x': b64('x') } })));
  await assert.rejects(planRestore(file), /invalid path/);
});

test('planRestore of an encrypted backup: asks for the passphrase, checks it', async () => {
  switchDirs('m4d');
  seed();
  const file = path.join(env.root, 'plan-keys.json.gz');
  createBackup(file, { withKeys: true, passphrase: PASS });
  switchDirs('m4d-other');
  const p0 = await planRestore(file);
  assert.equal(p0.needsPassphrase, true);
  assert.equal(p0.files, null);
  assert.equal(p0.withKeys, true);
  await assert.rejects(planRestore(file, { passphrase: 'nope' }), /wrong passphrase/);
  const p1 = await planRestore(file, { passphrase: PASS });
  assert.equal(p1.needsPassphrase, false);
  assert.ok(p1.files.some((f) => f.rel === 'home/keys/ai' && f.state === 'new'));
  assert.ok(p1.files.every((f) => f.state === 'new'));
  assert.deepEqual(p1.skipped, [], 'a backup made by this version holds nothing a restore skips');
  assert.ok(!fs.existsSync(clientPaths().keys));
});

test('backup / restore CLI round trip', async () => {
  const { spawnSync } = await import('node:child_process');
  switchDirs('m5');
  seed();
  const bin = new URL('../bin/bunshin.mjs', import.meta.url).pathname;
  const run = (args, extra = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ...extra }, encoding: 'utf8', timeout: 30000 });
  const file = path.join(env.root, 'cli.json.gz');
  const b = run(['backup', file, '--with-keys', '--passphrase-env', 'TP'], { TP: PASS });
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stdout, /含密钥/);
  writeNotes('local edit\n');
  const noYes = run(['restore', file, '--passphrase-env', 'TP'], { TP: PASS });
  assert.equal(noYes.status, 1);
  assert.match(noYes.stderr, /--yes/);
  const ok = run(['restore', file, '--yes', '--passphrase-env', 'TP'], { TP: PASS });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(fs.readFileSync(gatePaths().notes, 'utf8'), '- notes 说明书\n');
});

test('backup leaves out command output, short-lived trust state and lock files', () => {
  switchDirs('m6');
  seed();
  const g = gatePaths().dir;
  fs.mkdirSync(path.join(g, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(g, 'runs', 'r12345678.log'), 'full output of a command');
  fs.mkdirSync(path.join(g, 'confirm'), { recursive: true });
  fs.writeFileSync(path.join(g, 'confirm', 'pending.json'), '{}');
  fs.writeFileSync(path.join(g, 'desktop-verified.json'), '{"pid":1}');
  fs.writeFileSync(path.join(g, 'desktop-restart.json'), '{"at":1}');
  fs.writeFileSync(path.join(g, 'desktop-probe.stamp'), '1');
  fs.writeFileSync(path.join(g, 'confirm-grants.json'), '{"grants":[]}');
  fs.writeFileSync(path.join(g, 'update-state.json'), '{"checked":1}');
  fs.writeFileSync(path.join(g, 'update-state.lock'), '1');
  fs.writeFileSync(path.join(g, 'desktop-run-level.json'), '{"elevated":true,"at":"2026-12-01T00:00:00Z"}');
  fs.writeFileSync(path.join(g, 'authkeys-sync.lock'), '1');
  fs.writeFileSync(path.join(g, 'notes.md.bunshin-part'), 'half');
  fs.writeFileSync(path.join(g, 'notes.md.bunshin-part.meta'), '{"size":1,"mtime":1}');
  fs.mkdirSync(gatePaths().pair, { recursive: true });
  fs.writeFileSync(path.join(gatePaths().pair, `${'a'.repeat(32)}.lock`), '1');
  fs.writeFileSync(path.join(gatePaths().pair, `${'a'.repeat(32)}.json`), '{"token":"x"}');
  const list = backupFileList().map((x) => x.rel);
  for (const gone of ['gate/runs/r12345678.log', 'gate/confirm/pending.json', 'gate/desktop-verified.json', 'gate/desktop-restart.json', 'gate/desktop-probe.stamp', 'gate/confirm-grants.json', 'gate/update-state.json', 'gate/update-state.lock', 'gate/desktop-run-level.json', 'gate/install-state.json', 'gate/authkeys-sync.lock', 'gate/notes.md.bunshin-part', 'gate/notes.md.bunshin-part.meta', `gate/pair/${'a'.repeat(32)}.lock`]) {
    assert.ok(!list.includes(gone), gone);
  }
  // configuration stays, pending pairing records included
  for (const kept of ['gate/gate.json', 'gate/peers.json', 'gate/notes.md', `gate/pair/${'a'.repeat(32)}.json`]) assert.ok(list.includes(kept), kept);
  const file = path.join(env.root, 'm6.json.gz');
  const r = createBackup(file);
  const raw = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  assert.equal(r.files, list.length);
  assert.ok(!raw.includes(Buffer.from('full output of a command').toString('base64')));
});

test('gate data that cannot be read is an error, not a backup without it', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  switchDirs('m7');
  seed();
  const g = gatePaths().dir;
  const file = path.join(env.root, 'm7.json.gz');
  fs.chmodSync(g, 0o000);
  try {
    assert.throws(() => createBackup(file), /may not read or write it.*none was written/s);
    assert.ok(!fs.existsSync(file));
    const { spawnSync } = await import('node:child_process');
    const bin = new URL('../bin/bunshin.mjs', import.meta.url).pathname;
    const r = spawnSync(process.execPath, [bin, 'backup', file], { env: process.env, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /may not read or write it/);
    assert.ok(!fs.existsSync(file));
  } finally {
    fs.chmodSync(g, 0o700);
  }
  // one unreadable directory inside it: the same
  const sub = path.join(g, 'pair');
  fs.mkdirSync(sub, { recursive: true });
  fs.chmodSync(sub, 0o000);
  try {
    assert.throws(() => createBackup(file), /Cannot read .*pair.*none was written/s);
    assert.ok(!fs.existsSync(file));
  } finally {
    fs.chmodSync(sub, 0o700);
  }
  assert.equal(createBackup(file).encrypted, false);
});

test('restore: authorized_keys is rewritten by the installed app through the launcher', { skip: process.platform === 'win32' }, async () => {
  switchDirs('m8');
  seed();
  const file = path.join(env.root, 'm8.json.gz');
  createBackup(file);
  const base = switchDirs('m8-restored');
  // A launcher that records the call and writes a line only it would write.
  const launcher = path.join(base, 'launcher.sh');
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(launcher, `#!/bin/sh\necho "$@" >> '${base}/launcher.log'\nprintf '# written by the launcher\\n' > "$BUNSHIN_AUTHORIZED_KEYS"\n`, { mode: 0o755 });
  process.env.BUNSHIN_LAUNCHER = launcher;
  try {
    const res = await restoreBackup(file);
    assert.equal(res.synced, true, res.syncError);
    assert.equal(fs.readFileSync(path.join(base, 'launcher.log'), 'utf8'), 'gate sync\n');
    assert.equal(fs.readFileSync(process.env.BUNSHIN_AUTHORIZED_KEYS, 'utf8'), '# written by the launcher\n', 'not rewritten in-process');
    // a failing sync is reported, the restore itself stands
    fs.writeFileSync(launcher, '#!/bin/sh\necho "cannot write authorized_keys" >&2\nexit 4\n', { mode: 0o755 });
    writeNotes('changed\n');
    const res2 = await restoreBackup(file, { confirm: () => true });
    assert.deepEqual(res2.written, ['gate/notes.md']);
    assert.equal(res2.synced, false);
    assert.match(res2.syncError, /cannot write authorized_keys/);
  } finally {
    delete process.env.BUNSHIN_LAUNCHER;
  }
});
