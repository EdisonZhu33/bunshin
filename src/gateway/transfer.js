// Transfers between machines (DESIGN §8.5): files and directories between `<machine>:<path>`
// and `local:<path>` endpoints over the gate's raw `get` / `put` streams, with resume of
// interrupted copies, sync (skip unchanged files) and sha256 verification. The `local:` side
// uses the filesystem directly, without bunshin's protected-path rules (it is the gateway
// user's own machine). What a listing says is never trusted to stay inside the directory that
// was asked for: every entry is checked before a path is built from it (safeRel, joinInside).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { readFirstLine } from '../core/jsonl.js';
import { timeMs } from '../core/policy.js';
import { getMachine as storeGetMachine } from '../core/clientstore.js';
import { ID_RE } from '../core/gatestore.js';
import {
  spawnGate, oneShotGate, collectStderr, exitReason, gwError, cannotReachText, noteConnectFailure, noteConnectSuccess,
  isDenied, newOp, replyTimeout, lastHello, helloMachine,
} from './conn.js';

/** Suffix of partially transferred files. */
export const PART_SUFFIX = '.bunshin-part';
/** Suffix of the gate's one-writer lock next to a part file (never content to copy). */
const LOCK_SUFFIX = PART_SUFFIX + '.lock';
/**
 * Suffix of the note next to a part file on this machine that says which version of the source
 * the part holds (`{"size":..,"mtime":..}`). The part's own mtime cannot say it reliably: every
 * write moves it, and a process killed between a write and the re-stamp leaves "now" behind.
 */
const META_SUFFIX = PART_SUFFIX + '.meta';
const VERIFY_MAX = 2 * 1024 ** 3;
const MTIME_SLACK_MS = 2000;
const CONCURRENCY = 4;
const MAX_REPORTED_FAILURES = 20;

/** Byte count as text (binary units). */
export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${Math.round(v)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v;
  let i = -1;
  do {
    x /= 1024;
    i++;
  } while (x >= 1024 && i < units.length - 1);
  return `${x.toFixed(x >= 100 ? 0 : 1)} ${units[i]}`;
}

function msOf(v) {
  const t = timeMs(v);
  return Number.isNaN(t) ? null : t;
}

function flavorFor(osn, p) {
  if (osn === 'windows') return path.win32;
  if (osn === 'linux' || osn === 'macos') return path.posix;
  return /^[A-Za-z]:[\\/]|\\/.test(p) ? path.win32 : path.posix;
}

const knownOs = (o) => (o === 'windows' || o === 'linux' || o === 'macos' ? o : null);

/**
 * The OS of an endpoint's machine, never guessed from a path: this machine's own; for a remote
 * one the gate's own hello (the last one of this process, else with `ask` a hello now), else
 * machines.json. The hello wins because machines.json `os` can be typed by hand
 * (`bunshin machine set --os`) and may be wrong; the gate knows what it runs on.
 * `windowsRules`: the Windows naming rules must be applied to names written there, which is
 * the case when no hello of the gate is known (none remembered, none asked for, or the one
 * asked for failed or timed out: machines.json alone never relaxes the rules), when the hello
 * or machines.json says windows, or when the two disagree. A wrong hand-typed field can only
 * make the check stricter, never relax it.
 * `confirmed`: the OS comes from the gate itself (or this machine), not from machines.json.
 * @returns {Promise<{os:'windows'|'linux'|'macos'|null, windowsRules:boolean, confirmed:boolean}>}
 *   os null: not known at all
 */
async function endOs(end, { ask = false } = {}) {
  if (end.kind === 'local') {
    const o = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
    return { os: o, windowsRules: o === 'windows', confirmed: true };
  }
  const cfg = knownOs(end.machine.os);
  let said = knownOs(lastHello(end.machine)?.os);
  // A configured windows already means the strictest rules; any other value is checked
  // against the gate itself.
  if (!said && ask && cfg !== 'windows') {
    const r = await helloMachine(end.machine);
    if (r.ok) said = knownOs(r.hello?.os);
  }
  const o = said || cfg;
  if (o) end.P = flavorFor(o);
  // Without the gate's word only a configured windows is taken as is (it is the strictest).
  const windowsRules = !said || said === 'windows' || cfg === 'windows' || Boolean(cfg && said !== cfg);
  return { os: o, windowsRules, confirmed: Boolean(said) };
}

function endsWithSep(p) {
  return /[\\/]$/.test(p);
}

function unsafeEntry(rel, why) {
  const e = new Error(`unsafe entry ${JSON.stringify(String(rel)).slice(0, 200)} in a directory listing (${why}); nothing was copied`);
  e.code = 'EUNSAFE';
  return e;
}

/**
 * Check the relative path of one listing entry and return its segments. A listing comes from
 * the other machine (or from a directory someone else fills), so it may name anything: the
 * entry must be a plain chain of names. Splits on '/' only: a backslash is an ordinary
 * character in a POSIX file name and stays part of its segment.
 * Refused: a non-string or empty value, an empty segment (also a leading or trailing '/'),
 * '.' and '..', a NUL; for a Windows destination also '\\' and ':' (separator, drive prefix,
 * alternate stream) and a segment ending in a dot or a space (Windows drops those, so the
 * name written would not be the name checked).
 * @param {any} rel
 * @param {{windowsDest?:boolean, osUnknown?:boolean}} [opts] osUnknown: the Windows rules are
 *   applied because the destination's OS is not known (only the wording changes)
 * @returns {string[]} segments
 */
export function safeRel(rel, { windowsDest = false, osUnknown = false } = {}) {
  if (typeof rel !== 'string' || !rel) throw unsafeEntry(rel, 'empty name');
  if (rel.includes('\0')) throw unsafeEntry(rel, 'NUL character');
  if (rel.startsWith('/')) throw unsafeEntry(rel, 'absolute path');
  const segs = rel.split('/');
  for (const g of segs) {
    if (g === '') throw unsafeEntry(rel, 'empty path segment');
    if (g === '.' || g === '..') throw unsafeEntry(rel, `"${g}" segment`);
    if (windowsDest) {
      const where = osUnknown ? 'is refused for a destination whose OS is not known (it may be Windows)' : 'cannot be created on a Windows destination';
      if (/[\\:]/.test(g)) throw unsafeEntry(rel, `a name with "\\" or ":" ${where}`);
      if (/[. ]$/.test(g)) throw unsafeEntry(rel, `a name ending in a dot or a space ${where}`);
    }
  }
  return segs;
}

/**
 * Join checked segments onto `root` with the endpoint's path flavor and make sure the result
 * is still inside `root`.
 * @param {typeof path.posix} P
 * @param {string} root
 * @param {string[]} segs from safeRel
 */
function joinInside(P, root, segs) {
  const joined = P.join(root, ...segs);
  const back = P.relative(root, joined);
  if (!back || back === '..' || back.startsWith('..' + P.sep) || back.startsWith('../') || P.isAbsolute(back)) {
    throw unsafeEntry(segs.join('/'), 'it leaves the directory being transferred');
  }
  return joined;
}

function sourceChanged(label) {
  const e = new Error(`${label}: the source changed during the transfer`);
  e.code = 'ECHANGED';
  return e;
}

/**
 * State shared by everything one transfer does: the operation id every gate request carries
 * (one confirmation covers the whole transfer, CONTRACTS §E.2), the signal that stops it
 * (a cancelled call, or the first denial), the gate processes to kill then, and the
 * connection failures already counted for it.
 * @param {AbortSignal} [outer]
 */
function newXfer(outer) {
  const stopper = new AbortController();
  const procs = new Set();
  const x = {
    op: newOp(),
    signal: stopper.signal,
    /** machine id -> attempt number already reported in this transfer */
    failAttempt: new Map(),
    denied: null,
    cancelled: false,
    track(proc) {
      if (stopper.signal.aborted) {
        try {
          proc.kill();
        } catch { /* ignore */ }
        return proc;
      }
      procs.add(proc);
      proc.once('exit', () => procs.delete(proc));
      return proc;
    },
    stop() {
      if (stopper.signal.aborted) return;
      stopper.abort();
      for (const p of procs) {
        try {
          p.kill();
        } catch { /* ignore */ }
      }
    },
    /** Remember the first denial and stop: the remaining requests would be refused the same way. */
    deny(err) {
      if (!x.denied) x.denied = err;
      x.stop();
    },
    dispose() {
      outer?.removeEventListener('abort', onOuter);
    },
  };
  const onOuter = () => {
    x.cancelled = true;
    x.stop();
  };
  if (outer?.aborted) onOuter();
  else outer?.addEventListener('abort', onOuter, { once: true });
  return x;
}

function cancelledError() {
  return gwError('EABORT', 'the transfer was cancelled');
}

/** Local destinations being written by this process: one writer per part file. */
const localWriters = new Set();

async function writeAll(fh, buf, pos) {
  let done = 0;
  while (done < buf.length) {
    const { bytesWritten } = await fh.write(buf, done, buf.length - done, pos + done);
    done += bytesWritten;
  }
}

// ---- local endpoint ----

/** Path of the note of a part file (`<dest>.bunshin-part.meta`). */
const partMetaPath = (part) => part + META_SUFFIX.slice(PART_SUFFIX.length);

/**
 * Read the note of a part file (`<part>.meta`, see META_SUFFIX).
 * @param {string} part path of the part file
 * @returns {{size:number|null, mtime:number}|null} null: no note, or not a valid one
 */
function readPartMeta(part) {
  try {
    const m = JSON.parse(fs.readFileSync(partMetaPath(part), 'utf8'));
    if (!m || typeof m !== 'object' || !Number.isFinite(m.mtime)) return null;
    return { size: Number.isFinite(m.size) && m.size >= 0 ? m.size : null, mtime: m.mtime };
  } catch {
    return null;
  }
}

/**
 * Write the note of a part file. When it cannot be written an older note is removed, so it
 * never vouches for bytes of another source version (the part then counts by its mtime).
 */
async function writePartMeta(part, size, mtime) {
  const f = partMetaPath(part);
  try {
    if (mtime === null) throw new Error('no source mtime');
    await fs.promises.writeFile(f, JSON.stringify({ size: Number.isFinite(size) ? size : null, mtime }));
  } catch {
    await fs.promises.unlink(f).catch(() => {});
  }
}

class LocalEnd {
  constructor(p) {
    this.kind = 'local';
    this.id = 'local';
    let x = String(p);
    if (x === '~' || x.startsWith('~/') || x.startsWith('~\\')) x = path.join(os.homedir(), x.slice(1));
    this.path = path.resolve(x);
    this.P = path;
    this.label = `local:${p}`;
  }

  /** Part of the endpoint interface; the local side needs nothing from the transfer state. */
  attach() {}

  async stat(p) {
    let st = null;
    try {
      st = await fs.promises.stat(p);
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
    }
    let part = null;
    try {
      part = await fs.promises.stat(p + PART_SUFFIX);
    } catch { /* none */ }
    if (!part?.isFile()) part = null;
    // Which source version the part holds: from its note when there is a readable one, else
    // from the part's mtime (a part written before notes existed, or whose note was lost).
    const meta = part ? readPartMeta(p + PART_SUFFIX) : null;
    return {
      exists: Boolean(st),
      isDir: Boolean(st?.isDirectory()),
      size: st ? st.size : 0,
      mtime: st ? st.mtimeMs : null,
      partSize: part ? part.size : 0,
      partMtime: part ? (meta ? meta.mtime : part.mtimeMs) : null,
      ...(meta ? { partSrcSize: meta.size } : {}),
    };
  }

  async list(root, { max = 100000 } = {}) {
    const entries = [];
    let skipped = 0;
    const walk = async (dir, rel) => {
      let names;
      try {
        names = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        skipped++;
        return;
      }
      for (const d of names) {
        if (entries.length >= max) throw new Error(`local:${root} has more than ${max} entries; transfer it in parts (sub-directories).`);
        const full = path.join(dir, d.name);
        const r = rel ? `${rel}/${d.name}` : d.name;
        let st;
        try {
          st = d.isSymbolicLink() ? await fs.promises.stat(full) : await fs.promises.lstat(full);
        } catch {
          skipped++;
          continue;
        }
        if (st.isDirectory()) {
          if (d.isSymbolicLink()) {
            skipped++;
            continue;
          }
          entries.push({ rel: r, isDir: true, size: 0, mtime: st.mtimeMs });
          await walk(full, r);
        } else if (st.isFile()) {
          entries.push({ rel: r, isDir: false, size: st.size, mtime: st.mtimeMs });
        } else {
          skipped++;
        }
      }
    };
    await walk(root, '');
    return { root, entries, skipped };
  }

  /**
   * sha256 of a file, or of its first `length` bytes.
   * @returns {Promise<{sha256:string, size:number}>} size: bytes hashed
   */
  async hash(p, { length } = {}) {
    const h = crypto.createHash('sha256');
    let size = 0;
    if (length === 0) return { sha256: h.digest('hex'), size };
    await pipeline(fs.createReadStream(p, length !== undefined ? { start: 0, end: length - 1 } : {}), new Transform({
      transform(c, _e, cb) {
        h.update(c);
        size += c.length;
        cb();
      },
    }));
    return { sha256: h.digest('hex'), size };
  }

  async mkdir(p) {
    await fs.promises.mkdir(p, { recursive: true });
  }

  /**
   * Open a file for reading from `offset`. With `size` (what stat or the listing said) exactly
   * the bytes up to it are read, through one descriptor: a file that grows meanwhile (a log, a
   * checkpoint being written) is copied as it was, and one that became shorter is an error.
   */
  async openRead(p, offset = 0, { size } = {}) {
    const fh = await fs.promises.open(p, 'r');
    let st;
    try {
      st = await fh.stat();
      if (!st.isFile()) throw new Error(`${p} is not a file`);
      if (size !== undefined && st.size < size) throw sourceChanged(`local:${p}`);
    } catch (err) {
      await fh.close().catch(() => {});
      throw err;
    }
    const total = size ?? st.size;
    let stream;
    if (total > offset) {
      stream = fh.createReadStream({ start: offset, end: total - 1, highWaterMark: 256 * 1024 });
    } else {
      await fh.close().catch(() => {});
      stream = Readable.from([]);
    }
    let ended = false;
    const done = new Promise((resolve) => {
      stream.once('error', (err) => resolve({ ok: false, error: err.message }));
      stream.once('end', () => {
        ended = true;
        resolve({ ok: true });
      });
      stream.once('close', () => resolve({ ok: stream.readableEnded, error: 'read aborted' }));
    });
    // The file ended (by itself, not stopped by the other side) before the bytes it had when
    // the copy started: it became shorter meanwhile.
    const short = () => ended && total > offset && (stream.bytesRead ?? 0) < total - offset;
    return { header: { size: total, mtime: st.mtimeMs }, stream, done, short, abort: () => stream.destroy() };
  }

  async openWrite(p, { offset = 0, size, mtime, overwrite = false }) {
    const part = p + PART_SUFFIX;
    const exists = (() => {
      try {
        return fs.statSync(p);
      } catch {
        return null;
      }
    })();
    if (exists && exists.isDirectory()) throw new Error(`${p} is a directory`);
    if (exists && !overwrite) throw new Error(`${p} exists; pass overwrite:true to replace it`);
    // Two writers on one part file would each truncate and overwrite what the other wrote, and
    // the first to finish would rename a file with holes in it.
    if (localWriters.has(part)) throw gwError('E_BUSY', `${p} is being written by another transfer`);
    localWriters.add(part);
    let fh;
    try {
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      if (offset > 0) {
        let ps = -1;
        try {
          ps = fs.statSync(part).size;
        } catch { /* none */ }
        if (ps !== offset) throw new Error(`Cannot resume ${p}: partial file has ${ps < 0 ? 0 : ps} bytes, expected ${offset}`);
      }
      fh = await fs.promises.open(part, offset > 0 ? 'r+' : 'w');
    } catch (err) {
      localWriters.delete(part);
      throw err;
    }
    const mt = msOf(mtime);
    // The note is written after the part was opened (a fresh part is empty by then, and an
    // empty part is never resumed) and before the first byte, so a part with bytes in it has
    // the note of the source those bytes came from, however the process ends.
    await writePartMeta(part, size, mt);
    const stamp = () => {
      if (mt === null) return;
      try {
        fs.utimesSync(part, new Date(), new Date(mt));
      } catch { /* best effort */ }
    };
    // The part also carries the source mtime when it is opened and when it is closed (for a
    // reader that does not know the note); the note decides a resume, also when this process
    // is killed in the middle of a write and never reaches 'close'.
    const stampOpen = async () => {
      if (mt === null) return;
      try {
        await fh.utimes(new Date(), new Date(mt));
      } catch { /* best effort */ }
    };
    await stampOpen();
    let pos = offset;
    let failed = null;
    const ws = new Writable({
      highWaterMark: 256 * 1024,
      write(chunk, _enc, cb) {
        writeAll(fh, chunk, pos).then(() => {
          pos += chunk.length;
          cb();
        }, cb);
      },
      destroy(err, cb) {
        fh.close().then(() => cb(err), () => cb(err));
      },
    });
    ws.on('error', (err) => {
      failed = err;
    });
    const done = new Promise((resolve) => {
      ws.once('close', () => {
        localWriters.delete(part);
        if (failed) {
          stamp();
          resolve({ ok: false, error: failed.message, partial: true });
          return;
        }
        let st;
        try {
          st = fs.statSync(part);
        } catch (err) {
          resolve({ ok: false, error: err.message });
          return;
        }
        if (size !== undefined && size !== null && st.size !== size) {
          // Keep the part (stamped with the source mtime) so the next transfer resumes.
          stamp();
          resolve({ ok: false, error: `incomplete: received ${st.size} of ${size} bytes (the next transfer resumes)`, partial: true, size: st.size });
          return;
        }
        try {
          if (!overwrite && fs.existsSync(p)) throw new Error(`${p} exists; pass overwrite:true to replace it`);
          stamp();
          fs.renameSync(part, p);
          try {
            fs.unlinkSync(partMetaPath(part));
          } catch { /* none */ }
          resolve({ ok: true, size: st.size });
        } catch (err) {
          resolve({ ok: false, error: err.message });
        }
      });
    });
    return { stream: ws, done, abort: () => ws.destroy(new Error('aborted')) };
  }
}

// ---- remote endpoint (gate modes) ----

/**
 * A readable that passes on at most `n` bytes of `source` and then ends. A gate that knows
 * `length` sends exactly that; an older one sends to the end of a file that may have grown,
 * and `onOver` is called so the rest need not be received.
 */
function limitBytes(source, n, onOver) {
  let left = n;
  let over = false;
  let sourceEnded = false;
  source.once('end', () => {
    sourceEnded = true;
  });
  const out = new Transform({
    transform(c, _e, cb) {
      if (c.length > left && !over) {
        over = true;
        queueMicrotask(onOver);
      }
      if (left <= 0) return cb();
      const piece = c.length > left ? c.subarray(0, left) : c;
      left -= piece.length;
      this.push(piece);
      if (left === 0) this.push(null);
      cb();
    },
  });
  source.once('error', (err) => out.destroy(err));
  source.pipe(out);
  /** True when the source ended by itself before `n` bytes (its file became shorter). */
  out.short = () => sourceEnded && left > 0;
  return out;
}

class RemoteEnd {
  constructor(machine, p) {
    this.kind = 'remote';
    this.machine = machine;
    this.id = machine.id;
    this.path = String(p);
    this.P = flavorFor(machine.os, this.path);
    this.label = `${machine.id}:${p}`;
    this.x = null;
    this.opCaps = null;
  }

  /**
   * Make this end part of a transfer: its requests then carry the operation id, the path the
   * operation is rooted at here and the capabilities the whole operation needs here, so the
   * machine's owner is asked once (CONTRACTS §E.2). The destination names `write` up front
   * because it is asked `stat` (read) before the first `put` (write).
   * @param {object} x transfer state (newXfer)
   * @param {'src'|'dst'} role
   */
  attach(x, role) {
    this.x = x;
    this.opCaps = role === 'dst' ? ['transfer', 'read', 'write'] : ['transfer', 'read'];
  }

  _arg(arg) {
    if (!this.x) return arg;
    return { ...arg, op: this.x.op, opRoot: this.path, opCaps: this.opCaps };
  }

  /** Connection failure text; one transfer counts one failure per machine, not one per step. */
  _cannotReach(reason) {
    const seen = this.x?.failAttempt;
    let n = seen?.get(this.id);
    if (n === undefined) {
      n = noteConnectFailure(this.id);
      seen?.set(this.id, n);
    }
    return gwError('ECONNECT', cannotReachText(this.id, reason, n));
  }

  _reached() {
    noteConnectSuccess(this.id);
    this.x?.failAttempt.delete(this.id);
  }

  async _refused(reply, status, what) {
    const e = gwError('EGATE', `${this.id}: ${reply?.error || `${what} failed`}`);
    if (typeof reply?.code === 'string') e.gateCode = reply.code;
    if (isDenied(reply, status)) e.denied = true;
    if (await this._refusesOperation(reply, status, what === 'put' ? 'write' : 'read')) e.stopsAll = true;
    return e;
  }

  /**
   * Whether a refusal is about the operation (a capability that is denied, a dialog that was
   * declined or timed out, a peer that lost access) rather than about the one path it named
   * (a protected file, bunshin's own directories). Only the former stops a whole transfer;
   * a path refusal fails that file and the others are still copied.
   * The gate adds `cap` / `confirm` (and `fatal`) to an operation refusal and neither to a path
   * refusal. An older gate tells a denial only by exit 3: then the machine's hello decides
   * (a capability this request needs in deny or confirm mode, or no access at all).
   * @param {any} reply
   * @param {number|null|undefined} status exit code
   * @param {'read'|'write'} kind
   */
  async _refusesOperation(reply, status, kind) {
    if (typeof reply?.code === 'string') {
      if (reply.code !== 'E_DENIED') return false;
      return Boolean(reply.cap || reply.confirm || reply.fatal === true);
    }
    if (status !== 3) return false;
    let h = lastHello(this.machine);
    if (!h) {
      const r = await helloMachine(this.machine);
      // A gate that refuses even `hello` refuses this peer altogether.
      if (!r.ok) return r.code === 'EGATE';
      h = r.hello;
    }
    return ['transfer', kind].some((c) => h?.caps?.[c] === 'deny' || h?.caps?.[c] === 'confirm');
  }

  async _one(mode, arg, baseMs = 30000) {
    let reply;
    let status;
    try {
      ({ reply, status } = await oneShotGate(this.machine, mode, this._arg(arg), {
        timeoutMs: replyTimeout(this.machine, baseMs),
        signal: this.x?.signal,
        confirmCaps: ['transfer', mode === 'put' ? 'write' : 'read'],
      }));
    } catch (err) {
      if (err.code === 'ECONNECT') throw this._cannotReach(err.message);
      throw err;
    }
    this._reached();
    if (!reply || reply.ok === false) throw await this._refused(reply, status, mode);
    return reply;
  }

  async stat(p) {
    const r = await this._one('stat', { path: p });
    return {
      exists: Boolean(r.exists),
      isDir: Boolean(r.isDir),
      size: Number(r.size) || 0,
      mtime: msOf(r.mtime),
      partSize: Number(r.partSize) || 0,
      partMtime: r.partMtime === undefined ? undefined : msOf(r.partMtime),
    };
  }

  async list(p) {
    const r = await this._one('list', { path: p, recursive: true }, 300000);
    const raw = Array.isArray(r.entries) ? r.entries : [];
    // A partial listing must never pass for the whole tree: files past the limit would be
    // left out without a word, and a sync would take existing files for missing ones.
    if (r.truncated === true) throw new Error(`${this.id}:${p} has more than ${raw.length} entries; transfer it in parts (sub-directories).`);
    const entries = raw.map((e) => {
      try {
        safeRel(e?.rel);
      } catch (err) {
        throw gwError('EUNSAFE', `${this.id}: ${err.message}`);
      }
      return { rel: e.rel, isDir: Boolean(e.isDir), size: Number(e.size) || 0, mtime: msOf(e.mtime) };
    });
    return { root: r.root || p, entries, skipped: Number(r.skipped) || 0 };
  }

  /**
   * sha256 of a file, or of its first `length` bytes (a gate that does not know `length`
   * hashes the whole file; `size` then tells that it was not the prefix).
   */
  async hash(p, { length } = {}) {
    const arg = { path: p, algo: 'sha256' };
    if (length !== undefined) arg.length = length;
    const r = await this._one('hash', arg, 30 * 60 * 1000);
    return { sha256: String(r.sha256 || ''), size: Number(r.size) };
  }

  /** Create a directory (and parents) with the gate's `put {path, dir:true}` (transfer + write). */
  async mkdir(p) {
    await this._one('put', { path: p, dir: true });
  }

  async _spawn(mode, arg, extra = {}) {
    if (this.x?.signal.aborted) throw cancelledError();
    try {
      const { proc } = await spawnGate(this.machine, mode, this._arg(arg), { key: 'ai', ...extra });
      return this.x ? this.x.track(proc) : proc;
    } catch (err) {
      throw this._cannotReach(err.message);
    }
  }

  /**
   * Open a file for reading from `offset`. With `size` (what stat or the listing said) the gate
   * is asked for exactly the bytes up to it and nothing past them is accepted.
   */
  async openRead(p, offset = 0, { size } = {}) {
    const arg = { path: p, offset };
    if (size !== undefined) arg.length = Math.max(0, size - offset);
    const proc = await this._spawn('get', arg);
    const stderr = collectStderr(proc);
    const closed = new Promise((resolve) => proc.once('close', (code, signal) => resolve({ code, signal })));
    proc.stdin.end();
    let line;
    try {
      line = await readFirstLine(proc.stdout);
    } catch (err) {
      proc.kill();
      throw err;
    }
    let header = null;
    try {
      header = line ? JSON.parse(line) : null;
    } catch { /* below */ }
    if (!header) {
      const { code, signal } = await closed;
      const reason = exitReason(code, signal, stderr());
      if (line) throw gwError('EPROTO', `${this.id}: unexpected get reply: ${line.slice(0, 200)}`);
      if (this.x?.signal.aborted) throw cancelledError();
      throw this._cannotReach(reason);
    }
    this._reached();
    if (header.ok === false) {
      let status;
      if (typeof header.code !== 'string') ({ code: status } = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve({ code: null }), 2000))]));
      proc.kill();
      throw await this._refused(header, status, 'get');
    }
    const have = Number(header.size) || 0;
    // The header's size is the file's size on the other side. Less than what is still needed
    // means the file became shorter; a smaller loss shows as a short stream after the copy.
    if (size !== undefined && have < size - offset) {
      proc.kill();
      throw sourceChanged(`${this.id}:${p}`);
    }
    const total = size ?? have;
    const done = closed.then(({ code, signal }) => (code === 0 ? { ok: true } : { ok: false, error: `${this.id}: ${exitReason(code, signal, stderr())}` }));
    const kill = () => {
      try {
        proc.kill();
      } catch { /* ignore */ }
    };
    // The body is taken over here, before anything is awaited: Node empties the output of a
    // child that exits while nobody reads it, so handing out proc.stdout itself would lose a
    // file whose gate process ends before the destination is open.
    const body = limitBytes(proc.stdout, Math.max(0, total - offset), kill);
    return {
      header: { size: total, mtime: msOf(header.mtime) },
      stream: body,
      done,
      short: body.short,
      abort: kill,
    };
  }

  async openWrite(p, { offset = 0, size, mtime, overwrite = false }) {
    const arg = { path: p, offset, mkdirs: true, overwrite: Boolean(overwrite) };
    if (size !== undefined && size !== null) arg.size = size;
    if (mtime !== undefined && mtime !== null) arg.mtime = mtime;
    // `put` writes nothing to stdout until the end, so the ssh transport would hold stdin at
    // 1 MB until its connect window passes (it keeps input to replay on another route). A put
    // always follows a successful stat of the same machine: confirm the route after 3 s.
    const proc = await this._spawn('put', arg, { connectWindowMs: 3000 });
    const stderr = collectStderr(proc);
    const closed = new Promise((resolve) => proc.once('close', (code, signal) => resolve({ code, signal })));
    proc.stdin.on?.('error', () => {});
    const done = (async () => {
      let line = null;
      try {
        line = await readFirstLine(proc.stdout);
      } catch { /* treated as no reply */ }
      proc.stdout.resume();
      const { code, signal } = await closed;
      if (!line) return { ok: false, error: `${this.id}: put ended without a reply (${exitReason(code, signal, stderr())})` };
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        return { ok: false, error: `${this.id}: unexpected put reply: ${line.slice(0, 200)}` };
      }
      if (!r || r.ok === false) {
        const out = { ok: false, error: `${this.id}: ${r?.error || 'put failed'}` };
        if (typeof r?.code === 'string') out.code = r.code;
        if (isDenied(r, code)) out.denied = true;
        if (await this._refusesOperation(r, code, 'write')) out.stopsAll = true;
        return out;
      }
      return { ok: true, size: Number(r.size), sha256: r.sha256 ? String(r.sha256) : null };
    })();
    return {
      stream: proc.stdin,
      done,
      abort: () => {
        try {
          proc.kill();
        } catch { /* ignore */ }
      },
    };
  }
}

/**
 * Parse `<machine>:<path>` / `local:<path>` into an endpoint.
 * @param {string} spec
 * @param {{getMachine?:(id:string)=>object|null}} [opts]
 */
export function parseEndpoint(spec, { getMachine = storeGetMachine } = {}) {
  const s = String(spec ?? '');
  const i = s.indexOf(':');
  if (i <= 0) throw new Error(`Invalid endpoint "${s}": use <machine>:<path> or local:<path>`);
  const id = s.slice(0, i);
  const p = s.slice(i + 1);
  if (!p) throw new Error(`Missing path in "${s}"`);
  if (id === 'local') return new LocalEnd(p);
  if (!ID_RE.test(id)) throw new Error(`Invalid machine id "${id}" in "${s}": use <machine>:<path> or local:<path>`);
  const m = getMachine(id);
  if (!m) throw new Error(`Unknown machine "${id}". Call machines to see the configured machines.`);
  return new RemoteEnd(m, p);
}

function resumeOffset(dst, srcSize, srcMtime, resume) {
  if (!resume) return 0;
  const ps = Number(dst?.partSize) || 0;
  if (!(ps > 0 && ps < srcSize)) return 0;
  // The part's note names the source size it was written for: another size, another version.
  if (Number.isFinite(dst.partSrcSize) && dst.partSrcSize !== srcSize) return 0;
  // A part written for another version of the file is not resumed (when its mtime is known).
  if (dst.partMtime !== undefined && dst.partMtime !== null && srcMtime !== null && srcMtime !== undefined) {
    if (Math.abs(dst.partMtime - srcMtime) > MTIME_SLACK_MS) return 0;
  }
  return ps;
}

/**
 * Copy one file. Returns {bytes, size, offset, verified, sha256?, note?}. Throws on failure
 * (`.denied` when the other side refused the request, `.code` 'E_BUSY' when another transfer
 * is writing the destination).
 * @param {object} o `size`: the size stat or the listing gave; exactly that many bytes are
 *   copied whatever happens to the source meanwhile. `x`: transfer state (signal).
 */
async function copyFile(src, sp, dst, dp, { offset = 0, size, overwrite, verify, onBytes, retried = false, x }) {
  if (x?.signal.aborted) throw cancelledError();
  const reader = await src.openRead(sp, offset, { size });
  const total = reader.header.size;
  if (offset > total) {
    reader.abort();
    return copyFile(src, sp, dst, dp, { offset: 0, size, overwrite, verify, onBytes, retried, x });
  }
  let writer;
  try {
    writer = await dst.openWrite(dp, { offset, size: total, mtime: reader.header.mtime, overwrite });
  } catch (err) {
    reader.abort();
    throw err;
  }
  const onStop = () => {
    reader.abort();
    writer.abort();
  };
  x?.signal.addEventListener('abort', onStop, { once: true });
  if (x?.signal.aborted) onStop();
  const h = offset === 0 ? crypto.createHash('sha256') : null;
  let moved = 0;
  const meter = new Transform({
    transform(c, _e, cb) {
      moved += c.length;
      h?.update(c);
      onBytes?.(c.length);
      cb(null, c);
    },
  });
  const wP = writer.done.then((r) => {
    if (!r.ok) reader.abort();
    return r;
  });
  let w;
  let r;
  try {
    // A failing side aborts the other; the outcome is judged from both sides' results below.
    await pipeline(reader.stream, meter, writer.stream).catch(() => {});
    [w, r] = await Promise.all([wP, reader.done]);
  } finally {
    x?.signal.removeEventListener('abort', onStop);
  }
  if (x?.signal.aborted) throw cancelledError();
  const writeFailed = () => {
    const e = new Error(w.error || `writing ${dst.label} failed`);
    if (w.code) e.code = w.code;
    if (w.denied) e.denied = true;
    if (w.stopsAll) e.stopsAll = true;
    return e;
  };
  // A refusal of the operation says more than anything else that went wrong with this file.
  if (!w.ok && w.stopsAll) throw writeFailed();
  // The source ran out before the size it had at the start: the destination then refuses the
  // short stream too ("incomplete"), but the reason is the source (CONTRACTS §M.2).
  if (r.ok && reader.short?.()) throw sourceChanged(`${src.id}:${sp}`);
  if (!w.ok) throw writeFailed();
  if (moved !== total - offset) {
    // The reader ended early although its side reported no error: the file is shorter now.
    if (r.ok) throw sourceChanged(`${src.id}:${sp}`);
    throw new Error(r.error || `reading ${src.label} failed`);
  }
  if (Number.isFinite(w.size) && w.size !== total) throw new Error(`${dst.id}: wrote ${w.size} bytes, expected ${total}`);

  const result = { bytes: moved, size: total, offset, verified: false };
  if (!verify) return result;
  let s1 = h ? h.digest('hex') : null;
  let s2 = offset === 0 && w.sha256 ? w.sha256 : null;
  let changed = false;
  if (!s1 && total <= VERIFY_MAX) {
    // Only the bytes that were copied: the source may have grown since.
    const hs = await src.hash(sp, { length: total });
    if (hs.size === total) s1 = hs.sha256;
    else changed = true;
  }
  if (!changed && !s2 && total <= VERIFY_MAX) s2 = (await dst.hash(dp)).sha256;
  if (!changed && (!s1 || !s2)) {
    result.note = 'not verified (larger than 2 GB)';
    return result;
  }
  if (changed || s1 !== s2) {
    if (offset > 0 && !retried) {
      // The resumed part did not belong to this file (or the resumed copy cannot be checked
      // against a source that changed size): copy it again from the start.
      const again = await copyFile(src, sp, dst, dp, { offset: 0, size, overwrite: true, verify, onBytes, retried: true, x });
      return { ...again, note: 'partial file was stale; copied again from the start' };
    }
    if (changed) throw sourceChanged(`${src.id}:${sp}`);
    throw new Error(`sha256 mismatch after copying ${src.label} to ${dst.label} (${s1.slice(0, 12)} vs ${s2.slice(0, 12)})`);
  }
  result.verified = true;
  result.sha256 = s1;
  return result;
}

async function runPool(items, n, fn, stopped = () => false) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length && !stopped()) {
      const k = i++;
      await fn(items[k], k);
    }
  });
  await Promise.all(workers);
}

function rate(bytes, ms) {
  if (ms < 50) return '';
  return `, ${formatBytes((bytes * 1000) / ms)}/s`;
}

/**
 * Copy a file or a directory (DESIGN §8.5).
 * @param {{from:string, to:string, overwrite?:boolean, resume?:boolean, sync?:boolean, verify?:boolean}} req
 * @param {{getMachine?:Function, signal?:AbortSignal,
 *          onProgress?:(p:{bytes:number, total:number, files:number, fileCount:number, current:string})=>void}} [opts]
 *   signal: stops the transfer (its gate processes are killed, partial files stay for a resume);
 *   the promise then rejects with code 'EABORT'.
 * @returns {Promise<{ok:boolean, text:string, files:number, bytes:number, skipped:number, failed:object[]}>}
 *   Rejects when nothing could be done at all, and with `.denied` when a machine refused the
 *   operation (a capability, a declined dialog): the transfer stops at the first such refusal
 *   instead of asking again for every file. A refused path fails only its file (`failed`).
 */
export async function transfer(req, opts = {}) {
  const x = newXfer(opts.signal);
  try {
    return await runTransfer(req, opts, x);
  } catch (err) {
    x.stop();
    if (x.cancelled) throw cancelledError();
    throw x.denied || err;
  } finally {
    x.dispose();
  }
}

async function runTransfer(req, opts, x) {
  const { overwrite = false, resume = true, sync = false, verify = true } = req || {};
  const src = parseEndpoint(req?.from, opts);
  const dst = parseEndpoint(req?.to, opts);
  src.attach(x, 'src');
  dst.attach(x, 'dst');
  if (x.signal.aborted) throw cancelledError();
  const t0 = Date.now();
  const progress = { bytes: 0, total: 0, files: 0, fileCount: 0, current: '' };
  // onProgress receives the same live object on every chunk and after every file.
  const tick = () => opts.onProgress?.(progress);
  const onBytes = (n) => {
    progress.bytes += n;
    tick();
  };

  const srcPath = src.path;
  const sourceStat = async () => {
    const stat = await src.stat(srcPath);
    if (!stat.exists) throw new Error(`${src.label} does not exist`);
    return stat;
  };
  // On distinct machines neither stat depends on the other. Keep a single machine's
  // checks ordered so they can share the operation's confirmation.
  const [si, di] = src.kind === 'remote' && dst.kind === 'remote' && src.id !== dst.id
    ? await Promise.all([sourceStat(), dst.stat(dst.path)])
    : [await sourceStat(), await dst.stat(dst.path)];

  if (!si.isDir) {
    let dp = dst.path;
    let fileStat = di;
    if (fileStat.isDir || endsWithSep(req.to)) {
      dp = dst.P.join(dp, src.P.basename(srcPath));
      fileStat = await dst.stat(dp);
    }
    if (fileStat.isDir) throw new Error(`${dst.id}:${dp} is a directory`);
    if (fileStat.exists && !overwrite) throw new Error(`${dst.id}:${dp} exists; pass overwrite:true to replace it`);
    const offset = resumeOffset(fileStat, si.size, si.mtime, resume);
    progress.total = si.size - offset;
    progress.fileCount = 1;
    progress.current = srcPath;
    const r = await copyFile(src, srcPath, dst, dp, { offset, size: si.size, overwrite, verify, onBytes, x });
    progress.files = 1;
    tick();
    const ms = Date.now() - t0;
    const parts = [`Copied ${src.label} -> ${dst.id}:${dp}: ${formatBytes(r.size)} in ${(ms / 1000).toFixed(1)} s${rate(r.bytes, ms)}`];
    if (r.offset > 0) parts.push(`resumed at ${formatBytes(r.offset)}`);
    if (r.verified) parts.push('sha256 verified');
    if (r.note) parts.push(r.note);
    return { ok: true, text: parts.join('; ') + '.', files: 1, bytes: r.bytes, skipped: 0, failed: [], ...r };
  }

  // Directory: the contents of src go into dst (created if missing).
  const dstRoot = dst.path;
  if (di.exists && !di.isDir) throw new Error(`${dst.label} is a file; a directory needs a directory destination`);
  const listing = await src.list(srcPath);
  const destMap = new Map();
  if (di.exists) {
    const dl = await dst.list(dstRoot);
    for (const e of dl.entries) {
      safeRel(e.rel);
      destMap.set(e.rel, e);
    }
  }
  // Everything below builds paths from the source listing. Each entry is checked against the
  // destination's naming rules and both of its paths are built (and found to be inside their
  // roots) before anything is created: one bad entry fails the transfer with nothing copied.
  // The rules follow the destination machine's real OS, never the look of the path: a Windows
  // gate reads "\\" as a separator and resolves "..", whatever the path given here looked like.
  // An OS the gate's hello does not confirm (machines.json alone is hand-typed), or that
  // machines.json and the hello disagree on, gets the Windows rules.
  await endOs(src);
  const dstOs = await endOs(dst, { ask: true });
  const ruleOpts = { windowsDest: dstOs.windowsRules, osUnknown: !dstOs.confirmed && dstOs.os !== 'windows' };
  const files = [];
  const dirs = [];
  let skipSame = 0;
  let skipExists = 0;
  for (const e of listing.entries) {
    const rel = e.rel;
    const segs = safeRel(rel, ruleOpts);
    const from = joinInside(src.P, srcPath, segs);
    const to = joinInside(dst.P, dstRoot, segs);
    if (rel.endsWith(PART_SUFFIX) || rel.endsWith(LOCK_SUFFIX) || rel.endsWith(META_SUFFIX)) continue;
    if (e.isDir) {
      dirs.push({ rel, to });
      continue;
    }
    const d = destMap.get(rel);
    if (d && d.isDir) {
      files.push({ rel, e, error: `${dst.id}:${to} is a directory` });
      continue;
    }
    if (d && sync && d.size === e.size && d.mtime !== null && e.mtime !== null && Math.abs(d.mtime - e.mtime) <= MTIME_SLACK_MS) {
      skipSame++;
      continue;
    }
    if (d && !sync && !overwrite) {
      skipExists++;
      continue;
    }
    const part = destMap.get(rel + PART_SUFFIX);
    // On this machine the part's note says which source version it holds (LocalEnd.stat).
    const partInfo = !part ? null : dst.kind === 'local' ? await dst.stat(to) : { partSize: part.size, partMtime: part.mtime };
    const offset = resumeOffset(partInfo, e.size, e.mtime, resume);
    files.push({ rel, e, from, to, offset, replace: Boolean(d) });
  }
  // Directories that receive no file are created explicitly (files create their parents).
  const fileParents = new Set();
  for (const f of files) {
    const segs = f.rel.split('/');
    for (let k = 1; k < segs.length; k++) fileParents.add(segs.slice(0, k).join('/'));
  }
  const emptyDirs = dirs.filter((d) => !fileParents.has(d.rel) && !destMap.has(d.rel));
  const leafDirs = emptyDirs.filter((d) => !emptyDirs.some((o) => o.rel.startsWith(d.rel + '/')));

  const failed = [];
  let copied = 0;
  let resumed = 0;
  let bytes = 0;
  let verified = 0;
  let dirsMade = 0;
  if (!di.exists && !files.length && !leafDirs.length) leafDirs.push({ rel: '', to: dstRoot });
  for (const d of leafDirs) {
    if (x.signal.aborted) break;
    try {
      await dst.mkdir(d.to);
      dirsMade++;
    } catch (err) {
      if (err.stopsAll) x.deny(err);
      else if (!x.signal.aborted) failed.push({ rel: d.rel || '.', error: `mkdir: ${err.message}` });
    }
  }
  const todo = files.filter((f) => !f.error);
  for (const f of files) if (f.error) failed.push({ rel: f.rel, error: f.error });
  progress.fileCount = todo.length;
  progress.total = todo.reduce((t, f) => t + f.e.size - (f.offset || 0), 0);
  await runPool(todo, CONCURRENCY, async (f) => {
    progress.current = f.rel;
    try {
      const r = await copyFile(src, f.from, dst, f.to, {
        offset: f.offset,
        size: f.e.size,
        overwrite: overwrite || sync || f.replace,
        verify,
        onBytes,
        x,
      });
      copied++;
      bytes += r.bytes;
      if (r.offset > 0) resumed++;
      if (r.verified) verified++;
    } catch (err) {
      // A refusal of the operation ends the transfer: every other file would be refused, or
      // asked about, again. A refused path (a protected file) fails only this file.
      if (err.stopsAll) x.deny(err);
      // What stopped with the transfer did not fail by itself.
      if (x.signal.aborted) return;
      failed.push({ rel: f.rel, error: err.message });
    }
    progress.files++;
    tick();
  }, () => x.signal.aborted);
  if (x.cancelled) throw cancelledError();
  if (x.denied) {
    const e = new Error(`${x.denied.message} The transfer was stopped at this refusal${copied ? ` after ${copied} file(s)` : ''}.`);
    e.denied = true;
    x.denied = e;
    throw e;
  }

  const ms = Date.now() - t0;
  const lines = [`Copied directory ${src.label} -> ${dst.label}: ${copied} file(s), ${formatBytes(bytes)} in ${(ms / 1000).toFixed(1)} s${rate(bytes, ms)}.`];
  const extra = [];
  if (resumed) extra.push(`${resumed} resumed`);
  if (verify) extra.push(`${verified} sha256 verified`);
  if (skipSame) extra.push(`${skipSame} unchanged skipped`);
  if (skipExists) extra.push(`${skipExists} existing skipped (pass overwrite:true or sync:true to replace)`);
  if (dirsMade) extra.push(`${dirsMade} empty dir(s) created`);
  if (listing.skipped) extra.push(`${listing.skipped} source entr${listing.skipped === 1 ? 'y' : 'ies'} skipped (protected or unreadable)`);
  if (extra.length) lines.push(extra.join(', ') + '.');
  if (failed.length) {
    lines.push(`${failed.length} failed:`);
    for (const f of failed.slice(0, MAX_REPORTED_FAILURES)) lines.push(`  ${f.rel}: ${f.error}`);
    if (failed.length > MAX_REPORTED_FAILURES) lines.push(`  ... ${failed.length - MAX_REPORTED_FAILURES} more`);
  }
  return { ok: failed.length === 0, text: lines.join('\n'), files: copied, bytes, skipped: skipSame + skipExists, failed };
}
