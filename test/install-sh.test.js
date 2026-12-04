// Behaviour of install/install.sh with fake commands (DESIGN §13.1): option help, Node
// selection (system Node only from 22.12.0 on, private download otherwise), MCP registration
// with and without a client, the machine's own entry, the installer base URL, pairing against
// a loopback master, and the launcher check. Everything lives in temp directories; `node`,
// `claude` and `ssh` on PATH are stand-ins, and nothing is downloaded (file:// sources).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { installEnv, makeFakeEngineDir, makeTgz, writeHostKey, REPO } from './fixtures/ops-helpers.mjs';
import { decodeCode } from '../src/core/pairing.js';

const SCRIPT = path.join(REPO, 'install', 'install.sh');
const BIN = path.join(REPO, 'bin', 'bunshin.mjs');
const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const LOOP_SSH = fileURLToPath(new URL('./fixtures/loop-ssh.mjs', import.meta.url));
const FAKE_NODE = fileURLToPath(new URL('./fixtures/install-fake-node.sh', import.meta.url));
const FAKE_LDD = fileURLToPath(new URL('./fixtures/install-fake-ldd.sh', import.meta.url));
const text = fs.readFileSync(SCRIPT, 'utf8');

const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
const skip = process.platform === 'win32';
// file:// sources are fetched with curl (wget cannot read them).
const skipFetch = skip || !has('curl');
const SYSTEM_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const systemHasClient = SYSTEM_DIRS.some((d) => ['claude', 'codex'].some((n) => fs.existsSync(path.join(d, n))));

const S = installEnv('bt-install-sh-');
const envs = [S];
let engineTgz;
after(() => {
  for (const e of envs) e.cleanup();
});
before(() => {
  if (skip) return;
  for (const f of [FAKE_NODE, FAKE_LDD]) assert.ok(fs.statSync(f).mode & 0o111, `${f} must be executable (chmod +x)`);
  engineTgz = makeTgz(makeFakeEngineDir(path.join(S.root, 'fake-engine')), path.join(S.root, 'engine.tgz'));
});

/** An executable sh script. */
function script(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

/** True when a program stored in `dir` can be executed (false on a noexec mount). */
function canExec(dir) {
  const probe = script(path.join(dir, `probe-${process.pid}`), 'exit 0');
  try {
    return !spawnSync(probe, [], { stdio: 'ignore' }).error;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

/**
 * A fresh installation tree. PATH holds only `bin` (a `node`, optionally a fake `claude`) and the
 * system directories, so the developer's own claude / codex are never found. The stand-ins are
 * symlinks to executables outside the temp directory: they also work where it is mounted noexec.
 * @param {string} prefix
 * @param {{node?:string|null, claude?:boolean}} [opts] node: version the PATH node reports (default: the real one; null: no node on PATH)
 */
function mkEnv(prefix, { node, claude = false } = {}) {
  const E = installEnv(prefix);
  envs.push(E);
  const bin = path.join(E.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  if (node === undefined) fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  else if (node !== null) {
    fs.symlinkSync(FAKE_NODE, path.join(bin, 'node'));
    Object.assign(E.env, { FAKE_NODE_VERSION: node, FAKE_NODE_REAL: process.execPath });
  }
  if (claude) fs.symlinkSync(FAKE_CLAUDE, path.join(bin, 'claude'));
  // A glibc `ldd` unless a test says otherwise: the Node selection must not depend on the libc of
  // the machine running the tests (on musl no Node download exists).
  fs.symlinkSync(FAKE_LDD, path.join(bin, 'ldd'));
  Object.assign(E.env, {
    FAKE_LDD_OUTPUT: 'ldd (GNU libc) 2.39',
    PATH: [bin, ...SYSTEM_DIRS].join(path.delimiter),
    BUNSHIN_CLAUDE_JSON: path.join(E.root, 'claude.json'),
    BUNSHIN_CLAUDE_MD: path.join(E.root, 'claude', 'CLAUDE.md'),
    BUNSHIN_AGENTS_MD: path.join(E.root, 'codex', 'AGENTS.md'),
    FAKE_CLAUDE_LOG: path.join(E.root, 'claude.log'),
    // No SSH server unless a test provides one: the real /etc/ssh is never read.
    BUNSHIN_SSHD_HOST_KEY: path.join(E.root, 'etc', 'ssh_host_ed25519_key.pub'),
    BUNSHIN_SSHD_PORT: '2290',
  });
  return { ...E, bin };
}

/** Run install.sh detached (no controlling terminal, so no passphrase prompt). */
const install = (E, args, extra = {}, timeout = 300000) =>
  spawnSync('sh', [SCRIPT, ...args], { env: { ...E.env, ...extra }, encoding: 'utf8', timeout, detached: true });
const out = (r) => `status ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`;
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const launcherOf = (E) => fs.readFileSync(path.join(E.broot, 'bin', 'bunshin'), 'utf8');

/** A directory that looks like a Node.js release folder: one archive for this platform plus SHASUMS256.txt. */
function fakeNodeDist(dir, version, { corrupt = false } = {}) {
  const nos = { linux: 'linux', darwin: 'darwin' }[process.platform];
  const narch = { x64: 'x64', arm64: 'arm64', arm: 'armv7l', ppc64: 'ppc64le', s390x: 's390x' }[process.arch];
  if (!nos || !narch) return null;
  const name = `node-v${version}-${nos}-${narch}`;
  const stage = path.join(dir, 'stage');
  // The "release" is a symlink to the Node running this test: it starts wherever it is unpacked.
  fs.mkdirSync(path.join(stage, name, 'bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(stage, name, 'bin', 'node'));
  fs.mkdirSync(dir, { recursive: true });
  const tgz = path.join(dir, `${name}.tar.gz`);
  const r = spawnSync('tar', ['-czf', tgz, '-C', stage, name], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const sum = corrupt ? '0'.repeat(64) : crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
  fs.writeFileSync(path.join(dir, 'SHASUMS256.txt'), `${'1'.repeat(64)}  node-v${version}-win-x64.zip\n${sum}  ${name}.tar.gz\n`);
  fs.rmSync(stage, { recursive: true, force: true });
  return pathToFileURL(dir).href.replace(/\/$/, '');
}

// A bundle path that does not exist: the script stops right after the Node step, which keeps
// the Node selection cases fast.
const STOP_AFTER_NODE = ['--bundle', path.join(S.root, 'no-such-bundle.tgz')];

test('--help lists every option the parser accepts, also when the script is piped into sh', { skip }, () => {
  const loop = text.slice(text.indexOf('while [ "$#" -gt 0 ]; do'), text.indexOf('\ndone\n', text.indexOf('while [ "$#" -gt 0 ]; do')));
  const options = [...new Set([...loop.matchAll(/^\s+(--[a-z][a-z-]*)(?:=\*)?(?:\|-[a-z])?\)/gm)].map((m) => m[1]))];
  for (const o of ['--bundle', '--from-dir', '--id', '--name', '--gate', '--pair', '--no-mcp', '--passphrase-env', '--engine-from', '--yes', '--help']) {
    assert.ok(options.includes(o), `parser has ${o} (found: ${options.join(' ')})`);
  }
  const fromFile = spawnSync('sh', [SCRIPT, '--help'], { encoding: 'utf8' });
  const piped = spawnSync('sh', ['-s', '--', '--help'], { input: text, encoding: 'utf8' });
  for (const r of [fromFile, piped]) {
    assert.equal(r.status, 0, r.stderr);
    for (const o of options) assert.ok(r.stdout.includes(o), `help mentions ${o}`);
    assert.ok(!/set -eu/.test(r.stdout), 'no script lines in the help');
  }
  assert.equal(piped.stdout, fromFile.stdout);
  // --yes is accepted and documented as having no effect
  assert.match(fromFile.stdout, /--yes[^\n]*没有作用/);
  assert.ok(!/NODE_MIN/.test(text), 'the major-only NODE_MIN check is gone');
});

test('a system Node is used only from 22.12.0 on (full version compare)', { skip }, () => {
  const cases = [
    ['v22.12.0', true], ['v22.12.1', true], ['v23.0.0', true], ['v24.3.0', true], ['v100.0.0', true],
    ['v22.11.9', false], ['v20.11.0', false], ['v21.99.99', false], ['v9.99.99', false], ['v18.20.4', false],
  ];
  for (const [version, used] of cases) {
    const E = mkEnv('bt-install-sh-ver-', { node: version });
    // nothing can be downloaded: an old Node is then either kept with a warning (>= 20) or the install stops
    const r = install(E, STOP_AFTER_NODE, { BUNSHIN_NODE_DIST: pathToFileURL(path.join(E.root, 'no-dist')).href }, 60000);
    assert.equal(r.status, 1, out(r));
    const fake = path.join(E.bin, 'node');
    if (used) {
      assert.ok(r.stdout.includes(`使用 Node.js：${fake}`), `${version} is used\n${out(r)}`);
      assert.ok(!/22\.12/.test(r.stderr), `${version}: no version complaint\n${out(r)}`);
    } else {
      assert.ok(!r.stdout.includes(`使用 Node.js：${fake}`), `${version} is not accepted as is\n${out(r)}`);
      assert.match(r.stderr, /22\.12\.0/, `${version}: the message names the needed version`);
    }
    // below 20 nothing can run bunshin at all: the install stops at the Node step
    if (used || Number(version.slice(1).split('.')[0]) >= 20) assert.match(r.stderr, /找不到安装包/);
    else assert.match(r.stderr, /没有可用的 Node\.js/);
    E.cleanup();
  }
});

test('Node 20 on PATH: the private Node is downloaded (checksum verified) and the launcher uses it', { skip: skipFetch, timeout: 600000 }, (t) => {
  const E = mkEnv('bt-install-sh-n20-', { node: 'v20.11.0' });
  const dist = fakeNodeDist(path.join(E.root, 'dist'), '24.1.0');
  if (!dist) return t.skip(`no Node download exists for ${process.platform}-${process.arch}`);
  const r = install(E, ['--from-dir', REPO, '--engine-from', engineTgz, '--no-mcp', '--id', 'shn20'], { BUNSHIN_NODE_DIST: dist });
  assert.equal(r.status, 0, out(r));
  const priv = path.join(E.broot, 'node', 'bin', 'node');
  assert.ok(fs.existsSync(priv), 'private Node installed');
  assert.ok(r.stdout.includes(`Node.js 已安装到 ${path.join(E.broot, 'node')}`), out(r));
  const l = launcherOf(E);
  assert.ok(l.includes(`BUNSHIN_NODE='${priv}'`), l);
  assert.ok(l.includes(`exec '${priv}' `), l);
  assert.ok(!l.includes(path.join(E.bin, 'node')), 'the system Node 20 is not used');
  assert.ok(!fs.existsSync(path.join(E.broot, 'node.new')) && !fs.existsSync(path.join(E.broot, 'node.old')));
  // a re-run finds the private Node and keeps it (the system one is still too old)
  const again = install(E, STOP_AFTER_NODE, { BUNSHIN_NODE_DIST: pathToFileURL(path.join(E.root, 'gone')).href }, 60000);
  assert.ok(again.stdout.includes(`使用 Node.js：${priv}`), out(again));
});

test('a failed Node download keeps a Node >= 20 with a warning, replaces nothing, and stops without any Node', { skip: skipFetch, timeout: 600000 }, (t) => {
  // checksum mismatch: the archive is not installed
  const E = mkEnv('bt-install-sh-sum-', { node: 'v20.11.0' });
  const dist = fakeNodeDist(path.join(E.root, 'dist'), '24.1.0', { corrupt: true });
  if (!dist) return t.skip(`no Node download exists for ${process.platform}-${process.arch}`);
  let r = install(E, ['--from-dir', REPO, '--engine-from', engineTgz, '--no-mcp', '--id', 'shsum'], { BUNSHIN_NODE_DIST: dist });
  assert.equal(r.status, 0, out(r));
  assert.match(r.stderr, /SHA256/);
  assert.match(r.stderr, /暂时使用 .*20\.11\.0.*22\.12\.0/);
  assert.match(r.stdout, /Node\.js：.*低于 22\.12\.0/);
  assert.ok(!fs.existsSync(path.join(E.broot, 'node')), 'nothing was installed from the bad archive');
  assert.ok(launcherOf(E).includes(`BUNSHIN_NODE='${path.join(E.bin, 'node')}'`));

  // a release folder that only offers an older Node is refused the same way
  const F = mkEnv('bt-install-sh-olddist-', { node: 'v18.20.4' });
  const oldDist = fakeNodeDist(path.join(F.root, 'dist'), '22.11.0');
  r = install(F, STOP_AFTER_NODE, { BUNSHIN_NODE_DIST: oldDist }, 60000);
  assert.equal(r.status, 1, out(r));
  assert.match(r.stderr, /22\.11\.0 低于 22\.12\.0/);
  assert.match(r.stderr, /没有可用的 Node\.js/);
  assert.ok(!fs.existsSync(path.join(F.broot, 'node')));
});

test('musl: no Node download exists, so a fresh install stops and an existing one is kept with the package-manager hint', { skip: skip || process.platform !== 'linux', timeout: 600000 }, () => {
  // A fresh machine with the distribution's Node 20: stopping is the only honest outcome (the
  // engine could never be installed, and re-running online cannot change that).
  const E = mkEnv('bt-install-sh-musl-', { node: 'v20.11.0' });
  E.env.FAKE_LDD_OUTPUT = 'musl libc (x86_64)';
  // A dist that would work: it must not even be asked for.
  const dist = fakeNodeDist(path.join(E.root, 'dist'), '24.1.0');
  let r = install(E, ['--from-dir', REPO, '--engine-from', engineTgz, '--no-mcp', '--id', 'shmusl'], dist ? { BUNSHIN_NODE_DIST: dist } : {}, 60000);
  assert.equal(r.status, 1, out(r));
  assert.match(r.stderr, /musl/);
  assert.match(r.stderr, /包管理器安装 nodejs（>= 22\.12\.0），再重新运行本脚本/);
  assert.ok(!/联网后/.test(r.stdout + r.stderr), out(r));
  assert.ok(!/下载 Node\.js/.test(r.stdout), 'no download is attempted');
  assert.ok(!fs.existsSync(path.join(E.broot, 'app')) && !fs.existsSync(path.join(E.broot, 'node')), 'nothing was installed');
  assert.ok(!fs.existsSync(path.join(E.broot, 'bin', 'bunshin')), 'no launcher');

  // An existing install keeps working on the Node it has; warning and summary say what helps.
  fs.mkdirSync(path.join(E.broot, 'app'), { recursive: true });
  r = install(E, ['--from-dir', REPO, '--engine-from', engineTgz, '--no-mcp', '--id', 'shmusl']);
  assert.equal(r.status, 0, out(r));
  assert.match(r.stderr, /暂时使用 .*20\.11\.0.*请用包管理器安装 nodejs（>= 22\.12\.0）后重新运行本脚本/);
  assert.match(r.stdout, /Node\.js：.*低于 22\.12\.0；请用包管理器安装 nodejs/);
  assert.ok(!/联网后/.test(r.stdout + r.stderr), out(r));
  assert.ok(launcherOf(E).includes(`BUNSHIN_NODE='${path.join(E.bin, 'node')}'`));

  // Without musl the old hint stays: there a re-run online does fetch the newer Node.
  const F = mkEnv('bt-install-sh-glibc-', { node: 'v20.11.0' });
  r = install(F, STOP_AFTER_NODE, { BUNSHIN_NODE_DIST: pathToFileURL(path.join(F.root, 'no-dist')).href }, 60000);
  assert.match(r.stderr, /暂时使用 .*联网后重新运行本脚本即可/, out(r));
  assert.match(r.stderr, /找不到安装包/, 'a fresh install goes on after a failed download');
});

test('a real release listing without this platform counts as "no build" (stop on a fresh install); a page that is no listing does not', { skip: skipFetch, timeout: 600000 }, () => {
  // Listing with other platforms only (as for armv7l on newer Node): no download will ever exist.
  const E = mkEnv('bt-install-sh-nobuild-', { node: 'v20.11.0' });
  const listing = path.join(E.root, 'dist-other');
  fs.mkdirSync(listing, { recursive: true });
  fs.writeFileSync(path.join(listing, 'SHASUMS256.txt'), `${'1'.repeat(64)}  node-v24.1.0-win-x64.zip\n${'2'.repeat(64)}  node-v24.1.0-aix-ppc64.tar.gz\n`);
  let r = install(E, STOP_AFTER_NODE, { BUNSHIN_NODE_DIST: pathToFileURL(listing).href }, 60000);
  assert.equal(r.status, 1, out(r));
  assert.match(r.stderr, /包管理器安装 nodejs（>= 22\.12\.0），再重新运行本脚本/, out(r));
  assert.ok(!/找不到安装包/.test(r.stderr), 'it stops at the Node step');

  // A captive-portal page instead of the listing: a download problem, the old Node is kept.
  const F = mkEnv('bt-install-sh-portal-', { node: 'v20.11.0' });
  const portal = path.join(F.root, 'dist-portal');
  fs.mkdirSync(portal, { recursive: true });
  fs.writeFileSync(path.join(portal, 'SHASUMS256.txt'), '<html><body>Please log in to the hotel Wi-Fi</body></html>\n');
  r = install(F, STOP_AFTER_NODE, { BUNSHIN_NODE_DIST: pathToFileURL(portal).href }, 60000);
  assert.match(r.stderr, /暂时使用 .*联网后重新运行本脚本即可/, out(r));
  assert.match(r.stderr, /找不到安装包/, out(r));
});

test('fake claude on PATH + --gate: server registered, instruction block written, own machine entry', { skip, timeout: 600000 }, async () => {
  const E = mkEnv('bt-install-sh-mcp-', { claude: true });
  const hostKey = await writeHostKey(E.env.BUNSHIN_SSHD_HOST_KEY);
  const r = install(E, ['--from-dir', REPO, '--engine-from', engineTgz, '--gate', '--id', 'shmcp1', '--name', 'mcp box']);
  assert.equal(r.status, 0, out(r));

  // MCP: registered through the claude CLI, instruction block in CLAUDE.md
  const reg = readJson(E.env.BUNSHIN_CLAUDE_JSON).mcpServers.bunshin;
  assert.equal(reg.command, path.join(E.broot, 'bin', 'bunshin'));
  assert.deepEqual(reg.args, ['gateway']);
  const md = fs.readFileSync(E.env.BUNSHIN_CLAUDE_MD, 'utf8');
  assert.ok(md.includes('<!-- >>> bunshin >>> -->') && md.includes('<!-- <<< bunshin <<< -->'), md);
  assert.match(r.stdout, /MCP：已注册到 Claude Code \/ Codex/);

  // the machine is in its own machine list and is its own peer (linux-master-no-self-entry)
  const self = readJson(path.join(E.bhome, 'machines.json')).machines.find((m) => m.id === 'shmcp1');
  assert.ok(self, 'self entry in machines.json');
  assert.equal(self.hostKey, hostKey);
  assert.deepEqual([self.routes[0].host, self.routes[0].port], ['127.0.0.1', 2290]);
  const peer = readJson(path.join(E.gate, 'peers.json')).peers.find((p) => p.id === 'shmcp1');
  assert.ok(peer && peer.keys.ai, 'self peer with the ai key');
  assert.ok(fs.readFileSync(E.authKeys, 'utf8').includes('--peer shmcp1 --key ai'));
  assert.match(r.stdout, /本机：已加入自己的机器列表/);

  // no terminal, no passphrase source: no management key, and both follow-up commands are printed
  assert.ok(!fs.existsSync(path.join(E.bhome, 'keys', 'admin.pem')));
  assert.match(r.stdout, /管理密钥：未创建/);
  assert.match(r.stdout, /^\s*bunshin init\b/m);
  assert.match(r.stdout, /^\s*bunshin machine admin-key\b/m);

  // the launcher check: silent where the launcher can be executed directly (what sshd does),
  // a warning where the install root does not allow it
  if (canExec(E.root)) {
    assert.ok(!/不能直接执行/.test(r.stderr), r.stderr);
    const v = spawnSync(path.join(E.broot, 'bin', 'bunshin'), ['version'], { env: E.env, encoding: 'utf8' });
    assert.equal(v.status, 0, v.stderr);
  } else {
    assert.match(r.stderr, /不能直接执行/);
  }

  // the PATH hint names the right profile file for this system
  assert.match(r.stdout, process.platform === 'darwin' ? /~\/\.zprofile/ : /~\/\.profile/);
});

test('--no-mcp registers nothing and writes no instruction block, even with claude on PATH', { skip, timeout: 600000 }, () => {
  const E = mkEnv('bt-install-sh-nomcp-', { claude: true });
  const r = install(E, ['--from-dir', REPO, '--engine-from', engineTgz, '--no-mcp', '--id', 'shnomcp']);
  assert.equal(r.status, 0, out(r));
  assert.ok(!fs.existsSync(E.env.BUNSHIN_CLAUDE_JSON));
  assert.ok(!fs.existsSync(E.env.BUNSHIN_CLAUDE_MD));
  assert.ok(!fs.existsSync(E.env.FAKE_CLAUDE_LOG), 'claude was never called');
  assert.ok(!/MCP：/.test(r.stdout), r.stdout);
});

test('no MCP client on PATH: the register step still runs and the output says how to register later', { skip: skip || systemHasClient, timeout: 600000 }, () => {
  const E = mkEnv('bt-install-sh-noclient-');
  // --gate without an SSH host key: the self entry is skipped with a hint, the install succeeds
  const r = install(E, ['--from-dir', REPO, '--engine-from', engineTgz, '--gate', '--id', 'shnoclient']);
  assert.equal(r.status, 0, out(r));
  assert.ok(!/MCP：已注册/.test(r.stdout), r.stdout);
  assert.ok(!/MCP 注册失败/.test(r.stderr), r.stderr);
  assert.match(r.stdout, /bunshin mcp register --instructions/);
  assert.ok(!fs.existsSync(E.env.FAKE_CLAUDE_LOG));
  assert.ok(!fs.existsSync(E.env.BUNSHIN_CLAUDE_JSON));
  assert.match(r.stderr, /bunshin init --self/);
  assert.ok(fs.existsSync(path.join(E.gate, 'gate.json')), 'gate still set up');
});

test('BUNSHIN_INSTALL_BASE: the app bundle is fetched from <base>/bunshin.tgz; a missing bundle names --bundle', { skip: skipFetch, timeout: 600000 }, () => {
  const E = mkEnv('bt-install-sh-base-');
  const site = path.join(E.root, 'site');
  fs.mkdirSync(site, { recursive: true });
  const mk = spawnSync(process.execPath, ['--input-type=module', '-e', `import { makeBundle } from ${JSON.stringify(path.join(REPO, 'src', 'ops', 'bundle.js'))}; makeBundle(${JSON.stringify(path.join(site, 'bunshin.tgz'))});`], { encoding: 'utf8' });
  assert.equal(mk.status, 0, mk.stderr);
  const base = pathToFileURL(site).href;
  const r = install(E, ['--engine-from', engineTgz, '--no-mcp', '--id', 'shbase'], { BUNSHIN_INSTALL_BASE: `${base}/` });
  assert.equal(r.status, 0, out(r));
  assert.ok(r.stdout.includes(`${base}/bunshin.tgz`), r.stdout);
  assert.ok(fs.existsSync(path.join(E.broot, 'app', 'bin', 'bunshin.mjs')));
  assert.equal(readJson(path.join(E.broot, 'app', '.bunshin-stamp.json')).source, 'bundle');

  const F = mkEnv('bt-install-sh-base2-');
  const empty = path.join(F.root, 'empty');
  fs.mkdirSync(empty);
  const bad = install(F, ['--no-mcp'], { BUNSHIN_INSTALL_BASE: pathToFileURL(empty).href }, 60000);
  assert.equal(bad.status, 1, out(bad));
  assert.match(bad.stderr, /下载失败：.*bunshin\.tgz.*--bundle/);
  assert.ok(!fs.existsSync(path.join(F.broot, 'app')));

  // a raw.githubusercontent.com base selects that repository and ref instead of the built-in one
  assert.match(text, /https:\/\/raw\.githubusercontent\.com\/\*\/\*\/\*\/install\)/);
  assert.match(text, /archive\/\$REF\.tar\.gz/);
});

test('--pair <code> joins a master reached through the loopback ssh', { skip, timeout: 600000 }, async (t) => {
  // Master: client home, gate, a pairing code.
  const A = mkEnv('bt-install-sh-master-');
  await writeHostKey(A.env.BUNSHIN_SSHD_HOST_KEY);
  A.env.BUNSHIN_SSHD_PORT = '2291';
  const cli = (args) => spawnSync(process.execPath, [BIN, ...args], { env: A.env, encoding: 'utf8', timeout: 60000 });
  let r = cli(['init', '--id', 'shmaster', '--no-admin']);
  assert.equal(r.status, 0, r.stderr);
  r = cli(['pair', 'create', '--ttl', '10m', '--json']);
  if (r.status !== 0 && /network address/i.test(r.stderr)) return t.skip('this machine has no LAN address to put into a pairing code');
  assert.equal(r.status, 0, r.stderr);
  const { code } = JSON.parse(r.stdout);
  const token = decodeCode(code).t;

  // What sshd would run for the pairing key on the master: its forced command, in the master's environment.
  const masterGate = path.join(A.root, 'master-gate.mjs');
  const masterEnv = Object.fromEntries(Object.entries(A.env).filter(([k]) => k === 'HOME' || k === 'USERPROFILE' || k.startsWith('BUNSHIN_')));
  fs.writeFileSync(masterGate, `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, [${JSON.stringify(BIN)}, 'gate', '--pair', ${JSON.stringify(token)}], { env: { ...process.env, ...${JSON.stringify(masterEnv)} }, stdio: 'inherit' });
child.on('exit', (code, signal) => process.exit(signal ? 255 : code ?? 255));
`);

  const B = mkEnv('bt-install-sh-target-');
  const hostKeyB = await writeHostKey(B.env.BUNSHIN_SSHD_HOST_KEY);
  B.env.BUNSHIN_SSHD_PORT = '2292';
  r = install(B, ['--from-dir', REPO, '--engine-from', engineTgz, '--no-mcp', '--id', 'shtarget', '--pair', code], { BUNSHIN_SSH: LOOP_SSH, BUNSHIN_GATE_SCRIPT: masterGate });
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout, /配对：已加入主控/);
  assert.match(r.stdout, /守门程序：已启用/, '--pair implies --gate');

  const master = readJson(path.join(B.gate, 'peers.json')).peers.find((p) => p.id === 'shmaster');
  assert.ok(master, 'the master is a peer of the new machine');
  assert.equal(master.caps.manage, 'auto');
  assert.ok(fs.readFileSync(B.authKeys, 'utf8').includes('--peer shmaster --key ai'));
  const target = readJson(path.join(A.bhome, 'machines.json')).machines.find((m) => m.id === 'shtarget');
  assert.ok(target, 'the master recorded the new machine');
  assert.equal(target.hostKey, hostKeyB);
});

test('ROOT on a noexec file system: the install works and the launcher check warns', { skip, timeout: 600000 }, (t) => {
  // Find a writable directory where files cannot be executed (often /dev/shm).
  let dir = null;
  for (const base of ['/dev/shm', os.tmpdir()]) {
    let probeDir;
    try {
      probeDir = fs.mkdtempSync(path.join(base, 'bt-install-sh-noexec-'));
      if (!canExec(probeDir)) {
        dir = probeDir;
        break;
      }
      fs.rmSync(probeDir, { recursive: true, force: true });
    } catch {
      if (probeDir) fs.rmSync(probeDir, { recursive: true, force: true });
    }
  }
  if (!dir) return t.skip('no writable noexec file system on this machine');
  try {
    const E = mkEnv('bt-install-sh-noexec-env-');
    const root = path.join(dir, 'broot');
    const r = install(E, ['--from-dir', REPO, '--engine-from', engineTgz, '--no-mcp', '--id', 'shnoexec'], { BUNSHIN_ROOT: root });
    assert.equal(r.status, 0, out(r));
    assert.match(r.stdout, /bunshin 安装完成/);
    assert.match(r.stderr, /不能直接执行.*noexec/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
