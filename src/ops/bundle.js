// App bundles (DESIGN §9.1, §14): a .tgz of the app files made with the system `tar`, plus
// extraction and the atomic ROOT/app swap used by `update` (install.sh does the same in sh).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appDir, isWindows, rootDir, windowsPathLookup, windowsSystemExe } from '../core/platform.js';
import { VERSION } from '../core/version.js';
import { sleepSync } from '../core/store.js';

/** Top-level entries of a checkout that never go into a bundle. */
export const BUNDLE_EXCLUDES = Object.freeze(['.git', '.dev', 'test', 'node_modules', 'dist', 'scripts']);
/** Directory names skipped at any depth. */
const NESTED_EXCLUDES = new Set(['.git', 'node_modules']);

/** The `tar` to use (BUNSHIN_TAR overrides; Windows prefers System32\tar.exe, which is bsdtar). */
export function tarBinary() {
  if (process.env.BUNSHIN_TAR) return process.env.BUNSHIN_TAR;
  if (isWindows) {
    // Never the bare name on Windows: it is looked up in the current directory first.
    const p = windowsSystemExe(['System32', 'tar.exe']);
    return fs.existsSync(p) ? p : (windowsPathLookup('tar.exe') || p);
  }
  return 'tar';
}

/**
 * Run tar with stdin/stdout bound to file descriptors (so file names never reach tar's
 * `host:path` parsing). Throws with tar's last stderr line on failure.
 */
export function runTar(args, { stdin = 'ignore', stdout = 'ignore', cwd } = {}) {
  const r = spawnSync(tarBinary(), args, { stdio: [stdin, stdout, 'pipe'], cwd, windowsHide: true, timeout: 30 * 60000 });
  if (r.error) throw new Error(`tar failed: ${r.error.code === 'ENOENT' ? `${tarBinary()} not found` : r.error.message}`);
  if (r.status !== 0) {
    const last = String(r.stderr || '').trim().split(/\r?\n/).pop();
    throw new Error(`tar failed: ${last || 'exit ' + r.status}`);
  }
}

/** sha256 hex of a file. */
export function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/**
 * Copy an app tree, leaving out BUNDLE_EXCLUDES at the top level and `.git` / `node_modules`
 * anywhere; sockets and other special files are skipped.
 * @param {string} src
 * @param {string} dest must not exist yet
 */
export function copyAppTree(src, dest) {
  const top = path.resolve(src);
  fs.cpSync(top, dest, {
    recursive: true,
    dereference: false,
    errorOnExist: true,
    filter: (p) => {
      const rel = path.relative(top, path.resolve(p));
      if (!rel) return true;
      const parts = rel.split(path.sep);
      if (parts.length === 1 && BUNDLE_EXCLUDES.includes(parts[0])) return false;
      if (NESTED_EXCLUDES.has(parts[parts.length - 1])) return false;
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        return false;
      }
      return st.isFile() || st.isDirectory() || st.isSymbolicLink();
    },
  });
}

/**
 * Build a bundle of the app (default: the code that is running) as `outFile` (.tgz).
 * Entries sit under a top directory `bunshin-<version>/`, like a GitHub archive.
 * @param {string} outFile
 * @param {{srcDir?:string, prefix?:string}} [opts]
 * @returns {{file:string, size:number, sha256:string, version:string}}
 */
export function makeBundle(outFile, { srcDir = appDir(), prefix = `bunshin-${VERSION}` } = {}) {
  if (!fs.existsSync(path.join(srcDir, 'bin', 'bunshin.mjs'))) throw new Error(`Not a bunshin app directory: ${srcDir}`);
  const out = path.resolve(outFile);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-bundle-'));
  const tmpOut = `${out}.${process.pid}.tmp`;
  try {
    copyAppTree(srcDir, path.join(stage, prefix));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const fd = fs.openSync(tmpOut, 'w', 0o644);
    try {
      runTar(['-czf', '-', prefix], { stdout: fd, cwd: stage });
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpOut, out);
  } catch (err) {
    fs.rmSync(tmpOut, { force: true });
    throw err;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return { file: out, size: fs.statSync(out).size, sha256: sha256File(out), version: VERSION };
}

/**
 * Extract a .tgz into `destDir` (created) with the system tar.
 * @param {string} tgz
 * @param {string} destDir
 */
export function extractTgz(tgz, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const fd = fs.openSync(path.resolve(tgz), 'r');
  try {
    runTar(['-xzf', '-'], { stdin: fd, cwd: destDir });
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Find the directory holding `marker` (a relative path) in `dir` itself or one or two levels
 * below (tarballs usually have a single top directory). Returns null when not found.
 * @param {string} dir
 * @param {string} marker
 */
export function findRootWith(dir, marker) {
  let level = [dir];
  for (let depth = 0; depth < 3; depth++) {
    for (const d of level) if (fs.existsSync(path.join(d, marker))) return d;
    const next = [];
    for (const d of level) {
      let names = [];
      try {
        names = fs.readdirSync(d, { withFileTypes: true });
      } catch { /* unreadable */ }
      for (const n of names) if (n.isDirectory() && !n.name.startsWith('.')) next.push(path.join(d, n.name));
    }
    level = next;
  }
  return null;
}

/**
 * Extract an app bundle into `destDir` and return the app root inside it (the directory with
 * bin/bunshin.mjs and a package.json named "bunshin").
 * @param {string} tgz
 * @param {string} destDir
 * @returns {{appRoot:string, version:string, engineVersion:string|null}}
 */
export function extractBundle(tgz, destDir) {
  extractTgz(tgz, destDir);
  const appRoot = findRootWith(destDir, path.join('bin', 'bunshin.mjs'));
  if (!appRoot) throw new Error(`${tgz} is not a bunshin bundle (bin/bunshin.mjs not found)`);
  return { appRoot, ...readAppVersion(appRoot) };
}

/**
 * Version info of an app directory without importing its code.
 * @param {string} dir
 * @returns {{version:string, engineVersion:string|null}}
 */
export function readAppVersion(dir) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    throw new Error(`${dir} has no readable package.json`);
  }
  if (pkg.name !== 'bunshin') throw new Error(`${dir} is not a bunshin app (package name "${pkg.name}")`);
  let engineVersion = null;
  try {
    // Release builds minify JS identifiers. Read the data shipped for npm ci first.
    const pins = fs.readdirSync(path.join(dir, 'engine')).filter(name => /^package-[0-9].*\.json$/.test(name));
    if (pins.length === 1) {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'engine', pins[0]), 'utf8'));
      engineVersion = manifest.dependencies['@wonderwhy-er/desktop-commander'] || null;
    }
  } catch { /* old layout */ }
  if (!engineVersion) try {
    const src = fs.readFileSync(path.join(dir, 'src', 'core', 'version.js'), 'utf8');
    const m = /ENGINE\s*=[^;]*?version\s*:\s*'([^']+)'/.exec(src);
    if (m) engineVersion = m[1];
  } catch { /* old layout */ }
  return { version: String(pkg.version || ''), engineVersion };
}

/** rename with retries (Windows: antivirus / indexer may hold files briefly). */
export function renameRetry(from, to, tries = 20) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (!isWindows || i >= tries || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      sleepSync(50 * (i + 1));
    }
  }
}

/**
 * Install an app tree as ROOT/app: copy to ROOT/app.new, move the current app to ROOT/app.prev,
 * then move app.new into place. The older app.prev is only moved aside first and deleted after
 * both moves succeeded: when anything fails, the old app and the old app.prev are both back
 * where they were, so `update --rollback` keeps working after a failed update.
 * @param {string} srcDir app root to install (e.g. from extractBundle)
 * @param {{root?:string, rename?:(from:string, to:string)=>void}} [opts] rename: injectable for tests
 * @returns {{app:string, prev:string|null}}
 */
export function installApp(srcDir, { root = rootDir(), rename = renameRetry } = {}) {
  if (!fs.existsSync(path.join(srcDir, 'bin', 'bunshin.mjs'))) throw new Error(`Not a bunshin app directory: ${srcDir}`);
  const app = path.join(root, 'app');
  const next = path.join(root, 'app.new');
  const prev = path.join(root, 'app.prev');
  const oldPrev = path.join(root, 'app.prev.old');
  fs.mkdirSync(root, { recursive: true });
  fs.rmSync(next, { recursive: true, force: true });
  copyAppTree(srcDir, next);
  const restoreOldPrev = () => {
    if (!fs.existsSync(oldPrev) || fs.existsSync(prev)) return;
    try {
      rename(oldPrev, prev);
    } catch { /* stays as app.prev.old; the next successful update removes it */ }
  };
  let hadPrev = false;
  if (fs.existsSync(app)) {
    try {
      // A leftover from an interrupted run is only in the way when there is a newer app.prev.
      if (fs.existsSync(prev)) {
        fs.rmSync(oldPrev, { recursive: true, force: true });
        rename(prev, oldPrev);
      }
      rename(app, prev);
    } catch (err) {
      fs.rmSync(next, { recursive: true, force: true });
      restoreOldPrev();
      throw new Error(`Cannot replace ${app} (${err.code || err.message}); close running bunshin windows and retry.`);
    }
    hadPrev = true;
  }
  try {
    rename(next, app);
  } catch (err) {
    if (hadPrev) {
      rename(prev, app);
      restoreOldPrev();
    }
    fs.rmSync(next, { recursive: true, force: true });
    throw err;
  }
  fs.rmSync(oldPrev, { recursive: true, force: true });
  return { app, prev: hadPrev ? prev : null };
}

/**
 * Swap ROOT/app and ROOT/app.prev (rollback of the last update).
 * @param {{root?:string}} [opts]
 */
export function rollbackApp({ root = rootDir() } = {}) {
  const app = path.join(root, 'app');
  const prev = path.join(root, 'app.prev');
  if (!fs.existsSync(path.join(prev, 'bin', 'bunshin.mjs'))) throw new Error(`No previous version to roll back to (${prev} missing)`);
  const tmp = path.join(root, `app.swap-${process.pid}`);
  renameRetry(app, tmp);
  try {
    renameRetry(prev, app);
  } catch (err) {
    renameRetry(tmp, app);
    throw err;
  }
  renameRetry(tmp, prev);
  return { app, prev, ...readAppVersion(app) };
}
