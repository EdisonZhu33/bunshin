// The bunshin managed block in authorized_keys (DESIGN §3.1).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { forcedCommand, isWindows, isWindowsAdmin, osName, windowsSystemExe } from './platform.js';
import { ensureDir, writeTextAtomic } from './store.js';
import { fingerprint, parsePublicLine } from './keys.js';
import { isExpired, timeMs } from './policy.js';
import { ID_RE, TOKEN_RE, listPairs, loadPeers } from './gatestore.js';

export const BEGIN_MARKER = '# >>> bunshin managed block - edit with `bunshin peer ...` or the bunshin UI >>>';
export const END_MARKER = '# <<< bunshin managed block <<<';
const BEGIN_PREFIX = '# >>> bunshin managed block';
const END_PREFIX = '# <<< bunshin managed block';
const BUNSHIN_LINE_RE = /\sbunshin:(pair|[a-z0-9][a-z0-9-]*:(ai|admin))\s*$/;

/**
 * `YYYYMMDDHHMM` in this process's local time (OpenSSH reads expiry-time as local time).
 * The format has no seconds and sshd refuses the key from that minute on, so the time is
 * rounded up to the next full minute: cutting it would end a one-minute pairing code up to
 * 59 s early. The gate enforces the exact time itself (peer `expires`, pair record).
 * @param {number|Date|string} t
 */
export function formatExpiry(t) {
  const d = new Date(Math.ceil(timeMs(t) / 60000) * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
}

// OpenSSH unescapes only \" inside a quoted option value; other backslashes stay literal.
function quoteOpt(s) {
  return String(s).replace(/"/g, '\\"');
}

/**
 * Render the managed block ('\n'-separated, markers included, no trailing newline).
 * Suspended peers, expired peers (an unparsable `expires` counts as expired), used/expired
 * pairs and invalid keys get no line.
 * A peer line's forced command ends with `--fp <fingerprint of that key>`: sshd fixes the
 * command when the key authenticates, so the gate learns which key opened the connection and
 * can refuse it once the peer's key was replaced (a connection that stays open would otherwise
 * keep the old key's access). Only an app whose `gate` command knows `--fp` may write these
 * lines; pairing lines have no such flag.
 * @param {object[]} peers
 * @param {object[]} pairs {token, expires, used, publicLine}
 * @param {{forcedCommandBase?:string, forcedCommand?:string, now?:Date|number}} [opts]
 *   forcedCommandBase (alias forcedCommand, as in DESIGN §3.1) defaults to `<launcher> gate`.
 * @returns {string}
 */
export function renderBlock(peers, pairs, { forcedCommandBase, forcedCommand: fcAlias, now = new Date() } = {}) {
  const base = forcedCommandBase ?? fcAlias ?? forcedCommand('');
  if (typeof base !== 'string' || !base.trim() || /[\x00-\x1f\x7f]/.test(base)) throw new Error('Invalid forced command base');
  const lines = [BEGIN_MARKER];
  for (const peer of peers || []) {
    if (!peer || peer.suspended || !ID_RE.test(peer.id || '')) continue;
    if (isExpired(peer.expires, now)) continue;
    const exp = peer.expires ? timeMs(peer.expires) : NaN;
    for (const kind of ['ai', 'admin']) {
      const line = peer.keys?.[kind];
      if (!line) continue;
      let k;
      try {
        k = parsePublicLine(line);
      } catch {
        continue;
      }
      const opts = ['restrict', `command="${quoteOpt(`${base} --peer ${peer.id} --key ${kind} --fp ${fingerprint(line)}`)}"`];
      if (!Number.isNaN(exp)) opts.push(`expiry-time="${formatExpiry(exp)}"`);
      lines.push(`${opts.join(',')} ${k.type} ${k.b64} bunshin:${peer.id}:${kind}`);
    }
  }
  for (const pair of pairs || []) {
    if (!pair || pair.used || !TOKEN_RE.test(pair.token || '')) continue;
    // Pairing keys always carry an expiry; a missing or unparsable one means no line.
    if (!pair.expires || isExpired(pair.expires, now)) continue;
    const exp = timeMs(pair.expires);
    let k;
    try {
      k = parsePublicLine(pair.publicLine || pair.key);
    } catch {
      continue;
    }
    lines.push(`restrict,expiry-time="${formatExpiry(exp)}",command="${quoteOpt(`${base} --pair ${pair.token}`)}" ${k.type} ${k.b64} bunshin:pair`);
  }
  lines.push(END_MARKER);
  return lines.join('\n');
}

/** Number of key lines in a rendered block. */
export function blockKeyCount(block) {
  return block.split(/\r?\n/).filter((l) => l && !l.startsWith('#')).length;
}

/**
 * Replace (or append) the managed block in an authorized_keys text; other lines are untouched.
 * A falsy `block` removes the block. Output always ends with a newline (unless empty).
 * @param {string} fileText
 * @param {string|null} block
 * @param {{eol?:string}} [opts] eol for the block lines; default: CRLF if the file uses it, else LF
 * @returns {string}
 */
export function replaceBlock(fileText, block, { eol } = {}) {
  const text = fileText || '';
  const nl = eol || (text.includes('\r\n') ? '\r\n' : '\n');
  const blockText = block ? block.split(/\r?\n/).filter((l, i, a) => !(i === a.length - 1 && l === '')).join(nl) + nl : '';
  const pieces = text.length ? text.split(/(?<=\n)/) : [];
  // Marker matching ignores a UTF-8 BOM (Notepad) and surrounding blanks, so a re-saved file
  // never ends up with a second block next to a stale one.
  const bare = (s) => s.replace(/\r?\n$/, '').replace(/^﻿/, '').trim();

  const out = [];
  let inserted = false;
  for (let i = 0; i < pieces.length; i++) {
    const line = bare(pieces[i]);
    if (!line.startsWith(BEGIN_PREFIX)) {
      out.push(pieces[i]);
      continue;
    }
    let end = -1;
    for (let j = i + 1; j < pieces.length; j++) {
      const l = bare(pieces[j]);
      if (l.startsWith(END_PREFIX)) {
        end = j;
        break;
      }
      if (l.startsWith(BEGIN_PREFIX)) break;
    }
    if (end === -1) {
      // Unterminated block: drop only lines that are clearly ours.
      end = i;
      while (end + 1 < pieces.length && (BUNSHIN_LINE_RE.test(bare(pieces[end + 1])) || bare(pieces[end + 1]).trim() === '')) end++;
    }
    if (!inserted && blockText) {
      if (out.length && !out[out.length - 1].endsWith('\n')) out[out.length - 1] += nl;
      out.push(blockText);
    }
    inserted = true;
    i = end;
  }
  if (!inserted && blockText) {
    if (out.length && !out[out.length - 1].endsWith('\n')) out[out.length - 1] += nl;
    out.push(blockText);
  }
  let result = out.join('');
  if (result.length && !result.endsWith('\n')) result += nl;
  return result;
}

/** Remove the managed block from a text. */
export function removeBlock(fileText) {
  return replaceBlock(fileText, null);
}

/**
 * The authorized_keys file sshd reads for this account.
 * Windows administrators -> %ProgramData%\ssh\administrators_authorized_keys.
 * BUNSHIN_AUTHORIZED_KEYS overrides (tests, unusual setups).
 * @param {{os?:string, isAdmin?:boolean, home?:string}} [opts]
 */
export function authorizedKeysFile({ os: osn = osName, isAdmin, home } = {}) {
  if (process.env.BUNSHIN_AUTHORIZED_KEYS) return process.env.BUNSHIN_AUTHORIZED_KEYS;
  const h = home || os.homedir();
  if (osn === 'windows') {
    const admin = isAdmin ?? isWindowsAdmin();
    if (admin) return path.win32.join(process.env.ProgramData || 'C:\\ProgramData', 'ssh', 'administrators_authorized_keys');
    return path.win32.join(h, '.ssh', 'authorized_keys');
  }
  return path.posix.join(h, '.ssh', 'authorized_keys');
}

/**
 * Overwrite an existing file's content in place (keeps its ACL / owner / links). The new bytes
 * are written first and the file is truncated afterwards, so there is never a moment where
 * sshd (or a crash) sees an empty file with every key gone.
 * @param {string} file
 * @param {string} text
 */
export function writeInPlace(file, text) {
  const buf = Buffer.from(text, 'utf8');
  const fd = fs.openSync(file, 'r+');
  try {
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off, off);
    fs.ftruncateSync(fd, buf.length);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Rewrite the managed block from gate data (peers.json + pending pairs).
 * POSIX: atomic replace with mode 0600 (dir created 0700). Windows: existing file is written in
 * place to keep its ACL; a new administrators_authorized_keys gets SYSTEM + Administrators only.
 * @param {{now?:Date, file?:string, forcedCommandBase?:string, forcedCommand?:string}} [opts]
 * @returns {{file:string, lines:number, changed:boolean}}
 */
export function syncAuthorizedKeys({ now = new Date(), file, forcedCommandBase, forcedCommand: fcAlias } = {}) {
  const block = renderBlock(loadPeers().peers, listPairs(), { now, forcedCommandBase: forcedCommandBase ?? fcAlias });
  const target = file || authorizedKeysFile();
  const lines = blockKeyCount(block);
  let old = '';
  let exists = true;
  try {
    old = fs.readFileSync(target, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    exists = false;
  }
  const next = replaceBlock(old, block, { eol: isWindows ? '\r\n' : '\n' });
  if (exists && next === old) return { file: target, lines, changed: false };

  if (isWindows) {
    if (exists) {
      writeInPlace(target, next);
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, next);
      if (/administrators_authorized_keys$/i.test(target)) {
        const r = spawnSync(windowsSystemExe(['System32', 'icacls.exe']), [target, '/inheritance:r', '/grant:r', '*S-1-5-18:F', '*S-1-5-32-544:F'], { windowsHide: true, stdio: 'ignore' });
        if (r.status !== 0) throw new Error(`icacls failed to protect ${target}`);
      }
    }
  } else {
    const dir = path.dirname(target);
    if (!fs.existsSync(dir)) ensureDir(dir, { mode: 0o700 });
    let real = target;
    try {
      if (fs.lstatSync(target).isSymbolicLink()) real = fs.realpathSync(target);
    } catch { /* missing */ }
    if (real !== target) writeInPlace(real, next);
    else writeTextAtomic(target, next, { mode: 0o600 });
  }
  return { file: target, lines, changed: true };
}
