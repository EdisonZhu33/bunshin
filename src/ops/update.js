// Update (DESIGN §14): replace ROOT/app from a bundle or the GitHub main tarball (previous app
// kept as ROOT/app.prev), re-run the engine install when the pinned engine changed, rebuild the
// Windows desktop helper; or push a bundle to another machine and run the update there.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn, spawnSync } from 'node:child_process';
import { appDir, engineDir, isElevated, isWindows, launcherPath, nodePath, rootDir, windowsSystemExe } from '../core/platform.js';
import { VERSION } from '../core/version.js';
import { getMachine } from '../core/clientstore.js';
import { oneShot, spawnMode } from '../core/ssh.js';
import { JsonRpcPeer } from '../core/mcp.js';
import { readFirstLine } from '../core/jsonl.js';
import { writeJsonAtomic } from '../core/store.js';
import { extractBundle, installApp, makeBundle, readAppVersion, rollbackApp, sha256File } from './bundle.js';
import { installedEngineVersion } from './engine-install.js';
import { gateAccessState } from './gate-access.js';
import { acquireLock } from './lockfile.js';
import { parseHomeRoot, parseRunStatus, psq, remoteHomeRootCommand, remoteLauncher, replyTimeout, shq } from './remote.js';

export const REPO = 'EdisonZhu33/bunshin';
/** Default source: the main branch tarball (BUNSHIN_UPDATE_URL overrides). */
export const MAIN_TARBALL = `https://github.com/${REPO}/archive/refs/heads/main.tar.gz`;
/** Install stamp written into ROOT/app by installers and update: {version, source, commit, installed}. */
export const STAMP_FILE = '.bunshin-stamp.json';

/**
 * Latest commit sha of main (best effort, 10 s), or null.
 * @returns {Promise<string|null>}
 */
export async function latestCommit() {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/commits/main`, {
      headers: { Accept: 'application/vnd.github.sha', 'User-Agent': 'bunshin-update' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const sha = (await res.text()).trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Download the app tarball into `dir`. Pinned to the latest commit when the GitHub API answers.
 * @param {string} dir
 * @param {{onProgress?:(msg:string)=>void}} [opts]
 * @returns {Promise<{file:string, commit:string|null, url:string}>}
 */
export async function downloadApp(dir, { onProgress = () => {} } = {}) {
  let url = process.env.BUNSHIN_UPDATE_URL || '';
  let commit = null;
  if (!url) {
    commit = await latestCommit();
    url = commit ? `https://github.com/${REPO}/archive/${commit}.tar.gz` : MAIN_TARBALL;
  }
  onProgress(`下载 ${url} …`);
  const res = await fetch(url, { headers: { 'User-Agent': 'bunshin-update' }, signal: AbortSignal.timeout(5 * 60000) });
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status} for ${url}`);
  const file = path.join(dir, 'bunshin-download.tgz');
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
  return { file, commit, url };
}

/** Write the install stamp into an app directory. */
export function writeStamp(app, info) {
  writeJsonAtomic(path.join(app, STAMP_FILE), { version: info.version, source: info.source, commit: info.commit || null, installed: new Date().toISOString() }, { mode: 0o644 });
}

/** Read the install stamp of ROOT/app (null when absent). */
export function readStamp(root = rootDir()) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'app', STAMP_FILE), 'utf8'));
  } catch {
    return null;
  }
}

function runStreaming(cmd, args, { env, onLine, timeoutMs = 30 * 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const onData = (d) => d.toString('utf8').split(/\r?\n/).filter((l) => l.trim()).forEach((l) => onLine?.(l));
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, error: err.message });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
  });
}

const defaultExec = (cmd, args, opts = {}) => spawnSync(cmd, args, { stdio: 'ignore', windowsHide: true, ...opts });

const HELPER_EXE = 'bunshin-desktop.exe';

/** A failed helper build, with what it means for the machine right now. */
function helperBuildWarning(text, helper) {
  return helper.present()
    ? `${text}（继续使用之前编译好的桌面助手）`
    : `${text}（本机现在没有桌面助手：截屏、键鼠和确认弹窗不可用，修好后重新运行 \`bunshin update\`）`;
}

/**
 * Stop, rebuild and start the Windows desktop helper (nothing on other systems).
 * @param {{windows:boolean, exec:Function, root:string}} o exec: spawnSync-like, injectable for tests
 */
function helperControl({ windows, exec, root }) {
  const exe = path.join(root, 'app', 'desktop', HELPER_EXE);
  // By absolute path: a bare name is searched in the current directory before PATH.
  const sys = (...rel) => windowsSystemExe(['System32', ...rel]);
  return {
    stop() {
      if (!windows) return;
      exec(sys('schtasks.exe'), ['/End', '/TN', 'bunshin-desktop']);
      exec(sys('taskkill.exe'), ['/IM', 'bunshin-desktop.exe', '/F']);
    },
    /** Is there a helper the scheduled task can start? */
    present() {
      return fs.existsSync(exe);
    },
    /**
     * The scheduled task starts ROOT\app\desktop\bunshin-desktop.exe, and an app that was just
     * swapped in has none until build.ps1 succeeded (a bundle from GitHub or from a machine
     * that is not Windows carries no exe). When the build then fails, the machine would be
     * without screenshots, input and confirm dialogs: carry the build of the app that was
     * replaced over, as install.ps1 does. Best effort; build.ps1 replaces it when it succeeds
     * and leaves it alone when it fails.
     * @returns {boolean} true when the previous build was copied
     */
    carryOver() {
      if (!windows || fs.existsSync(exe)) return false;
      const prevDir = path.join(root, 'app.prev', 'desktop');
      if (!fs.existsSync(path.join(prevDir, HELPER_EXE))) return false;
      try {
        fs.mkdirSync(path.dirname(exe), { recursive: true });
        fs.copyFileSync(path.join(prevDir, HELPER_EXE), exe);
      } catch {
        return false;
      }
      // The Start-menu shortcut points at the icon the helper wrote next to itself.
      try {
        const ico = path.join(path.dirname(exe), 'bunshin.ico');
        if (!fs.existsSync(ico) && fs.existsSync(path.join(prevDir, 'bunshin.ico'))) fs.copyFileSync(path.join(prevDir, 'bunshin.ico'), ico);
      } catch { /* the shortcut keeps the default icon */ }
      return true;
    },
    /** Compile the helper of the app that is in place now. Returns a warning text or null. */
    rebuild(onProgress) {
      if (!windows) return null;
      const build = path.join(root, 'app', 'desktop', 'build.ps1');
      if (!fs.existsSync(build)) return '缺少 desktop\\build.ps1，未重建桌面助手';
      onProgress('重建桌面助手 …');
      const r = exec(sys('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', build, '-OutDir', path.dirname(build)], { stdio: 'pipe', encoding: 'utf8', timeout: 300000 });
      if (r?.status !== 0) return `桌面助手编译失败：${String(r?.stderr || r?.stdout || r?.error?.message || '').trim().split(/\r?\n/).pop()}`;
      return null;
    },
    start() {
      if (!windows) return;
      exec(sys('schtasks.exe'), ['/Run', '/TN', 'bunshin-desktop']);
    },
  };
}

/** Windows: replacing ROOT\app needs an elevated process; say so before anything is stopped. */
function requireElevation(windows, elevated, root) {
  if (!windows) return;
  const yes = typeof elevated === 'function' ? elevated() : isElevated();
  if (!yes) throw new Error(`This needs an elevated terminal on Windows (open PowerShell with "Run as administrator"): it replaces files under ${root}. Nothing was changed.`);
}

/**
 * Run `<launcher> gate sync` as a child, so authorized_keys is rewritten by the app that is in
 * place now and its forced commands match the code that will parse them (CONTRACTS §D.3). The
 * running process's own syncAuthorizedKeys() would write this version's format, which is wrong
 * right after a rollback to another version.
 * @param {{exec?:Function, launcher?:string, windows?:boolean}} [o]
 * @returns {{ran:boolean, ok:boolean, error?:string}} ran:false when this machine has no gate
 */
export function syncGateWithInstalledApp({ exec = spawnSync, launcher = launcherPath(), windows = isWindows } = {}) {
  const state = gateAccessState();
  if (state === 'missing') return { ran: false, ok: true };
  if (state === 'denied') return { ran: false, ok: false, error: 'the gate data cannot be read from this terminal' };
  const opts = { encoding: 'utf8', windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] };
  // A .cmd launcher cannot be started directly (Node refuses batch files without a shell).
  let r;
  if (windows) {
    r = exec(process.env.ComSpec || windowsSystemExe(['System32', 'cmd.exe']), ['/d', '/s', '/c', `""${launcher}" gate sync"`], { ...opts, windowsVerbatimArguments: true });
  } else {
    r = exec(launcher, ['gate', 'sync'], opts);
    // The launcher is a shell script; where it may not be executed directly (a file system
    // mounted noexec) the shell can still read it.
    if (['EACCES', 'ENOEXEC'].includes(r?.error?.code)) r = exec('/bin/sh', [launcher, 'gate', 'sync'], opts);
  }
  if (r?.error) return { ran: true, ok: false, error: r.error.message };
  if (r?.status !== 0) return { ran: true, ok: false, error: String(r?.stderr || r?.stdout || `exit ${r?.status}`).trim().split(/\r?\n/).pop() };
  return { ran: true, ok: true };
}

/**
 * `ROOT/update.lock`: held by updateSelf and rollback for the whole swap, so an automatic update
 * and one started by hand (or two of either) never rename app / app.new / app.prev at the same
 * time. On Windows ROOT is writable by administrators only, so no other account can plant it.
 * uninstall.ps1 and `install.ps1 -Repair` know it.
 */
export function updateLockFile(root = rootDir()) {
  return path.join(root, 'update.lock');
}

/** Longest an update or rollback can run (download 5 min, engine install 30 min, the swap). */
export const UPDATE_LOCK_STALE_MS = 2 * 3600 * 1000;

/**
 * Take ROOT/update.lock or say who has it. Before anything is changed.
 * @param {string} root
 */
function lockRoot(root) {
  fs.mkdirSync(root, { recursive: true });
  const lock = acquireLock(updateLockFile(root), { staleMs: UPDATE_LOCK_STALE_MS });
  if (lock.release) return lock;
  const e = new Error(`Another bunshin update or rollback is running on this machine${lock.held > 0 ? ` (pid ${lock.held})` : ''}; wait until it has finished. Nothing was changed.`);
  e.code = 'E_UPDATE_RUNNING';
  throw e;
}

/** Reinstall the engine with the app that is in place (its pinned version and lockfile). */
async function reinstallEngine(app, root, onProgress) {
  const r = await runStreaming(nodePath(), [path.join(app, 'bin', 'bunshin.mjs'), 'engine', 'install'], {
    env: { ...process.env, BUNSHIN_ROOT: root },
    onLine: (l) => onProgress(`  ${l}`),
  });
  return r.code === 0;
}

const engineDirOf = (root) => (process.env.BUNSHIN_ENGINE_DIR ? engineDir() : path.join(root, 'engine'));

/**
 * Update this machine's installation (ROOT/app).
 *
 * Everything that can fail without touching the installation happens first (download, bundle
 * check, on Windows elevation). Only then is the Windows desktop helper stopped, and from that
 * moment a `finally` starts it again whatever happens: without it screenshots, input and
 * confirm dialogs are gone until the next logon. The new app starts with the helper build of
 * the app it replaced, so a build that fails still leaves a helper to start. After the swap the new app rewrites
 * authorized_keys (`gate sync` through the launcher).
 * @param {{bundle?:string, onProgress?:(msg:string)=>void, root?:string, engine?:boolean,
 *          os?:string, exec?:Function, elevated?:()=>boolean, install?:Function, syncGate?:Function}} [opts]
 *   engine:false skips the engine re-install (tests). os / exec / elevated / install / syncGate:
 *   injectable for tests (exec: spawnSync-like, runs the Windows helper commands).
 * @returns {Promise<{version:string, previous:string|null, commit:string|null, engine:string, warnings:string[], gateSync:object}>}
 */
export async function updateSelf({
  bundle, onProgress = () => {}, root = rootDir(), engine = true,
  os: osn = isWindows ? 'windows' : 'posix', exec = defaultExec, elevated, install = installApp, syncGate = syncGateWithInstalledApp,
} = {}) {
  const windows = osn === 'windows';
  // 1. Pre-checks: nothing of the installation is touched yet.
  let tgz = bundle ? path.resolve(bundle) : null;
  if (tgz && !fs.existsSync(tgz)) throw new Error(`Bundle not found: ${tgz}`);
  requireElevation(windows, elevated, root);
  const lock = lockRoot(root);
  try {
    return await updateLocked({ tgz, onProgress, root, engine, windows, exec, install, syncGate });
  } finally {
    lock.release();
  }
}

async function updateLocked({ tgz, onProgress, root, engine, windows, exec, install, syncGate }) {
  // The download is unpacked here and then copied into ROOT\app, which sshd runs elevated. On
  // Windows the account's %TEMP% can be written by every non-elevated program of that account
  // (an AI `run` without the admin capability), which could swap the unpacked tree between
  // extract and copy; ROOT is writable by administrators only, so the work directory lives
  // there (uninstall.ps1 knows `tmp-update-*` as a leftover). On POSIX ROOT is the user's own
  // directory and the system temp directory is just as private.
  const tmp = fs.mkdtempSync(windows ? path.join(root, 'tmp-update-') : path.join(os.tmpdir(), 'bunshin-update-'));
  const warnings = [];
  try {
    let commit = null;
    let source = 'bundle';
    if (!tgz) {
      const d = await downloadApp(tmp, { onProgress });
      tgz = d.file;
      commit = d.commit;
      source = 'github';
    }
    onProgress(`解压 ${path.basename(tgz)} …`);
    const { appRoot, version, engineVersion } = extractBundle(tgz, path.join(tmp, 'x'));
    let previous = null;
    try {
      previous = readAppVersion(path.join(root, 'app')).version;
    } catch { /* first install */ }

    // 2. Swap, with the helper stopped only for as long as it takes.
    const helper = helperControl({ windows, exec, root });
    let engineState = 'unchanged';
    helper.stop();
    try {
      onProgress(`安装 bunshin ${version} 到 ${path.join(root, 'app')}（旧版本保留为 app.prev）…`);
      const { app } = install(appRoot, { root });
      // Before anything else can fail: the task in `finally` needs an exe to start.
      helper.carryOver();
      writeStamp(app, { version, source, commit });

      const installed = installedEngineVersion(engineDirOf(root));
      if (engine && engineVersion && installed !== engineVersion) {
        onProgress(`引擎版本 ${installed || '未安装'} → ${engineVersion}，重新安装引擎 …`);
        engineState = (await reinstallEngine(app, root, onProgress)) ? 'reinstalled' : 'failed';
        if (engineState === 'failed') warnings.push('引擎重新安装失败；之后运行 `bunshin engine install`');
      }
      const w = helper.rebuild(onProgress);
      if (w) warnings.push(helperBuildWarning(w, helper));
    } finally {
      helper.start();
    }

    // 3. The new app writes authorized_keys in its own format.
    const gateSync = syncGate();
    if (!gateSync.ok) warnings.push(`authorized_keys 没有同步（${gateSync.error}）；请运行 \`bunshin gate sync\`${windows ? '（管理员终端）' : ''}`);
    return { version, previous, commit, engine: engineState, warnings, gateSync };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The text printed when authorized_keys could not be rewritten after a rollback. */
export function rollbackSyncWarning(error) {
  return [
    '!!! 回滚完成，但 authorized_keys 没有按回滚后的版本重写' + (error ? `（${error}）` : '') + '。',
    '!!! 其他机器可能暂时连不上本机（旧版本不认识新版本写的密钥行）。',
    '!!! 现在就在本机运行：bunshin gate sync',
  ].join('\n');
}

/**
 * Swap back to ROOT/app.prev. The pre-checks (a previous version exists; Windows: elevation)
 * run before the desktop helper is stopped, and the helper is started again in any case. When
 * the restored app pins another engine version, the engine is reinstalled with it. Afterwards
 * the restored app rewrites authorized_keys (see syncGateWithInstalledApp); when that fails the
 * rollback still counts, with a loud warning, because the machine may be unreachable over
 * bunshin until `bunshin gate sync` ran.
 * @param {{root?:string, onProgress?:(msg:string)=>void, engine?:boolean, os?:string, exec?:Function,
 *          elevated?:()=>boolean, swap?:Function, syncGate?:Function}} [opts]
 * @returns {Promise<{app:string, prev:string, version:string, engineVersion:string|null, engine:string, warnings:string[], gateSync:object}>}
 */
export async function rollback({
  root = rootDir(), onProgress = () => {}, engine = true,
  os: osn = isWindows ? 'windows' : 'posix', exec = defaultExec, elevated, swap = rollbackApp, syncGate = syncGateWithInstalledApp,
} = {}) {
  const windows = osn === 'windows';
  const prev = path.join(root, 'app.prev');
  if (!fs.existsSync(path.join(prev, 'bin', 'bunshin.mjs'))) throw new Error(`No previous version to roll back to (${prev} missing)`);
  requireElevation(windows, elevated, root);
  const lock = lockRoot(root);
  try {
    return await rollbackLocked({ root, onProgress, engine, windows, exec, swap, syncGate });
  } finally {
    lock.release();
  }
}

async function rollbackLocked({ root, onProgress, engine, windows, exec, swap, syncGate }) {
  const helper = helperControl({ windows, exec, root });
  const warnings = [];
  let r;
  let engineState = 'unchanged';
  helper.stop();
  try {
    r = swap({ root });
    // The restored app may never have had a helper of its own (its build failed back then).
    helper.carryOver();
    const installed = installedEngineVersion(engineDirOf(root));
    if (engine && r.engineVersion && installed && installed !== r.engineVersion) {
      onProgress(`引擎版本 ${installed} → ${r.engineVersion}（回滚后的版本要求），重新安装引擎 …`);
      engineState = (await reinstallEngine(r.app, root, onProgress)) ? 'reinstalled' : 'failed';
      if (engineState === 'failed') warnings.push('引擎重新安装失败；之后运行 `bunshin engine install`');
    }
    const w = helper.rebuild(onProgress);
    if (w) warnings.push(helperBuildWarning(w, helper));
  } finally {
    helper.start();
  }
  const gateSync = syncGate();
  if (!gateSync.ok) warnings.push(rollbackSyncWarning(gateSync.error));
  return { ...r, engine: engineState, warnings, gateSync };
}

/**
 * A short MCP session with a machine's gate (ai key).
 * @param {object} machine
 */
async function openGateSession(machine) {
  const { proc } = await spawnMode(machine, 'mcp', null, {});
  const peer = new JsonRpcPeer(proc.stdout, proc.stdin);
  const errs = [];
  proc.stderr.on('data', (d) => errs.length < 32 && errs.push(d));
  try {
    await peer.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bunshin-update', version: VERSION } }, { timeoutMs: 30000 });
  } catch (err) {
    proc.kill();
    const why = Buffer.concat(errs).toString('utf8').trim().split(/\r?\n/).pop();
    throw new Error(`Cannot open a session on ${machine.id}: ${why || err.message}`);
  }
  peer.notify('notifications/initialized');
  return {
    async call(name, args, timeoutMs = 60000) {
      const r = await peer.request('tools/call', { name, arguments: args }, { timeoutMs });
      const text = (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      return { text, isError: !!r?.isError };
    },
    close() {
      peer.close();
      try {
        proc.stdin.end();
      } catch { /* ignore */ }
      setTimeout(() => proc.kill(), 3000).unref?.();
    },
  };
}

const UPDATE_BUNDLE_NAME = '.bunshin-update.tgz';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * First line of a job_output result: `job <id>: running|stopped|unknown|finished exit=<code|unknown> ...`.
 * @param {string} text
 * @returns {{state:'running'|'finished'|'stopped'|'unknown', code:number|null, body:string}}
 */
export function parseJobOutput(text) {
  const t = String(text || '');
  const nl = t.indexOf('\n');
  const head = nl >= 0 ? t.slice(0, nl) : t;
  let body = nl >= 0 ? t.slice(nl + 1) : '';
  if (body.trim() === '(no output yet)') body = '';
  const m = /^job \S+: (running|stopped|unknown|finished exit=(-?\d+|unknown))(?=\s|$)/.exec(head);
  if (!m) return { state: 'unknown', code: null, body: t };
  if (m[1] === 'running' || m[1] === 'stopped' || m[1] === 'unknown') return { state: m[1], code: null, body };
  return { state: 'finished', code: m[2] === 'unknown' ? null : Number(m[2]), body };
}

/**
 * The remote command of `update --machine`: the installed launcher, then the bundle is removed.
 * @param {boolean} windows
 * @param {string} dest the uploaded bundle on the target
 * @param {{root?:string|null}} [opts] root: the Windows target's install root as its gate
 *   reported it. The job is created through WMI and does not inherit the gate's BUNSHIN_ROOT,
 *   so a custom root has to be written into the command.
 */
export function remoteUpdateCommand(windows, dest, { root = null } = {}) {
  if (windows) {
    // $LASTEXITCODE stays $null when the launcher could not be started at all: never report 0 then.
    return `${remoteLauncher(true, `update --bundle ${psq(dest)}`, { root })} 2>&1 | Out-String -Width 400; $rc = $LASTEXITCODE; Remove-Item -LiteralPath ${psq(dest)} -Force -ErrorAction SilentlyContinue; if ($null -eq $rc) { exit 1 }; exit $rc`;
  }
  return `${remoteLauncher(false, `update --bundle ${shq(dest)}`)} 2>&1; rc=$?; rm -f ${shq(dest)}; exit $rc`;
}

/**
 * Update another machine: put the bundle (default: one made from this app) to
 * `<home>/.bunshin-update.tgz` there, then run `<launcher> update --bundle <that>` as a job
 * and wait for it. A job survives the connection, so a dropped connection, or a gate that is
 * replaced by the update, does not turn into a false failure: the session is reopened and the
 * job asked again. Needs transfer + write + run there, and admin on a Windows target (jobs and
 * the service session need it).
 * @param {string} machineId
 * @param {{bundle?:string, onProgress?:(msg:string)=>void, pollMs?:number, timeoutMs?:number}} [opts]
 *   pollMs: time between two looks at the job (default 2 s; BUNSHIN_UPDATE_POLL_MS for tests);
 *   timeoutMs: how long to wait for the job (default 30 min)
 * @returns {Promise<{exitCode:number|null, state:'finished'|'stopped'|'unknown'|'running', jobId:string, output:string}>}
 *   exitCode null: the result is not known (see `state`); the caller must not report success.
 */
export async function updateMachine(machineId, { bundle, onProgress = () => {}, pollMs = Number(process.env.BUNSHIN_UPDATE_POLL_MS) || 2000, timeoutMs = 30 * 60000 } = {}) {
  const machine = getMachine(machineId);
  if (!machine) throw new Error(`Unknown machine "${machineId}" (see \`bunshin machine list\`)`);
  const hello = await oneShot(machine, 'hello', null, { timeoutMs: replyTimeout(machine, 20000) });
  if (!hello?.ok) throw new Error(`${machineId}: ${hello?.error || 'hello failed'}`);
  const win = (hello.os || machine.os) === 'windows';
  const needed = win ? ['transfer', 'write', 'run', 'admin'] : ['transfer', 'write', 'run'];
  const missing = needed.filter((cap) => (hello.caps?.[cap] || 'deny') === 'deny');
  if (missing.length) {
    throw new Error(`Updating ${machineId} needs ${needed.join(', ')} permission there${win ? ' (a Windows machine also needs admin)' : ''}; missing: ${missing.join(', ')}. Nothing was uploaded.`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-update-'));
  let session;
  try {
    let tgz = bundle ? path.resolve(bundle) : null;
    if (tgz && !fs.existsSync(tgz)) throw new Error(`Bundle not found: ${tgz}`);
    if (!tgz) {
      onProgress(`打包本机的 bunshin ${VERSION} …`);
      tgz = makeBundle(path.join(tmp, `bunshin-${VERSION}.tgz`), { srcDir: appDir() }).file;
    }
    const size = fs.statSync(tgz).size;
    const sha = sha256File(tgz);
    session = await openGateSession(machine);
    // The home directory for the upload, and on Windows the install root for the job's command.
    const h = await session.call('run', { command: remoteHomeRootCommand(win), timeout_s: 30, ...(win ? { session: 'service' } : {}) });
    const hs = parseRunStatus(h.text);
    const { home, root } = parseHomeRoot(hs.body);
    if (h.isError || !(hs.kind === 'exit' && hs.code === 0) || !home) throw new Error(`Cannot find the home directory on ${machineId}: ${h.text.slice(0, 200)}`);
    const dest = win ? `${home.replace(/[\\/]+$/, '')}\\${UPDATE_BUNDLE_NAME}` : `${home.replace(/\/+$/, '')}/${UPDATE_BUNDLE_NAME}`;

    onProgress(`上传 ${(size / 1024).toFixed(0)} KB 到 ${machineId}:${dest} …`);
    const { proc } = await spawnMode(machine, 'put', { path: dest, offset: 0, size, mkdirs: true, overwrite: true });
    const replyP = readFirstLine(proc.stdout);
    const pipeP = pipeline(fs.createReadStream(tgz), proc.stdin).catch((e) => e);
    const line = await replyP;
    await pipeP;
    let reply = null;
    try {
      reply = JSON.parse(String(line || ''));
    } catch { /* below */ }
    if (!reply?.ok) throw new Error(`Upload to ${machineId} failed: ${reply?.error || String(line || 'no reply').slice(0, 200)}`);
    if (reply.sha256 && reply.sha256 !== sha) throw new Error(`Upload to ${machineId} was corrupted (sha256 mismatch)`);

    onProgress(`在 ${machineId} 上运行 update …`);
    const started = await session.call('job_start', { command: remoteUpdateCommand(win, dest, { root: win ? root : null }), name: 'bunshin update' });
    const jobId = /^Started job (\S+)/.exec(started.text)?.[1];
    if (started.isError || !jobId) throw new Error(`Could not start the update on ${machineId}: ${started.text.split('\n')[0].slice(0, 300)}`);

    // Wait for the job. The connection may drop (the update replaces the app the gate runs
    // from, a relay restarts ...): reopen it; only a machine that stays unreachable ends the wait.
    const deadline = Date.now() + timeoutMs;
    let lost = 0;
    let last = { state: 'running', code: null, body: '' };
    for (;;) {
      await sleep(pollMs);
      try {
        if (!session) session = await openGateSession(machine);
        const r = await session.call('job_output', { id: jobId, tail_lines: 400 }, replyTimeout(machine, 30000));
        if (r.isError) throw new Error(r.text.split('\n')[0]);
        lost = 0;
        last = parseJobOutput(r.text);
        if (last.state !== 'running') break;
      } catch (err) {
        session?.close();
        session = null;
        lost++;
        if (lost >= 5) {
          throw new Error(`Lost the connection to ${machineId} while it was updating (${err.message}). The update (job ${jobId}) keeps running there; check with \`bunshin hello ${machineId}\`.`);
        }
      }
      if (Date.now() > deadline) return { exitCode: null, state: 'running', jobId, output: last.body.trim() };
    }
    return { exitCode: last.state === 'finished' ? last.code : null, state: last.state, jobId, output: last.body.trim() };
  } finally {
    session?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
