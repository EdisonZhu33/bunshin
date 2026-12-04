// Small file helpers: JSON read with fallback, atomic writes (tmp + fsync + rename), dirs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const isWindows = process.platform === 'win32';

function clone(v) {
  return v === undefined || v === null || typeof v !== 'object' ? v : structuredClone(v);
}

/** Block the thread for `ms` milliseconds (used only for short retry loops). */
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Read and parse a JSON file. Missing or empty file -> a copy of `fallback`.
 * Invalid JSON throws (code 'EBADJSON') so corrupt state is never silently replaced.
 * @param {string} file
 * @param {any} [fallback]
 */
export function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return clone(fallback);
    throw err;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) return clone(fallback);
  try {
    return JSON.parse(text);
  } catch (err) {
    const e = new Error(`Invalid JSON in ${file}: ${err.message}`);
    e.code = 'EBADJSON';
    throw e;
  }
}

/** Read a text file; missing -> fallback. */
export function readText(file, fallback = '') {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return fallback;
    throw err;
  }
}

/**
 * Create a directory (recursive). With `mode` on POSIX the leaf directory is chmod-ed to it.
 * @param {string} dir
 * @param {{mode?:number}} [opts]
 */
export function ensureDir(dir, { mode } = {}) {
  fs.mkdirSync(dir, { recursive: true, ...(mode !== undefined ? { mode } : {}) });
  if (mode !== undefined && !isWindows) {
    try {
      const st = fs.statSync(dir);
      if ((st.mode & 0o777) !== mode) fs.chmodSync(dir, mode);
    } catch { /* best effort */ }
  }
  return dir;
}

/**
 * Atomically replace `file` with `text`: write `<file>.<rand>.tmp` in the same dir, fsync, rename.
 * @param {string} file
 * @param {string|Buffer} text
 * @param {{mode?:number}} [opts] file mode (POSIX), default 0o600
 */
export function writeTextAtomic(file, text, { mode = 0o600 } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    if (!isWindows) fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  fs.closeSync(fd);
  renameWithRetry(tmp, file);
  if (!isWindows) {
    try {
      const dfd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch { /* directory fsync is best effort */ }
  }
}

function renameWithRetry(from, to) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      // Windows: antivirus / indexer may hold the target briefly.
      if (!isWindows || i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        try { fs.unlinkSync(from); } catch { /* ignore */ }
        throw err;
      }
      sleepSync(25 * (i + 1));
    }
  }
}

/**
 * Atomically write `obj` as pretty JSON (2-space indent, trailing newline).
 * @param {string} file
 * @param {any} obj
 * @param {{mode?:number}} [opts]
 */
export function writeJsonAtomic(file, obj, opts = {}) {
  writeTextAtomic(file, JSON.stringify(obj, null, 2) + '\n', opts);
}

/** Modification time in ms, or 0 when the file does not exist. */
export function mtimeMs(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Delete a file, ignoring "not found". Returns true when something was removed. */
export function removeFile(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}
