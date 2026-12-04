// Exclusive lock files for operations that must not run twice at the same time on one machine
// (the auto-update check, the swap of ROOT/app). A lock is a file created with 'wx' that holds
// the pid of its owner. A lock whose owner is gone (killed, machine rebooted) is stale and is
// taken over; so is one older than `staleMs`, because after a reboot or a pid wrap-around the
// number can belong to any long-lived process.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** A lock file that is still empty (its creator has not written the pid yet) counts as held for this long. */
const FRESH_EMPTY_MS = 10000;

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else (an elevated update on Windows).
    return err.code === 'EPERM';
  }
}

/** `{ pid, ageMs }` of the lock at `file`, or null when there is none. pid is 0 when unreadable. */
function holderOf(file, now) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let pid = 0;
  try {
    pid = Number(String(fs.readFileSync(file, 'utf8')).trim().split(/\s+/)[0]) || 0;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
  }
  return { pid: Number.isInteger(pid) && pid > 0 ? pid : 0, ageMs: now - st.mtimeMs };
}

function isLive(h, { alive, staleMs }) {
  if (!h) return false;
  if (!h.pid) return h.ageMs < FRESH_EMPTY_MS; // being written right now, or junk left behind
  if (staleMs > 0 && h.ageMs > staleMs) return false;
  return alive(h.pid);
}

/**
 * The live owner of the lock at `file`, or null (no lock, or a stale one).
 * @param {string} file
 * @param {{alive?:(pid:number)=>boolean, staleMs?:number, now?:number}} [o]
 * @returns {number|null}
 */
export function lockOwner(file, { alive = pidAlive, staleMs = 0, now = Date.now() } = {}) {
  try {
    const h = holderOf(file, now);
    return isLive(h, { alive, staleMs }) ? h.pid || -1 : null;
  } catch {
    return null;
  }
}

/** A takeover guard older than this is left over from a process that died during a takeover. */
export const GUARD_STALE_MS = 10000;
/** How long a contender waits for another process's takeover to finish before it reports held. */
const GUARD_WAIT_MS = 2000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The guard a process holds while it replaces a stale lock: `<name>.takeover.lock` next to it
 * (still ends in .lock, so backups skip it and the uninstaller removes it with the rest).
 * install.ps1 Lock-Update uses the same name for ROOT/update.lock.
 */
export function takeoverGuardFile(file) {
  return `${file.replace(/\.lock$/, '')}.takeover.lock`;
}

/**
 * What makes one lock file different from the next one created at the same path. Nothing here
 * changes on rename (ctime would), so the file keeps its identity when it is moved aside.
 */
function identityOf(file) {
  let st;
  try {
    st = fs.statSync(file, { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let text = null;
  try {
    text = String(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
  }
  return `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.mtimeNs}:${st.size}:${text}`;
}

/**
 * Remove the file at `file` only if it is still the one with identity `ident`. It is renamed to a
 * name only this call uses and compared there, so a file that replaced it in between is not
 * deleted but put back (link() never replaces a file). Returns true when it was removed or is gone.
 */
function removeIfSame(file, ident) {
  if (identityOf(file) !== ident) return false;
  const aside = `${file.replace(/\.lock$/, '')}.stale-${crypto.randomBytes(6).toString('hex')}.lock`;
  try {
    fs.renameSync(file, aside);
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    throw err;
  }
  if (identityOf(aside) === ident) {
    fs.rmSync(aside, { force: true });
    return true;
  }
  try {
    fs.linkSync(aside, file);
  } catch { /* yet another file is in place: that one counts */ }
  fs.rmSync(aside, { force: true });
  return false;
}

/**
 * Take the takeover guard of `file`. Returns a release function, or null while another live
 * process holds it. A guard whose owner is gone, or older than GUARD_STALE_MS, is removed first.
 */
function takeGuard(file, pid, alive) {
  const guard = takeoverGuardFile(file);
  const token = crypto.randomBytes(8).toString('hex');
  const mine = `${pid} ${token}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(guard, mine, { flag: 'wx', mode: 0o600 });
      return () => {
        try {
          if (fs.readFileSync(guard, 'utf8') === mine) fs.rmSync(guard, { force: true });
        } catch { /* gone already */ }
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const ident = identityOf(guard);
    const g = holderOf(guard, Date.now());
    if (!g || !ident) continue;
    if (isLive(g, { alive, staleMs: GUARD_STALE_MS })) return null;
    removeIfSame(guard, ident);
  }
  return null;
}

/**
 * Take the lock at `file`. Returns a handle whose release() removes the lock only while it is
 * still this one, or `{ held: <pid> }` when another live process owns it (-1: unknown owner
 * that is writing its lock right now, or whose takeover of a stale lock has not finished).
 *
 * A stale lock is replaced only by the holder of the takeover guard (takeoverGuardFile, created
 * with 'wx'). Holding it, the process checks that the lock is still the very file it found stale
 * (same inode, times and content), removes exactly that file and creates its own with 'wx'.
 * So a lock another process has just created is never moved or removed, however many processes
 * found the old one stale at the same moment; the others wait for the guard and then see the new
 * live lock.
 * @param {string} file
 * @param {{pid?:number, alive?:(pid:number)=>boolean, staleMs?:number, guardWaitMs?:number}} [o]
 *   guardWaitMs: how long to wait for another process's takeover (tests shorten it)
 * @returns {{release:()=>void, file:string, pid:number}|{held:number}}
 */
export function acquireLock(file, { pid = process.pid, alive = pidAlive, staleMs = 0, guardWaitMs = GUARD_WAIT_MS } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const create = () => {
    try {
      fs.writeFileSync(file, `${pid}\n`, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code === 'EEXIST') return null;
      throw err;
    }
    return {
      file,
      pid,
      release() {
        try {
          const h = holderOf(file, Date.now());
          if (h && h.pid === pid) fs.rmSync(file, { force: true });
        } catch { /* gone already */ }
      },
    };
  };
  const deadline = Date.now() + guardWaitMs;
  for (let attempt = 0; attempt < 8; attempt++) {
    const mine = create();
    if (mine) return mine;
    const ident = identityOf(file);
    const h = holderOf(file, Date.now());
    if (!h || !ident) continue; // released in between
    if (isLive(h, { alive, staleMs })) return { held: h.pid || -1 };
    const releaseGuard = takeGuard(file, pid, alive);
    if (!releaseGuard) {
      // Another process is replacing the stale lock right now: wait for it, then look again.
      if (Date.now() >= deadline) return { held: -1 };
      sleepSync(10 + Math.floor(Math.random() * 20));
      attempt--;
      continue;
    }
    try {
      // Still the lock that was found stale? Then nobody has replaced it yet, and nobody else
      // can while this process holds the guard.
      if (removeIfSame(file, ident)) {
        const got = create();
        if (got) return got;
      }
    } finally {
      releaseGuard();
    }
  }
  const h = holderOf(file, Date.now());
  return { held: h?.pid || -1 };
}
