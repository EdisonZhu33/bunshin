import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { BIN, newKeyLine, readAudit } from './fixtures/gate-harness.mjs';
import { forcedArgs, parseFeatureWords } from '../src/cli/gate.js';

const env = setupTempEnv('bt-gcli-');
after(() => env.cleanup());
const run = (args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ...env.env, ...extra }, encoding: 'utf8', timeout: 20000 });
const peers = () => JSON.parse(fs.readFileSync(path.join(env.gate, 'peers.json'), 'utf8')).peers;
const authKeys = () => (fs.existsSync(env.authKeys) ? fs.readFileSync(env.authKeys, 'utf8') : '');

test('gate: usage, sync before init, init, forced-command argument errors', () => {
  let r = run(['gate']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /bunshin gate init/);
  assert.equal(r.stdout, '');
  r = run(['gate', 'sync']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /先运行 bunshin gate init/);
  r = run(['peer', 'list']);
  assert.match(r.stderr, /gate init/);
  r = run(['gate', 'init', '--id', 'lab1', '--name', '实验室']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /机器 ID：lab1/);
  assert.match(r.stdout, /名称：实验室/);
  const gate = JSON.parse(fs.readFileSync(path.join(env.gate, 'gate.json'), 'utf8'));
  assert.equal(gate.machineId, 'lab1');
  assert.ok(fs.existsSync(path.join(env.gate, 'notes.md')));
  assert.equal(run(['gate', 'init', '--id', 'Bad Id']).status, 1);
  // A word that is not an option is still refused ...
  r = run(['gate', '--peer', 'x', 'stray']);
  assert.equal(r.status, 2);
  assert.match(JSON.parse(r.stdout).error, /Unexpected argument "stray"/);
  // ... an option this version does not know is skipped (a line written by a newer version
  // must not lock everyone out after a rollback): the request gets as far as the peer check.
  r = run(['gate', '--peer', 'nobody', '--key', 'ai', '--future', 'x', '--flag']);
  assert.equal(r.status, 3);
  assert.doesNotMatch(r.stdout, /Unexpected argument/);
  r = run(['gate', '--peer', 'nobody', '--key', 'ai']);
  assert.equal(r.status, 3);
  assert.equal(JSON.parse(r.stdout).ok, false);
});

test('peer add / list / show / set / suspend / resume / remove keep authorized_keys in sync', () => {
  const ai = newKeyLine('laptop-ai');
  const keyFile = path.join(env.root, 'admin.pub');
  fs.writeFileSync(keyFile, newKeyLine('laptop-admin') + '\n');
  let r = run(['peer', 'add', 'laptop', '--ai-key', ai, '--admin-key', '@' + keyFile, '--caps', 'full', '--name', '笔记本', '--expires', '7d']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /已添加访问者 laptop/);
  let p = peers().find((x) => x.id === 'laptop');
  assert.equal(p.name, '笔记本');
  assert.equal(p.caps.run, 'auto');
  assert.ok(Date.parse(p.expires) > Date.now() + 6 * 86400000);
  assert.match(authKeys(), /--peer laptop --key ai(?: --fp SHA256:\S{43})?",expiry-time="\d{12}" ssh-ed25519/);
  assert.match(authKeys(), /--peer laptop --key admin/);
  assert.match(run(['peer', 'add', 'laptop', '--ai-key', newKeyLine('x')]).stderr, /已存在/);
  r = run(['peer', 'add', 'bare', '--ai-key', newKeyLine('bare')]);
  assert.match(r.stdout, /没有指定 --caps/);
  assert.equal(peers().find((x) => x.id === 'bare').caps.read, 'deny');

  r = run(['peer', 'list']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /laptop\s+笔记本\s+正常\s+ai\+admin\s+read write run transfer forward/);
  assert.match(r.stdout, /bare .*（无）/);
  assert.equal(JSON.parse(run(['peer', 'list', '--json']).stdout).length, 2);
  assert.equal(JSON.parse(run(['peer', 'show', 'laptop']).stdout).id, 'laptop');

  r = run(['peer', 'set', 'laptop', '--caps', 'run=confirm,write=deny', '--until', 'read=2h', '--read-paths', '/srv/a, /srv/b', '--expires', 'none']);
  assert.equal(r.status, 0, r.stderr);
  p = peers().find((x) => x.id === 'laptop');
  assert.equal(p.caps.run, 'confirm');
  assert.equal(p.caps.write, 'deny');
  assert.equal(p.caps.read, 'auto');
  assert.ok(Date.parse(p.until.read) > Date.now());
  assert.deepEqual(p.paths.read, ['/srv/a', '/srv/b']);
  assert.equal(p.expires, null);
  assert.doesNotMatch(authKeys(), /--peer laptop --key ai[^"]*",expiry-time/);
  assert.match(authKeys(), /--peer laptop --key ai[^"]*" ssh-ed25519/);
  assert.match(run(['peer', 'list']).stdout, /run\?/);
  assert.equal(run(['peer', 'set', 'laptop']).status, 2);
  assert.equal(run(['peer', 'set', 'laptop', '--until', 'fly=2h']).status, 2);
  assert.equal(run(['peer', 'set', 'ghost', '--caps', 'full']).status, 1);

  r = run(['peer', 'suspend', 'laptop']);
  assert.equal(r.status, 0);
  assert.doesNotMatch(authKeys(), /--peer laptop/);
  assert.match(run(['peer', 'list']).stdout, /laptop\s+笔记本\s+已暂停/);
  run(['peer', 'resume', 'laptop']);
  assert.match(authKeys(), /--peer laptop --key ai/);
  r = run(['peer', 'remove', 'laptop']);
  assert.equal(r.status, 0);
  assert.doesNotMatch(authKeys(), /laptop/);
  assert.equal(run(['peer', 'remove', 'laptop']).status, 1);
  const audit = readAudit(env.gate).filter((e) => e.mode === 'cli');
  assert.deepEqual(audit.filter((e) => e.ok).map((e) => e.tool), ['peer.add', 'peer.add', 'peer.set', 'peer.suspend', 'peer.resume', 'peer.remove']);
});

test('gate sync rewrites only the managed block', () => {
  fs.mkdirSync(path.dirname(env.authKeys), { recursive: true });
  fs.writeFileSync(env.authKeys, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherKeyOtherKeyOtherKeyOtherKeyOtherKey00 alice@example\n');
  let r = run(['gate', 'sync']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /已更新/);
  const text = authKeys();
  assert.ok(text.startsWith('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherKey'));
  assert.match(text, /# >>> bunshin managed block/);
  assert.match(text, /--peer bare --key ai/);
  r = run(['gate', 'sync']);
  assert.match(r.stdout, /无需改动/);
});

test('forced command arguments: --fp is passed on, unknown --name value pairs are ignored', () => {
  assert.deepEqual(forcedArgs(['--peer', 'laptop', '--key', 'ai', '--fp', 'SHA256:abc']), { peer: 'laptop', key: 'ai', fp: 'SHA256:abc' });
  assert.deepEqual(forcedArgs(['--peer=laptop', '--key=admin', '--fp=SHA256:x=y']), { peer: 'laptop', key: 'admin', fp: 'SHA256:x=y' });
  assert.deepEqual(forcedArgs(['--peer', 'laptop', '--future', 'x', '--key', 'ai', '--later=1', '--flag']), { peer: 'laptop', key: 'ai' });
  assert.deepEqual(forcedArgs(['--pair', 'a'.repeat(32)]), { pair: 'a'.repeat(32) });
  assert.match(forcedArgs(['--peer', 'laptop', 'stray']).error, /Unexpected argument "stray"/);
  assert.match(forcedArgs(['--peer']).error, /Missing value for --peer/);
  assert.match(forcedArgs(['--peer', '--key', 'ai']).error, /Missing value for --peer/);
});

test('forced command with --fp and an unknown pair reaches the gate', () => {
  const ai = newKeyLine('fp-ai');
  assert.equal(run(['peer', 'add', 'fpbox', '--ai-key', ai, '--caps', 'readonly']).status, 0);
  // Take the fingerprint from the line the installed code wrote, when it writes one.
  const line = authKeys().split('\n').find((l) => l.includes('--peer fpbox --key ai')) || '';
  const fp = /--fp (\S+?)"/.exec(line)?.[1];
  const args = ['gate', '--peer', 'fpbox', '--key', 'ai', ...(fp ? ['--fp', fp] : []), '--future', 'x'];
  const r = run(args, { SSH_ORIGINAL_COMMAND: 'bunshin hello' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const hello = JSON.parse(r.stdout.trim().split('\n')[0]);
  assert.equal(hello.ok, true);
  assert.equal(hello.peer, 'fpbox');
  if (hello.supports?.includes('fp')) {
    // A gate that binds lines to keys (CONTRACTS §D.3) refuses a fingerprint that is not the
    // stored key's: proof that the value given here arrives in runGate.
    const bad = run(['gate', '--peer', 'fpbox', '--key', 'ai', '--fp', 'SHA256:' + 'A'.repeat(43)], { SSH_ORIGINAL_COMMAND: 'bunshin hello' });
    assert.equal(bad.status, 3, bad.stdout);
    assert.equal(JSON.parse(bad.stdout.trim().split('\n')[0]).ok, false);
  }
  assert.equal(run(['peer', 'remove', 'fpbox']).status, 0);
});

test('gate --help prints the usage on stdout and exits 0', () => {
  for (const flag of ['--help', '-h', 'help']) {
    const r = run(['gate', flag]);
    assert.equal(r.status, 0, flag);
    assert.match(r.stdout, /bunshin gate init/);
    assert.match(r.stdout, /bunshin gate features/);
    assert.match(r.stdout, /bunshin gate notes/);
    assert.doesNotMatch(r.stdout, /"ok":false/);
  }
});

test('gate features: show, change, --json, wrong input', () => {
  let r = run(['gate', 'features', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).features.protect, true);
  r = run(['gate', 'features', 'protect=false', 'confirmTimeoutSec=90', 'protectExtra=/srv/a, /srv/b']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /protect = false/);
  r = run(['gate', 'features', '--json']);
  const f = JSON.parse(r.stdout).features;
  assert.equal(f.protect, false);
  assert.equal(f.confirmTimeoutSec, 90);
  assert.deepEqual(f.protectExtra, ['/srv/a', '/srv/b']);
  assert.equal(f.auditLog, true, 'untouched switches keep their value');
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.gate, 'gate.json'), 'utf8')).features.protect, false);
  // back on, and the list emptied
  r = run(['gate', 'features', 'protect=on', 'protectExtra=', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).features.protect, true);
  assert.deepEqual(JSON.parse(r.stdout).features.protectExtra, []);
  // wrong input changes nothing
  assert.equal(run(['gate', 'features', 'nosuch=1']).status, 2);
  assert.equal(run(['gate', 'features', 'protect=maybe']).status, 2);
  assert.equal(run(['gate', 'features', 'confirmTimeoutSec=abc']).status, 2);
  r = run(['gate', 'features', 'confirmTimeoutSec=100000']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /没有改动/);
  assert.equal(JSON.parse(run(['gate', 'features', '--json']).stdout).features.confirmTimeoutSec, 90);
  assert.ok(readAudit(env.gate).some((e) => e.mode === 'cli' && e.tool === 'features.set' && e.ok));
  assert.deepEqual(parseFeatureWords(['notify=off', 'auditRetentionDays=30']), { notify: false, auditRetentionDays: 30 });
});

test('gate notes: show, --set, --append, --file', () => {
  let r = run(['gate', 'notes', '--set', '这台机器跑训练任务']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(env.gate, 'notes.md'), 'utf8'), '这台机器跑训练任务\n');
  r = run(['gate', 'notes', '--append', 'data is under /srv/data']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(run(['gate', 'notes']).stdout, '这台机器跑训练任务\ndata is under /srv/data\n');
  const f = path.join(env.root, 'notes-in.md');
  fs.writeFileSync(f, '# from a file\n');
  assert.equal(run(['gate', 'notes', '--file', f]).status, 0);
  assert.equal(run(['gate', 'notes']).stdout, '# from a file\n');
  assert.equal(run(['gate', 'notes', '--set', 'a', '--append', 'b']).status, 2);
  assert.equal(run(['gate', 'notes', '--file', path.join(env.root, 'missing.md')]).status, 1);
  assert.equal(run(['gate', 'notes']).stdout, '# from a file\n');
});

test('an unreadable gate directory is not reported as "no gate"', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  fs.chmodSync(env.gate, 0o000);
  try {
    for (const args of [['peer', 'list'], ['gate', 'sync'], ['gate', 'features'], ['gate', 'init']]) {
      const r = run(args);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.stderr, /没有权限读写/, args.join(' '));
      assert.doesNotMatch(r.stderr, /先运行 bunshin gate init/, args.join(' '));
      assert.ok(r.stderr.includes(env.gate), 'the message names the directory');
    }
  } finally {
    fs.chmodSync(env.gate, 0o700);
  }
  assert.equal(run(['peer', 'list']).status, 0);
});
