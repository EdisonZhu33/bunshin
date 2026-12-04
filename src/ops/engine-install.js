// Engine install and check (DESIGN §6): Desktop Commander pinned to ENGINE.version, installed
// with `npm ci --ignore-scripts` from the manifest and lockfile shipped in engine/ (every
// dependency at a fixed version with a checksum), or from a prepared tarball.
// The engine command line, environment and tree kill are the gate's (src/gate/engine.js).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { appDir, engineDir, isWindows, nodePath } from '../core/platform.js';
import { ENGINE } from '../core/version.js';
import { JsonRpcPeer } from '../core/mcp.js';
import { engineEntry, engineEnv, spawnEngine } from '../gate/engine.js';
import { killTree } from '../gate/jobs.js';
import { extractTgz, findRootWith, renameRetry, runTar } from './bundle.js';
import { enginePinFiles, enginePinned, engineStateCandidates, readEngineMarker, shippedLockSha256, writeEngineMarker } from './engine.js';
import { currentNodeVersion, nodeTooOld } from '../cli/node-check.js';

export { engineEntry, engineEnv };
export { ENGINE_MARKER, ENGINE_STATE_PATHS } from './engine.js';

const PKG_REL = path.join('node_modules', '@wonderwhy-er', 'desktop-commander');

/** Installed engine package version, or null when missing. */
export function installedEngineVersion(dir = engineDir()) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, PKG_REL, 'package.json'), 'utf8')).version || null;
  } catch {
    return null;
  }
}

/** Tool names of the pinned engine snapshot (engine/dc-tools-<ver>.json). */
export function expectedToolNames() {
  try {
    const snap = JSON.parse(fs.readFileSync(path.join(appDir(), 'engine', `dc-tools-${ENGINE.version}.json`), 'utf8'));
    return (snap.tools || []).map((t) => t.name);
  } catch {
    return [];
  }
}

/**
 * Start the engine and ask for its tools.
 * @param {{dir?:string, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, version:string|null, tools:number, names:string[], missing:string[], ms:number, pinned:boolean, error?:string}>}
 *   ok = installed version is ENGINE.version and every snapshot tool is listed.
 *   pinned = the dependencies were installed from the lockfile this app ships (the marker in
 *   the engine directory carries its hash); false for a tarball install or an older install.
 */
export async function checkEngine({ dir = engineDir(), timeoutMs = 30000 } = {}) {
  const t0 = Date.now();
  const version = installedEngineVersion(dir);
  const entry = engineEntry(dir);
  const pinned = enginePinned(dir);
  const res = (extra) => ({ ok: false, version, tools: 0, names: [], missing: [], ms: Date.now() - t0, pinned, ...extra });
  if (!version || !fs.existsSync(entry)) return res({ error: `Engine not installed in ${dir}` });

  const child = spawnEngine({ dir, cwd: os.homedir() });
  const errTail = [];
  child.stderr.on('data', (d) => {
    errTail.push(d);
    if (errTail.length > 20) errTail.shift();
  });
  const spawnFailed = new Promise((_, reject) => child.once('error', (e) => reject(e)));
  const exited = new Promise((_, reject) => child.once('exit', (code) => reject(new Error(`engine exited (code ${code})`))));
  const peer = new JsonRpcPeer(child.stdout, child.stdin);
  try {
    const talk = (async () => {
      await peer.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bunshin-engine-check', version: '0' } }, { timeoutMs });
      peer.notify('notifications/initialized');
      return peer.request('tools/list', {}, { timeoutMs });
    })();
    const list = await Promise.race([talk, spawnFailed, exited]);
    const names = (list?.tools || []).map((t) => t.name);
    const missing = expectedToolNames().filter((n) => !names.includes(n));
    const ok = version === ENGINE.version && missing.length === 0 && names.length > 0;
    const out = { ok, version, tools: names.length, names, missing, ms: Date.now() - t0, pinned };
    if (!ok) out.error = version !== ENGINE.version ? `Engine version ${version}, expected ${ENGINE.version}` : `Engine is missing tools: ${missing.join(', ')}`;
    return out;
  } catch (err) {
    const stderr = Buffer.concat(errTail).toString('utf8').trim().split(/\r?\n/).pop() || '';
    return res({ error: `Engine did not start: ${err.message}${stderr ? ` (${stderr.slice(0, 200)})` : ''}` });
  } finally {
    peer.close();
    if (child.exitCode === null && child.signalCode === null) killTree(child.pid);
  }
}

/** npm command: npm-cli.js next to the node binary when present, else `npm` / `npm.cmd`. */
function npmCommand() {
  if (process.env.BUNSHIN_NPM) return { cmd: process.env.BUNSHIN_NPM, pre: [], shell: isWindows && /\.cmd$/i.test(process.env.BUNSHIN_NPM) };
  const node = nodePath();
  let real = node;
  try {
    real = fs.realpathSync(node);
  } catch { /* keep */ }
  const candidates = isWindows
    ? [path.join(path.dirname(real), 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : [path.join(path.dirname(real), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  for (const c of candidates) if (fs.existsSync(c)) return { cmd: node, pre: [c], shell: false };
  return isWindows ? { cmd: 'npm.cmd', pre: [], shell: true } : { cmd: 'npm', pre: [], shell: false };
}

function runNpm(args, { onLine, cwd }) {
  const { cmd, pre, shell } = npmCommand();
  const env = {
    ...process.env,
    PUPPETEER_SKIP_DOWNLOAD: '1',
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: '1',
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
  };
  const argv = [...pre, ...args];
  const quoted = shell ? argv.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a}"` : a)) : argv;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, quoted, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], shell, windowsHide: true });
    const tail = [];
    const onData = (d) => {
      for (const line of d.toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        tail.push(line);
        if (tail.length > 30) tail.shift();
        onLine?.(line);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (err) => reject(new Error(err.code === 'ENOENT' ? 'npm not found; install Node.js with npm, or use `bunshin engine install --from <tgz>`' : err.message)));
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm ${args[0]} failed (exit ${code}): ${tail.slice(-5).join(' | ').slice(0, 800)}`));
    });
  });
}

async function prepareEngine(staging, onProgress) {
  const pin = enginePinFiles();
  const lockSha256 = shippedLockSha256();
  if (!lockSha256 || !fs.existsSync(pin.manifest)) {
    throw new Error(`This build has no pinned dependency list for ${ENGINE.pkg}@${ENGINE.version} (${pin.lock}); reinstall bunshin, or use \`bunshin engine install --from <tgz>\`.`);
  }
  fs.copyFileSync(pin.manifest, path.join(staging, 'package.json'));
  fs.copyFileSync(pin.lock, path.join(staging, 'package-lock.json'));
  onProgress(`npm 安装 ${ENGINE.pkg}@${ENGINE.version}（npm ci，按随附的锁定文件，--ignore-scripts，可能需要几分钟）…`);
  await runNpm(['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd: staging,
    onLine: (l) => onProgress(`  npm: ${l}`),
  });
  return lockSha256;
}

export async function packEngine(outFile, onProgress = () => {}) {
  const out = path.resolve(outFile);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-engine-pack-'));
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    await prepareEngine(staging, onProgress);
    const ripgrep = path.join(staging, 'node_modules', '@vscode', `ripgrep-${process.platform}-${process.arch}`);
    if (['win32', 'linux'].includes(process.platform) && process.arch === 'x64' && !fs.existsSync(ripgrep)) {
      throw new Error(`Missing platform-specific ripgrep in ${ripgrep}`);
    }
    const fd = fs.openSync(tmp, 'wx');
    try {
      runTar(['-czf', '-', 'package.json', 'package-lock.json', 'node_modules'], { cwd: staging, stdout: fd });
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, out);
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Replace `target` with `fresh` (both directories on the same file system). */
function swapDir(fresh, target) {
  const old = `${target}.old-${crypto.randomBytes(4).toString('hex')}`;
  let moved = false;
  if (fs.existsSync(target)) {
    try {
      renameRetry(target, old);
    } catch (err) {
      throw new Error(`Cannot replace ${target} (${err.code || err.message}); is the engine running? Close bunshin sessions on this machine and retry.`);
    }
    moved = true;
  }
  try {
    renameRetry(fresh, target);
  } catch (err) {
    if (moved) renameRetry(old, target);
    throw err;
  }
  if (moved) fs.rmSync(old, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Install the pinned engine into the engine dir (DESIGN §6). The new engine is prepared in a
 * staging directory next to the target and swapped in only after it passes checkEngine().
 * An engine that already checks out at the pinned version is kept unless `force`.
 *
 * From the registry the install is `npm ci` with the manifest and lockfile shipped in engine/:
 * the whole dependency tree is the one that was reviewed, each package checked against its
 * recorded hash. A tarball (`from`) is taken as it is and recorded as not pinned.
 * The marker `bunshin-engine.json` in the engine directory records the version, the lockfile
 * hash and `stateCreated`: which of the engine's own state paths in the profile did not exist
 * before the first install (uninstall removes exactly those). A later install keeps that list.
 * @param {{from?:string, onProgress?:(msg:string)=>void, force?:boolean, dir?:string, home?:string}} [opts]
 *   from: tarball of a prepared engine dir (offline install; same platform).
 * @returns {Promise<{ok:true, version:string, tools:number, skipped:boolean, dir:string, source:string, pinned:boolean}>}
 */
export async function installEngine({ from, onProgress = () => {}, force = false, dir = engineDir(), home = os.homedir() } = {}) {
  const target = path.resolve(dir);
  if (!force) {
    const cur = await checkEngine({ dir: target });
    if (cur.ok) {
      onProgress(`引擎已是 ${ENGINE.pkg}@${cur.version}（${cur.tools} 个工具），跳过安装`);
      return { ok: true, version: cur.version, tools: cur.tools, skipped: true, dir: target, source: 'existing', pinned: cur.pinned };
    }
  }
  // The engine is the part that needs the newer Node; everything else of bunshin runs on 20.
  if (nodeTooOld()) {
    throw new Error(`Node ${currentNodeVersion()} is older than 22.12; the tool engine needs 22.12 or newer. Re-run the installer to get it.`);
  }
  // What the engine has not created yet belongs to bunshin's install; recorded once.
  const before = readEngineMarker(target);
  const stateCreated = Array.isArray(before?.stateCreated)
    ? before.stateCreated.filter((p) => typeof p === 'string')
    : engineStateCandidates(home).filter((p) => !fs.existsSync(p));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const staging = `${target}.staging-${crypto.randomBytes(4).toString('hex')}`;
  fs.mkdirSync(staging, { recursive: true });
  try {
    let prepared = staging;
    let lockSha256 = null;
    if (from) {
      const tgz = path.resolve(from);
      if (!fs.existsSync(tgz)) throw new Error(`Engine tarball not found: ${tgz}`);
      onProgress(`解压引擎包 ${tgz} …`);
      extractTgz(tgz, staging);
      prepared = findRootWith(staging, path.join(PKG_REL, 'package.json'));
      if (!prepared) throw new Error(`${tgz} does not contain ${PKG_REL.split(path.sep).join('/')}`);
    } else {
      lockSha256 = await prepareEngine(staging, onProgress);
    }
    onProgress('检查引擎能否启动 …');
    const chk = await checkEngine({ dir: prepared });
    if (!chk.ok) throw new Error(`The new engine failed its check: ${chk.error}`);
    writeEngineMarker(prepared, { version: chk.version, lockSha256, stateCreated });
    swapDir(prepared, target);
    onProgress(`引擎就绪：${ENGINE.pkg}@${chk.version}，${chk.tools} 个工具`);
    return { ok: true, version: chk.version, tools: chk.tools, skipped: false, dir: target, source: from ? 'tarball' : 'npm', pinned: Boolean(lockSha256) };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}
