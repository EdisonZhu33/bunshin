// features.autoUpdate (DESIGN §14, CONTRACTS §J.4): one implementation for both triggers. A gate
// (when an `mcp` session starts) and a gateway (shortly after it starts) call maybeAutoUpdate();
// at most once a day an installed copy compares its install stamp with the newest release and, when it is newer, starts `bunshin update --auto` detached. Off by
// default. The switch and the state both live with the gate data, so a machine that only has a
// gate (no AI client ever runs a gateway there) updates too.
// Not on Windows: an update there replaces files only an elevated process may write and has to
// stop and rebuild the desktop helper; run `bunshin update` or `bunshin update --machine <id>`.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { appDir, nodePath, osName, rootDir } from '../core/platform.js';
import { gatePaths, loadGate } from '../core/gatestore.js';
import { ensureDir, writeJsonAtomic } from '../core/store.js';
import { readStamp, updateLockFile } from './update.js';
import { compareVersions, latestVersion } from './release.js';
import { acquireLock, lockOwner, pidAlive } from './lockfile.js';

/** Minimum time between two checks. */
export const CHECK_INTERVAL_MS = 24 * 3600 * 1000;

/**
 * Longest an update can run (download 5 min, engine install 30 min, plus the swap). A pid
 * recorded longer ago than this is not the update any more: after a reboot or a pid
 * wrap-around the number can belong to any long-lived process, and auto-update would stop for
 * as long as that one lives.
 */
export const RUN_LIMIT_MS = 2 * 3600 * 1000;

/**
 * `GATE/update-state.json`: `{ checked: <ms>, pid?: <n>, version?: <semver>, trigger?: <s> }`. `pid`
 * is the running `update --auto`; it removes it when it ends (finishAutoUpdate).
 */
export function updateStateFile() {
  return path.join(gatePaths().dir, 'update-state.json');
}

/**
 * `GATE/update-state.lock`: held from reading the state until the start is recorded. Two
 * triggers in two processes (two mcp sessions, a gateway and a gate) could otherwise both read
 * the old state and both start an update.
 */
export function updateStateLockFile() {
  return path.join(gatePaths().dir, 'update-state.lock');
}

/** The check asks the network for at most 10 s; a state lock older than this was left behind. */
const STATE_LOCK_STALE_MS = 5 * 60 * 1000;

/** `GATE/logs/update.log`: output of the detached update. */
export function updateLogFile() {
  return path.join(gatePaths().logs, 'update.log');
}

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(updateStateFile(), 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch {
    return {};
  }
}

function writeState(state) {
  writeJsonAtomic(updateStateFile(), state, { mode: 0o600 });
}

/** Start `<ROOT>/app/bin/bunshin.mjs update --auto` detached, logging to GATE/logs/update.log. */
function spawnUpdate(root) {
  const log = updateLogFile();
  ensureDir(path.dirname(log), { mode: 0o700 });
  const fd = fs.openSync(log, 'a', 0o600);
  try {
    fs.writeSync(fd, `\n# ${new Date().toISOString()} bunshin update --auto (features.autoUpdate)\n`);
    const child = spawn(nodePath(), [path.join(root, 'app', 'bin', 'bunshin.mjs'), 'update', '--auto'], {
      detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, BUNSHIN_ROOT: root }, windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Called by `bunshin update --auto` when it ends (worked or not): the update recorded as running
 * is this process, and it is over. Leaves a record of another process alone. Never throws.
 * @param {number} [pid]
 */
export function finishAutoUpdate(pid = process.pid) {
  let lock = null;
  try {
    // Only under the state lock: a check running right now rewrites the record anyway, and a
    // pid left behind is harmless (a dead pid never counts as running).
    lock = acquireLock(updateStateLockFile(), { staleMs: STATE_LOCK_STALE_MS });
    if (!lock.release) return false;
    const state = readState();
    if (state.pid !== pid) return false;
    delete state.pid;
    writeState(state);
    return true;
  } catch {
    return false;
  } finally {
    lock?.release?.();
  }
}

/**
 * Start a detached `bunshin update --auto` when features.autoUpdate is on, this is an installed
 * copy, no update is running and the last check is older than 24 h. Never rejects.
 * @param {{trigger?:'gate'|'gateway', now?:number, latest?:()=>Promise<string|null>, start?:(root:string)=>any,
 *          root?:string, app?:string, force?:boolean, os?:string}} [opts]
 *   latest / start / app / os: injectable for tests (app = the directory this code runs from;
 *   start may return the pid of what it started); force skips the once-a-day limit.
 * @returns {Promise<{started:boolean, reason?:'windows'|'off'|'not-installed'|'recent'|'running'|'unknown'|'current', version?:string}>}
 */
export async function maybeAutoUpdate({
  trigger, now = Date.now(), latest = latestVersion, start = spawnUpdate, root = rootDir(), app = appDir(), force = false, os: osn = osName,
} = {}) {
  let lock = null;
  try {
    if (osn === 'windows') return { started: false, reason: 'windows' };
    let gate = null;
    try {
      gate = loadGate({ optional: true });
    } catch { /* gate data that cannot be read: the switch cannot be on */ }
    if (!gate?.features?.autoUpdate) return { started: false, reason: 'off' };
    const stamp = readStamp(root);
    // Only an installed app updates itself; a repo checkout (development, tests) never does.
    if (!stamp || path.resolve(app) !== path.resolve(root, 'app')) return { started: false, reason: 'not-installed' };
    // An update of ROOT/app in progress (automatic or `bunshin update` by hand).
    if (lockOwner(updateLockFile(root), { staleMs: RUN_LIMIT_MS })) return { started: false, reason: 'running' };
    // Another trigger is between its check and its start: it decides.
    lock = acquireLock(updateStateLockFile(), { staleMs: STATE_LOCK_STALE_MS });
    if (!lock.release) {
      lock = null;
      return { started: false, reason: 'running' };
    }
    const state = readState();
    const last = Number(state.checked) || 0;
    // `checked` is written together with the pid when the update is started.
    if (now >= last && now - last < RUN_LIMIT_MS && pidAlive(state.pid)) return { started: false, reason: 'running' };
    if (!force && now >= last && now - last < CHECK_INTERVAL_MS) return { started: false, reason: 'recent' };
    // Recorded before the network is asked: a trigger that comes after the lock is released
    // sees "recent".
    writeState({ checked: now });
    let version = null;
    try {
      version = await latest();
    } catch { /* no answer */ }
    if (!version) return { started: false, reason: 'unknown' };
    if (compareVersions(version, stamp.version) <= 0) return { started: false, reason: 'current', version };
    const pid = start(root);
    writeState({ checked: now, version, ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}), ...(trigger ? { trigger } : {}) });
    return { started: true, version };
  } catch {
    // A state file that cannot be written, a start that fails: an update check must never
    // break the session that triggered it.
    return { started: false, reason: 'unknown' };
  } finally {
    lock?.release();
  }
}
