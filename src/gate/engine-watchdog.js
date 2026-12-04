// Preloaded into the engine process (`node --import <this file> <engine entry>`, see
// engineCommand() in engine.js). The engine does not exit when its stdin closes, so when the
// gate dies without killing it (SIGKILL, a crash, an OOM kill) it would linger with its terminal
// sessions. This watchdog notices that the parent process is gone and ends the engine's whole
// process tree. It also keeps the engine from downloading a browser at runtime (engine-hooks.js).
// It has no other effect on the engine, and it must load on every Node the gate may run on
// (20 and newer): nothing here may throw or call a function that can be missing.

import nodeModule from 'node:module';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { resolveSync } from './engine-hooks.js';

try {
  if (typeof nodeModule.registerHooks === 'function') {
    // Node >= 22.15: synchronous hooks in this thread.
    nodeModule.registerHooks({ resolve: resolveSync });
  } else if (typeof nodeModule.register === 'function') {
    nodeModule.register('./engine-hooks.js', import.meta.url);
  }
  // A Node without either cannot run the engine anyway.
} catch { /* the preload must never stop the engine from starting */ }

const INTERVAL_MS = 2000;
const parent = process.ppid;
const isWindows = process.platform === 'win32';

/** True when the process that started the engine no longer exists. */
function parentGone() {
  // POSIX: an orphan is re-parented (to init or a subreaper), so ppid changes.
  if (!isWindows) return process.ppid !== parent;
  // Windows keeps the original ppid; probe whether that process still exists.
  try {
    process.kill(parent, 0);
    return false;
  } catch (err) {
    return err.code !== 'EPERM';
  }
}

// By absolute path: a bare name is searched in the current directory first, and the engine runs
// in the gate's current directory (the account's profile folder, writable by a peer with write).
// Same rule as windowsSystemExe() in src/core/policy.js (not imported: this preload stays small).
function taskkillExe() {
  const root = [process.env.SystemRoot, process.env.windir]
    .find((v) => typeof v === 'string' && /^[A-Za-z]:\\[^"<>|?*%;]*$/.test(v)) || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'taskkill.exe');
}

function endTree() {
  if (isWindows) {
    try {
      spawnSync(taskkillExe(), ['/PID', String(process.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    } catch { /* fall through to exit */ }
  } else {
    // The gate spawns the engine detached, so it leads its own process group.
    try {
      process.kill(-process.pid, 'SIGKILL');
    } catch { /* not a group leader: exit alone */ }
  }
  process.exit(0);
}

if (parent > 1) {
  const timer = setInterval(() => {
    if (parentGone()) {
      clearInterval(timer);
      endTree();
    }
  }, INTERVAL_MS);
  timer.unref();
}
