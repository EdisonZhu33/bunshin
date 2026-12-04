// install/install.sh end to end into temp dirs (DESIGN §13.1), then the installed launcher's
// `version` / `doctor`, an idempotent re-run, and `uninstall`.
// The engine comes from a tarball of a fake engine, or of BUNSHIN_TEST_ENGINE_DIR when set.

import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { installEnv, makeFakeEngineDir, makeTgz, REPO, ENGINE_PKG_REL } from './fixtures/ops-helpers.mjs';
import { VERSION } from '../src/core/version.js';

const SCRIPT = path.join(REPO, 'install', 'install.sh');
const skip = process.platform === 'win32';
const hasGate = fs.existsSync(path.join(REPO, 'src', 'cli', 'gate.js'));
const hasDoctor = fs.existsSync(path.join(REPO, 'src', 'cli', 'doctor.js'));
const realEngine = process.env.BUNSHIN_TEST_ENGINE_DIR;
const FOREIGN_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl alice@example';

const E = installEnv('bt-ops-install-');
// No SSH server in these runs: `init --self` (run by install.sh with --gate) finds no host key
// and is skipped with a hint, so the real /etc/ssh is not read and doctor has no machine to dial.
// The self entry is covered in test/install-sh.test.js.
E.env.BUNSHIN_SSHD_HOST_KEY = path.join(E.root, 'etc', 'ssh_host_ed25519_key.pub');
let engineTgz;
after(() => E.cleanup());
before(() => {
  if (skip) return;
  const src = realEngine || makeFakeEngineDir(path.join(E.root, 'fake-engine'));
  engineTgz = makeTgz(src, path.join(E.root, 'engine.tgz'));
});

const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;

/** Run install.sh / the installed launcher detached (no controlling terminal: never prompts). */
const sh = (args, extra = {}, timeout = 300000) => spawnSync('sh', args, { env: { ...E.env, ...extra }, encoding: 'utf8', timeout, detached: true });
const launcher = () => path.join(E.broot, 'bin', 'bunshin');

test('install.sh passes sh -n, dash -n and shellcheck (when present)', { skip }, () => {
  for (const s of [SCRIPT]) {
    const r = spawnSync('sh', ['-n', s], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    if (has('dash')) {
      const d = spawnSync('dash', ['-n', s], { encoding: 'utf8' });
      assert.equal(d.status, 0, d.stderr);
    }
    if (has('shellcheck')) {
      const c = spawnSync('shellcheck', ['-s', 'sh', '-S', 'warning', s], { encoding: 'utf8' });
      assert.equal(c.status, 0, c.stdout + c.stderr);
    }
  }
  const bad = sh([SCRIPT, '--frobnicate']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /未知选项/);
  const missing = sh([SCRIPT, '--bundle']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /需要一个值/);
});

test('install.ps1 / uninstall.ps1: ASCII-only, messages as \\u escapes, DESIGN params and launcher', () => {
  // ASCII-only: `irm | iex` cannot take a UTF-8 BOM, and `-File` without a BOM reads the ANSI code page.
  for (const f of ['install.ps1', 'uninstall.ps1']) {
    const text = fs.readFileSync(path.join(REPO, 'install', f), 'utf8');
    assert.ok(!/[^\x00-\x7f]/.test(text), `${f} must be ASCII-only`);
    const literals = [...text.matchAll(/\bT '((?:[^']|'')*)'/g)].map((m) => m[1]);
    assert.ok(literals.length > 5, f);
    for (const lit of literals) assert.ok(!/\\(?!u[0-9a-f]{4})/.test(lit), `only \\uXXXX escapes in T literals: ${lit}`);
    assert.ok(literals.some((l) => /\\u[4-9][0-9a-f]{3}/.test(l)), `${f} has Chinese messages`);
    assert.match(text, /-Verb RunAs/);
    assert.match(text, /\[switch\] \$Relaunched/);
  }
  const ps = fs.readFileSync(path.join(REPO, 'install', 'install.ps1'), 'utf8');
  for (const p of ['Bundle', 'FromDir', 'Id', 'Name', 'Pair', 'SshPort', 'AllowFrom', 'KeyOnly', 'NoMcp', 'DesktopElevated', 'Yes']) {
    assert.match(ps, new RegExp(`\\] \\$${p}\\b`), p);
  }
  assert.ok(ps.includes("'LocalSubnet,100.64.0.0/10,fd7a:115c:a1e0::/48'"));
  assert.ok(ps.includes('Get-Variable -Name c -ValueOnly'));
  const cmdLines = [
    '@echo off', 'setlocal', 'set "BUNSHIN_ROOT=%~dp0.."', 'set "BUNSHIN_NODE=node"',
    'if exist "%BUNSHIN_ROOT%\\node\\node.exe" set "BUNSHIN_NODE=%BUNSHIN_ROOT%\\node\\node.exe"',
    '"%BUNSHIN_NODE%" "%BUNSHIN_ROOT%\\app\\bin\\bunshin.mjs" %*', 'exit /b %ERRORLEVEL%',
  ];
  for (const line of cmdLines) assert.ok(ps.includes(`'${line}'`), line);
  for (const k of ['capabilityInstalled', 'configBackup', 'configCreated', 'startupTypeBefore', 'firewallRule', 'authorizedKeysCreated', 'scheduledTask', 'shortcut']) {
    assert.ok(ps.includes(k), `install-state field ${k}`);
  }
});

test('install.sh end to end: app, launchers, engine, keys, gate; then version and doctor', { skip, timeout: 600000 }, () => {
  // things that are not bunshin's and must survive install + uninstall
  fs.mkdirSync(path.join(E.home, '.local', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(E.home, '.local', 'bin', 'other-tool'), '#!/bin/sh\n');
  fs.mkdirSync(path.dirname(E.authKeys), { recursive: true });
  fs.writeFileSync(E.authKeys, `${FOREIGN_KEY}\n`, { mode: 0o600 });

  const args = [SCRIPT, '--from-dir', REPO, '--engine-from', engineTgz, '--no-mcp', '--passphrase-env', 'TP', '--id', 'inst1', '--name', '测试机'];
  if (hasGate) args.push('--gate');
  const r = sh(args, { TP: 'install-pass' });
  assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /bunshin 安装完成/);
  assert.match(r.stdout, /引擎：已就绪/);

  // app copied without .git .dev test node_modules; stamp written
  const app = path.join(E.broot, 'app');
  assert.ok(fs.existsSync(path.join(app, 'bin', 'bunshin.mjs')));
  assert.ok(fs.existsSync(path.join(app, 'src', 'ops', 'bundle.js')));
  for (const x of ['test', '.dev', '.git', 'node_modules']) assert.ok(!fs.existsSync(path.join(app, x)), x);
  const stamp = JSON.parse(fs.readFileSync(path.join(app, '.bunshin-stamp.json'), 'utf8'));
  assert.equal(stamp.version, VERSION);
  assert.equal(stamp.source, 'dir');

  // launchers: ROOT/bin/bunshin and ~/.local/bin/bunshin, absolute paths, marker
  for (const f of [launcher(), path.join(E.home, '.local', 'bin', 'bunshin')]) {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(text.startsWith('#!/bin/sh\n# bunshin launcher (written by install.sh)\n'), f);
    assert.ok(text.includes(`BUNSHIN_ROOT='${E.broot}'`));
    assert.ok(text.includes(`'${path.join(app, 'bin', 'bunshin.mjs')}' "$@"`));
    assert.equal(fs.statSync(f).mode & 0o111, 0o111);
  }
  assert.ok(fs.existsSync(path.join(E.home, '.local', 'bin', 'other-tool')));

  // engine in ROOT/engine; client home with both keys; gate
  assert.ok(fs.existsSync(path.join(E.broot, 'engine', ENGINE_PKG_REL, 'dist', 'index.js')));
  const config = JSON.parse(fs.readFileSync(path.join(E.bhome, 'config.json'), 'utf8'));
  assert.equal(config.machineId, 'inst1');
  assert.equal(config.name, '测试机');
  for (const k of ['ai', 'ai.pub', 'admin.pem', 'admin.pub']) assert.ok(fs.existsSync(path.join(E.bhome, 'keys', k)), k);
  assert.equal(fs.statSync(path.join(E.bhome, 'keys', 'ai')).mode & 0o777, 0o600);
  if (hasGate) {
    const gate = JSON.parse(fs.readFileSync(path.join(E.gate, 'gate.json'), 'utf8'));
    assert.equal(gate.machineId, 'inst1');
    const ak = fs.readFileSync(E.authKeys, 'utf8');
    assert.ok(ak.startsWith(`${FOREIGN_KEY}\n`), 'foreign authorized_keys line kept');
    assert.ok(ak.includes('# >>> bunshin managed block'));
  }

  // the installed launcher runs
  const v = sh([launcher(), 'version']);
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, new RegExp(`bunshin ${VERSION.replace(/\./g, '\\.')}`));
  const chk = sh([launcher(), 'engine', 'check']);
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
  if (hasDoctor) {
    const d = sh([launcher(), 'doctor'], {}, 120000);
    assert.ok(d.status === 0 || d.status === 1, d.stderr);
    assert.match(d.stdout, /OK/);
    assert.match(d.stdout, /engine/i);
    assert.match(d.stdout, /检查完成/);
  }
});

test('install.sh is idempotent: re-run keeps keys, keeps app.prev, skips the engine', { skip, timeout: 600000 }, () => {
  const keyBefore = fs.readFileSync(path.join(E.bhome, 'keys', 'ai.pub'), 'utf8');
  const adminBefore = fs.readFileSync(path.join(E.bhome, 'keys', 'admin.pub'), 'utf8');
  const args = [SCRIPT, '--from-dir', REPO, '--engine-from', engineTgz, '--no-mcp', '--id', 'inst1'];
  if (hasGate) args.push('--gate');
  // no passphrase source this time: the admin key exists, so nothing is asked
  const r = sh(args);
  assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /跳过安装/);
  assert.ok(!/管理密钥：未创建/.test(r.stdout));
  assert.equal(fs.readFileSync(path.join(E.bhome, 'keys', 'ai.pub'), 'utf8'), keyBefore);
  assert.equal(fs.readFileSync(path.join(E.bhome, 'keys', 'admin.pub'), 'utf8'), adminBefore);
  assert.ok(fs.existsSync(path.join(E.broot, 'app.prev', 'bin', 'bunshin.mjs')));
  assert.ok(!fs.existsSync(path.join(E.broot, 'app.new')));
  if (hasGate) {
    const ak = fs.readFileSync(E.authKeys, 'utf8');
    assert.equal(ak.split('# >>> bunshin managed block').length, 2, 'exactly one managed block');
  }
});

test('install.sh without any passphrase source creates no admin key (and says so)', { skip, timeout: 600000 }, () => {
  const F = installEnv('bt-ops-install2-');
  F.env.BUNSHIN_SSHD_HOST_KEY = path.join(F.root, 'etc', 'ssh_host_ed25519_key.pub');
  try {
    const bundle = path.join(F.root, 'app.tgz');
    const mk = spawnSync(process.execPath, ['--input-type=module', '-e', `import { makeBundle } from ${JSON.stringify(path.join(REPO, 'src', 'ops', 'bundle.js'))}; makeBundle(${JSON.stringify(bundle)});`], { encoding: 'utf8' });
    assert.equal(mk.status, 0, mk.stderr);
    const r = spawnSync('sh', [SCRIPT, '--bundle', bundle, '--engine-from', engineTgz, '--no-mcp', '--yes'], { env: F.env, encoding: 'utf8', timeout: 300000, detached: true });
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /管理密钥：未创建/);
    assert.ok(fs.existsSync(path.join(F.bhome, 'keys', 'ai')));
    assert.ok(!fs.existsSync(path.join(F.bhome, 'keys', 'admin.pem')));
    const stamp = JSON.parse(fs.readFileSync(path.join(F.broot, 'app', '.bunshin-stamp.json'), 'utf8'));
    assert.equal(stamp.source, 'bundle');
    // a later `bunshin init` with a passphrase adds the admin key and keeps the ai key
    const ai = fs.readFileSync(path.join(F.bhome, 'keys', 'ai.pub'), 'utf8');
    const i = spawnSync('sh', [path.join(F.broot, 'bin', 'bunshin'), 'init', '--passphrase-env', 'TP'], { env: { ...F.env, TP: 'later' }, encoding: 'utf8', detached: true });
    assert.equal(i.status, 0, i.stderr);
    assert.ok(fs.existsSync(path.join(F.bhome, 'keys', 'admin.pem')));
    assert.equal(fs.readFileSync(path.join(F.bhome, 'keys', 'ai.pub'), 'utf8'), ai);
  } finally {
    F.cleanup();
  }
});

test('uninstall removes only what the installer created', { skip, timeout: 120000 }, () => {
  const r = sh([launcher(), 'uninstall', '--yes']);
  assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /已删除/);
  assert.ok(!fs.existsSync(E.broot), 'install root removed');
  assert.ok(!fs.existsSync(path.join(E.home, '.local', 'bin', 'bunshin')), 'launcher copy removed');
  assert.ok(!fs.existsSync(E.bhome), 'client home removed');
  assert.ok(!fs.existsSync(E.gate), 'gate data removed');
  assert.ok(fs.existsSync(path.join(E.home, '.local', 'bin', 'other-tool')), 'other files in ~/.local/bin kept');
  assert.equal(fs.readFileSync(E.authKeys, 'utf8'), `${FOREIGN_KEY}\n`, 'authorized_keys back to its own lines');
  // without a terminal and without --yes nothing happens
  const again = spawnSync(process.execPath, [path.join(REPO, 'bin', 'bunshin.mjs'), 'uninstall'], { env: E.env, encoding: 'utf8', detached: true });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /--yes/);
});
