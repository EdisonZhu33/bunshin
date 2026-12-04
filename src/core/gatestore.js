// Gate data store (DESIGN §2.3, §4.2, §4.3): gate.json, peers.json, notes.md, pairing tokens.

import fs from 'node:fs';
import path from 'node:path';
import { gateDir, hostname, osName, isWindows } from './platform.js';
import { ensureDir, mtimeMs, readJson, readText, removeFile, writeJsonAtomic, writeTextAtomic } from './store.js';
import { CAPS, MODES, presetCaps, timeMs } from './policy.js';
import { keyBody, parsePublicLine } from './keys.js';

/** Machine / peer id pattern. */
export const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Pairing token pattern (16 random bytes, hex). */
export const TOKEN_RE = /^[0-9a-f]{32}$/;

/** Default gate.json features (DESIGN §4.3). */
export const DEFAULT_FEATURES = Object.freeze({
  protect: true,
  protectExtra: [],
  protectAllow: [],
  auditLog: true,
  auditRetentionDays: 90,
  notify: true,
  trayActivity: true,
  confirmTimeoutSec: 60,
  autoUpdate: false,
  desktopElevated: false,
});

/** Throw unless `id` is a valid machine/peer id. */
export function validateId(id, what = 'id') {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new Error(`Invalid ${what} "${id}": use 1-32 chars of a-z, 0-9 and '-', starting with a letter or digit`);
  }
  return id;
}

/** A valid id derived from the host name (fallback 'machine'). */
export function defaultMachineId(name = hostname()) {
  const id = String(name || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 32).replace(/-+$/, '');
  return ID_RE.test(id) ? id : 'machine';
}

/** Paths inside GATE. */
export function gatePaths() {
  const dir = gateDir();
  return {
    dir,
    gateJson: path.join(dir, 'gate.json'),
    peersJson: path.join(dir, 'peers.json'),
    notes: path.join(dir, 'notes.md'),
    logs: path.join(dir, 'logs'),
    jobs: path.join(dir, 'jobs'),
    pair: path.join(dir, 'pair'),
    installState: path.join(dir, 'install-state.json'),
  };
}

/** Initial notes.md content for an OS (DESIGN §5.6). */
export function notesTemplate(osn = osName) {
  if (osn === 'windows') {
    return [
      '- Windows PowerShell 5.1: separate commands with `;` (no `&&`). Use `npm.cmd` / `npx.cmd`.',
      "- Output encoding is handled by bunshin's `run` tool.",
      '',
    ].join('\n');
  }
  if (osn === 'macos') {
    return [
      '- macOS: `run` uses `bash -lc` (falls back to `sh -c`). BSD userland: `sed -i \'\'`, no GNU-only flags.',
      '- `sudo` needs a password unless configured; prefer user-level installs.',
      '',
    ].join('\n');
  }
  return [
    '- Linux: `run` uses `bash -lc` (falls back to `sh -c`).',
    '- `sudo` needs a password unless configured; prefer user-level installs.',
    '',
  ].join('\n');
}

/** True when gate.json exists. */
export function isGateInitialized() {
  return fs.existsSync(gatePaths().gateJson);
}

/**
 * What this process can do with the gate data: 'ok', 'missing' (no gate.json) or 'denied'
 * (it exists but cannot be read or written here). isGateInitialized() cannot tell the last two
 * apart: on Windows the data directory is for administrators only, so a normal terminal sees
 * "no gate" and would be told to run `gate init`.
 * The check opens gate.json for reading and writing without changing it. A directory test
 * alone is not enough: on Windows fs.access() ignores ACLs and passes for every directory.
 * @returns {'ok'|'missing'|'denied'}
 */
export function gateAccess() {
  const p = gatePaths();
  let fd;
  try {
    fd = fs.openSync(p.gateJson, 'r+');
  } catch (err) {
    return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'missing' : 'denied';
  }
  try {
    fs.closeSync(fd);
  } catch { /* ignore */ }
  try {
    // Every save replaces a file in the directory (temp file + rename).
    fs.accessSync(p.dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    return 'denied';
  }
  return 'ok';
}

function secureDir(dir) {
  ensureDir(dir, isWindows ? {} : { mode: 0o700 });
}

/**
 * Create gate data (idempotent): dirs, gate.json with default features, empty peers.json,
 * notes.md from the OS template. Explicit id/name/os update an existing gate.json.
 * @param {{id?:string, name?:string, os?:string}} [opts]
 * @returns {object} gate.json content
 */
export function initGate({ id, name, os } = {}) {
  const p = gatePaths();
  if (id !== undefined) validateId(id, 'machine id');
  secureDir(p.dir);
  for (const d of [p.logs, p.jobs, p.pair]) secureDir(d);
  let gate = readJson(p.gateJson, null);
  if (!gate) {
    gate = {
      version: 1,
      machineId: id || defaultMachineId(),
      name: name || hostname(),
      os: os || osName,
      created: new Date().toISOString(),
      features: { ...DEFAULT_FEATURES },
    };
  } else {
    if (id) gate.machineId = id;
    if (name) gate.name = name;
    if (os) gate.os = os;
    gate.features = { ...DEFAULT_FEATURES, ...(gate.features || {}) };
  }
  saveGate(gate);
  if (!fs.existsSync(p.peersJson)) savePeers({ version: 1, peers: [] });
  if (!fs.existsSync(p.notes)) writeNotes(notesTemplate(gate.os));
  return gate;
}

/**
 * Load gate.json (features merged with defaults). Throws (code 'ENOGATE') when the gate is not
 * initialized, unless `optional` is set (then null).
 * @param {{optional?:boolean}} [opts]
 */
export function loadGate({ optional = false } = {}) {
  const g = readJson(gatePaths().gateJson, null);
  if (!g) {
    if (optional) return null;
    const err = new Error('This machine is not set up as a bunshin gate (gate.json missing); run `bunshin gate init`.');
    err.code = 'ENOGATE';
    throw err;
  }
  g.features = { ...DEFAULT_FEATURES, ...(g.features || {}) };
  return g;
}

/** Write gate.json atomically. */
export function saveGate(g) {
  writeJsonAtomic(gatePaths().gateJson, g, { mode: 0o600 });
}

/** Load peers.json -> {version, peers:[]}. */
export function loadPeers() {
  const p = readJson(gatePaths().peersJson, { version: 1, peers: [] });
  if (!Array.isArray(p.peers)) p.peers = [];
  return p;
}

/** Write peers.json atomically (accepts {version, peers} or a bare array). */
export function savePeers(p) {
  const obj = Array.isArray(p) ? { version: 1, peers: p } : { version: 1, ...p, peers: p.peers || [] };
  writeJsonAtomic(gatePaths().peersJson, obj, { mode: 0o600 });
}

/** Peer by id, or null. */
export function getPeer(id) {
  return loadPeers().peers.find((x) => x.id === id) || null;
}

/** mtime of peers.json (0 if missing) — the gate re-reads peers when it changes. */
export function peersMtime() {
  return mtimeMs(gatePaths().peersJson);
}

function checkTime(v, what) {
  if (v === null || v === undefined) return null;
  if (Number.isNaN(timeMs(v))) throw new Error(`Invalid time for ${what}: ${v}`);
  return new Date(timeMs(v)).toISOString();
}

/**
 * A key line as it is stored: exactly `ssh-ed25519 <base64> [comment]`.
 * A pasted line that has anything in front of the key type (authorized_keys options such as
 * `from="..."`, a known_hosts host field) is refused: the options would be dropped without
 * notice when the block is rendered, and the caller should know that.
 * `stored` is what the record holds today: a value sent back unchanged passes as it is, so a
 * list written by an earlier version (which kept such prefixes) stays editable.
 */
function normalizeKeyLine(line, kind, stored) {
  if (line === null || line === undefined || line === '') return null;
  if (typeof stored === 'string' && typeof line === 'string' && (line === stored || line.trim().split(/\s+/).join(' ') === stored)) return stored;
  const tokens = typeof line === 'string' ? line.trim().split(/\s+/) : [];
  let k = null;
  try {
    k = parsePublicLine(tokens.join(' '));
  } catch { /* reported below */ }
  if (!k || k.type !== 'ssh-ed25519') throw new Error(`keys.${kind} must be an OpenSSH ssh-ed25519 public key line`);
  if (tokens[0] !== k.type || tokens[1] !== k.b64) {
    throw new Error(`keys.${kind} must start with "ssh-ed25519": paste only the key (type, key, optional comment), without options or a host name in front of it`);
  }
  return k.comment ? `${k.type} ${k.b64} ${k.comment}` : `${k.type} ${k.b64}`;
}

/** Same key, whatever comment or (in lines stored by an earlier version) prefix a line has. */
function sameKey(a, b) {
  if (!a || !b) return false;
  try {
    return keyBody(a) === keyBody(b);
  } catch {
    return false;
  }
}

/**
 * Create or update a peer (merged by id) and save peers.json.
 * - `caps` may be a preset name or a partial object (merged); values auto|confirm|deny.
 * - `keys.ai` / `keys.admin`: OpenSSH ed25519 lines; null removes. Create requires one of them.
 * - `until` is merged per cap (null removes); `paths.read` / `paths.write` replace.
 * @param {object} partial
 * @returns {object} the stored peer
 */
export function upsertPeer(partial) {
  if (!partial || typeof partial !== 'object') throw new Error('peer object required');
  validateId(partial.id, 'peer id');
  const data = loadPeers();
  const idx = data.peers.findIndex((x) => x.id === partial.id);
  const existing = idx >= 0 ? data.peers[idx] : null;
  const peer = existing ? structuredClone(existing) : {
    id: partial.id,
    name: partial.id,
    keys: { ai: null, admin: null },
    caps: presetCaps('none'),
    until: {},
    expires: null,
    paths: { read: [], write: [] },
    suspended: false,
    added: new Date().toISOString(),
    note: '',
  };
  peer.keys = { ai: null, admin: null, ...(peer.keys || {}) };
  peer.caps = { ...presetCaps('none'), ...(peer.caps || {}) };
  peer.until = { ...(peer.until || {}) };
  peer.paths = { read: [], write: [], ...(peer.paths || {}) };

  if (partial.name !== undefined) peer.name = String(partial.name || partial.id);
  if (partial.note !== undefined) peer.note = String(partial.note ?? '');
  if (partial.suspended !== undefined) peer.suspended = Boolean(partial.suspended);
  if (partial.expires !== undefined) peer.expires = checkTime(partial.expires, 'expires');

  // Key kinds whose stored line this call changes. Only those are checked for duplicates: a
  // list written by an earlier version can already hold a duplicate that it did not see (a
  // prefixed line hid the key), and such a peer must stay editable (suspend, caps, a save of
  // the unchanged record) instead of failing on every call until it is deleted.
  const changed = [];
  if (partial.keys !== undefined) {
    if (!partial.keys || typeof partial.keys !== 'object') throw new Error('keys must be an object {ai, admin}');
    for (const k of Object.keys(partial.keys)) if (k !== 'ai' && k !== 'admin') throw new Error(`Unknown key kind "${k}"`);
    for (const kind of ['ai', 'admin']) {
      if (partial.keys[kind] === undefined) continue;
      peer.keys[kind] = normalizeKeyLine(partial.keys[kind], kind, existing?.keys?.[kind]);
      if (peer.keys[kind] && peer.keys[kind] !== (existing?.keys?.[kind] ?? null)) changed.push(kind);
    }
  }
  if (!peer.keys.ai && !peer.keys.admin) throw new Error(`Peer ${peer.id} needs keys.ai or keys.admin`);
  if (changed.length && sameKey(peer.keys.ai, peer.keys.admin)) throw new Error('keys.ai and keys.admin must be different keys');

  if (partial.caps !== undefined) {
    const caps = typeof partial.caps === 'string' ? presetCaps(partial.caps) : partial.caps;
    if (!caps || typeof caps !== 'object') throw new Error('caps must be a preset name or an object');
    for (const [cap, mode] of Object.entries(caps)) {
      if (!CAPS.includes(cap)) throw new Error(`Unknown capability "${cap}"`);
      if (!MODES.includes(mode)) throw new Error(`Invalid mode "${mode}" for ${cap} (use auto, confirm or deny)`);
      peer.caps[cap] = mode;
    }
  }
  if (partial.until !== undefined) {
    if (partial.until === null) peer.until = {};
    else {
      for (const [cap, t] of Object.entries(partial.until)) {
        if (!CAPS.includes(cap)) throw new Error(`Unknown capability "${cap}" in until`);
        if (t === null) delete peer.until[cap];
        else peer.until[cap] = checkTime(t, `until.${cap}`);
      }
    }
  }
  if (partial.paths !== undefined) {
    for (const kind of ['read', 'write']) {
      const v = partial.paths?.[kind];
      if (v === undefined) continue;
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) throw new Error(`paths.${kind} must be an array of paths`);
      peer.paths[kind] = v.map((x) => x.trim());
    }
  }

  for (const other of data.peers) {
    if (other.id === peer.id) continue;
    for (const mine of changed.map((kind) => peer.keys[kind])) {
      for (const theirs of [other.keys?.ai, other.keys?.admin]) {
        if (sameKey(mine, theirs)) throw new Error(`That key is already used by peer ${other.id}`);
      }
    }
  }

  if (idx >= 0) data.peers[idx] = peer;
  else data.peers.push(peer);
  savePeers(data);
  return peer;
}

/** Remove a peer. Returns true when it existed. */
export function removePeer(id) {
  const data = loadPeers();
  const n = data.peers.length;
  data.peers = data.peers.filter((x) => x.id !== id);
  if (data.peers.length === n) return false;
  savePeers(data);
  return true;
}

/** notes.md content ('' if missing). */
export function readNotes() {
  return readText(gatePaths().notes, '');
}

/** Replace notes.md. */
export function writeNotes(text) {
  writeTextAtomic(gatePaths().notes, String(text ?? ''), { mode: 0o600 });
}

function pairFile(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error('Invalid pairing token');
  return path.join(gatePaths().pair, `${token}.json`);
}

/** All pending pairing records ({token, expires, caps, used, publicLine, ...}). */
export function listPairs() {
  let names;
  try {
    names = fs.readdirSync(gatePaths().pair);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const m = /^([0-9a-f]{32})\.json$/.exec(n);
    if (!m) continue;
    try {
      const p = readJson(path.join(gatePaths().pair, n), null);
      // The file name is the token; a record claiming another token is ignored.
      if (p && p.token === m[1]) out.push(p);
    } catch { /* skip corrupt */ }
  }
  return out;
}

/** Save a pairing record pair/<token>.json. */
export function savePair(p) {
  if (!p || !p.token) throw new Error('pair.token required');
  ensureDir(gatePaths().pair, isWindows ? {} : { mode: 0o700 });
  writeJsonAtomic(pairFile(p.token), p, { mode: 0o600 });
  return p;
}

/** Pairing record by token, or null. */
export function getPair(token) {
  try {
    return readJson(pairFile(token), null);
  } catch {
    return null;
  }
}

/** Delete a pairing record. Returns true when it existed. */
export function removePair(token) {
  try {
    return removeFile(pairFile(token));
  } catch {
    return false;
  }
}
