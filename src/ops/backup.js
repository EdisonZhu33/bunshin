// Configuration backup / restore (DESIGN §14): a gzip JSON of the client home (keys only with
// --with-keys) and the gate data (no logs). Backups with keys are encrypted with the
// management passphrase (scrypt + aes-256-gcm).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { gateDir, homeDir, isWindows } from '../core/platform.js';
import { ensureDir, writeTextAtomic } from '../core/store.js';
import { keyPaths } from '../core/clientstore.js';
import { loadAdminKey, restrictToCurrentUser } from '../core/keys.js';
import { VERSION } from '../core/version.js';
import { gateAccessState, gateDeniedText } from './gate-access.js';
import { syncGateWithInstalledApp } from './update.js';

const FORMAT = 'bunshin-backup';
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
/**
 * Top-level names never backed up: client home / gate data. For the gate that is everything
 * that is a log, output of commands, or state of this installation rather than configuration:
 * `runs/` holds complete command output and can be large, `desktop-verified.json`,
 * `confirm-grants.json` and `confirm/` are short-lived trust decisions that must not be carried
 * to another machine or time, `update-state.json` is the auto-update clock,
 * `install-state.json` and `desktop-run-level.json` describe what the installer and the run-level
 * script did on this machine (a restored run level would make the gate skip applying
 * desktopElevated on a machine whose helper never got it).
 */
const SKIP = {
  home: new Set(['logs', 'cm']),
  // desktop-restart.json (last helper task start) and desktop-probe.stamp (rate limit of background
  // helper probes) are state of this machine at this moment, like desktop-verified.json.
  gate: new Set(['logs', 'jobs', 'runs', 'confirm', 'install-state.json', 'desktop-run-level.json', 'desktop-verified.json', 'desktop-restart.json', 'desktop-probe.stamp', 'confirm-grants.json', 'update-state.json']),
};
/** Lock files (pairing in progress, authorized_keys sync) are never configuration. */
const LOCK_RE = /\.lock$/;

function isInsideDir(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Regular files under `dir` as [relPosix, absPath], skipping top-level names in `skip`.
 * A directory that does not exist is empty; one that may not be read is an error, so a backup
 * never silently lacks a part.
 */
function walk(dir, skip, exclude = []) {
  const out = [];
  const visit = (abs, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return;
      const e = new Error(`Cannot read ${abs} (${err.code || err.message}); the backup would be incomplete, so none was written.`);
      e.code = err.code;
      throw e;
    }
    for (const e of entries) {
      const a = path.join(abs, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && skip.has(e.name)) continue;
      if (exclude.some((x) => path.resolve(a) === path.resolve(x))) continue;
      // Half-written files: atomic-write temps, a transfer's part file and its resume note.
      if (/\.tmp$|\.bunshin-part(\.meta)?$/.test(e.name) || LOCK_RE.test(e.name) || /^\.probe-/.test(e.name)) continue;
      if (e.isDirectory()) visit(a, r);
      else if (e.isFile()) out.push([r, a]);
    }
  };
  visit(dir, '');
  return out.sort((x, y) => (x[0] < y[0] ? -1 : 1));
}

/**
 * Files a backup would contain: `home/<rel>` from the client home and `gate/<rel>` from the
 * gate data. Without `withKeys` the client home's keys/ directory is left out.
 * @param {{withKeys?:boolean}} [opts]
 * @returns {{rel:string, abs:string}[]}
 */
export function backupFileList({ withKeys = false } = {}) {
  const home = homeDir();
  const gate = gateDir();
  const homeSkip = new Set(SKIP.home);
  if (!withKeys) homeSkip.add('keys');
  // Gate data that exists but may not be read here (Windows without elevation): a backup
  // without the permission list would look complete and is not.
  if (gateAccessState() === 'denied') {
    const e = new Error(`${gateDeniedText()} The backup would lack the permission list, so none was written.`);
    e.code = 'EACCES';
    throw e;
  }
  const list = [];
  const gateInHome = isInsideDir(gate, home);
  for (const [r, a] of walk(home, homeSkip, gateInHome ? [gate] : [])) list.push({ rel: `home/${r}`, abs: a });
  for (const [r, a] of walk(gate, SKIP.gate)) list.push({ rel: `gate/${r}`, abs: a });
  return list;
}

function encrypt(plain, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, SCRYPT);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(plain), c.final()]);
  return {
    kdf: { name: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64') },
    cipher: { name: 'aes-256-gcm', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64') },
    data: data.toString('base64'),
  };
}

function decrypt(enc, passphrase) {
  if (enc?.kdf?.name !== 'scrypt' || enc?.cipher?.name !== 'aes-256-gcm') throw new Error('Unsupported backup encryption');
  const { N, r, p } = enc.kdf;
  if (![N, r, p].every(Number.isInteger) || N > (1 << 20) || r > 32 || p > 16) throw new Error('Unsupported backup encryption parameters');
  const key = crypto.scryptSync(String(passphrase), Buffer.from(enc.kdf.salt, 'base64'), 32, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 });
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.cipher.iv, 'base64'));
  d.setAuthTag(Buffer.from(enc.cipher.tag, 'base64'));
  try {
    return Buffer.concat([d.update(Buffer.from(enc.data, 'base64')), d.final()]);
  } catch {
    throw new Error('wrong passphrase (or the backup file is damaged)');
  }
}

/**
 * Write a backup file.
 * @param {string} file output path (.json.gz or anything)
 * @param {{withKeys?:boolean, passphrase?:string}} [opts] passphrase is required with keys; when
 *   keys/admin.pem exists it must be the management passphrase.
 * @returns {{file:string, files:number, bytes:number, encrypted:boolean}}
 */
export function createBackup(file, { withKeys = false, passphrase } = {}) {
  const list = backupFileList({ withKeys });
  if (!list.length) throw new Error(`Nothing to back up (no client home at ${homeDir()} and no gate data at ${gateDir()})`);
  const files = {};
  let bytes = 0;
  for (const { rel, abs } of list) {
    const buf = fs.readFileSync(abs);
    bytes += buf.length;
    files[rel] = buf.toString('base64');
  }
  const inner = { format: FORMAT, version: 1, created: new Date().toISOString(), bunshin: VERSION, withKeys, files };
  let outer = inner;
  if (withKeys) {
    if (!passphrase) throw new Error('A backup with keys needs the management passphrase');
    const pem = keyPaths().adminPem;
    if (fs.existsSync(pem)) loadAdminKey(fs.readFileSync(pem, 'utf8'), passphrase);
    outer = { format: FORMAT, version: 1, created: inner.created, bunshin: VERSION, withKeys: true, encrypted: encrypt(Buffer.from(JSON.stringify(inner), 'utf8'), passphrase) };
  }
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(outer), 'utf8'));
  const out = path.resolve(file);
  writeTextAtomic(out, gz, { mode: 0o600 });
  return { file: out, files: list.length, bytes, encrypted: withKeys };
}

/**
 * Read a backup file's header without decrypting: {created, bunshin, withKeys, encrypted}.
 * @param {string} file
 */
export function readBackup(file) {
  let obj;
  try {
    obj = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`Backup file not found: ${file}`);
    throw new Error(`${file} is not a bunshin backup`);
  }
  if (!obj || obj.format !== FORMAT || obj.version !== 1) throw new Error(`${file} is not a bunshin backup (or a newer format)`);
  return obj;
}

function safeRel(rel) {
  if (typeof rel !== 'string' || !/^(home|gate)\/./.test(rel) || rel.includes('\\') || rel.includes('\0')) return false;
  const parts = rel.split('/');
  return parts.every((x) => x && x !== '.' && x !== '..') && !/^[A-Za-z]:/.test(parts[1]);
}

/** The decrypted content of a backup, or null when it is encrypted and no passphrase was given. */
async function openBackup(file, passphrase) {
  let obj = readBackup(file);
  if (obj.encrypted) {
    const pass = typeof passphrase === 'function' ? await passphrase() : passphrase;
    if (!pass) return null;
    obj = JSON.parse(decrypt(obj.encrypted, pass).toString('utf8'));
    if (obj.format !== FORMAT) throw new Error('Damaged backup');
  }
  return obj;
}

/**
 * What a restore of `obj` would do with each file: `plan` (state new / same / differs, compared
 * with what is on this machine now) and `skipped` (per-installation state and lock files, SKIP
 * and LOCK_RE, which a restore never writes). Throws on a path outside the two roots.
 */
function classify(obj) {
  const roots = { home: homeDir(), gate: gateDir() };
  const plan = [];
  const skipped = [];
  for (const [rel, b64] of Object.entries(obj.files || {})) {
    if (!safeRel(rel) || typeof b64 !== 'string') throw new Error(`Backup contains an invalid path: ${String(rel).slice(0, 80)}`);
    const [top, ...rest] = rel.split('/');
    // State of the machine the backup was made on (a backup of an older version may hold some
    // of it): written here it would claim, e.g., a desktop run level this machine never applied.
    if (SKIP[top].has(rest[0]) || LOCK_RE.test(rest[rest.length - 1])) {
      skipped.push(rel);
      continue;
    }
    const abs = path.join(roots[top], ...rest);
    if (!isInsideDir(abs, roots[top])) throw new Error(`Backup contains an invalid path: ${rel}`);
    const data = Buffer.from(b64, 'base64');
    let state = 'new';
    try {
      state = fs.readFileSync(abs).equals(data) ? 'same' : 'differs';
    } catch { /* missing */ }
    plan.push({ rel, abs, data, state, top, rest });
  }
  return { roots, plan, skipped };
}

/**
 * Dry run of restoreBackup: what it would write, with the same rules. Nothing is changed.
 * `files` lists only what a restore writes or leaves as it is (state new / same / differs);
 * entries it never writes are in `skipped`. Without the passphrase an encrypted backup gives
 * `needsPassphrase: true, files: null`.
 * @param {string} file
 * @param {{passphrase?:string|(()=>Promise<string>)}} [opts]
 * @returns {Promise<{created:string|null, bunshin:string|null, withKeys:boolean, needsPassphrase:boolean,
 *          files:{rel:string, state:'new'|'same'|'differs'}[]|null, skipped:string[]|null}>}
 */
export async function planRestore(file, { passphrase } = {}) {
  const head = readBackup(file);
  const out = { created: head.created ?? null, bunshin: head.bunshin ?? null, withKeys: !!head.withKeys };
  const obj = await openBackup(file, passphrase);
  if (!obj) return { ...out, needsPassphrase: true, files: null, skipped: null };
  const { plan, skipped } = classify(obj);
  return { ...out, needsPassphrase: false, files: plan.map((x) => ({ rel: x.rel, state: x.state })), skipped };
}

/**
 * Restore a backup (reverse of createBackup). Existing files whose content differs are only
 * overwritten when `confirm(conflicts)` resolves true (default: refuse).
 * After gate data was written, authorized_keys is rewritten by the installed app (`gate sync`
 * through the launcher, like after an update), so the lines have the format that app parses.
 * @param {string} file
 * @param {{passphrase?:string|(()=>Promise<string>), confirm?:(conflicts:string[])=>Promise<boolean>|boolean, syncGate?:Function}} [opts]
 *   Per-installation state and lock files in the backup (SKIP, LOCK_RE) are never written; they
 *   are listed in `skipped`. planRestore() shows the same plan without writing.
 * @returns {Promise<{written:string[], unchanged:number, conflicts:string[], skipped:string[], synced:boolean, syncError?:string, withKeys:boolean, created:string}>}
 */
export async function restoreBackup(file, { passphrase, confirm, syncGate = syncGateWithInstalledApp } = {}) {
  const obj = await openBackup(file, passphrase);
  if (!obj) throw new Error('This backup contains keys and is encrypted; the management passphrase is needed');
  const { roots, plan, skipped } = classify(obj);
  const conflicts = plan.filter((x) => x.state === 'differs').map((x) => x.rel);
  if (conflicts.length) {
    const ok = confirm ? await confirm(conflicts) : false;
    if (!ok) {
      const e = new Error(`Restore cancelled: ${conflicts.length} existing file(s) would be overwritten`);
      e.exitCode = 1;
      throw e;
    }
  }
  const written = [];
  const dirMode = isWindows ? {} : { mode: 0o700 };
  for (const x of plan) {
    if (x.state === 'same') continue;
    // Recreate every directory level with private permissions.
    let dir = roots[x.top];
    ensureDir(dir, dirMode);
    for (const part of x.rest.slice(0, -1)) {
      dir = path.join(dir, part);
      ensureDir(dir, dirMode);
    }
    const isPub = x.rel.endsWith('.pub');
    writeTextAtomic(x.abs, x.data, { mode: isPub ? 0o644 : 0o600 });
    if (x.rel === 'home/keys/ai') restrictToCurrentUser(x.abs);
    written.push(x.rel);
  }
  let synced = false;
  let syncError;
  if (written.some((r) => r.startsWith('gate/'))) {
    const s = syncGate();
    synced = s.ran && s.ok;
    if (!s.ok) syncError = s.error || 'gate sync failed';
  }
  return { written, unchanged: plan.length - written.length, conflicts, skipped, synced, ...(syncError ? { syncError } : {}), withKeys: !!obj.withKeys, created: obj.created };
}
