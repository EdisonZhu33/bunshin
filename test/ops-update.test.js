import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import crypto from 'node:crypto';
import { installApp, makeBundle, readAppVersion } from '../src/ops/bundle.js';
import { updateSelf, rollback, readStamp, STAMP_FILE, parseJobOutput, remoteUpdateCommand, updateLockFile } from '../src/ops/update.js';
import { spawn } from 'node:child_process';
import { VERSION } from '../src/core/version.js';
import { parseHomeRoot, remoteHomeRootCommand } from '../src/ops/remote.js';
import { initGate, upsertPeer } from '../src/core/gatestore.js';
import { cli, clientAndTarget, readJsonFile } from './fixtures/ops-helpers.mjs';
import { newKeyLine } from './fixtures/gate-harness.mjs';

const env = setupTempEnv('bt-ops-update-');
after(() => env.cleanup());
const bin = new URL('../bin/bunshin.mjs', import.meta.url).pathname;

function variant(version) {
  const src = path.join(env.root, `src-${version}`);
  fs.cpSync(path.dirname(path.dirname(bin)), src, { recursive: true, filter: (p) => !/[\\/](\.git|\.dev|node_modules|test)$/.test(p) });
  const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
  pkg.version = version;
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify(pkg));
  return makeBundle(path.join(env.root, `b-${version}.tgz`), { srcDir: src }).file;
}

test('update from a bundle installs ROOT/app, keeps app.prev, rolls back', async () => {
  const msgs = [];
  const r1 = await updateSelf({ bundle: variant('1.0.0'), engine: false, onProgress: (m) => msgs.push(m) });
  assert.equal(r1.version, '1.0.0');
  assert.equal(r1.previous, null);
  const app = path.join(env.broot, 'app');
  assert.ok(fs.existsSync(path.join(app, 'bin', 'bunshin.mjs')));
  assert.ok(!fs.existsSync(path.join(app, 'test')));
  const stamp = readStamp();
  assert.equal(stamp.version, '1.0.0');
  assert.equal(stamp.source, 'bundle');
  assert.ok(fs.existsSync(path.join(app, STAMP_FILE)));

  const r2 = await updateSelf({ bundle: variant('1.1.0'), engine: false });
  assert.equal(r2.previous, '1.0.0');
  assert.equal(readAppVersion(app).version, '1.1.0');
  assert.equal(readAppVersion(path.join(env.broot, 'app.prev')).version, '1.0.0');

  const rb = await rollback();
  assert.equal(rb.version, '1.0.0');
  assert.equal(readAppVersion(app).version, '1.0.0');
  assert.equal(readAppVersion(path.join(env.broot, 'app.prev')).version, '1.1.0');
  // the installed app runs
  const v = spawnSync(process.execPath, [path.join(app, 'bin', 'bunshin.mjs'), 'version'], { env: process.env, encoding: 'utf8' });
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, new RegExp(`bunshin ${VERSION.replace(/\./g, '\\.')}`));
});

test('ROOT/update.lock: update and rollback refuse while another live process holds it, take over a dead one', async () => {
  const app = path.join(env.broot, 'app');
  const before = readAppVersion(app).version;
  const lock = updateLockFile(env.broot);
  assert.equal(lock, path.join(env.broot, 'update.lock'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(lock, `${child.pid}\n`);
    let installs = 0;
    const install = () => { installs++; throw new Error('must not install'); };
    await assert.rejects(updateSelf({ bundle: variant('1.2.0'), engine: false, install }),
      (e) => e.code === 'E_UPDATE_RUNNING' && new RegExp(`pid ${child.pid}.*Nothing was changed`).test(e.message));
    await assert.rejects(rollback({ engine: false, swap: install }), (e) => e.code === 'E_UPDATE_RUNNING');
    assert.equal(installs, 0);
    assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(child.pid), 'the lock of the other update stays');
    assert.equal(readAppVersion(app).version, before);
    assert.ok(!fs.readdirSync(path.join(env.broot)).some((n) => n.startsWith('tmp-update-')));
  } finally {
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
  }
  // The holder is gone (killed, rebooted): its lock is taken over, and released afterwards.
  let seen = null;
  const r = await updateSelf({
    bundle: variant('1.2.0'), engine: false,
    install: (appRoot, o) => { seen = fs.readFileSync(lock, 'utf8').trim(); return installApp(appRoot, o); },
  });
  assert.equal(r.version, '1.2.0');
  assert.equal(seen, String(process.pid), 'held by this process during the swap');
  assert.ok(!fs.existsSync(lock), 'released when done');
  // A failing update releases it too.
  await assert.rejects(updateSelf({ bundle: variant('1.2.1'), engine: false, install: () => { throw new Error('disk full'); } }), /disk full/);
  assert.ok(!fs.existsSync(lock));
  // A lock older than any update can run is stale even when its pid lives (pid reused).
  fs.writeFileSync(lock, `${process.pid}\n`);
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(lock, old, old);
  const rb = await rollback({ engine: false });
  assert.equal(rb.version, before);
  assert.ok(!fs.existsSync(lock));
  // Two started together: the lock is taken before the first await, so exactly one swaps.
  const b2 = variant('1.2.2');
  const b3 = variant('1.2.3');
  const first = updateSelf({ bundle: b2, engine: false });
  const second = updateSelf({ bundle: b3, engine: false }).then(() => 'swapped', (e) => e.code);
  const [a, b] = await Promise.allSettled([first, second]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.value, 'E_UPDATE_RUNNING');
  assert.equal(readAppVersion(app).version, '1.2.2');
});

test('update rejects a bad bundle and leaves the app alone', async () => {
  const app = path.join(env.broot, 'app');
  const before = readAppVersion(app).version;
  await assert.rejects(updateSelf({ bundle: path.join(env.root, 'missing.tgz'), engine: false }), /not found/);
  const junk = path.join(env.root, 'junk');
  fs.mkdirSync(junk, { recursive: true });
  fs.writeFileSync(path.join(junk, 'x.txt'), 'x');
  const tgz = path.join(env.root, 'junk.tgz');
  assert.equal(spawnSync('tar', ['-czf', tgz, '-C', junk, '.']).status, 0);
  await assert.rejects(updateSelf({ bundle: tgz, engine: false }), /not a bunshin bundle/);
  assert.equal(readAppVersion(app).version, before);
  assert.ok(!fs.existsSync(path.join(env.broot, 'app.new')));
});

test('update CLI: --rollback without app.prev fails cleanly; bad flag combos', () => {
  const r = spawnSync(process.execPath, [bin, 'update', '--rollback', '--machine', 'x'], { env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 2);
  fs.rmSync(path.join(env.broot, 'app.prev'), { recursive: true, force: true });
  const r2 = spawnSync(process.execPath, [bin, 'update', '--rollback'], { env: process.env, encoding: 'utf8' });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /No previous version/);
});

/** A launcher that records its arguments and writes a line into authorized_keys nobody else would. */
function fakeLauncher(name, { exit = 0 } = {}) {
  const file = path.join(env.root, `${name}.sh`);
  const log = path.join(env.root, `${name}.log`);
  fs.rmSync(log, { force: true });
  fs.writeFileSync(file, `#!/bin/sh
echo "$@" >> '${log}'
[ ${exit} -ne 0 ] && { echo "sync refused" >&2; exit ${exit}; }
v=$(sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' "$BUNSHIN_ROOT/app/package.json")
mkdir -p "$(dirname "$BUNSHIN_AUTHORIZED_KEYS")"
printf '# written by the launcher of %s\\n' "$v" > "$BUNSHIN_AUTHORIZED_KEYS"
`, { mode: 0o755 });
  return { file, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

test('after an update and after a rollback the swapped-in app rewrites authorized_keys (gate sync through the launcher)', { skip: process.platform === 'win32' }, async () => {
  initGate({ id: 'upd1', name: 'upd1' });
  upsertPeer({ id: 'laptop', keys: { ai: newKeyLine('laptop') }, caps: 'full' });
  const L = fakeLauncher('launcher-ok');
  process.env.BUNSHIN_LAUNCHER = L.file;
  try {
    const r1 = await updateSelf({ bundle: variant('2.0.0'), engine: false });
    assert.deepEqual(r1.gateSync, { ran: true, ok: true });
    assert.deepEqual(L.calls(), ['gate sync']);
    // Exactly what the launcher wrote: the running process did not write its own format.
    assert.equal(fs.readFileSync(env.authKeys, 'utf8'), '# written by the launcher of 2.0.0\n');

    await updateSelf({ bundle: variant('2.1.0'), engine: false });
    assert.equal(fs.readFileSync(env.authKeys, 'utf8'), '# written by the launcher of 2.1.0\n');
    const rb = await rollback({ engine: false });
    assert.equal(rb.version, '2.0.0');
    assert.deepEqual(rb.warnings, []);
    assert.deepEqual(L.calls(), ['gate sync', 'gate sync', 'gate sync']);
    assert.equal(fs.readFileSync(env.authKeys, 'utf8'), '# written by the launcher of 2.0.0\n', 'the lines follow the restored version');

    // A sync that fails after a rollback: the rollback stands, and the warning is loud.
    const bad = fakeLauncher('launcher-bad', { exit: 4 });
    process.env.BUNSHIN_LAUNCHER = bad.file;
    const r = spawnSync(process.execPath, [bin, 'update', '--rollback', '--no-engine'], { env: process.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /已回滚到 bunshin 2\.1\.0/);
    assert.match(r.stderr, /!!! 回滚完成，但 authorized_keys 没有按回滚后的版本重写（sync refused）/);
    assert.match(r.stderr, /bunshin gate sync/);
    assert.deepEqual(bad.calls(), ['gate sync']);
    assert.equal(readAppVersion(path.join(env.broot, 'app')).version, '2.1.0');
    // ... and after an update it is a warning in the result
    const r3 = await updateSelf({ bundle: variant('2.2.0'), engine: false });
    assert.equal(r3.gateSync.ok, false);
    assert.ok(r3.warnings.some((w) => /bunshin gate sync/.test(w)));
  } finally {
    delete process.env.BUNSHIN_LAUNCHER;
  }
});

test('installApp: a failing second rename leaves the app and the older app.prev in place', () => {
  const root = path.join(env.root, 'swap-root');
  const mk = (dir, version) => {
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bin', 'bunshin.mjs'), '// app\n');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bunshin', version }));
    return dir;
  };
  mk(path.join(root, 'app'), '2.0.0');
  mk(path.join(root, 'app.prev'), '1.0.0');
  const src = mk(path.join(env.root, 'swap-src'), '3.0.0');
  const ver = (d) => readAppVersion(path.join(root, d)).version;

  // the move of the new app into place fails
  let n = 0;
  const failSecond = (from, to) => {
    if (path.basename(from) === 'app.new') {
      n++;
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    }
    fs.renameSync(from, to);
  };
  assert.throws(() => installApp(src, { root, rename: failSecond }), /locked/);
  assert.equal(n, 1);
  assert.equal(ver('app'), '2.0.0');
  assert.equal(ver('app.prev'), '1.0.0', 'the rollback copy is still there');
  assert.deepEqual(fs.readdirSync(root).sort(), ['app', 'app.prev']);

  // the move of the current app aside fails
  const failFirst = (from, to) => {
    if (path.basename(from) === 'app' && path.basename(to) === 'app.prev') throw Object.assign(new Error('in use'), { code: 'EPERM' });
    fs.renameSync(from, to);
  };
  assert.throws(() => installApp(src, { root, rename: failFirst }), /Cannot replace/);
  assert.equal(ver('app'), '2.0.0');
  assert.equal(ver('app.prev'), '1.0.0');
  assert.deepEqual(fs.readdirSync(root).sort(), ['app', 'app.prev']);

  // and when it works the older copy is gone
  installApp(src, { root });
  assert.equal(ver('app'), '3.0.0');
  assert.equal(ver('app.prev'), '2.0.0');
  assert.deepEqual(fs.readdirSync(root).sort(), ['app', 'app.prev']);
});

test('Windows: checks first, then the helper is stopped, and it is always started again', async () => {
  const calls = [];
  // System tools are started by absolute path (NEW-bare-exe-cwd-hijack); the log keeps the name.
  const base = (cmd) => {
    assert.match(cmd, /^[A-Za-z]:\\Windows\\System32\\/, `absolute System32 path: ${cmd}`);
    return path.win32.basename(cmd);
  };
  const exec = (cmd, args) => {
    calls.push([base(cmd), ...args].join(' '));
    return { status: 0, stdout: '', stderr: '' };
  };
  const root = path.join(env.root, 'win-root');
  const win = { os: 'windows', exec, root, engine: false, syncGate: () => ({ ran: false, ok: true }) };
  const STOP = ['schtasks.exe /End /TN bunshin-desktop', 'taskkill.exe /IM bunshin-desktop.exe /F'];
  const START = 'schtasks.exe /Run /TN bunshin-desktop';

  // 1. Pre-checks fail: the helper is never touched.
  await assert.rejects(updateSelf({ ...win, bundle: path.join(env.root, 'missing.tgz'), elevated: () => true }), /not found/);
  await assert.rejects(updateSelf({ ...win, bundle: variant('3.0.0'), elevated: () => false }), /elevated terminal.*Nothing was changed/s);
  const junk = path.join(env.root, 'junk2.tgz');
  fs.mkdirSync(path.join(env.root, 'junk2'), { recursive: true });
  fs.writeFileSync(path.join(env.root, 'junk2', 'x'), 'x');
  assert.equal(spawnSync('tar', ['-czf', junk, '-C', path.join(env.root, 'junk2'), '.']).status, 0);
  await assert.rejects(updateSelf({ ...win, bundle: junk, elevated: () => true }), /not a bunshin bundle/);
  await assert.rejects(rollback({ ...win, elevated: () => true }), /No previous version/);
  assert.deepEqual(calls, []);

  // 2. The swap throws: stopped, then started again.
  await assert.rejects(updateSelf({ ...win, bundle: variant('3.0.0'), elevated: () => true, install: () => { throw new Error('Cannot replace app (EPERM)'); } }), /Cannot replace/);
  assert.deepEqual(calls, [...STOP, START]);

  // 3. It works: stop, (build), start, in that order; a failed build still starts the helper.
  calls.length = 0;
  const r = await updateSelf({ ...win, bundle: variant('3.0.0'), elevated: () => true });
  assert.equal(r.version, '3.0.0');
  assert.deepEqual(calls.slice(0, 2), STOP);
  assert.equal(calls[calls.length - 1], START);
  const build = calls.filter((c) => c.startsWith('powershell.exe'));
  assert.equal(build.length, fs.existsSync(path.join(root, 'app', 'desktop', 'build.ps1')) ? 1 : 0);
  assert.equal(calls.length, 3 + build.length);

  // A failed build after a successful swap: the scheduled task starts
  // ROOT\app\desktop\bunshin-desktop.exe, and the new app (a bundle from a machine that is not
  // Windows) carries none. The build of the app it replaced must be carried over, or the
  // machine is left without screenshots, input and confirm dialogs.
  const exeOf = (dir) => path.join(root, dir, 'desktop', 'bunshin-desktop.exe');
  const icoOf = (dir) => path.join(root, dir, 'desktop', 'bunshin.ico');
  fs.writeFileSync(exeOf('app'), 'helper built for 3.0.0');
  fs.writeFileSync(icoOf('app'), 'icon');
  calls.length = 0;
  const failing = (cmd, args) => {
    calls.push([base(cmd), ...args].join(' '));
    return base(cmd) === 'powershell.exe' ? { status: 1, stdout: '', stderr: 'csc.exe not found' } : { status: 0 };
  };
  const r2 = await updateSelf({ ...win, exec: failing, bundle: variant('3.1.0'), elevated: () => true });
  assert.equal(r2.version, '3.1.0');
  assert.deepEqual(calls.filter((c) => !c.startsWith('powershell.exe')), [...STOP, START]);
  assert.equal(calls.indexOf(START), calls.length - 1);
  assert.equal(fs.readFileSync(exeOf('app'), 'utf8'), 'helper built for 3.0.0', 'the previous build is in place for the task to start');
  assert.equal(fs.readFileSync(icoOf('app'), 'utf8'), 'icon');
  assert.ok(fs.existsSync(exeOf('app.prev')), 'the copy in app.prev stays');
  if (build.length) {
    assert.ok(r2.warnings.some((w) => /csc\.exe not found/.test(w) && /继续使用之前编译好的桌面助手/.test(w)), r2.warnings.join('\n'));
  }
  // A new app that brings its own exe (a bundle from a Windows machine) keeps it.
  calls.length = 0;
  const own = (cmd, args) => {
    calls.push([base(cmd), ...args].join(' '));
    return { status: 0 };
  };
  const r2b = await updateSelf({
    ...win, exec: own, bundle: variant('3.2.0'), elevated: () => true,
    install: (appRoot, o) => {
      fs.mkdirSync(path.join(appRoot, 'desktop'), { recursive: true });
      fs.writeFileSync(path.join(appRoot, 'desktop', 'bunshin-desktop.exe'), 'helper shipped with 3.2.0');
      return installApp(appRoot, o);
    },
  });
  assert.equal(r2b.version, '3.2.0');
  assert.equal(fs.readFileSync(exeOf('app'), 'utf8'), 'helper shipped with 3.2.0');
  // The bundle is unpacked inside ROOT (administrators only), never in the account's %TEMP%,
  // and the work directory is gone afterwards, also when the swap fails.
  // (A root of its own, so the versions in app / app.prev that the rollbacks below expect stay.)
  const root2 = path.join(env.root, 'win-root-work');
  const unpackedIn = [];
  const spy = (appRoot, o) => {
    unpackedIn.push(appRoot);
    return installApp(appRoot, o);
  };
  await updateSelf({ ...win, root: root2, exec: own, bundle: variant('3.2.1'), elevated: () => true, install: spy });
  await assert.rejects(updateSelf({ ...win, root: root2, exec: own, bundle: variant('3.2.2'), elevated: () => true, install: (appRoot) => {
    unpackedIn.push(appRoot);
    throw new Error('Cannot replace app (EPERM)');
  } }), /Cannot replace/);
  assert.equal(unpackedIn.length, 2);
  for (const dir of unpackedIn) assert.ok(/^tmp-update-[0-9A-Za-z]+$/.test(path.relative(root2, dir).split(path.sep)[0]), dir);
  assert.deepEqual(fs.readdirSync(root2).filter((n) => n.startsWith('tmp-update-')), []);
  // Nothing to carry over (no build anywhere): no copy is made up and the warning says so.
  fs.rmSync(exeOf('app'));
  calls.length = 0;
  const r2c = await updateSelf({ ...win, exec: failing, bundle: variant('3.3.0'), elevated: () => true });
  assert.equal(fs.existsSync(exeOf('app')), false);
  assert.equal(calls[calls.length - 1], START);
  if (build.length) assert.ok(r2c.warnings.some((w) => /本机现在没有桌面助手/.test(w)), r2c.warnings.join('\n'));
  // Back to a state with a helper build in app (3.3.0) and app.prev (3.2.0) for the rollbacks.
  fs.writeFileSync(exeOf('app'), 'helper built for 3.3.0');
  fs.writeFileSync(exeOf('app.prev'), 'helper shipped with 3.2.0');

  // 4. Rollback: the same order, also when the swap throws.
  calls.length = 0;
  await assert.rejects(rollback({ ...win, elevated: () => true, swap: () => { throw new Error('swap failed'); } }), /swap failed/);
  assert.deepEqual(calls, [...STOP, START]);
  calls.length = 0;
  await assert.rejects(rollback({ ...win, elevated: () => false }), /elevated terminal/);
  assert.deepEqual(calls, []);
  const rb = await rollback({ ...win, elevated: () => true });
  assert.equal(rb.version, '3.2.0');
  assert.deepEqual(calls.slice(0, 2), STOP);
  assert.equal(calls[calls.length - 1], START);
  assert.equal(fs.readFileSync(exeOf('app'), 'utf8'), 'helper shipped with 3.2.0', 'the restored app keeps its own build');

  // The restored app never had a helper (its build failed back then) and the build fails again:
  // the build of the app that was just moved aside is carried over.
  fs.rmSync(exeOf('app.prev'));
  calls.length = 0;
  const rb2 = await rollback({ ...win, exec: failing, elevated: () => true });
  assert.equal(rb2.version, '3.3.0');
  assert.equal(fs.readFileSync(exeOf('app'), 'utf8'), 'helper shipped with 3.2.0');
  assert.deepEqual(calls.filter((c) => !c.startsWith('powershell.exe')), [...STOP, START]);
});

test('rollback reinstalls the engine when the restored app pins another engine version', async () => {
  const root = path.join(env.root, 'rb-engine');
  const log = path.join(root, 'engine-install.log');
  /** A minimal app tree: version, pinned engine version, and a dispatcher that records its call. */
  const app = (dir, version, engineVersion) => {
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bunshin', version }));
    fs.writeFileSync(path.join(dir, 'src', 'core', 'version.js'), `export const VERSION = '${version}';\nexport const ENGINE = { pkg: '@wonderwhy-er/desktop-commander', version: '${engineVersion}' };\n`);
    fs.writeFileSync(path.join(dir, 'bin', 'bunshin.mjs'), `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ app: ${JSON.stringify(version)}, argv: process.argv.slice(2), root: process.env.BUNSHIN_ROOT }) + '\\n');
console.log('engine install pretending');
process.exit(Number(process.env.FAKE_ENGINE_INSTALL_EXIT || 0));
`);
  };
  const engineIs = (version) => {
    const pkg = path.join(env.engine, 'node_modules', '@wonderwhy-er', 'desktop-commander');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@wonderwhy-er/desktop-commander', version }));
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const opts = { root, syncGate: () => ({ ran: false, ok: true }) };
  try {
    // installed: app 2.0.0 with engine 0.3.5; the previous app 1.0.0 pins 0.3.4
    app(path.join(root, 'app'), '2.0.0', '0.3.5');
    app(path.join(root, 'app.prev'), '1.0.0', '0.3.4');
    engineIs('0.3.5');
    const msgs = [];
    const r = await rollback({ ...opts, onProgress: (m) => msgs.push(m) });
    assert.equal(r.version, '1.0.0');
    assert.equal(r.engine, 'reinstalled');
    assert.deepEqual(r.warnings, []);
    // the restored app (not the one that was rolled back) installed its own pinned engine
    assert.deepEqual(calls(), [{ app: '1.0.0', argv: ['engine', 'install'], root }]);
    assert.ok(msgs.some((m) => /0\.3\.5 → 0\.3\.4/.test(m)));

    // back again (app.prev is now 2.0.0 / 0.3.5) with a failing engine install: the rollback
    // itself stands and says what to run
    fs.rmSync(log);
    process.env.FAKE_ENGINE_INSTALL_EXIT = '1';
    engineIs('0.3.4');
    const r2 = await rollback(opts);
    assert.equal(r2.version, '2.0.0');
    assert.equal(r2.engine, 'failed');
    assert.ok(r2.warnings.some((w) => w.includes('bunshin engine install')));
    assert.equal(calls().length, 1);
    delete process.env.FAKE_ENGINE_INSTALL_EXIT;

    // same engine version on both sides, or --no-engine: nothing is installed
    fs.rmSync(log);
    engineIs('0.3.4');
    const r3 = await rollback(opts);
    assert.equal(r3.version, '1.0.0');
    assert.equal(r3.engine, 'unchanged');
    engineIs('0.3.4');
    const r4 = await rollback({ ...opts, engine: false });
    assert.equal(r4.version, '2.0.0');
    assert.equal(r4.engine, 'unchanged');
    assert.deepEqual(calls(), []);
  } finally {
    delete process.env.FAKE_ENGINE_INSTALL_EXIT;
    fs.rmSync(path.join(env.engine, 'node_modules'), { recursive: true, force: true });
  }
});

test('job_output and the remote command line', () => {
  assert.deepEqual(parseJobOutput('job j1: running (started 2026-12-03T12:00:00Z)\nline 1'), { state: 'running', code: null, body: 'line 1' });
  assert.deepEqual(parseJobOutput('job j1: finished exit=0 ended 2026-12-03T12:01:00Z (started x)\n(no output yet)'), { state: 'finished', code: 0, body: '' });
  assert.deepEqual(parseJobOutput('job j1: finished exit=7 ended x (started x)\nexit=0 in the output'), { state: 'finished', code: 7, body: 'exit=0 in the output' });
  assert.equal(parseJobOutput('job j1: finished exit=unknown ended x').code, null);
  assert.equal(parseJobOutput('job j1: stopped ended x').state, 'stopped');
  assert.equal(parseJobOutput('job j1: unknown (started x)').state, 'unknown');
  assert.equal(parseJobOutput('something else\nexit=0').state, 'unknown');
  const posix = remoteUpdateCommand(false, "/home/alice/it's/.bunshin-update.tgz");
  assert.ok(posix.startsWith('b="${BUNSHIN_ROOT:-$HOME/.local/share/bunshin}/bin/bunshin"; [ -f "$b" ] || b=$(command -v bunshin); sh "$b" update --bundle '));
  assert.ok(posix.includes(`'/home/alice/it'\\''s/.bunshin-update.tgz'`));
  assert.ok(posix.endsWith('rc=$?; rm -f \'/home/alice/it\'\\\'\'s/.bunshin-update.tgz\'; exit $rc'));
  const win = remoteUpdateCommand(true, 'C:\\Users\\alice\\.bunshin-update.tgz');
  assert.ok(win.startsWith("& (Join-Path $(if ($env:BUNSHIN_ROOT) { $env:BUNSHIN_ROOT } else { Join-Path $env:ProgramData 'bunshin' }) 'bin\\bunshin.cmd') update --bundle 'C:\\Users\\alice\\.bunshin-update.tgz' "));
  assert.ok(win.includes('if ($null -eq $rc) { exit 1 }'), 'a launcher that never started is not a success');
  // The job is created through WMI without the gate's environment: a custom root the target
  // reported is written into the command.
  const custom = remoteUpdateCommand(true, 'C:\\Users\\alice\\.bunshin-update.tgz', { root: "D:\\Apps\\bob's bunshin\\bin\\.." });
  assert.ok(custom.startsWith("& (Join-Path 'D:\\Apps\\bob''s bunshin\\bin\\..' 'bin\\bunshin.cmd') update --bundle 'C:\\Users\\alice\\.bunshin-update.tgz' "), custom);
  assert.ok(!custom.includes('$env:BUNSHIN_ROOT'));
  assert.equal(remoteUpdateCommand(false, '/tmp/x.tgz', { root: '/opt/b' }), remoteUpdateCommand(false, '/tmp/x.tgz'));
  // The question for the home directory also asks a Windows target for its root, one per line.
  assert.equal(remoteHomeRootCommand(true), `[Environment]::GetFolderPath("UserProfile"); $(if ($env:BUNSHIN_ROOT) { $env:BUNSHIN_ROOT } else { Join-Path $env:ProgramData 'bunshin' })`);
  assert.equal(remoteHomeRootCommand(false), 'printf "%s\\n" "$HOME"');
  assert.deepEqual(parseHomeRoot('C:\\Users\\alice\r\nD:\\Apps\\bunshin\\bin\\..\r\n'), { home: 'C:\\Users\\alice', root: 'D:\\Apps\\bunshin\\bin\\..' });
  assert.deepEqual(parseHomeRoot('\n/home/alice\n'), { home: '/home/alice', root: null });
  assert.deepEqual(parseHomeRoot(''), { home: null, root: null });
});

/** `<ROOT>/bin/bunshin` on the target: records arguments and the sha256 of the bundle it is given. */
function remoteLauncher(B, { exit = 0 } = {}) {
  const file = path.join(B.broot, 'bin', 'bunshin');
  const log = path.join(B.root, 'launcher.log');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh
{ for a in "$@"; do printf '[%s]' "$a"; done; echo; } >> '${log}'
if [ "$1" = update ]; then
  sha256sum "$3" | cut -d' ' -f1 > '${log}.sha'
  echo "installing from $3"
  echo "exit=0 is only text" 
  exit ${exit}
fi
`, { mode: 0o755 });
  return log;
}

test('update --machine: bundle arrives intact, runs as a job through the target launcher, exit code decides', { skip: process.platform === 'win32', timeout: 120000 }, () => {
  const T = clientAndTarget('bt-ops-updm-', { a: 'alice-pc', b: 'gpu1', caps: 'full' });
  const { A, B } = T;
  try {
    const log = remoteLauncher(B);
    const tgz = path.join(A.root, 'bundle.tgz');
    fs.writeFileSync(tgz, crypto.randomBytes(300000));
    const sha = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
    const fast = { BUNSHIN_UPDATE_POLL_MS: '200' };

    let r = cli(A, ['update', '--machine', 'gpu1', '--bundle', tgz, '--json'], fast);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.exitCode, 0);
    assert.equal(out.state, 'finished');
    assert.match(out.jobId, /\S+/);
    assert.match(out.output, /installing from .*\.bunshin-update\.tgz/);
    const dest = path.join(B.home, '.bunshin-update.tgz');
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [`[update][--bundle][${dest}]`]);
    assert.equal(fs.readFileSync(`${log}.sha`, 'utf8').trim(), sha, 'the bundle arrived intact');
    assert.ok(!fs.existsSync(dest), 'the uploaded bundle is removed afterwards');
    // it ran as a job on the target (survives the connection), under the caller's peer id
    const jobs = fs.readdirSync(path.join(B.gate, 'jobs')).filter((n) => !n.startsWith('.'));
    assert.equal(jobs.length, 1);
    const meta = readJsonFile(path.join(B.gate, 'jobs', jobs[0], 'meta.json'));
    assert.equal(meta.peer, 'alice-pc');
    assert.ok(meta.command.startsWith('b="${BUNSHIN_ROOT:-$HOME/.local/share/bunshin}/bin/bunshin"; [ -f "$b" ] || b=$(command -v bunshin); sh "$b" update --bundle '));

    // a failing remote update is a failure, whatever its output says
    remoteLauncher(B, { exit: 3 });
    r = cli(A, ['update', '--machine', 'gpu1', '--bundle', tgz], fast);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /gpu1 更新失败（exit 3）/);
    assert.doesNotMatch(r.stdout, /已更新/);

    // no launcher at all on the target: not reported as success
    fs.rmSync(path.join(B.broot, 'bin', 'bunshin'));
    r = cli(A, ['update', '--machine', 'gpu1', '--bundle', tgz], fast);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /已更新/);
  } finally {
    T.cleanup();
  }
});

test('update --machine: a missing capability is refused before anything is uploaded', { skip: process.platform === 'win32', timeout: 60000 }, () => {
  const T = clientAndTarget('bt-ops-updm2-', { a: 'alice-pc', b: 'gpu2', caps: 'readonly' });
  const { A, B } = T;
  try {
    const log = remoteLauncher(B);
    const tgz = path.join(A.root, 'bundle.tgz');
    fs.writeFileSync(tgz, 'x');
    const r = cli(A, ['update', '--machine', 'gpu2', '--bundle', tgz]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /needs transfer, write, run permission there; missing: write, run\. Nothing was uploaded\./);
    assert.ok(!fs.existsSync(path.join(B.home, '.bunshin-update.tgz')));
    assert.ok(!fs.existsSync(log));
    assert.ok(!fs.existsSync(path.join(B.gate, 'jobs')) || fs.readdirSync(path.join(B.gate, 'jobs')).filter((n) => !n.startsWith('.')).length === 0);
    assert.equal(cli(A, ['update', '--machine', 'gpu2', '--bundle', path.join(A.root, 'missing.tgz')]).status, 1);
  } finally {
    T.cleanup();
  }
});
