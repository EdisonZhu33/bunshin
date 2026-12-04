// Raw byte transfer modes (DESIGN §5.2): get, put, stat, list, hash. Each needs `transfer` plus
// the read/write path rules of its path. `mtime` values are epoch milliseconds.
// Error replies are `{ ok: false, error, code? }`; `code` is 'E_DENIED' (exit 3), 'E_PARAMS'
// (exit 2) or 'E_BUSY', and the text stays the primary information.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { jsonLine } from '../core/jsonl.js';
import { corePaths, protectedPaths, normalizePath, timeMs } from '../core/policy.js';
import { sleepSync } from '../core/store.js';
import { pidAlive, useBackgroundHelperLookup } from './desktop-client.js';
import { watchAccess } from './session-watch.js';

/** Suffix of a partial upload next to its destination. */
export const PART_SUFFIX = '.bunshin-part';
/** Suffix of the "one writer" lock of a partial upload (`<dest>.bunshin-part.lock`). */
export const LOCK_SUFFIX = '.lock';
/**
 * Lock timing. The holder touches its lock at most every `beatMs`, and only when it made
 * progress (data arrived, or it hashed the part it resumes): a lock that was not touched for
 * `staleMs` belongs to an upload that stopped getting data, even when its process is still
 * alive (a client that vanished without closing the connection leaves the gate waiting on
 * stdin until sshd notices, which can take hours). A retry then takes the lock over and
 * resumes; the old holder notices at its next step and stops without touching anything.
 */
const LOCK_DEFAULTS = Object.freeze({ beatMs: 15000, staleMs: 120000 });
let lockTiming = { ...LOCK_DEFAULTS };

/**
 * Replace the lock timing (tests). Pass nothing to restore the defaults.
 * @param {{beatMs?:number, staleMs?:number}} [t]
 */
export function setLockTiming(t) {
  lockTiming = { ...LOCK_DEFAULTS, ...(t || {}) };
}

const ms = (st) => Math.floor(st.mtimeMs);

function reply(ctx, obj) {
  ctx.stdout.write(jsonLine(obj));
}

/** Wait until stdout has handed everything to the OS (before the process may exit). */
async function drained(stream) {
  if (!stream.writableLength) return;
  await new Promise((resolve) => {
    const check = () => {
      if (!stream.writableLength || stream.destroyed) resolve();
      else setTimeout(check, 10);
    };
    stream.once('drain', check);
    setTimeout(check, 10);
  });
}

function intArg(v, name, { min = 0, def } = {}) {
  if (v === undefined || v === null) return def;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}`);
  return n;
}

/** Start the access watch of this session (session-watch.js); `override` replaces it (tests). */
function startWatch(ctx, opts, override) {
  return (override || watchAccess)(ctx, opts) || { stop() {} };
}

/**
 * Run one transfer mode. Writes its JSON reply (and for `get` the raw bytes) to ctx.stdout.
 * `op`, `opRoot`, `opCaps` of the argument (CONTRACTS E.2: one confirmation per transfer) are
 * handed to ctx.authorize as they are; the context validates them.
 * @param {object} ctx gate context
 * @param {'get'|'put'|'stat'|'list'|'hash'} mode
 * @param {object} arg decoded mode argument
 * @param {{stderr?:import('node:stream').Writable, watch?:Function}} [opts] stderr: where an error
 *   goes once `get` has sent its header (stdout carries raw bytes from then on); watch replaces
 *   watchAccess (tests)
 * @returns {Promise<number>} exit code (0 ok, 1 failed, 2 bad argument, 3 denied)
 */
export async function runTransfer(ctx, mode, arg, { stderr = process.stderr, watch: watchFn } = {}) {
  const t0 = Date.now();
  const a = arg && typeof arg === 'object' ? arg : {};
  const p = a.path;
  const kind = mode === 'put' ? 'write' : 'read';
  const extra = {};
  const audit = (ok, decision, error) => ctx.audit({
    tool: mode, cap: `transfer+${kind}`, decision, ok, ms: Date.now() - t0, summary: typeof p === 'string' ? p : '', ...extra, ...(error ? { error } : {}),
  });
  if (typeof p !== 'string' || !p) {
    reply(ctx, { ok: false, error: `${mode} needs {path}.`, code: 'E_PARAMS' });
    audit(false, 'deny', 'missing path');
    return 2;
  }
  const makeDir = mode === 'put' && a.dir === true;
  const paths = [{ kind, path: p }];
  if (mode === 'put' && !makeDir) paths.push({ kind: 'write', path: p + PART_SUFFIX }, { kind: 'write', path: p + PART_SUFFIX + LOCK_SUFFIX });
  // opAncestorOk: `stat` and `put {dir:true}` only look at or create a directory, so a remembered
  // approval of the operation's root covers them when they name one of its parents.
  const auth = await ctx.authorize({
    tool: mode, caps: ['transfer', kind], paths, summary: p, op: a.op, opRoot: a.opRoot, opCaps: a.opCaps, oneShot: true,
    opAncestorOk: mode === 'stat' || makeDir,
  });
  if (!auth.ok) {
    // `cap` (the capability that was refused), `confirm` (the dialog outcome) and `fatal` (the
    // peer lost access altogether: suspended, removed, expired) tell the caller a refusal of the
    // whole operation from a refusal of this one path; all are optional.
    reply(ctx, {
      ok: false, error: auth.error, code: 'E_DENIED',
      ...(auth.cap ? { cap: auth.cap } : {}), ...(auth.confirm ? { confirm: auth.confirm } : {}),
      ...(auth.fatal ? { fatal: true } : {}),
    });
    audit(false, 'deny', auth.error);
    return 3;
  }
  // Every transfer request is a gate process of its own: from here on the helper is only
  // looked for to show the tray notice, which must never hold the data up: no blocking
  // PowerShell probe and no helper start; a record nobody verified recently is probed beside
  // the data and the notice follows (desktop-client.js). Not before authorization: a
  // confirmation needs the full, verified lookup (and its client is then reused for the notice).
  useBackgroundHelperLookup();
  const abs = auth.paths[0];

  // The modes that can run for a long time show in the tray and end as soon as the peer loses
  // access or one of the two capabilities (suspended, removed, expired, `until` passed).
  const long = mode === 'get' || mode === 'hash' || (mode === 'put' && !makeDir);
  // The tray notice starts once bytes flow (session.started), not before: a transfer that is
  // refused or finds nothing to do shows nothing, and the lookup of the tray never comes
  // before the data.
  let stopActivity = null;
  const session = {
    lost: null,
    abort: null,
    started() {
      if (!long || stopActivity) return;
      stopActivity = ctx.activityWhile?.(`transfer ${mode} ${p.split(/[\\/]/).filter(Boolean).pop() || p}`) || (() => {});
    },
  };
  const watch = long ? startWatch(ctx, {
    caps: ['transfer', kind],
    onLost: (message) => {
      session.lost = String(message || `Access to ${ctx.machineId} was withdrawn.`);
      session.abort?.();
    },
  }, watchFn) : { stop() {} };
  const revoked = async (r) => {
    const error = session.lost;
    // A `put` keeps its part file; partSize tells the caller where a later resume starts.
    // `fatal`: access (or a capability of this operation) was withdrawn, so every later file of
    // the same transfer would be refused as well; the caller stops instead of trying each one.
    const obj = { ...(r && r.partSize !== undefined ? { partSize: r.partSize } : {}), ok: false, error, code: 'E_DENIED', fatal: true };
    if (extra.headerSent) stderr.write(jsonLine(obj));
    else reply(ctx, obj);
    await drained(ctx.stdout);
    audit(false, auth.decision, error);
    return 3;
  };
  try {
    let r;
    switch (mode) {
      case 'get': r = await doGet(ctx, abs, a, extra, session); break;
      case 'put': r = makeDir ? doMkdir(ctx, abs, a) : await doPut(ctx, abs, a, extra, session); break;
      case 'stat': r = doStat(abs); break;
      case 'list': r = doList(ctx, abs, a); break;
      case 'hash': r = await doHash(abs, a, session); break;
      default: throw new Error(`Unknown mode ${mode}`);
    }
    if (session.lost) return await revoked(r);
    if (r) reply(ctx, r);
    await drained(ctx.stdout);
    const ok = !r || r.ok !== false;
    audit(ok, auth.decision, ok ? undefined : r.error);
    return ok ? 0 : 1;
  } catch (err) {
    if (session.lost) return await revoked(null);
    const error = err.code === 'ENOENT' ? `${p} does not exist on ${ctx.machineId}.` : err.message;
    const code = err.badArg ? 'E_PARAMS' : err.replyCode;
    if (!extra.headerSent) reply(ctx, { ok: false, error, ...(code ? { code } : {}) });
    await drained(ctx.stdout);
    audit(false, auth.decision, error);
    return err.badArg ? 2 : 1;
  } finally {
    watch.stop();
    if (typeof stopActivity === 'function') stopActivity();
  }
}

function badArg(msg) {
  const e = new Error(msg);
  e.badArg = true;
  return e;
}

/** Bytes to send or hash: from `offset` to the size seen at open, at most `length`. */
function span(size, offset, length) {
  return length === undefined ? size - offset : Math.min(length, size - offset);
}

async function doGet(ctx, abs, a, extra, session) {
  let offset;
  let length;
  try {
    offset = intArg(a.offset, 'offset', { def: 0 });
    length = intArg(a.length, 'length', { def: undefined });
  } catch (err) {
    throw badArg(err.message);
  }
  const fd = fs.openSync(abs, 'r');
  let st;
  try {
    st = fs.fstatSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  if (st.isDirectory()) {
    fs.closeSync(fd);
    return { ok: false, error: `${a.path} is a directory; use list and get each file.` };
  }
  if (offset > st.size) {
    fs.closeSync(fd);
    return { ok: false, error: `offset ${offset} is beyond the end of ${a.path} (${st.size} bytes).` };
  }
  // Exactly `want` bytes follow the header even if the file grows meanwhile. `length` in the
  // header (only when the caller asked for one) is that number.
  const want = span(st.size, offset, length);
  ctx.stdout.write(jsonLine({ ok: true, size: st.size, mtime: ms(st), mode: st.mode & 0o777, ...(length !== undefined ? { length: want } : {}) }));
  extra.headerSent = true;
  extra.bytes = want;
  session.started();
  if (want > 0) {
    const rs = fs.createReadStream(null, { fd, start: offset, end: offset + want - 1, highWaterMark: 256 * 1024 });
    session.abort = () => rs.destroy();
    const onOutErr = () => rs.destroy();
    ctx.stdout.once('error', onOutErr);
    rs.pipe(ctx.stdout, { end: false });
    await once(rs, 'close');
    ctx.stdout.off('error', onOutErr);
    if (session.lost) extra.bytes = rs.bytesRead;
  } else {
    fs.closeSync(fd);
  }
  return null;
}

function hashPrefix(file, length, hash, onProgress) {
  if (length <= 0) return;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(length, 1024 * 1024));
    let pos = 0;
    while (pos < length) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, length - pos), pos);
      if (n <= 0) throw new Error('partial file shrank while resuming');
      hash.update(buf.subarray(0, n));
      pos += n;
      onProgress?.();
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** `put {path, dir:true}`: create a directory (and its parents); stdin is not read. */
function doMkdir(ctx, abs, a) {
  let st = null;
  try {
    st = fs.statSync(abs);
  } catch { /* missing */ }
  if (st && !st.isDirectory()) return { ok: false, error: `${a.path} exists on ${ctx.machineId} and is not a directory.` };
  if (!st) fs.mkdirSync(abs, { recursive: true });
  return { ok: true, created: !st };
}

/** `mtime` of a put: a number is epoch milliseconds, always; a string is an ISO time. NaN = none. */
function putMtime(v) {
  if (v === undefined || v === null) return NaN;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : NaN;
  return timeMs(v);
}

function readLock(file) {
  try {
    const st = fs.statSync(file);
    const text = fs.readFileSync(file, 'utf8');
    const pid = Number(/^(\d+)\b/.exec(text)?.[1]);
    return { text, pid: Number.isInteger(pid) && pid > 0 ? pid : null, mtimeMs: st.mtimeMs };
  } catch (err) {
    return err.code === 'ENOENT' ? null : { text: '', pid: null, mtimeMs: Date.now() };
  }
}

/** The error of a writer whose lock was taken over: E_BUSY, nothing of the upload is touched. */
function takenOver() {
  const e = new Error('Another upload to the same destination took over (this one had received no data for too long); this one was stopped.');
  e.replyCode = 'E_BUSY';
  return e;
}

/**
 * One writer per destination: create `file` exclusively with this process's pid. A lock whose
 * process is gone, or that its holder stopped touching (no progress for staleMs, or the pid
 * belongs to an unrelated process by now), is taken over.
 * @param {string} file
 * @returns {{check():void, beat():void, release():void}|{busy:number|null}} busy: pid of the upload that holds it
 */
function takeLock(file) {
  const mine = `${process.pid} ${crypto.randomBytes(8).toString('hex')}\n`;
  const owned = () => {
    try {
      return fs.readFileSync(file, 'utf8') === mine;
    } catch {
      return false;
    }
  };
  let got = false;
  for (let i = 0; i < 3 && !got; i++) {
    try {
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
      got = true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const cur = readLock(file);
      if (!cur) continue; // released meanwhile
      const stale = Date.now() - cur.mtimeMs > lockTiming.staleMs || (cur.pid !== null && cur.pid !== process.pid && !pidAlive(cur.pid));
      if (!stale) return { busy: cur.pid };
      // Replace it in one step, then look again: of two processes that take over the same
      // abandoned lock only the one whose content stays there goes on. The pause also lets a
      // write the old holder had already started land before this upload truncates the part.
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmp, mine, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
      sleepSync(150);
      if (!owned()) return { busy: readLock(file)?.pid ?? null };
      got = true;
    }
  }
  if (!got) return { busy: readLock(file)?.pid ?? null };
  let touched = Date.now();
  return {
    /**
     * Throws (E_BUSY) when another upload took the lock over. Called before every step that
     * changes the part file or the destination, without a throttle: a writer that lost its
     * lock must not write one more chunk, truncate, remove or rename.
     */
    check() {
      if (!owned()) throw takenOver();
    },
    /** This upload made progress: keep the lock fresh (at most every beatMs). */
    beat() {
      if (Date.now() - touched < lockTiming.beatMs) return;
      touched = Date.now();
      try {
        // Checked before each write anyway; touching a lock that just changed hands only
        // keeps the new holder's lock fresh.
        const now = new Date();
        fs.utimesSync(file, now, now);
      } catch { /* the next check() decides */ }
    },
    release() {
      try {
        if (owned()) fs.unlinkSync(file);
      } catch { /* ignore */ }
    },
  };
}

async function doPut(ctx, abs, a, extra, session) {
  let offset;
  let size;
  try {
    offset = intArg(a.offset, 'offset', { def: 0 });
    size = intArg(a.size, 'size', { def: undefined });
  } catch (err) {
    throw badArg(err.message);
  }
  const mtime = putMtime(a.mtime);
  const overwrite = a.overwrite === true;
  const part = abs + PART_SUFFIX;
  const exists = () => {
    try {
      return fs.statSync(abs);
    } catch {
      return null;
    }
  };
  const cur = exists();
  if (cur?.isDirectory()) return { ok: false, error: `${a.path} is a directory.` };
  if (cur && !overwrite) return { ok: false, error: `${a.path} already exists on ${ctx.machineId}; pass overwrite:true to replace it.` };
  const dir = path.dirname(abs);
  if (a.mkdirs === false) {
    if (!fs.existsSync(dir)) return { ok: false, error: `Directory ${dir} does not exist (mkdirs is false).` };
  } else {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Two uploads into one part file would each report success for bytes the other overwrote.
  const lock = takeLock(part + LOCK_SUFFIX);
  if (lock.busy !== undefined) {
    return { ok: false, code: 'E_BUSY', error: `Another upload to ${a.path} is in progress on ${ctx.machineId}${lock.busy ? ` (pid ${lock.busy})` : ''}; wait for it to end or cancel it, then try again.` };
  }
  try {
    return await receive(ctx, abs, part, a, { offset, size, mtime, overwrite, exists, lock }, extra, session);
  } finally {
    lock.release();
  }
}

async function receive(ctx, abs, part, a, { offset, size, mtime, overwrite, exists, lock }, extra, session) {
  let partSize = 0;
  try {
    partSize = fs.statSync(part).size;
  } catch { /* no partial file */ }
  if (offset !== 0 && offset !== partSize) {
    return { ok: false, error: `offset ${offset} does not match the partial file (${partSize} bytes); resume from ${partSize} or restart from 0.`, partSize };
  }
  const hash = crypto.createHash('sha256');
  // Hashing a large part takes a while; it is progress, so the lock stays fresh meanwhile.
  if (offset > 0) hashPrefix(part, offset, hash, () => lock.beat());
  // Every step that changes the part file or the destination is preceded by lock.check():
  // a writer whose lock was taken over (it got no data for too long) stops right there.
  lock.check();
  const fd = fs.openSync(part, offset > 0 ? 'r+' : 'w', 0o600);
  let got = offset;
  try {
    if (offset > 0) fs.ftruncateSync(fd, offset);
    // Access withdrawn while waiting for data: stop reading; what arrived stays in the part file.
    session.abort = () => ctx.stdin.destroy(new Error('access withdrawn'));
    try {
      for await (const chunk of ctx.stdin) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        if (!buf.length) continue;
        lock.check();
        session.started?.();
        let off = 0;
        while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off, got + off);
        hash.update(buf);
        got += buf.length;
        lock.beat();
        if (size !== undefined && got > size) break;
      }
    } catch (err) {
      if (!session.lost) throw err;
    }
    // Bytes beyond what this upload wrote (a late write of an upload that lost the lock to
    // this one) must not end up in the file.
    if (!session.lost) {
      lock.check();
      fs.ftruncateSync(fd, got);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
    extra.bytes = got - offset;
  }
  const touch = (f) => {
    if (!Number.isNaN(mtime)) {
      try {
        fs.utimesSync(f, new Date(), new Date(mtime));
      } catch { /* best effort */ }
    }
  };
  if (session.lost) {
    // The part stays for a resume, stamped like the source, unless it is another upload's by now.
    try {
      lock.check();
    } catch {
      return { ok: false, error: session.lost };
    }
    touch(part);
    return { ok: false, error: session.lost, partSize: got };
  }
  lock.check();
  if (size !== undefined && got > size) {
    fs.rmSync(part, { force: true });
    return { ok: false, error: `Received more data than size ${size}; the upload was discarded.` };
  }
  if (size !== undefined && got < size) {
    touch(part);
    return { ok: false, error: `Incomplete upload: received ${got} of ${size} bytes; resume with offset ${got}.`, partSize: got };
  }
  if (exists() && !overwrite) {
    fs.rmSync(part, { force: true });
    return { ok: false, error: `${a.path} was created meanwhile on ${ctx.machineId}; pass overwrite:true to replace it.` };
  }
  touch(part);
  lock.check();
  fs.renameSync(part, abs);
  return { ok: true, size: got, sha256: hash.digest('hex') };
}

function doStat(abs) {
  let st = null;
  try {
    st = fs.statSync(abs);
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
  }
  let part = null;
  try {
    part = fs.statSync(abs + PART_SUFFIX);
  } catch { /* none */ }
  return {
    ok: true,
    exists: Boolean(st),
    isDir: Boolean(st?.isDirectory()),
    size: st ? (st.isDirectory() ? 0 : st.size) : 0,
    mtime: st ? ms(st) : null,
    partSize: part ? part.size : 0,
    partMtime: part ? ms(part) : null,
  };
}

/**
 * Walk a directory. Symlinked directories are not followed; entries inside protected paths are
 * skipped silently and counted. `rel` uses `/` separators.
 */
function doList(ctx, abs, a) {
  const recursive = a.recursive !== false;
  const max = Math.max(1, Math.min(1000000, Number(a.max) || 100000));
  const st = fs.statSync(abs);
  if (!st.isDirectory()) return { ok: false, error: `${a.path} is not a directory.` };
  // Walk the real directory so entry paths are real paths (no symlink is followed below it).
  const P = ctx.os === 'windows' ? path.win32 : path.posix;
  const rootReal = normalizePath(fs.realpathSync.native(abs), { os: ctx.os });
  const readable = ctx.readFilter();
  const fold = ctx.os === 'windows' || ctx.os === 'macos';
  const key = (s) => (fold ? s.toLowerCase() : s);
  const sep = P.sep;
  // Protected paths below the root: only then does an entry need checking. With protection
  // switched off the list shrinks to bunshin's own data, key and run directories, which stay
  // hidden whatever the switch says (their names and sizes are not for an accessor either).
  const hidden = ctx.features.protect === false
    ? corePaths({ os: ctx.os }).read
    : protectedPaths({ os: ctx.os, features: ctx.policyFeatures });
  const prot = hidden.flatMap((pp) => {
    let r = pp;
    try {
      r = normalizePath(fs.realpathSync.native(pp), { os: ctx.os });
    } catch { /* missing */ }
    return [pp, r];
  });
  const below = prot.filter((pp) => key(pp).startsWith(key(rootReal.endsWith(sep) ? rootReal : rootReal + sep)));
  const entries = [];
  let skipped = 0;
  let truncated = false;
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const dirAbs = rel ? P.join(rootReal, ...rel.split('/')) : rootReal;
    let list;
    try {
      list = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      skipped++;
      continue;
    }
    for (const d of list) {
      if (d.name.endsWith(PART_SUFFIX + LOCK_SUFFIX)) continue; // an upload's lock, not content
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      const childAbs = P.join(dirAbs, d.name);
      if (below.some((pp) => key(childAbs) === key(pp) || key(childAbs).startsWith(key(pp) + sep))) {
        skipped++;
        continue;
      }
      let s;
      try {
        if (d.isSymbolicLink()) {
          s = fs.statSync(childAbs);
          if (s.isDirectory() || !readable(fs.realpathSync.native(childAbs))) {
            skipped++;
            continue;
          }
        } else {
          s = fs.lstatSync(childAbs);
        }
      } catch {
        skipped++;
        continue;
      }
      if (entries.length >= max) {
        truncated = true;
        break;
      }
      const isDir = s.isDirectory();
      if (!isDir && !s.isFile()) continue; // sockets, fifos, devices
      entries.push({ rel: childRel, isDir, size: isDir ? 0 : s.size, mtime: ms(s) });
      if (isDir && recursive) stack.push(childRel);
    }
    if (truncated) break;
  }
  return { ok: true, root: abs, entries, skipped, truncated };
}

async function doHash(abs, a, session) {
  const algo = a.algo || 'sha256';
  if (algo !== 'sha256') throw badArg(`Unsupported hash algorithm "${algo}" (use sha256).`);
  let offset;
  let length;
  try {
    offset = intArg(a.offset, 'offset', { def: 0 });
    length = intArg(a.length, 'length', { def: undefined });
  } catch (err) {
    throw badArg(err.message);
  }
  const fd = fs.openSync(abs, 'r');
  let st;
  try {
    st = fs.fstatSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
  if (st.isDirectory()) {
    fs.closeSync(fd);
    return { ok: false, error: `${a.path} is a directory.` };
  }
  if (offset > st.size) {
    fs.closeSync(fd);
    return { ok: false, error: `offset ${offset} is beyond the end of ${a.path} (${st.size} bytes).` };
  }
  // Like get: the bytes from `offset` up to the size seen now, at most `length`.
  const want = span(st.size, offset, length);
  const hash = crypto.createHash('sha256');
  let size = 0;
  session.started();
  if (want > 0) {
    const rs = fs.createReadStream(null, { fd, start: offset, end: offset + want - 1, highWaterMark: 1024 * 1024 });
    session.abort = () => rs.destroy(new Error('access withdrawn'));
    for await (const chunk of rs) {
      hash.update(chunk);
      size += chunk.length;
    }
  } else {
    fs.closeSync(fd);
  }
  return { ok: true, sha256: hash.digest('hex'), size };
}
