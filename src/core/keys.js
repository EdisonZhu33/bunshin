// ed25519 key handling (DESIGN §3.2): OpenSSH public lines, fingerprints, admin PEM,
// ephemeral pairing keys from a seed, and the ai key file.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { homeDir, isWindows, currentUser, windowsPathLookup, windowsSystemExe } from './platform.js';
import { ensureDir } from './store.js';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const KEY_TYPE_RE = /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|[a-z0-9-]+-cert-v01@openssh\.com)$/;

/** SSH wire `string`: uint32 length + bytes. */
export function sshString(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

/** Read an SSH `string` at `off`; returns [Buffer, nextOffset]. Throws on truncation. */
export function readSshString(buf, off) {
  if (off + 4 > buf.length) throw new Error('truncated');
  const len = buf.readUInt32BE(off);
  if (off + 4 + len > buf.length) throw new Error('truncated');
  return [buf.subarray(off + 4, off + 4 + len), off + 4 + len];
}

function rawPublic(keyObject) {
  const pub = keyObject.type === 'private' ? crypto.createPublicKey(keyObject) : keyObject;
  if (pub.asymmetricKeyType !== 'ed25519') throw new Error('Only ed25519 keys are supported');
  const der = pub.export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32);
}

/** SSH public key blob for an ed25519 KeyObject (private or public). */
export function publicBlob(keyObject) {
  return Buffer.concat([sshString('ssh-ed25519'), sshString(rawPublic(keyObject))]);
}

/**
 * OpenSSH public key line `ssh-ed25519 <base64> [comment]` for an ed25519 KeyObject.
 * @param {crypto.KeyObject} keyObject private or public
 * @param {string} [comment]
 */
export function toOpenSshPublic(keyObject, comment = '') {
  const line = `ssh-ed25519 ${publicBlob(keyObject).toString('base64')}`;
  return comment ? `${line} ${comment}` : line;
}

/**
 * Parse an OpenSSH public key line (also tolerates a leading host/options field, as in known_hosts).
 * @param {string} line
 * @returns {{type:string, b64:string, comment:string}}
 */
export function parsePublicLine(line) {
  if (typeof line !== 'string') throw new Error('Invalid public key line');
  const tokens = line.trim().split(/\s+/);
  for (let i = 0; i < tokens.length - 1; i++) {
    if (!KEY_TYPE_RE.test(tokens[i])) continue;
    const b64 = tokens[i + 1];
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) continue;
    const blob = Buffer.from(b64, 'base64');
    let inner;
    try {
      [inner] = readSshString(blob, 0);
    } catch {
      continue;
    }
    if (inner.toString('latin1') !== tokens[i]) continue;
    if (tokens[i] === 'ssh-ed25519') {
      let raw;
      try {
        [raw] = readSshString(blob, 4 + inner.length);
      } catch {
        continue;
      }
      if (raw.length !== 32) continue;
    }
    return { type: tokens[i], b64, comment: tokens.slice(i + 2).join(' ') };
  }
  throw new Error('Invalid public key line');
}

/** True when `line` is a valid OpenSSH ssh-ed25519 public key line. */
export function isEd25519Line(line) {
  try {
    return parsePublicLine(line).type === 'ssh-ed25519';
  } catch {
    return false;
  }
}

/** `type base64` without comment (canonical form for comparisons). */
export function keyBody(line) {
  const k = parsePublicLine(line);
  return `${k.type} ${k.b64}`;
}

/** Public KeyObject from an ssh-ed25519 line. */
export function publicKeyFromLine(line) {
  const k = parsePublicLine(line);
  if (k.type !== 'ssh-ed25519') throw new Error('Only ssh-ed25519 keys are supported');
  const blob = Buffer.from(k.b64, 'base64');
  const raw = blob.subarray(blob.length - 32);
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

/**
 * `SHA256:<base64 without padding>` like `ssh-keygen -lf`.
 * @param {string} line
 */
export function fingerprint(line) {
  const k = parsePublicLine(line);
  const digest = crypto.createHash('sha256').update(Buffer.from(k.b64, 'base64')).digest('base64');
  return 'SHA256:' + digest.replace(/=+$/, '');
}

/**
 * Ephemeral ed25519 key from a 32-byte seed (pairing, DESIGN §3.2).
 * @param {Buffer} seed32
 * @param {string} [comment]
 * @returns {{privateKey: crypto.KeyObject, publicLine: string}}
 */
export function keyFromSeed(seed32, comment = 'bunshin:pair') {
  const seed = Buffer.isBuffer(seed32) ? seed32 : Buffer.from(seed32);
  if (seed.length !== 32) throw new Error('Seed must be 32 bytes');
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  return { privateKey, publicLine: toOpenSshPublic(privateKey, comment) };
}

/**
 * New admin key: ed25519 PKCS#8 PEM encrypted with aes-256-cbc + passphrase.
 * @param {string} passphrase
 * @param {string} comment
 * @returns {{pem:string, publicLine:string}}
 */
export function generateAdminKey(passphrase, comment) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new Error('A non-empty management passphrase is required');
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase });
  return { pem, publicLine: toOpenSshPublic(privateKey, comment) };
}

/**
 * Decrypt the admin key PEM. Throws Error('wrong passphrase') on failure.
 * @param {string} pem
 * @param {string} passphrase
 * @param {string} [comment] comment for the returned public line
 * @returns {{privateKey: crypto.KeyObject, publicLine: string}}
 */
export function loadAdminKey(pem, passphrase, comment = 'bunshin:admin') {
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey({ key: pem, format: 'pem', passphrase: String(passphrase ?? '') });
  } catch {
    throw new Error('wrong passphrase');
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Admin key is not ed25519');
  return { privateKey, publicLine: toOpenSshPublic(privateKey, comment) };
}

/**
 * Serialize an ed25519 private key in unencrypted OpenSSH format ("openssh-key-v1").
 * @param {crypto.KeyObject} privateKey
 * @param {string} [comment]
 */
export function encodeOpenSshPrivate(privateKey, comment = '') {
  const der = privateKey.export({ type: 'pkcs8', format: 'der' });
  const seed = der.subarray(der.length - 32);
  const pub = rawPublic(privateKey);
  const check = crypto.randomBytes(4);
  let priv = Buffer.concat([check, check, sshString('ssh-ed25519'), sshString(pub), sshString(Buffer.concat([seed, pub])), sshString(comment)]);
  const pad = [];
  for (let i = 1; (priv.length + pad.length) % 8; i++) pad.push(i & 0xff);
  priv = Buffer.concat([priv, Buffer.from(pad)]);
  const n = Buffer.alloc(4);
  n.writeUInt32BE(1);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'latin1'),
    sshString('none'), sshString('none'), sshString(Buffer.alloc(0)), n,
    sshString(publicBlob(privateKey)), sshString(priv),
  ]);
  const b64 = body.toString('base64').replace(/.{1,70}/g, '$&\n');
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}-----END OPENSSH PRIVATE KEY-----\n`;
}

/**
 * Parse an unencrypted OpenSSH ed25519 private key file.
 * @param {string} text
 * @returns {{privateKey: crypto.KeyObject, publicLine: string}}
 */
export function decodeOpenSshPrivate(text) {
  const m = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END OPENSSH PRIVATE KEY-----/.exec(text || '');
  if (!m) throw new Error('Not an OpenSSH private key');
  const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  const magic = 'openssh-key-v1\0';
  if (buf.subarray(0, magic.length).toString('latin1') !== magic) throw new Error('Not an OpenSSH private key');
  let off = magic.length;
  let cipher, kdf, priv, comment;
  [cipher, off] = readSshString(buf, off);
  [kdf, off] = readSshString(buf, off);
  [, off] = readSshString(buf, off);
  if (cipher.toString() !== 'none' || kdf.toString() !== 'none') throw new Error('Encrypted OpenSSH keys are not supported');
  const count = buf.readUInt32BE(off);
  off += 4;
  if (count !== 1) throw new Error('Expected exactly one key');
  [, off] = readSshString(buf, off);
  [priv] = readSshString(buf, off);
  let p = 8;
  let type, pub, secret;
  [type, p] = readSshString(priv, p);
  if (type.toString() !== 'ssh-ed25519') throw new Error('Only ssh-ed25519 keys are supported');
  [pub, p] = readSshString(priv, p);
  [secret, p] = readSshString(priv, p);
  [comment] = readSshString(priv, p);
  const { privateKey } = keyFromSeed(secret.subarray(0, 32));
  const line = toOpenSshPublic(privateKey, comment.toString('utf8'));
  if (!rawPublic(privateKey).equals(pub)) throw new Error('Corrupt OpenSSH key (public part mismatch)');
  return { privateKey, publicLine: line };
}

/** Path of ssh-keygen (BUNSHIN_SSH_KEYGEN overrides; Windows prefers System32\OpenSSH). */
export function sshKeygenPath() {
  if (process.env.BUNSHIN_SSH_KEYGEN) return process.env.BUNSHIN_SSH_KEYGEN;
  if (isWindows) {
    // Never the bare name: it would be looked up in the current directory first.
    const p = windowsSystemExe(['System32', 'OpenSSH', 'ssh-keygen.exe']);
    return fs.existsSync(p) ? p : (windowsPathLookup('ssh-keygen.exe') || p);
  }
  return 'ssh-keygen';
}

/** Windows: restrict a private key file to the current user only (ssh.exe refuses it otherwise). */
export function restrictToCurrentUser(file) {
  if (!isWindows) {
    fs.chmodSync(file, 0o600);
    return;
  }
  const user = process.env.USERNAME || currentUser();
  const r = spawnSync(windowsSystemExe(['System32', 'icacls.exe']), [file, '/inheritance:r', '/grant:r', `${user}:F`], { windowsHide: true, stdio: 'ignore' });
  if (r.status !== 0) throw new Error(`icacls failed to restrict ${file}`);
}

/**
 * Create the unencrypted ai key with ssh-keygen (falls back to a built-in writer when
 * ssh-keygen is unavailable). Writes `<file>` and `<file>.pub`. Refuses to overwrite.
 * @param {string} file
 * @param {string} comment e.g. `bunshin:<id>:ai`
 * @param {{useSshKeygen?:boolean}} [opts]
 * @returns {{publicLine:string}}
 */
export function generateAiKey(file, comment, { useSshKeygen = true } = {}) {
  if (fs.existsSync(file)) throw new Error(`Key file already exists: ${file}`);
  ensureDir(path.dirname(file), { mode: 0o700 });
  let done = false;
  if (useSshKeygen) {
    const r = spawnSync(sshKeygenPath(), ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: 30000 });
    if (r.error && r.error.code !== 'ENOENT') throw new Error(`ssh-keygen failed: ${r.error.message}`);
    if (!r.error) {
      if (r.status !== 0) throw new Error(`ssh-keygen failed: ${String(r.stderr || '').trim() || 'exit ' + r.status}`);
      done = true;
    }
  }
  if (!done) {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(file, encodeOpenSshPrivate(privateKey, comment), { mode: 0o600 });
    fs.writeFileSync(file + '.pub', toOpenSshPublic(privateKey, comment) + '\n', { mode: 0o644 });
  }
  restrictToCurrentUser(file);
  return { publicLine: fs.readFileSync(file + '.pub', 'utf8').trim() };
}

/** The ai public key line of this client home (HOME_B/keys/ai.pub). */
export function readAiPublic() {
  return fs.readFileSync(path.join(homeDir(), 'keys', 'ai.pub'), 'utf8').trim();
}
