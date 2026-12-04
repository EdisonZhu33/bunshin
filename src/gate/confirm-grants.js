// Remembered confirmation answers for one-shot gate modes (transfer steps, tcp tunnels).
// Each step of a transfer and each forwarded connection is its own gate process, so the
// in-process memory of confirm.js cannot carry an answer from one to the next. This file
// keeps the answers in GATE/confirm-grants.json (mode 0600, written atomically), keyed by the
// accessor, its key and the operation id (`op`) the gateway sends with every request of one
// transfer or one tunnel. GATE is one of bunshin's own paths, so `write` / `transfer` cannot
// forge a grant.
//
// Grants:
// - scope 'op' (answer "allow"): same peer + key + op, capabilities covered, target covered;
//   valid 30 min after `lastUsed`, at most 12 h after `created`.
// - scope 'session' (answer "allow for this session"): same peer + key, capabilities covered,
//   any target; valid 30 min after `created`, never extended.
// - scope 'deny' (answer "deny" or no answer): same peer + key + op, 60 s, so the other
//   processes of the operation fail at once instead of asking again.
// A grant also carries a stamp of the peer record as it was when the user answered; after any
// change of the record (capabilities, keys, paths, expiry, suspension) the grant is ignored.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gateDir, isWindows } from '../core/platform.js';
import { CAPS, isInside } from '../core/policy.js';
import { ensureDir, readJson, sleepSync, writeJsonAtomic } from '../core/store.js';
import { pidAlive } from './desktop-client.js';

/** Accepted operation ids; anything else is treated as absent. */
export const OP_RE = /^[A-Za-z0-9_-]{16,64}$/;

const DENY_MS = 60000;
const envMs = (name, def) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
};
/** Lifetimes (the environment variables exist for tests). */
export const grantLimits = () => ({
  idleMs: envMs('BUNSHIN_GRANT_IDLE_MS', 30 * 60000),
  maxMs: envMs('BUNSHIN_GRANT_MAX_MS', 12 * 3600000),
  sessionMs: envMs('BUNSHIN_GRANT_SESSION_MS', 30 * 60000),
  denyMs: DENY_MS,
});

/** A valid operation id, or null. */
export function validOp(op) {
  return typeof op === 'string' && OP_RE.test(op) ? op : null;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const grantsFile = () => path.join(gateDir(), 'confirm-grants.json');

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

/**
 * Stamp of every field of the peer record that access depends on. A grant written under
 * another stamp no longer counts.
 * @param {object|null} peer
 */
export function peerStamp(peer) {
  const p = peer || {};
  return sha256(canonical({
    caps: p.caps ?? null, keys: p.keys ?? null, suspended: Boolean(p.suspended), expires: p.expires ?? null, until: p.until ?? null, paths: p.paths ?? null,
  }));
}

function alive(g, now, lim) {
  if (!g || typeof g !== 'object' || !Number.isFinite(g.created) || g.created > now + 60000) return false;
  if (g.scope === 'deny') return now - g.created <= lim.denyMs;
  if (g.scope === 'session') return now - g.created <= lim.sessionMs;
  if (g.scope === 'op') return now - g.created <= lim.maxMs && now - (Number.isFinite(g.lastUsed) ? g.lastUsed : g.created) <= lim.idleMs;
  return false;
}

function load() {
  try {
    const d = readJson(grantsFile(), null);
    return Array.isArray(d?.grants) ? d.grants.filter((g) => g && typeof g === 'object') : [];
  } catch {
    return []; // unreadable or corrupt: no memory, the user is asked again
  }
}

/**
 * Read-modify-write of the grants file under a short lock, so two gate processes ending at
 * the same moment do not drop each other's entry. Expired entries are dropped on every write.
 * Never throws: when the file cannot be written there is simply no memory.
 * @param {(grants:object[], now:number)=>object[]|null} fn returns the new list, or null for "no change"
 */
function update(fn) {
  const file = grantsFile();
  const lock = file + '.lock';
  let held = false;
  try {
    ensureDir(path.dirname(file), isWindows ? {} : { mode: 0o700 });
    for (let i = 0; i < 100 && !held; i++) {
      try {
        fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
        held = true;
      } catch (err) {
        if (err.code !== 'EEXIST') break;
        try {
          // A writer holds this for milliseconds; an old one was left by a killed process.
          if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true });
        } catch { /* gone meanwhile */ }
        sleepSync(20);
      }
    }
    const now = Date.now();
    const lim = grantLimits();
    const next = fn(load().filter((g) => alive(g, now, lim)), now);
    if (next) {
      writeJsonAtomic(file, { version: 1, grants: next }, { mode: 0o600 });
      pruneDialogLocks();
    }
  } catch { /* best effort */ } finally {
    if (held) {
      try {
        fs.rmSync(lock, { force: true });
      } catch { /* ignore */ }
    }
  }
}

function covers(grantCaps, caps) {
  return Array.isArray(grantCaps) && caps.every((c) => grantCaps.includes(c));
}

/**
 * A request target: `{path}` for file requests (covered by a grant whose path it equals or
 * lies inside; with `ancestorOk` also when it is an ancestor of the granted path: looking at
 * and creating the parent directories of a destination) or `{text}` (covered when equal).
 */
function targetCovered(ctx, grant, target) {
  if (!target) return false;
  if (target.path !== undefined) {
    if (grant.targetKind !== 'path' || typeof grant.target !== 'string') return false;
    const o = { os: ctx.os };
    try {
      return isInside(target.path, grant.target, o) || (Boolean(target.ancestorOk) && isInside(grant.target, target.path, o));
    } catch {
      return false;
    }
  }
  return grant.targetKind !== 'path' && grant.target === target.text;
}

/**
 * The remembered answer that applies to a request, or null.
 * @param {object} ctx gate context ({peerId, key, peer, os})
 * @param {{caps:string[], op?:string, target?:{path?:string, ancestorOk?:boolean, text?:string}}} req
 *   caps: the capabilities of the request that are in `confirm` mode
 * @returns {{scope:'op'|'session'|'deny'}|null}
 */
export function findGrant(ctx, { caps = [], op, target } = {}) {
  const now = Date.now();
  const lim = grantLimits();
  const stamp = peerStamp(ctx.peer);
  const opHash = validOp(op) ? sha256(op) : null;
  const mine = load().filter((g) => g.peer === ctx.peerId && g.key === ctx.key && g.stamp === stamp && alive(g, now, lim));
  // The newest answer of the person at the machine wins: a "deny" for this operation stops it
  // even where an earlier "allow" would still cover the request.
  if (opHash && mine.some((g) => g.scope === 'deny' && g.op === opHash)) return { scope: 'deny' };
  if (opHash && mine.some((g) => g.scope === 'op' && g.op === opHash && covers(g.caps, caps) && targetCovered(ctx, g, target))) return { scope: 'op' };
  if (mine.some((g) => g.scope === 'session' && covers(g.caps, caps))) return { scope: 'session' };
  return null;
}

/**
 * Remember an answer.
 * @param {object} ctx gate context
 * @param {{scope:'op'|'session'|'deny', caps:string[], op?:string, target?:{path?:string, text?:string}}} grant
 *   caps: the capabilities the dialog named
 */
export function recordGrant(ctx, { scope, caps = [], op, target } = {}) {
  const opId = validOp(op);
  if (!['op', 'session', 'deny'].includes(scope)) return;
  if (scope !== 'session' && !opId) return;
  const names = [...new Set(caps.filter((c) => CAPS.includes(c)))];
  const stamp = peerStamp(ctx.peer);
  update((grants, now) => {
    const g = { scope, peer: ctx.peerId, key: ctx.key, stamp, caps: names, created: now, lastUsed: now };
    if (scope !== 'session') g.op = sha256(opId);
    if (scope === 'op') {
      g.targetKind = target?.path !== undefined ? 'path' : 'text';
      g.target = target?.path !== undefined ? target.path : String(target?.text ?? '');
    }
    // Grants of this peer written under another stamp can never match again: drop them now.
    const kept = grants.filter((x) => !(x.peer === ctx.peerId && x.key === ctx.key && x.stamp !== stamp));
    // An "allow" replaces an older "deny" of the same operation (the user was asked again).
    const rest = scope === 'deny' ? kept : kept.filter((x) => !(x.scope === 'deny' && x.peer === g.peer && x.key === g.key && x.op === g.op));
    return [...rest, g];
  });
}

/**
 * Refresh `lastUsed` of the operation's grants (when a gate process is authorized by one, and
 * when that process ends). Writes at most every few seconds.
 * @param {object} ctx gate context
 * @param {{op?:string}} o
 */
export function touchGrant(ctx, { op } = {}) {
  const opId = validOp(op);
  if (!opId) return;
  const opHash = sha256(opId);
  const stamp = peerStamp(ctx.peer);
  const match = (g) => g.scope === 'op' && g.op === opHash && g.peer === ctx.peerId && g.key === ctx.key && g.stamp === stamp;
  const now0 = Date.now();
  // Cheap pre-check without the lock: most processes of a large transfer find a fresh stamp.
  if (!load().some((g) => match(g) && now0 - (g.lastUsed || 0) >= 5000)) return;
  update((grants, now) => {
    let changed = false;
    for (const g of grants) {
      if (match(g) && now - (g.lastUsed || 0) >= 5000) {
        g.lastUsed = now;
        changed = true;
      }
    }
    return changed ? grants : null;
  });
}

// --- one dialog at a time per (peer, key, op) -------------------------------------------------

function dialogLockFile(ctx, op) {
  return path.join(gateDir(), 'confirm', `${sha256(`${ctx.peerId}|${ctx.key}|${op}`).slice(0, 16)}.lock`);
}

/**
 * Creating a lock takes two steps for the file system (create, then write the pid): for a
 * moment the file is there and empty. Such a lock belongs to a process that is about to ask,
 * not to nobody; only one that stayed empty this long was left by a creator that was killed
 * in between.
 */
const LOCK_FILL_GRACE_MS = 2000;

/** What a dialog lock holds now: {text, pid|null, ageMs}, or null when there is none. */
function readDialogLock(file) {
  try {
    const st = fs.statSync(file);
    const text = fs.readFileSync(file, 'utf8').trim();
    const pid = /^\d+$/.test(text) ? Number(text) : 0;
    return { text, pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null, ageMs: Date.now() - st.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * A dialog lock older than this is not held by a dialog any more (the longest dialog is 600 s,
 * confirmTimeoutSec, and its waiters break it 5 s later). The variable exists for tests.
 */
const lockStaleMs = () => envMs('BUNSHIN_DIALOG_LOCK_STALE_MS', 15 * 60000);
const DIALOG_LOCK_RE = /^[0-9a-f]{16}\.lock$/;

/**
 * Remove dialog locks left by holders that were killed while their dialog was open (sshd ends
 * the processes of a session whose client gave up) and that no later process of the same
 * operation came to break: the name comes from the random operation id, so nobody else ever
 * looks at them. A lock is removed when it is older than lockStaleMs() and its pid is gone or
 * missing, or when it is older than a day whatever its pid says (a pid can be reused).
 * Never throws.
 */
export function pruneDialogLocks() {
  const dir = path.join(gateDir(), 'confirm');
  const stale = lockStaleMs();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!DIALOG_LOCK_RE.test(name)) continue;
    const file = path.join(dir, name);
    const cur = readDialogLock(file);
    if (!cur) continue;
    if (cur.ageMs <= stale) continue;
    if (cur.ageMs <= 24 * 3600000 && cur.pid !== null && pidAlive(cur.pid)) continue;
    try {
      // Only the lock that was looked at: a holder that took the name meanwhile wrote a new one.
      if (readDialogLock(file)?.text === cur.text) fs.rmSync(file, { force: true });
    } catch { /* gone */ }
  }
}

/**
 * Try to become the process that asks for this operation.
 * @returns {{release:()=>void}|{holder:number|null, filling?:boolean}} the lock, or the pid of
 *   the process that holds it; `filling`: the lock was created an instant ago and its holder
 *   has not written its pid yet (it counts as held)
 */
export function tryDialogLock(ctx, op) {
  const file = dialogLockFile(ctx, op);
  try {
    ensureDir(path.dirname(file), isWindows ? {} : { mode: 0o700 });
    fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const cur = readDialogLock(file);
    if (!cur) return { holder: null }; // released meanwhile
    if (cur.pid === null && cur.ageMs < LOCK_FILL_GRACE_MS) return { holder: null, filling: true };
    return { holder: cur.pid };
  }
  // The process that is about to ask cleans up after the ones that never could.
  pruneDialogLocks();
  return {
    release() {
      try {
        // Only our own lock: a waiter may have taken it over after this process was too slow.
        if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.rmSync(file, { force: true });
      } catch { /* gone */ }
    },
  };
}

/**
 * Remove the lock of a holder that is gone (dead pid) or that exceeded its time. Removes only
 * the lock it looked at: one that names `holder`, or for `holder === null` one without a pid
 * that is past the time its creator needs to write it (never a lock that is just being made).
 * @param {number|null} holder pid read from the lock
 */
export function breakDialogLock(ctx, op, holder) {
  const file = dialogLockFile(ctx, op);
  const cur = readDialogLock(file);
  if (!cur) return;
  const seen = holder === null ? cur.pid === null && cur.ageMs >= LOCK_FILL_GRACE_MS : cur.text === String(holder);
  if (!seen) return;
  try {
    fs.rmSync(file, { force: true });
  } catch { /* gone */ }
}

/** True when the process that holds a dialog lock still exists. */
export function holderAlive(holder) {
  return holder !== null && pidAlive(holder);
}
