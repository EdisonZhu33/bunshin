import { compareVersions } from '../ops/release.js';
// Management UI API (DESIGN §12): route handlers behind the token / Host / Origin checks of
// server.js. Manage calls go through the admin key, which is decrypted into an in-process
// agent by POST /api/unlock and dropped again after a period without manage calls.
//
// Errors carry a stable `code` (and for gate rejections a `reason`) so the page can show its
// own text in the user's language; `error` is the English detail for logs and disclosures.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../core/version.js';
import { gateDir, homeDir, osName, rootDir } from '../core/platform.js';
import { CAPS, MODES, PRESETS, corePaths, startupPaths, presetCaps } from '../core/policy.js';
import { gateAccess, ID_RE, TOKEN_RE, removePair } from '../core/gatestore.js';
import { E_APPLY, pairList, validateFeatures as validateGateFeatures } from '../gate/manage.js';
import { keyBody } from '../core/keys.js';
import { oneShot, replyTimeoutMs, routeFallbackMs, routeLabel } from '../core/ssh.js';
import { openManage, unlockAdmin } from '../core/manage-client.js';
import {
  isClientInitialized, loadConfig, loadMachines, getMachine, removeMachine, readClientKeys,
  loadState, validateRoute, keyPaths, initClient, upsertMachine,
} from '../core/clientstore.js';

import { adminKeyToSelfPeer } from '../ops/init.js';
import { adminKeyToMachine } from '../cli/machine.js';
import { decodeCode, encodeCode } from '../core/pairing.js';
import { syncAuthorizedKeys } from '../core/authkeys.js';
import { queryGatewayLog } from '../core/log.js';
import { sinceTime } from '../cli/logs.js';
import { updateStateFile } from '../ops/autoupdate.js';
import { Conn, helloMachine } from '../gateway/conn.js';

const MAX_BODY = 1024 * 1024;
/** Body limit of POST /api/restore only (a base64 backup file). */
const RESTORE_MAX_BODY = 24 * 1024 * 1024;
/** Largest unpacked backup POST /api/restore accepts (a real one is a few hundred KB). */
const RESTORE_MAX_UNZIPPED = 64 * 1024 * 1024;
/** Requests that change a machine's access list, settings or the machine list ("METHOD /path"). */
const WRITE_ROUTES = /^(PUT|DELETE|POST) \/api\/(machines\/[^/]+\/(peers\/[^/]+|suspend-all|features|notes|remove|update)|push|restore|update(\/rollback)?)$/;
/**
 * Per connection attempt (the reply timer restarts with every route): longer than ssh's 8 s
 * ConnectTimeout, so a dead first route (a LAN address away from that LAN) ends and the next
 * route is tried before the live check gives up and calls the machine offline.
 */
const LIVE_TIMEOUT_MS = 12000;
const MANAGE_TIMEOUT_MS = 30000;
/** A launch code (GET /launch?code=…) works once, for this long. */
export const LAUNCH_TTL_MS = 30000;
/** At most this many launch codes are valid at once; issuing another drops the oldest. */
export const LAUNCH_MAX = 8;
/** Per-machine limit of GET /api/overview, measured from that machine's own start. */
const OVERVIEW_TIMEOUT_MS = 8000;
/** Overview: machines contacted at once when there are more than OVERVIEW_POOL_ABOVE. */
const OVERVIEW_POOL = 8;
const OVERVIEW_POOL_ABOVE = 16;
/** Overview: at most this many "last active" lookups per machine. */
const ACTIVITY_LOOKUPS = 12;
/** A remote update that runs longer than this is reported as still running. */
const MACHINE_UPDATE_WAIT_MS = 10 * 60 * 1000;
const PEER_CACHE_MS = 5 * 60 * 1000;
const PEER_FIELDS = ['name', 'note', 'keys', 'caps', 'until', 'expires', 'paths', 'suspended'];
/** JSON-RPC code of the gate for "the caller may not do this" (src/gate/manage.js E_DENIED). */
const E_DENIED = -32001;
const E_PARAMS = -32602;
const E_NO_METHOD = -32601;

/** An error with an HTTP status and a machine-readable code for the frontend. */
export class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message English, shown to the user as detail
   * @param {string} [code] e.g. locked, bad_request, unreachable
   * @param {{reason?:string, detail?:object}} [extra] copied into the error body when present
   */
  constructor(status, message, code = 'error', extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    if (extra.reason) this.reason = extra.reason;
    if (extra.detail) this.detail = extra.detail;
  }
}

/**
 * Compare two secrets in constant time (for their length). Empty values never match.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  if (x.length !== y.length || x.length === 0) return false;
  return crypto.timingSafeEqual(x, y);
}

/**
 * Send a JSON response (no-store).
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {any} obj
 */
export function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj ?? null), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// ---- error classification (pure, exported for tests) ----

/** Connection failure classes, first match wins (OpenSSH and Node wording). */
const CONN_PATTERNS = [
  ['hostkey', /host key verification failed|remote host identification has changed/i],
  ['auth', /permission denied|too many authentication failures/i],
  ['timeout', /timed out|timeout|etimedout/i],
  ['refused', /connection refused|econnrefused/i],
  ['dns', /could not resolve|name or service not known|enotfound|no address associated|nodename nor servname|no such host is known/i],
  ['no_route', /no route to host|network is unreachable|ehostunreach|enetunreach/i],
  // A failed ProxyJump / ProxyCommand hop ends with "Connection closed by UNKNOWN port 65535".
  ['jump', /stdio forwarding failed|proxyjump|jump host|closed by unknown port 65535/i],
  ['closed', /connection (closed|reset)|broken pipe|kex_exchange_identification/i],
  ['no_bunshin', /command not found|is not recognized|no such file or directory/i],
];

/**
 * Class of a connection failure text: timeout, refused, dns, no_route, auth, hostkey, jump,
 * closed, no_bunshin or unknown; null for no text. (`refused_by_gate` is set by the caller
 * when the machine answered with ok:false.)
 * @param {string|null|undefined} text
 * @returns {string|null}
 */
export function classifyConn(text) {
  const t = String(text ?? '');
  if (!t.trim()) return null;
  for (const [code, re] of CONN_PATTERNS) if (re.test(t)) return code;
  return 'unknown';
}

/**
 * The host a connection failure names ("host:port" or a host name), else `fallback`.
 * @param {string} text
 * @param {string|null} [fallback] e.g. the label of the route that was tried
 */
export function connHost(text, fallback = null) {
  const t = String(text ?? '');
  const m = /connect to host (\S+) port (\d+)/i.exec(t);
  if (m) return `${m[1]}:${m[2]}`;
  const r = /resolve hostname ([^\s:]+)/i.exec(t);
  if (r) return r[1];
  return fallback || null;
}

/** Gate messages (src/gate/manage.js, src/core/gatestore.js) -> reason, first match wins. */
const GATE_REASONS = [
  ['last_manager', /pass force:true/],
  ['unknown_peer', /^No peer "/],
  ['key_in_use', /^That key is already used by peer (\S+)/],
  ['bad_key', /ssh-ed25519 public key line|must start with "ssh-ed25519"|must be different keys|needs keys\.ai or keys\.admin|Unknown key kind/],
  ['bad_id', /^Invalid .* id /],
  ['bad_time', /^Invalid time for/],
  ['bad_path', /paths\.(read|write) must be|Path must be|NUL byte/],
];

/**
 * `{reason, detail}` of a gate error (numeric JSON-RPC `code`), or `{}`.
 * @param {{code?:number, message?:string}} err
 * @returns {{reason?:string, detail?:object}}
 */
export function gateReason(err) {
  if (err?.code === E_DENIED) return { reason: 'no_manage' };
  if (err?.code === E_NO_METHOD) return { reason: 'too_old' };
  const msg = String(err?.message ?? '');
  for (const [reason, re] of GATE_REASONS) {
    const m = re.exec(msg);
    if (!m) continue;
    if (reason === 'key_in_use') return { reason, detail: { peer: m[1].replace(/[.,;:]+$/, '') } };
    return { reason };
  }
  if (err?.code === E_PARAMS) return { reason: 'bad_value' };
  return {};
}

/** Audit `error` texts (src/core/policy.js, src/gate/confirm.js, src/gate/index.js) -> reasonCode. */
const LOG_REASONS = [
  ['suspended', /is suspended/i],
  ['expired', /expired at/i],
  ['not_supported', /not supported on/i],
  ['not_granted', /is not granted to/i],
  ['unknown_peer', /unknown peer|no such peer/i],
  ['protected_path', /protected path|Windows device path/i],
  ['path_not_allowed', /is outside the (read|write) paths allowed/i],
  ['no_one_to_confirm', /nobody is there to confirm/i],
  ['confirm_timeout', /\bNobody confirmed\b/],
  ['confirm_denied', /denied this .* request/i],
];

/**
 * Stable reason of an audit entry's `error`, or null when it has none.
 * @param {any} error
 * @returns {string|null}
 */
export function logReasonCode(error) {
  if (error === null || error === undefined || error === false) return null;
  const t = String(error);
  if (!t.trim()) return null;
  for (const [code, re] of LOG_REASONS) if (re.test(t)) return code;
  return 'failed';
}

const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Known push failures (src/ops/push.js) -> `{reason, detail}`, so the page can explain them in its own words. */
const PUSH_REASONS = [
  [/did not run a POSIX shell/i, 'push_not_posix'],
  [/^Cannot connect with ssh/, 'push_ssh'],
  [/Unsupported target OS "([^"]*)"/, 'push_os', (m) => ({ os: m[1] })],
  [/Only (\d+) MB free/, 'push_space', (m) => ({ mb: Number(m[1]) })],
  [/neither Node\.js .* nor curl\/wget/i, 'push_no_node'],
  [/is this machine's own id/, 'push_self_id'],
  [/unknown peer "([^"]+)"/, 'push_grant_peer', (m) => ({ peer: m[1] })],
  [/^Upload failed/, 'push_upload'],
  [/^Remote install failed/, 'push_install'],
  [/^Granting access on the target failed/, 'push_grant'],
  [/SSH host key/, 'push_hostkey'],
  [/^Verification/, 'push_verify'],
];
export function pushReason(msg) {
  for (const [re, reason, detail] of PUSH_REASONS) {
    const m = re.exec(String(msg || ''));
    if (m) return detail ? { reason, detail: detail(m) } : { reason };
  }
  return null;
}

/** Step `n` of a push progress line "[n/6] …", or 0. */
function pushStep(line) {
  const m = /^\s*\[(\d+)\/6\]/.exec(String(line));
  return m ? Number(m[1]) : 0;
}

// ---- request helpers ----

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (d) => {
      if (failed) return;
      size += d.length;
      if (size > limit) {
        failed = true;
        reject(new HttpError(413, 'Request body too large', 'too_large'));
        req.resume();
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

async function jsonBody(req, limit = MAX_BODY) {
  const text = await readBody(req, limit);
  if (!text.trim()) return {};
  const ct = String(req.headers['content-type'] || '');
  if (!/^application\/json\b/i.test(ct)) throw new HttpError(415, 'Content-Type must be application/json', 'bad_request');
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON body', 'bad_request');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new HttpError(400, 'JSON body must be an object', 'bad_request');
  return obj;
}

function idParam(raw, what) {
  let id;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, `Invalid ${what}`, 'bad_request');
  }
  if (!ID_RE.test(id)) throw new HttpError(400, `Invalid ${what} "${id}"`, 'bad_request');
  return id;
}

function machineOr404(id) {
  const m = getMachine(id);
  if (!m) throw new HttpError(404, `Unknown machine ${id}`, 'not_found');
  return m;
}

/** machines.json entry as shown to the page (test-only local transport details dropped). */
function publicMachine(m, selfId) {
  const { local, ...rest } = m;
  return { ...rest, self: m.id === selfId };
}

/** Label of the route last used for `m` (or its only route), else null. */
function routeLabelOf(m) {
  if (m.transport === 'local') return 'local';
  try {
    const idx = loadState().routes[m.id];
    if (Number.isInteger(idx) && m.routes?.[idx]) return routeLabel(m.routes[idx]);
  } catch { /* state is a cache */ }
  return m.routes?.length === 1 ? routeLabel(m.routes[0]) : null;
}

/** Canonical key bodies of this client's own keys. */
function ownKeyBodies() {
  const k = readClientKeys();
  const out = new Set();
  for (const line of [k.ai, k.admin]) {
    if (!line) continue;
    try {
      out.add(keyBody(line));
    } catch { /* ignore */ }
  }
  return out;
}

function peerKeyBodies(peer) {
  const out = [];
  for (const line of [peer?.keys?.ai, peer?.keys?.admin]) {
    if (!line || typeof line !== 'string') continue;
    try {
      out.push(keyBody(line));
    } catch { /* ignore */ }
  }
  return out;
}

/** Ids of peers in `peers` that use one of this client's keys. */
function selfPeerIds(peers, own = ownKeyBodies()) {
  return peers.filter((p) => peerKeyBodies(p).some((b) => own.has(b))).map((p) => p.id);
}

function asArray(v, key) {
  if (Array.isArray(v)) return v;
  if (v && Array.isArray(v[key])) return v[key];
  return [];
}

function notesText(v) {
  if (typeof v === 'string') return v;
  if (v && typeof v.content === 'string') return v.content;
  return '';
}

function countOf(v) {
  if (typeof v === 'number') return v;
  if (v && typeof v.count === 'number') return v.count;
  return null;
}

/** Map a manage-call failure on `machine` to an HttpError with a stable code. */
function manageError(err, machine) {
  if (err instanceof HttpError) return err;
  const id = machine?.id ?? '?';
  if (err?.code === E_APPLY) return new HttpError(409, err.message, 'E_APPLY');
  if (typeof err?.code === 'number') return new HttpError(400, err.message || 'Rejected by the gate', 'rejected', gateReason(err));
  if (err?.code === 'ETIMEDOUT') return new HttpError(504, `${id} did not answer in time: ${err.message}`, 'timeout');
  const message = err?.message || `Manage connection to ${id} failed`;
  const net = classifyConn(message) || 'unknown';
  const detail = { net, host: connHost(message, machine ? routeLabelOf(machine) : null) };
  // SSH turned the admin key away: the machine does not accept the master for managing.
  if (net === 'auth') return new HttpError(400, message, 'rejected', { reason: 'no_manage', detail });
  return new HttpError(502, message, 'unreachable', { detail });
}

/**
 * The `error` object of a machine in GET /api/overview (and of /api/known-peers errors).
 * @returns {{code:string, net:string|null, host:string|null, message:string}}
 */
function machineError(err, machine, limitMs) {
  const id = machine.id;
  if (err?.overviewTimeout) return { code: 'timeout', net: null, host: null, message: `${id} did not answer within ${Math.round(limitMs / 1000)} s` };
  if (err instanceof HttpError) {
    if (err.code === 'timeout') return { code: 'timeout', net: null, host: null, message: err.message };
    if (err.code === 'rejected') return { code: err.reason === 'no_manage' ? 'no_manage' : 'rejected', net: err.detail?.net ?? null, host: err.detail?.host ?? null, message: err.message };
    if (err.code === 'unreachable') return { code: 'unreachable', net: err.detail?.net ?? null, host: err.detail?.host ?? null, message: err.message };
    return { code: 'error', net: null, host: null, message: err.message };
  }
  return machineError(manageError(err, machine), machine, limitMs);
}

/** Load a sibling module lazily; null (with the reason) when it is not part of this build. */
async function lazyModule(rel) {
  const file = fileURLToPath(new URL(rel, import.meta.url));
  if (!fs.existsSync(file)) return { mod: null, reason: `${path.basename(file)} is not part of this build` };
  try {
    return { mod: await import(new URL(rel, import.meta.url).href), reason: '' };
  } catch (err) {
    return { mod: null, reason: err?.message || String(err) };
  }
}

/** The gate's feature validation (same rules the gate applies), as a 400 on bad input. */
function validateFeatures(f) {
  try {
    return validateGateFeatures(f);
  } catch (err) {
    throw new HttpError(400, err.message, 'bad_request');
  }
}

function validatePeerPatch(body) {
  const src = body.peer && typeof body.peer === 'object' ? body.peer : body;
  const out = {};
  for (const k of PEER_FIELDS) if (src[k] !== undefined) out[k] = src[k];
  if (out.caps !== undefined && typeof out.caps === 'object' && out.caps) {
    for (const [cap, mode] of Object.entries(out.caps)) {
      if (!CAPS.includes(cap)) throw new HttpError(400, `Unknown capability "${cap}"`, 'bad_request');
      if (!MODES.includes(mode)) throw new HttpError(400, `Invalid mode "${mode}" for ${cap}`, 'bad_request');
    }
  } else if (out.caps !== undefined && !PRESETS.includes(out.caps)) {
    throw new HttpError(400, `Unknown preset "${out.caps}"`, 'bad_request');
  }
  return out;
}

function parsePushBody(b) {
  const id = String(b.id || '').trim();
  if (!ID_RE.test(id)) throw new HttpError(400, 'Machine id: 1-32 chars of a-z, 0-9 and -', 'bad_request');
  if (getMachine(id)) throw new HttpError(409, `Machine ${id} already exists`, 'exists');
  const ssh = String(b.ssh || '').trim();
  const at = ssh.lastIndexOf('@');
  const route = { host: at >= 0 ? ssh.slice(at + 1) : ssh, user: at >= 0 ? ssh.slice(0, at) : undefined, port: b.port || 22 };
  if (b.via) throw new HttpError(400, 'Use POST /api/machines to register a via route', 'bad_request');
  if (b.jump) route.jump = String(b.jump).trim();
  try {
    validateRoute(route);
  } catch (err) {
    throw new HttpError(400, err.message, 'bad_request');
  }
  // The master's own caps on the new machine; it needs manage to be managed from here.
  const caps = b.caps ? String(b.caps) : 'full+manage';
  if (!PRESETS.includes(caps)) throw new HttpError(400, `Unknown preset "${caps}"`, 'bad_request');
  const grants = [];
  for (const g of Array.isArray(b.grants) ? b.grants : []) {
    const [peer, preset] = typeof g === 'string' ? g.split(':') : [g?.peer, g?.preset];
    if (!ID_RE.test(String(peer)) || !PRESETS.includes(String(preset))) throw new HttpError(400, `Invalid grant ${JSON.stringify(g)}`, 'bad_request');
    grants.push(`${peer}:${preset}`);
  }
  const name = b.name ? String(b.name).slice(0, 64) : undefined;
  return { id, ssh, port: Number(route.port), jump: route.jump || undefined, name, caps, grants };
}

// ---- overview shaping (pure) ----

/** A stored peer as GET /api/overview shows it: all ten caps, booleans for keys, no key text. */
function shapePeer(p) {
  let raw = p?.caps;
  if (typeof raw === 'string') {
    try {
      raw = presetCaps(raw);
    } catch {
      raw = {};
    }
  }
  raw = raw && typeof raw === 'object' ? raw : {};
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  return {
    id: String(p.id),
    name: typeof p.name === 'string' ? p.name : '',
    note: typeof p.note === 'string' ? p.note : '',
    keys: { ai: Boolean(p.keys?.ai), admin: Boolean(p.keys?.admin) },
    caps: Object.fromEntries(CAPS.map((c) => [c, MODES.includes(raw[c]) ? raw[c] : 'deny'])),
    until: p.until && typeof p.until === 'object' && !Array.isArray(p.until) ? { ...p.until } : {},
    expires: p.expires ?? null,
    paths: { read: list(p.paths?.read), write: list(p.paths?.write) },
    suspended: p.suspended === true,
    added: p.added ?? null,
    lastActive: null,
  };
}

const identityId = (body) => 'k_' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 16);

/**
 * Merge peer entries of all machines into identities: two entries are one identity when they
 * share a key body (AI or admin). Kinds: `master` (uses one of the master's own keys),
 * `device` (a peer id equal to a registered device's id; a name match, not proof), `outside`.
 * @param {{machineId:string, peer:object, bodies:string[], lastActive?:string|null}[]} entries
 *   peer: the stored entry (key lines when `withKeyLines`)
 * @param {{own:Set<string>, ownKeys?:{ai?:string, admin?:string}, selfId:string|null,
 *          selfName?:string|null, machineIds:string[], withKeyLines?:boolean}} ctx
 * @returns {{identities:object[], of:(machineId:string, peerId:string)=>object|undefined}}
 */
export function buildIdentities(entries, { own, ownKeys = {}, selfId, selfName, machineIds, withKeyLines = false }) {
  // Union-find over key bodies; an entry without a readable key is its own group by peer id.
  const parent = new Map();
  const find = (x) => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    let c = x;
    while (parent.get(c) !== r) {
      const n = parent.get(c);
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  const add = (x) => {
    if (!parent.has(x)) parent.set(x, x);
  };
  const union = (a, b) => {
    add(a);
    add(b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb < ra ? ra : rb, rb < ra ? rb : ra);
  };
  const tokensOf = (e) => (e.bodies.length ? e.bodies : [`id:${e.peer.id}`]);
  const ownList = [...own];
  for (const b of ownList) union(ownList[0], b);
  for (const e of entries) {
    const t = tokensOf(e);
    for (const x of t) union(t[0], x);
  }

  const groups = new Map(); // root -> group
  const group = (root) => {
    let g = groups.get(root);
    if (!g) {
      g = { root, entries: [], bodies: new Set() };
      groups.set(root, g);
    }
    return g;
  };
  if (ownList.length) {
    const g = group(find(ownList[0]));
    for (const b of ownList) g.bodies.add(b);
  }
  const byEntry = new Map(); // "machine\0peer" -> group
  for (const e of entries) {
    const g = group(find(tokensOf(e)[0]));
    g.entries.push(e);
    for (const b of e.bodies) g.bodies.add(b);
    byEntry.set(`${e.machineId}\0${e.peer.id}`, g);
  }

  const devices = machineIds.filter((id) => id !== selfId);
  const order = new Map(machineIds.map((id, i) => [id, i]));
  const out = [];
  for (const g of groups.values()) {
    const counts = new Map();
    for (const e of g.entries) counts.set(e.peer.id, (counts.get(e.peer.id) || 0) + 1);
    const ids = [...counts.keys()];
    let id = ids[0];
    for (const x of ids) if (counts.get(x) > counts.get(id)) id = x;
    const isMaster = [...g.bodies].some((b) => own.has(b));
    const device = isMaster ? null : devices.find((d) => counts.has(d)) || null;
    const kind = isMaster ? 'master' : device ? 'device' : 'outside';
    if (isMaster && !id) id = selfId;
    const firstName = g.entries.map((e) => e.peer.name).find((n) => typeof n === 'string' && n.trim());
    const name = (isMaster && selfName) || firstName || id;
    const keys = withKeyLines ? { ai: null, admin: null } : { ai: false, admin: false };
    if (isMaster && withKeyLines) {
      keys.ai = ownKeys.ai || null;
      keys.admin = ownKeys.admin || null;
    }
    for (const e of g.entries) {
      for (const k of ['ai', 'admin']) {
        if (withKeyLines) {
          if (!keys[k] && typeof e.peer.keys?.[k] === 'string' && e.peer.keys[k]) keys[k] = e.peer.keys[k];
        } else if (e.peer.keys?.[k]) keys[k] = true;
      }
    }
    if (isMaster && !withKeyLines) {
      keys.ai = keys.ai || Boolean(ownKeys.ai);
      keys.admin = keys.admin || Boolean(ownKeys.admin);
    }
    const seenOn = [];
    for (const e of g.entries) if (!seenOn.includes(e.machineId)) seenOn.push(e.machineId);
    seenOn.sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
    let lastActive = null;
    for (const e of g.entries) if (e.lastActive && (!lastActive || e.lastActive > lastActive)) lastActive = e.lastActive;
    const smallest = [...g.bodies].sort()[0];
    g.identity = {
      identity: smallest ? identityId(smallest) : identityId(`id:${id}`),
      id,
      ids: ids.length ? ids : [id],
      name,
      kind,
      kindBy: isMaster ? 'key' : device ? 'id' : null,
      machineId: isMaster ? selfId : device,
      keys,
      seenOn,
      lastActive,
    };
    out.push(g.identity);
  }
  const rank = { master: 0, outside: 1, device: 2 };
  out.sort((a, b) => {
    if (rank[a.kind] !== rank[b.kind]) return rank[a.kind] - rank[b.kind];
    if (a.kind === 'outside') {
      if (a.seenOn.length !== b.seenOn.length) return b.seenOn.length - a.seenOn.length;
      return String(a.name).localeCompare(String(b.name));
    }
    if (a.kind === 'device') return (order.get(a.machineId) ?? 1e9) - (order.get(b.machineId) ?? 1e9);
    return 0;
  });
  return { identities: out, of: (machineId, peerId) => byEntry.get(`${machineId}\0${peerId}`)?.identity };
}

/** Run `fn` over `items` with at most `limit` at once; results in input order. */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** The gate's `info` reduced to what the overview shows. */
function overviewInfo(info) {
  const i = info && typeof info === 'object' ? info : {};
  const d = i.desktop && typeof i.desktop === 'object' ? i.desktop : {};
  return {
    version: i.version ?? null,
    engineVersion: i.engineVersion ?? null,
    os: i.os ?? null,
    featureSupport: i.featureSupport ?? null,
    desktop: { ...d, available: Boolean(d.available), user: d.user ?? null, elevated: Boolean(d.elevated) },
    features: i.features && typeof i.features === 'object' ? i.features : {},
  };
}

/**
 * Plan of a restore without writing anything (dry run): which files of the backup are new,
 * the same, or differ from what is on disk. Same rules as restoreBackup() in src/ops/backup.js;
 * used when that module has no planRestore() of its own.
 */
function planRestoreLocal(file, { passphrase } = {}, readBackup) {
  let obj = readBackup(file);
  const head = { created: obj.created ?? null, bunshin: obj.bunshin ?? null, withKeys: Boolean(obj.withKeys) };
  if (obj.encrypted) {
    if (!passphrase) return { ...head, needsPassphrase: true, files: null };
    const enc = obj.encrypted;
    if (enc?.kdf?.name !== 'scrypt' || enc?.cipher?.name !== 'aes-256-gcm') throw new Error('Unsupported backup encryption');
    const { N, r, p } = enc.kdf;
    if (![N, r, p].every(Number.isInteger) || N > (1 << 20) || r > 32 || p > 16) throw new Error('Unsupported backup encryption parameters');
    const key = crypto.scryptSync(String(passphrase), Buffer.from(enc.kdf.salt, 'base64'), 32, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 });
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.cipher.iv, 'base64'));
    d.setAuthTag(Buffer.from(enc.cipher.tag, 'base64'));
    let plain;
    try {
      plain = Buffer.concat([d.update(Buffer.from(enc.data, 'base64')), d.final()]);
    } catch {
      throw new Error('wrong passphrase (or the backup file is damaged)');
    }
    obj = JSON.parse(plain.toString('utf8'));
    if (obj?.format !== 'bunshin-backup') throw new Error('Damaged backup');
  }
  const roots = { home: homeDir(), gate: gateDir() };
  const files = [];
  for (const [rel, b64] of Object.entries(obj.files || {})) {
    const parts = typeof rel === 'string' ? rel.split('/') : [];
    const safe = /^(home|gate)\/./.test(rel) && !rel.includes('\\') && !rel.includes('\0')
      && parts.every((x) => x && x !== '.' && x !== '..') && !/^[A-Za-z]:/.test(parts[1] || '');
    if (!safe || typeof b64 !== 'string') throw new Error(`Backup contains an invalid path: ${String(rel).slice(0, 80)}`);
    const abs = path.join(roots[parts[0]], ...parts.slice(1));
    const relToRoot = path.relative(roots[parts[0]], abs);
    if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) throw new Error(`Backup contains an invalid path: ${rel}`);
    let state = 'new';
    try {
      state = fs.readFileSync(abs).equals(Buffer.from(b64, 'base64')) ? 'same' : 'differs';
    } catch { /* missing */ }
    files.push({ rel, state });
  }
  return { ...head, needsPassphrase: false, files };
}

/** Map a backup/restore failure to an HttpError. */
function restoreError(err) {
  if (err instanceof HttpError) return err;
  const msg = err?.message || String(err);
  if (/wrong passphrase|passphrase is needed/i.test(msg)) return new HttpError(403, msg, 'bad_passphrase');
  if (/not a bunshin backup|newer format|invalid path|Damaged backup|Unsupported backup|Unexpected token|JSON/i.test(msg)) return new HttpError(400, msg, 'bad_backup');
  return new HttpError(500, msg, 'failed');
}

/**
 * Create the API router and the admin-key session it guards.
 * @param {{lockMs:number, idleMs?:number, log?:(msg:string)=>void, overviewTimeoutMs?:number,
 *          launchTtlMs?:number, now?:()=>number}} opts
 *   overviewTimeoutMs: per-machine limit of GET /api/overview (tests shorten it);
 *   launchTtlMs / now: lifetime of a launch code and the clock it is measured with (tests)
 * @returns {{handle:(req, res, url:URL)=>Promise<void>, issueLaunch:Function, takeLaunch:Function,
 *            checkAutoLock:()=>void, lock:()=>Promise<void>, isLocked:()=>boolean, close:()=>Promise<void>}}
 */
export function createApi({ lockMs, idleMs = 0, log = () => {}, overviewTimeoutMs = OVERVIEW_TIMEOUT_MS,
  launchTtlMs = LAUNCH_TTL_MS, now = () => Date.now() }) {
  /**
   * Outstanding one-time launch codes, oldest first. Several can be valid at once (the code the
   * window was opened with and the ones printed in the terminal), each one single-use.
   * @type {{code:string, expires:number, page:string|null, onDone?:()=>void}[]}
   */
  const launches = [];
  function dropLaunch(i) {
    const [t] = launches.splice(i, 1);
    try { t?.onDone?.(); } catch { /* the caller's cleanup must not break the server */ }
  }
  function pruneLaunches() {
    for (let i = launches.length - 1; i >= 0; i--) if (now() >= launches[i].expires) dropLaunch(i);
  }
  /**
   * Issue a launch code: `GET /launch?code=<code>` trades it once, within launchTtlMs, for the
   * session token (in the redirect's fragment). Earlier codes stay valid until used or expired.
   * @param {string|null} [page] start page (lower-case letters)
   * @param {{onDone?:()=>void}} [opts] onDone runs once the code was used, expired or dropped
   * @returns {string} 64 hex characters
   */
  function issueLaunch(page = null, { onDone } = {}) {
    if (page && !/^[a-z]+$/.test(page)) throw new Error('Invalid page');
    pruneLaunches();
    while (launches.length >= LAUNCH_MAX) dropLaunch(0);
    const code = crypto.randomBytes(32).toString('hex');
    launches.push({ code, expires: now() + launchTtlMs, page: page || null, onDone });
    return code;
  }
  /**
   * Use up a launch code.
   * @param {unknown} code
   * @returns {{page:string|null}|null} null when the code is unknown, used or expired
   */
  function takeLaunch(code) {
    pruneLaunches();
    let hit = -1;
    // Compare with every outstanding code in constant time, without stopping at a match.
    for (let i = 0; i < launches.length; i++) if (sameSecret(code, launches[i].code)) hit = i;
    if (hit < 0) return null;
    const { page } = launches[hit];
    dropLaunch(hit);
    return { page };
  }

  let admin = null;
  let lastManage = 0;
  let unlockChain = Promise.resolve();
  let forwards = null;
  /** Bumped on every lock: a run that started before must not store what it fetched. */
  let lockGen = 0;
  const peerCache = new Map();
  // Last known visitor names per machine ("id" -> Map(peerId -> name)), kept after a visitor is removed, so
  // Activity can name a removed visitor instead of showing its raw id.
  const peerNames = new Map();
  function cachePeers(id, peers) {
    peerCache.set(id, { peers, t: Date.now() });
    if (!Array.isArray(peers)) return;
    let names = peerNames.get(id);
    if (!names) peerNames.set(id, (names = new Map()));
    for (const p of peers) if (p && typeof p.id === 'string' && typeof p.name === 'string' && p.name && p.name !== p.id) names.set(p.id, p.name);
  }
  /** machine id -> last good overview copy {fetchedAt, info, selfPeers, peers, bodies}; memory only. */
  const lastGood = new Map();
  /** query key -> in-flight overview run (identical concurrent requests share it). */
  const overviewRuns = new Map();
  /**
   * Write counters. A request that arrives after a write must not join a run that started
   * before it (it would get what was read before the write), so the run key carries
   * `writeSeq`; and a run that overlapped a write to a machine must not keep its copy of that
   * machine as the last good one. `allWrites` covers writes that may touch every machine
   * (restore, push).
   */
  let writeSeq = 0;
  let allWrites = 0;
  const machineWrites = new Map();
  const writeGen = (id) => allWrites + (machineWrites.get(id) || 0);
  /** Count a finished write (successful or not: a failed one may still have changed something). */
  function noteWrite(id) {
    writeSeq++;
    if (id) machineWrites.set(id, (machineWrites.get(id) || 0) + 1);
    else allWrites++;
  }

  const isLocked = () => !admin;

  async function lock() {
    const a = admin;
    admin = null;
    lockGen++;
    lastGood.clear();
    if (a) await a.close().catch(() => {});
  }

  function checkAutoLock() {
    if (admin && Date.now() - lastManage >= lockMs) {
      log('ui: admin key locked after inactivity');
      lock();
    }
  }

  /**
   * The admin agent socket, or 423. A passive request (not started by the user: timed
   * refreshes) does not move the auto-lock time, and past it locks right away.
   */
  function requireAdmin({ passive = false } = {}) {
    if (admin && passive && Date.now() - lastManage >= lockMs) {
      log('ui: admin key locked after inactivity');
      lock();
    }
    if (!admin) throw new HttpError(423, 'The admin key is locked; unlock it with the management passphrase.', 'locked');
    if (!passive) lastManage = Date.now();
    return admin.sock;
  }

  /**
   * Open a manage session on `machine`. The gate's refusal of the whole session comes as a
   * line `{ok:false, code:"E_DENIED"}` before the connection closes; calls then fail with a
   * numeric E_DENIED like a per-call refusal, so both map to reason `no_manage`.
   */
  async function openSession(machine, sock, timeoutMs) {
    let s;
    try {
      s = await openManage(machine, { agentSock: sock, timeoutMs });
    } catch (err) {
      const e = new Error(`Cannot reach ${machine.id}: ${err?.message || err}`);
      e.code = 'ECONNECT';
      throw e;
    }
    let denied = null;
    s.peer.on('stray', (m) => {
      if (m && m.ok === false && m.code === 'E_DENIED') denied = String(m.error || 'manage refused');
    });
    const call = async (method, params) => {
      try {
        return await s.call(method, params);
      } catch (err) {
        if (denied !== null && typeof err?.code !== 'number') {
          const e = new Error(denied);
          e.code = E_DENIED;
          throw e;
        }
        throw err;
      }
    };
    return { call, close: () => s.close() };
  }

  async function withManage(id, fn, { passive = false } = {}) {
    const machine = machineOr404(id);
    const sock = requireAdmin({ passive });
    let session;
    try {
      session = await openSession(machine, sock, replyTimeoutMs(machine, MANAGE_TIMEOUT_MS));
    } catch (err) {
      throw manageError(err, machine);
    }
    try {
      return await fn(session.call);
    } catch (err) {
      throw manageError(err, machine);
    } finally {
      session.close();
      if (!passive) lastManage = Date.now();
    }
  }

  async function getForwards() {
    if (forwards) return forwards;
    const { mod, reason } = await lazyModule('../gateway/forward.js');
    if (!mod?.ForwardManager) throw new HttpError(501, `Port forwarding is not available: ${reason || 'ForwardManager missing'}`, 'unavailable');
    forwards = new mod.ForwardManager({ hello: (m) => helloMachine(m, { timeoutMs: replyTimeoutMs(m, LIVE_TIMEOUT_MS) }) });
    return forwards;
  }

  /**
   * Write a streamed response (push, updates): plain lines, a final `@@done {…}` or
   * `@@error {…}`. `run(write)` returns the done object or throws; `onError(err)` gives the
   * extra fields of the error line.
   */
  async function stream(res, run, onError = () => ({ code: 'failed' })) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const write = (line) => {
      if (res.writableEnded || res.destroyed) return;
      const text = typeof line === 'string' ? line : JSON.stringify(line);
      for (const l of String(text).split(/\r?\n/)) if (l.trim()) res.write(l.replace(/^@@/, '@ @') + '\n');
    };
    try {
      const done = await run(write);
      if (!res.writableEnded && !res.destroyed) res.write('@@done ' + JSON.stringify({ ok: true, ...done }) + '\n');
    } catch (err) {
      const extra = onError(err) || {};
      if (!res.writableEnded && !res.destroyed) res.write('@@error ' + JSON.stringify({ ok: false, error: err?.message || String(err), ...extra }) + '\n');
    } finally {
      res.end();
    }
  }

  // ---- handlers ----

  function state() {
    const init = isClientInitialized();
    const c = init ? loadConfig({ optional: true }) : null;
    const access = gateAccess();
    return {
      initialized: Boolean(c),
      gateAccess: access,
      // Not elevated on Windows, but this computer is in its own machine list: the UI reaches its
      // gate through a manage session like any other machine, so nothing needs elevation.
      gateViaSelf: access === 'denied' && Boolean(c && getMachine(c.machineId)),
      setupRequired: !c && access !== 'denied',
      hasAdminKey: fs.existsSync(keyPaths().adminPem),
      locked: isLocked(),
      lockAt: admin ? lastManage + lockMs : null,
      lockMs,
      idleMs,
      machineId: c?.machineId || null,
      name: c?.name || null,
      os: osName,
      version: VERSION,
      features: { overview: true, update: true, restore: true },
    };
  }

  async function unlock(pass) {
    if (typeof pass !== 'string' || !pass) throw new HttpError(400, 'passphrase required', 'bad_request');
    const run = async () => {
      let next;
      try {
        next = await unlockAdmin(pass);
      } catch (err) {
        if (/wrong passphrase/i.test(err.message)) {
          await new Promise((r) => setTimeout(r, 500));
          throw new HttpError(403, 'Wrong management passphrase', 'bad_passphrase');
        }
        throw new HttpError(409, err.message, 'not_initialized');
      }
      const old = admin;
      admin = next;
      lastManage = Date.now();
      if (old) await old.close().catch(() => {});
    };
    const p = unlockChain.then(run, run);
    unlockChain = p.catch(() => {});
    await p;
    return state();
  }

  async function probe(m) {
    const out = {
      online: false, ok: false, hello: null, status: null, error: null, errorCode: null, errorHost: null,
      statusError: null, statusErrorCode: null, ms: 0, route: null, lastSeen: null,
    };
    const t0 = Date.now();
    try {
      const h = await oneShot(m, 'hello', null, { timeoutMs: replyTimeoutMs(m, LIVE_TIMEOUT_MS) });
      out.online = true;
      if (h && h.ok === false) {
        out.error = String(h.error || 'hello refused');
        out.errorCode = 'refused_by_gate';
      } else {
        out.ok = true;
        out.hello = h;
        if (h?.os === 'windows' && h.desktop && !h.desktop.available) h.desktop.hint ??= null;
      }
    } catch (err) {
      out.error = err?.message || String(err);
      out.errorCode = classifyConn(out.error) || 'unknown';
    }
    out.ms = Date.now() - t0;
    if (out.ok) {
      try {
        const s = await oneShot(m, 'status', null, { timeoutMs: replyTimeoutMs(m, LIVE_TIMEOUT_MS) });
        if (s && s.ok === false) {
          out.statusError = String(s.error || 'status refused');
          out.statusErrorCode = 'refused_by_gate';
        } else out.status = s;
      } catch (err) {
        out.statusError = err?.message || String(err);
        out.statusErrorCode = classifyConn(out.statusError) || 'unknown';
      }
    }
    try {
      const st = loadState();
      const idx = st.routes[m.id];
      if (Number.isInteger(idx) && m.routes?.[idx]) out.route = routeLabel(m.routes[idx]);
      out.lastSeen = st.lastSeen[m.id] || null;
    } catch { /* state is a cache */ }
    if (m.transport === 'local') out.route = 'local';
    if (out.error && out.errorCode !== 'refused_by_gate') out.errorHost = connHost(out.error, out.route || routeLabelOf(m));
    return out;
  }

  async function machines(url) {
    const c = loadConfig({ optional: true });
    let list = loadMachines().machines;
    const only = url.searchParams.get('id');
    if (only) list = list.filter((m) => m.id === only);
    const live = url.searchParams.get('live') !== '0';
    const out = await Promise.all(list.map(async (m) => {
      const pm = publicMachine(m, c?.machineId);
      if (live) pm.live = await probe(m);
      return pm;
    }));
    return { machines: out, selfId: c?.machineId || null };
  }

  async function policy(id) {
    const r = await withManage(id, async (call) => {
      const info = await call('info');
      const peers = asArray(await call('peers.list'), 'peers');
      const notes = notesText(await call('notes.get'));
      return { info, peers, notes };
    });
    cachePeers(id, r.peers);
    const m = getMachine(id);
    const local = id === loadConfig()?.machineId && gateAccess() === 'ok';
    r.info.fixedPaths ??= local ? { core: corePaths(), startup: startupPaths() } : null;
    r.info.lastAutoCheck ??= local ? localAutoCheck() : null;
    if (r.info.desktop && r.info.os === 'windows' && !r.info.desktop.available) r.info.desktop.hint ??= null;
    return { machine: { id, name: m?.name, os: m?.os }, ...r, selfPeers: selfPeerIds(r.peers) };
  }

  // ---- GET /api/overview ----

  /**
   * Contact one machine for the overview: manage session, `info`, `peers.list`, then best
   * effort "last active" lookups. Never throws: failures come back as `{ok:false, error}`.
   */
  async function overviewMachine(m, { sock, activity, own }) {
    const t0 = Date.now();
    const limitMs = replyTimeoutMs(m, overviewTimeoutMs) + routeFallbackMs(m);
    const deadline = t0 + limitMs;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(`${m.id} did not answer within ${limitMs} ms`);
        e.overviewTimeout = true;
        reject(e);
      }, limitMs);
    });
    timeout.catch(() => {});
    let session = null;
    let opening = null;
    try {
      opening = openSession(m, sock, limitMs);
      session = await Promise.race([opening, timeout]);
      const call = (method, params) => Promise.race([session.call(method, params), timeout]);
      const info = await call('info');
      const rawPeers = asArray(await call('peers.list'), 'peers').filter((p) => p && typeof p.id === 'string');
      const fetchedAt = new Date().toISOString();
      const selfPeers = selfPeerIds(rawPeers, own);
      const peers = rawPeers.map(shapePeer);
      const bodies = Object.fromEntries(rawPeers.map((p) => [p.id, peerKeyBodies(p)]));
      if (activity && Date.now() < deadline) {
        // Not suspended first, then list order; at most ACTIVITY_LOOKUPS. Best effort: a
        // failure or the time limit leaves `lastActive: null` and the machine still counts.
        const chosen = [...peers.filter((p) => !p.suspended), ...peers.filter((p) => p.suspended)].slice(0, ACTIVITY_LOOKUPS);
        await Promise.all(chosen.map(async (p) => {
          const mine = selfPeers.includes(p.id);
          try {
            // Our own peer: skip the "manage session" entries this very refresh writes.
            const r = await call('logs.query', { peer: p.id, limit: mine ? 10 : 1 });
            const e = asArray(r, 'entries').find((x) => !(mine && x?.tool === 'connect' && x?.cap === 'manage'));
            if (e?.ts) p.lastActive = String(e.ts);
          } catch { /* best effort */ }
        }));
      }
      return { ok: true, ms: Date.now() - t0, fetchedAt, info: overviewInfo(info), selfPeers, peers, bodies, rawPeers };
    } catch (err) {
      if (!session && opening) opening.then((s) => s.close(), () => {});
      return { ok: false, ms: Date.now() - t0, error: machineError(err, m, limitMs) };
    } finally {
      clearTimeout(timer);
      session?.close();
    }
  }

  async function runOverview({ list, all, sock, activity, selfId, config }) {
    const gen = lockGen;
    const gens0 = new Map(list.map((m) => [m.id, writeGen(m.id)]));
    const own = ownKeyBodies();
    const fetched = await pool(list, list.length > OVERVIEW_POOL_ABOVE ? OVERVIEW_POOL : list.length || 1, (m) => overviewMachine(m, { sock, activity, own }));
    if (gen !== lockGen || !admin) throw new HttpError(423, 'The admin key was locked while the overview was loading.', 'locked');
    const fresh = new Map();
    list.forEach((m, i) => {
      const r = fetched[i];
      fresh.set(m.id, r);
      if (r.ok && gens0.get(m.id) === writeGen(m.id)) {
        lastGood.set(m.id, { fetchedAt: r.fetchedAt, info: r.info, selfPeers: r.selfPeers, peers: r.peers, bodies: r.bodies });
        // Raw entries (with key lines) for /api/known-peers, which the grant dialog opens next.
        cachePeers(m.id, r.rawPeers);
      }
    });

    // Identities over every machine: fresh data, else the last good copy.
    const entries = [];
    for (const m of all) {
      const r = fresh.get(m.id);
      const src = r?.ok ? r : lastGood.get(m.id);
      if (!src) continue;
      for (const p of src.peers) entries.push({ machineId: m.id, peer: p, bodies: src.bodies[p.id] || [], lastActive: p.lastActive });
    }
    const keys = readClientKeys();
    const { identities, of } = buildIdentities(entries, {
      own, ownKeys: keys, selfId, selfName: config?.name || null, machineIds: all.map((m) => m.id),
    });
    const decorate = (machineId, peers) => peers.map((p) => {
      const ident = of(machineId, p.id);
      const { lastActive, ...rest } = p;
      return { ...rest, identity: ident?.identity ?? null, kind: ident?.kind ?? 'outside', kindBy: ident?.kindBy ?? null, machineId: ident?.machineId ?? null, lastActive };
    });

    const machinesOut = list.map((m) => {
      const r = fresh.get(m.id);
      const base = { id: m.id, name: m.name || m.id, os: m.os || null, self: m.id === selfId, ok: r.ok, ms: r.ms };
      if (r.ok) return { ...base, fetchedAt: r.fetchedAt, info: r.info, selfPeers: r.selfPeers, peers: decorate(m.id, r.peers) };
      const out = { ...base, error: r.error, info: null, selfPeers: [], peers: null };
      const s = lastGood.get(m.id);
      if (s) out.stale = { fetchedAt: s.fetchedAt, info: s.info, selfPeers: s.selfPeers, peers: decorate(m.id, s.peers) };
      return out;
    });
    return {
      generatedAt: new Date().toISOString(),
      selfId,
      partial: machinesOut.some((m) => !m.ok),
      machines: machinesOut,
      identities,
    };
  }

  async function overview(url) {
    const passive = url.searchParams.get('passive') === '1';
    const sock = requireAdmin({ passive });
    const config = loadConfig({ optional: true });
    if (!config) throw new HttpError(409, 'This computer is not set up yet; run `bunshin init`.', 'not_initialized');
    const all = loadMachines().machines;
    const rawId = url.searchParams.get('id');
    let list = all;
    if (rawId !== null) {
      const id = idParam(rawId, 'machine id');
      list = all.filter((m) => m.id === id);
      if (!list.length) throw new HttpError(404, `Unknown machine ${id}`, 'not_found');
    }
    const activity = url.searchParams.get('activity') !== '0';
    // lockGen: after a lock and a quick unlock, a request must not join a run that started
    // before the lock (that run ends in 423 because the key it used is gone).
    const key = `${rawId ?? '*'}|${activity ? 1 : 0}|${writeSeq}|${lockGen}`;
    let run = overviewRuns.get(key);
    if (!run) {
      run = runOverview({ list, all, sock, activity, selfId: config.machineId || null, config })
        .finally(() => overviewRuns.delete(key));
      overviewRuns.set(key, run);
    }
    const r = await run;
    if (!passive && admin) lastManage = Date.now();
    return r;
  }

  async function putPeer(id, peerId, req) {
    const body = await jsonBody(req);
    const patch = validatePeerPatch(body);
    // force: the gate refuses a change that leaves nobody able to manage it unless forced.
    // id first: audit summaries that store the params cut short still name the visitor.
    const params = { peer: { id: peerId, ...patch }, ...(body.force === true ? { force: true } : {}) };
    const peer = await withManage(id, (call) => call('peers.upsert', params));
    peerCache.delete(id);
    return { peer };
  }

  async function deletePeer(id, peerId, url) {
    const force = url.searchParams.get('force') === '1';
    const r = await withManage(id, (call) => call('peers.remove', force ? { id: peerId, force: true } : { id: peerId }));
    peerCache.delete(id);
    return { ok: r?.ok !== false, result: r };
  }

  async function suspendAll(id, req) {
    const b = await jsonBody(req);
    if (b.includeSelf !== undefined && typeof b.includeSelf !== 'boolean') throw new HttpError(400, 'includeSelf must be boolean', 'bad_request');
    const cutSelfAi = b.includeSelfAi === true && b.includeSelf !== true;
    const r = await withManage(id, async (call) => {
      const peers = asArray(await call('peers.list'), 'peers');
      const except = b.includeSelf ? [] : selfPeerIds(peers);
      const res = await call('peers.suspendAll', b.includeSelf ? { includeSelf: true } : { except });
      const kept = Array.isArray(res?.kept) ? res.kept : except;
      // Our own peer keeps its manage cap (otherwise nobody could resume the others from
      // here); its other caps can be cut with an expired `until`, undone in the 权限 page.
      if (cutSelfAi) {
        const now = new Date().toISOString();
        const until = Object.fromEntries(CAPS.filter((c) => c !== 'manage').map((c) => [c, now]));
        for (const pid of kept) await call('peers.upsert', { peer: { id: pid, until } });
      }
      return { count: countOf(res), kept, selfAiCut: cutSelfAi };
    });
    peerCache.delete(id);
    return r;
  }

  async function putFeatures(id, req) {
    const b = await jsonBody(req);
    const features = validateFeatures(b.features ?? b);
    const r = await withManage(id, (call) => call('features.set', { features }));
    return { features: r?.features && typeof r.features === 'object' ? r.features : r, applied: r?.applied ?? null };
  }

  async function putNotes(id, req) {
    const b = await jsonBody(req);
    if (typeof b.content !== 'string') throw new HttpError(400, 'content must be a string', 'bad_request');
    if (b.content.length > 512 * 1024) throw new HttpError(400, 'Notes are too long (max 512 KB)', 'bad_request');
    await withManage(id, (call) => call('notes.set', { content: b.content }));
    return { ok: true };
  }

  async function logs(id, url) {
    const passive = url.searchParams.get('passive') === '1';
    const params = {};
    for (const k of ['since', 'until', 'peer', 'q']) {
      const v = url.searchParams.get(k);
      if (v) params[k] = v;
    }
    const lim = Number(url.searchParams.get('limit') || 200);
    params.limit = Number.isInteger(lim) && lim > 0 ? Math.min(lim, 5000) : 200;
    if (params.peer && !ID_RE.test(params.peer)) throw new HttpError(400, 'Invalid peer id', 'bad_request');
    const r = await withManage(id, (call) => call('logs.query', params), { passive });
    const names = peerNames.get(id);
    return { entries: asArray(r, 'entries').map((e) => (e && typeof e === 'object' ? { ...e, reasonCode: logReasonCode(e.error) } : e)),
      ...(names?.size ? { names: Object.fromEntries(names) } : {}) };
  }

  async function knownPeers() {
    requireAdmin();
    const c = loadConfig({ optional: true });
    const own = readClientKeys();
    const ownBodies = ownKeyBodies();
    const errors = {};
    const machinesList = loadMachines().machines;
    const fetched = await Promise.all(machinesList.map(async (m) => {
      const cached = peerCache.get(m.id);
      if (cached && Date.now() - cached.t < PEER_CACHE_MS) return [m.id, cached.peers];
      try {
        const peers = asArray(await withManage(m.id, (call) => call('peers.list')), 'peers');
        cachePeers(m.id, peers);
        return [m.id, peers];
      } catch (err) {
        if (err instanceof HttpError && err.code === 'locked') throw err;
        const e = machineError(err, m, MANAGE_TIMEOUT_MS);
        errors[m.id] = { code: e.code, message: e.message };
        return [m.id, []];
      }
    }));
    const entries = [];
    for (const [mid, peers] of fetched) {
      for (const p of peers) {
        if (!p || typeof p.id !== 'string') continue;
        const bodies = peerKeyBodies(p);
        if (bodies.length) entries.push({ machineId: mid, peer: p, bodies });
      }
    }
    const hasOwn = Boolean(c && (own.ai || own.admin));
    const { identities } = buildIdentities(entries, {
      own: hasOwn ? ownBodies : new Set(), ownKeys: own, selfId: c?.machineId || null, selfName: c?.name || null,
      machineIds: machinesList.map((m) => m.id), withKeyLines: true,
    });
    const peers = identities.map(({ lastActive, ...i }) => ({ ...i, self: i.kind === 'master' }));
    return { peers, errors };
  }

  async function push(req, res) {
    const sock = requireAdmin();
    const opts = parsePushBody(await jsonBody(req));
    const { mod, reason } = await lazyModule('../ops/push.js');
    if (!mod?.pushMachine) throw new HttpError(501, `Push is not available: ${reason || 'pushMachine missing'}`, 'unavailable');
    let step = 0;
    try {
      await stream(res, async (write) => {
        const progress = (line) => {
          for (const l of String(typeof line === 'string' ? line : JSON.stringify(line)).split(/\r?\n/)) {
            const n = pushStep(l);
            if (n) step = n;
          }
          write(line);
        };
        const r = await mod.pushMachine({ ...opts, agentSock: sock }, progress);
        return { machine: r?.machine ? publicMachine(r.machine) : null };
      }, (err) => {
        const msg = err?.message || String(err);
        const net = classifyConn(msg);
        const code = net && net !== 'unknown' ? net : /already (exists|in use|registered)/i.test(msg) ? 'exists' : 'failed';
        const why = code === 'failed' ? pushReason(msg) : null;
        return { code, step, ...(why || {}) };
      });
    } finally {
      lastManage = Date.now();
    }
  }

  async function pair(req) {
    const sock = requireAdmin();
    const b = await jsonBody(req);
    const kind = b.kind ?? 'join';
    const ttlSec = b.ttlSec === undefined ? 600 : Number(b.ttlSec);
    if (!['join', 'accessor'].includes(kind) || !Number.isInteger(ttlSec) || ttlSec < 60 || ttlSec > 86400) {
      throw new HttpError(400, 'Expected join or accessor and ttlSec from 60 to 86400', 'bad_request');
    }
    if (b.caps !== undefined) {
      if (kind !== 'accessor' || Array.isArray(b.caps)) throw new HttpError(400, 'caps requires an accessor preset or capability map', 'bad_request');
      validatePeerPatch({ caps: b.caps });
    }
    const ops = await import('../ops/pair.js');
    const baseUrl = b.baseUrl;
    try { ops.installBase(baseUrl); } catch (err) { throw new HttpError(400, err.message, 'bad_request'); }
    const config = loadConfig();
    const self = getMachine(config.machineId);
    if (!self || gateAccess() === 'ok') {
      try {
        return await ops.createPair({ ttlSec, accessor: kind === 'accessor', agentSock: sock, caps: b.caps, baseUrl: b.baseUrl });
      } catch (err) { throw new HttpError(400, err.message, 'failed'); }
    }
    if (kind === 'accessor') {
      let hello;
      try {
        hello = await oneShot(self, 'hello', null, { key: 'admin', agentSock: sock, timeoutMs: replyTimeoutMs(self, LIVE_TIMEOUT_MS) });
      } catch (err) { throw manageError(err, self); }
      if (!hello.ok || hello.machineId !== self.id) throw new HttpError(409, hello.error || 'Self route reaches a different machine', 'rejected');
      if (!hello.supports?.includes('accessor')) throw new HttpError(409, 'Gate does not support accessor codes', 'unavailable', { reason: 'too_old' });
    }
    const route = self.routes?.find((r) => !r.jump && !r.via);
    const sshd = ops.localSshd();
    const user = route?.user || sshd.user;
    const description = {
      id: config.machineId, name: config.name, os: config.os, keys: readClientKeys(), hostKey: self.hostKey || sshd.hostKey,
      routes: ops.reachableAddresses().map((host) => ({ host, port: route?.port || sshd.port, user })),
    };
    let master;
    try { master = ops.pairMasterInfo(description); } catch (err) { throw new HttpError(409, err.message, 'failed'); }
    return withManage(self.id, async (call) => {
      const caps = kind === 'join' ? 'none' : b.caps ?? 'full';
      const secret = await call('pair.create', { kind, ttlSec, caps });
      try {
        if (kind === 'join') return { ...ops.buildPairCode(secret, master, { baseUrl: b.baseUrl }), kind };
        const { keys, ...target } = master;
        const code = encodeCode({ v: 1, k: 'a', t: secret.token, s: secret.seedB64, e: Math.floor(Date.parse(secret.expires) / 1000), m: { ...target, user } });
        decodeCode(code); // Reject an incomplete or expired response before handing it to the user.
        return { kind, code, expires: secret.expires, commands: ops.pairCommands(code, { baseUrl: b.baseUrl, accessor: true }) };
      } catch (err) {
        await call('pair.cancel', { token: secret.token });
        throw err;
      }
    });
  }

  async function pendingPairs(token) {
    requireAdmin();
    if (token !== undefined && !TOKEN_RE.test(token)) throw new HttpError(400, 'Invalid pairing token', 'bad_request');
    const self = getMachine(loadConfig().machineId);
    if (self && gateAccess() !== 'ok') return withManage(self.id, async (call) => token
      ? call('pair.cancel', { token }) : { pairs: asArray(await call('pair.list'), 'pairs') });
    if (gateAccess() === 'denied') throw new HttpError(403, 'Gate data requires elevation', 'gate_denied');
    if (!token) return { pairs: pairList() };
    const ok = removePair(token);
    if (ok) syncAuthorizedKeys();
    return { ok };
  }

  async function saveMachine(req, existingId) {
    requireAdmin();
    const b = await jsonBody(req);
    const id = existingId ?? b.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new HttpError(400, 'Invalid machine id', 'bad_request');
    if (existingId) machineOr404(id);
    else if (getMachine(id)) throw new HttpError(409, 'Machine already exists', 'exists');
    if (!Array.isArray(b.routes) || !b.routes.length) throw new HttpError(400, 'routes must be a nonempty array', 'bad_request');
    const patch = { id };
    for (const k of ['name', 'os', 'notes', 'hostKey']) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== 'string') throw new HttpError(400, k + ' must be a string', 'bad_request');
      patch[k] = b[k];
    }
    try {
      patch.routes = b.routes.map(validateRoute);
      for (const { via } of patch.routes) {
        if (!via) continue;
        const relay = getMachine(via);
        if (!relay || via === id || relay.routes?.some((r) => r.via)) throw new Error('A relay must be an existing machine reachable without another relay');
      }
      if (patch.routes.some((r) => r.via) && loadMachines().machines.some((m) => m.routes?.some((r) => r.via === id))) throw new Error('Other machines already use this machine as their relay');
      requireAdmin();
      const machine = upsertMachine(patch);
      noteWrite(id);
      peerCache.delete(id);
      lastGood.delete(id);
      return { machine: publicMachine(machine, loadConfig().machineId) };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, err.message, 'bad_request');
    }
  }

  async function propagate() {
    const agentSock = requireAdmin();
    const adminLine = readClientKeys().admin;
    const config = loadConfig();
    const self = adminKeyToSelfPeer(config);
    const results = [];
    for (const m of loadMachines().machines.filter((m) => m.id !== config.machineId)) {
      try { results.push(await adminKeyToMachine(m, { agentSock, adminLine })); }
      catch (err) { results.push({ id: m.id, ok: false, state: 'failed', peer: null, error: err.message, command: 'bunshin machine admin-key ' + m.id }); }
    }
    peerCache.clear();
    noteWrite(null);
    return { self, results };
  }

  async function setPassphrase(req) {
    const { passphrase } = await jsonBody(req);
    requireInit();
    if (fs.existsSync(keyPaths().adminPem)) throw new HttpError(409, 'Management key already exists', 'exists');
    if (typeof passphrase !== 'string' || !passphrase) throw new HttpError(400, 'passphrase required', 'bad_request');
    initClient({ passphrase });
    await unlock(passphrase);
    return propagate();
  }

  function gatewayLogs(url) {
    requireAdmin({ passive: url.searchParams.get('passive') === '1' });
    const { machine, tool, errors, since, limit = 200 } = Object.fromEntries(url.searchParams);
    if (!Number.isInteger(+limit) || +limit < 1 || +limit > 5000) throw new HttpError(400, 'limit must be 1..5000', 'bad_request');
    let start;
    try { if (since) start = sinceTime(since); } catch (err) { throw new HttpError(400, err.message, 'bad_request'); }
    return { entries: queryGatewayLog({ machine, tool, errors: errors === '1', since: start, limit: +limit }) };
  }

  async function jobs(id) {
    requireAdmin();
    const m = machineOr404(id);
    const conn = new Conn(m);
    try {
      const r = await conn.call('job_list', {}, { readOnly: true, timeoutMs: replyTimeoutMs(m, MANAGE_TIMEOUT_MS) });
      const text = r.content?.map((item) => item.text || '').join('\n') ?? '';
      if (r.isError) throw new HttpError(400, text, 'rejected');
      // The tool returns a human-readable table. Keep the original for version skew.
      const jobs = [];
      for (const line of text.split('\n')) {
        const row = /^(\S+)\s+(running|finished|stopped|unknown)(?: exit=(\S+))?\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
        if (row) jobs.push({ id: row[1], state: row[2], exitCode: /^-?\d+$/.test(row[3]) ? Number(row[3]) : null, started: row[4], peer: row[5], name: row[6] || '' });
      }
      return { jobs, text, defaultRetentionDays: 14 };
    } catch (err) { throw manageError(err, m); }
    finally { await conn.close(); }
  }

  async function uninstallHandler(req) {
    requireAdmin();
    const b = await jsonBody(req);
    if (typeof b.keepData !== 'boolean') throw new HttpError(400, 'Choose keepData explicitly', 'bad_request');
    const { uninstall } = await import('../ops/uninstall.js');
    requireAdmin();
    try { return await uninstall({ keepData: b.keepData }); }
    finally { await lock(); }
  }

  async function listForwards() {
    let mgr;
    try {
      mgr = await getForwards();
    } catch (err) {
      if (err instanceof HttpError && err.code === 'unavailable') return { available: false, reason: err.message, forwards: [] };
      throw err;
    }
    return { available: true, lifetime: 'ui-server', forwards: (await mgr.list()) || [] };
  }

  async function startForward(req) {
    requireAdmin();
    const b = await jsonBody(req);
    const id = String(b.machine || '');
    if (!ID_RE.test(id)) throw new HttpError(400, 'machine required', 'bad_request');
    const machine = machineOr404(id);
    const remotePort = Number(b.remotePort);
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) throw new HttpError(400, 'remotePort must be 1..65535', 'bad_request');
    let localPort;
    if (b.localPort !== undefined && b.localPort !== null && b.localPort !== '') {
      localPort = Number(b.localPort);
      if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new HttpError(400, 'localPort must be 1..65535', 'bad_request');
    }
    const mgr = await getForwards();
    try {
      const r = await mgr.start({ machine, remotePort, localPort });
      return { localPort: r?.localPort ?? localPort, machine: id, remotePort };
    } catch (err) {
      throw new HttpError(400, err?.message || String(err), 'failed');
    }
  }

  async function stopForward(raw) {
    requireAdmin();
    const localPort = Number(raw);
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new HttpError(400, 'Invalid port', 'bad_request');
    const mgr = await getForwards();
    if (!(await mgr.stop(localPort))) throw new HttpError(404, `No forward on local port ${localPort}`, 'not_found');
    return { ok: true };
  }

  function removeMachineHandler(id) {
    // Changes the machine list like POST /api/machines and PUT …/routes: needs the unlocked key.
    requireAdmin();
    machineOr404(id);
    removeMachine(id);
    peerCache.delete(id);
    lastGood.delete(id);
    return { ok: true };
  }

  async function backup(req, res) {
    requireAdmin();
    const b = await jsonBody(req);
    if (b.withKeys !== undefined && typeof b.withKeys !== 'boolean') throw new HttpError(400, 'withKeys must be boolean', 'bad_request');
    if (b.withKeys && (typeof b.passphrase !== 'string' || !b.passphrase)) throw new HttpError(400, 'passphrase required with keys', 'bad_request');
    const { mod, reason } = await lazyModule('../ops/backup.js');
    if (!mod?.createBackup) throw new HttpError(501, `Backup is not available: ${reason || 'createBackup missing'}`, 'unavailable');
    requireAdmin();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-ui-backup-'));
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
    const file = path.join(dir, `bunshin-backup-${stamp}.json.gz`);
    try {
      try {
        await mod.createBackup(file, { withKeys: b.withKeys === true, passphrase: b.passphrase });
      } catch (err) {
        if (/wrong passphrase/i.test(err.message)) throw new HttpError(403, err.message, 'bad_passphrase');
        throw new HttpError(500, err?.message || String(err), 'failed');
      }
      const data = fs.readFileSync(file);
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': data.length,
        'Content-Disposition': `attachment; filename="${path.basename(file)}"`,
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- restore (POST /api/restore) ----

  async function restore(req) {
    requireAdmin();
    const b = await jsonBody(req, RESTORE_MAX_BODY);
    if (typeof b.data !== 'string' || !b.data) throw new HttpError(400, 'data (base64 of the backup file) required', 'bad_request');
    if (b.passphrase !== undefined && b.passphrase !== null && typeof b.passphrase !== 'string') throw new HttpError(400, 'passphrase must be a string', 'bad_request');
    const passphrase = b.passphrase || undefined;
    const dryRun = b.dryRun !== false;
    const { mod, reason } = await lazyModule('../ops/backup.js');
    if (!mod?.restoreBackup || !mod?.readBackup) throw new HttpError(501, `Restore is not available: ${reason || 'restoreBackup missing'}`, 'unavailable');
    requireAdmin();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-ui-restore-'));
    const file = path.join(dir, 'backup.json.gz');
    try {
      fs.writeFileSync(file, Buffer.from(b.data, 'base64'), { mode: 0o600 });
      // A gzip check first: anything else is not a backup, whatever readBackup says about it.
      // Bounded, so a small file that unpacks to gigabytes is refused here, before readBackup
      // unpacks it again.
      try {
        zlib.gunzipSync(fs.readFileSync(file), { maxOutputLength: RESTORE_MAX_UNZIPPED });
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) throw new HttpError(400, `The backup unpacks to more than ${RESTORE_MAX_UNZIPPED / 1024 / 1024} MB`, 'bad_backup');
        throw new HttpError(400, 'Not a gzip file', 'bad_backup');
      }
      if (dryRun) {
        let plan;
        try {
          plan = typeof mod.planRestore === 'function'
            ? await mod.planRestore(file, { passphrase })
            : planRestoreLocal(file, { passphrase }, mod.readBackup);
        } catch (err) {
          throw restoreError(err);
        }
        const files = Array.isArray(plan.files) ? plan.files.map((f) => ({ rel: f.rel, state: f.state })) : null;
        const needsPassphrase = plan.needsPassphrase === true || (files === null && !passphrase);
        const counts = files ? { new: 0, same: 0, differs: 0 } : null;
        if (files) for (const f of files) if (counts[f.state] !== undefined) counts[f.state]++;
        return {
          dryRun: true, created: plan.created ?? null, bunshin: plan.bunshin ?? null, withKeys: Boolean(plan.withKeys),
          needsPassphrase, counts, files,
        };
      }
      let conflicts = [];
      let r;
      try {
        r = await mod.restoreBackup(file, {
          passphrase,
          confirm: (list) => {
            conflicts = list;
            return b.overwrite === true;
          },
        });
      } catch (err) {
        if (/Restore cancelled/.test(err?.message || '')) throw new HttpError(409, err.message, 'conflicts', { detail: { conflicts } });
        throw restoreError(err);
      }
      peerCache.clear();
      lastGood.clear();
      lastManage = Date.now();
      if (r.written?.includes('home/keys/admin.pem')) await lock();
      return { dryRun: false, ...r };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---- updates (GET/POST /api/update, POST /api/update/rollback, POST /api/machines/:id/update) ----

  async function updateModule() {
    const { mod, reason } = await lazyModule('../ops/update.js');
    if (!mod?.updateSelf) throw new HttpError(501, `Updating is not available: ${reason || 'updateSelf missing'}`, 'unavailable');
    return mod;
  }

  function requireInit() {
    if (!loadConfig({ optional: true })) throw new HttpError(409, 'This computer is not set up yet; run `bunshin init`.', 'not_initialized');
  }

  function localAutoCheck() {
    try {
      const { checked } = JSON.parse(fs.readFileSync(updateStateFile(), 'utf8'));
      return Number.isFinite(checked) ? new Date(checked).toISOString() : null;
    } catch { return null; } // First check has not run, or gate data requires elevation.
  }

  async function updateInfo(url) {
    requireInit();
    const check = url.searchParams.get('check') === '1';
    if (check) requireAdmin();
    const mod = await updateModule();
    const stamp = mod.readStamp?.() || null;
    const prev = path.join(rootDir(), 'app.prev');
    const canRollback = fs.existsSync(path.join(prev, 'bin', 'bunshin.mjs'));
    let previousVersion = null;
    if (canRollback) {
      try {
        previousVersion = JSON.parse(fs.readFileSync(path.join(prev, 'package.json'), 'utf8')).version || null;
      } catch { /* unknown */ }
    }
    let latest = null;
    if (check) {
      // The only outbound request of the UI server, and only on this click.
      try {
        const version = await mod.latestVersion();
        latest = { version, checkedAt: new Date().toISOString(), same: compareVersions(version, VERSION) <= 0 };
      } catch {
        latest = { error: 'unreachable' };
      }
    }
    return {
      lastAutoCheck: localAutoCheck(),
      version: VERSION,
      commit: stamp?.commit || null,
      source: stamp?.source || null,
      installedAt: stamp?.installed || null,
      canRollback,
      previousVersion,
      latest,
    };
  }

  async function updateSelfHandler(req, res) {
    requireInit();
    requireAdmin();
    req.resume();
    const mod = await updateModule();
    try {
      await stream(res, async (write) => {
        const r = await mod.updateSelf({ onProgress: write });
        return { version: r.version, previous: r.previous ?? null, commit: r.commit ?? null, warnings: r.warnings || [] };
      });
    } finally {
      lastManage = Date.now();
    }
  }

  async function updateMachineHandler(id, req, res) {
    requireInit();
    const machine = machineOr404(id);
    requireAdmin();
    req.resume();
    const mod = await updateModule();
    if (!mod.updateMachine) throw new HttpError(501, 'Updating other machines is not available in this build', 'unavailable');
    try {
      await stream(res, async (write) => {
        const r = await mod.updateMachine(id, { onProgress: write, timeoutMs: MACHINE_UPDATE_WAIT_MS });
        if (r.output) write(r.output);
        if (r.exitCode === 0) return { exitCode: 0 };
        let e;
        if (r.exitCode === null && r.state === 'running') {
          e = new Error(`The update on ${id} is still running (job ${r.jobId}).`);
          e.ui = { code: 'still_running' };
        } else {
          e = new Error(`The update on ${id} failed (exit ${r.exitCode ?? 'unknown'}, ${r.state}).`);
          e.ui = { code: 'failed', detail: { exitCode: r.exitCode ?? null } };
        }
        throw e;
      }, (err) => {
        if (err?.ui) return err.ui;
        const msg = err?.message || String(err);
        const miss = /missing: ([a-z, ]+)\. Nothing was uploaded/.exec(msg);
        if (miss) {
          const caps = miss[1].split(',').map((s) => s.trim()).filter(Boolean);
          return { code: 'no_permission', detail: { cap: caps[0], caps } };
        }
        if (err?.code === 'ECONNECT' || err?.code === 'ETIMEDOUT' || err?.code === 'EPROTO') {
          return { code: 'unreachable', net: classifyConn(msg) || 'unknown', detail: { net: classifyConn(msg) || 'unknown', host: connHost(msg, routeLabelOf(machine)) } };
        }
        if (msg.startsWith(`${id}: `)) return { code: 'unreachable', net: 'refused_by_gate', detail: { net: 'refused_by_gate', host: null } };
        return { code: 'failed', detail: { exitCode: null } };
      });
    } finally {
      lastManage = Date.now();
    }
  }

  async function rollbackHandler() {
    requireInit();
    requireAdmin();
    const mod = await updateModule();
    if (!mod.rollback) throw new HttpError(501, 'Rollback is not available in this build', 'unavailable');
    let r;
    try {
      r = await mod.rollback({});
    } catch (err) {
      const msg = err?.message || String(err);
      if (/No previous version/.test(msg)) throw new HttpError(409, msg, 'failed', { reason: 'no_previous' });
      throw new HttpError(500, msg, 'failed');
    }
    lastManage = Date.now();
    return { ok: true, version: r.version, warnings: r.warnings || [] };
  }

  // ---- router ----

  const M = '([^/]+)';
  const routes = [
    ['POST', /^\/api\/setup\/passphrase$/, (req) => setPassphrase(req)],
    ['POST', /^\/api\/admin-key$/, () => propagate()],
    ['GET', /^\/api\/gateway-logs$/, (req, res, url) => gatewayLogs(url)],
    ['GET', new RegExp(`^/api/machines/${M}/jobs$`), (req, res, url, m) => jobs(idParam(m[1], 'machine id'))],
    ['POST', /^\/api\/machines$/, (req) => saveMachine(req)],
    ['PUT', new RegExp(`^/api/machines/${M}/routes$`), (req, res, url, m) => saveMachine(req, idParam(m[1], 'machine id'))],
    ['GET', /^\/api\/pair$/, () => pendingPairs()],
    ['DELETE', /^\/api\/pair\/([^/]+)$/, (req, res, url, m) => pendingPairs(m[1])],
    ['POST', /^\/api\/uninstall$/, (req) => uninstallHandler(req)],
    ['GET', /^\/api\/state$/, () => state()],
    ['POST', /^\/api\/heartbeat$/, () => ({ ok: true, locked: isLocked(), lockAt: admin ? lastManage + lockMs : null })],
    ['POST', /^\/api\/unlock$/, async (req) => unlock((await jsonBody(req)).passphrase)],
    ['POST', /^\/api\/lock$/, async () => {
      await lock();
      return state();
    }],
    ['GET', /^\/api\/overview$/, (req, res, url) => overview(url)],
    ['GET', /^\/api\/machines$/, (req, res, url) => machines(url)],
    ['GET', new RegExp(`^/api/machines/${M}/policy$`), (req, res, url, m) => policy(idParam(m[1], 'machine id'))],
    ['PUT', new RegExp(`^/api/machines/${M}/peers/${M}$`), (req, res, url, m) => putPeer(idParam(m[1], 'machine id'), idParam(m[2], 'peer id'), req)],
    ['DELETE', new RegExp(`^/api/machines/${M}/peers/${M}$`), (req, res, url, m) => deletePeer(idParam(m[1], 'machine id'), idParam(m[2], 'peer id'), url)],
    ['POST', new RegExp(`^/api/machines/${M}/suspend-all$`), (req, res, url, m) => suspendAll(idParam(m[1], 'machine id'), req)],
    ['PUT', new RegExp(`^/api/machines/${M}/features$`), (req, res, url, m) => putFeatures(idParam(m[1], 'machine id'), req)],
    ['PUT', new RegExp(`^/api/machines/${M}/notes$`), (req, res, url, m) => putNotes(idParam(m[1], 'machine id'), req)],
    ['GET', new RegExp(`^/api/machines/${M}/logs$`), (req, res, url, m) => logs(idParam(m[1], 'machine id'), url)],
    ['POST', new RegExp(`^/api/machines/${M}/remove$`), (req, res, url, m) => removeMachineHandler(idParam(m[1], 'machine id'))],
    ['POST', new RegExp(`^/api/machines/${M}/update$`), (req, res, url, m) => updateMachineHandler(idParam(m[1], 'machine id'), req, res)],
    ['GET', /^\/api\/known-peers$/, () => knownPeers()],
    ['POST', /^\/api\/push$/, (req, res) => push(req, res)],
    ['POST', /^\/api\/pair$/, (req) => pair(req)],
    ['GET', /^\/api\/forwards$/, () => listForwards()],
    ['POST', /^\/api\/forwards$/, (req) => startForward(req)],
    ['DELETE', /^\/api\/forwards\/(\d+)$/, (req, res, url, m) => stopForward(m[1])],
    ['POST', /^\/api\/backup$/, (req, res) => backup(req, res)],
    ['POST', /^\/api\/restore$/, (req) => restore(req)],
    ['GET', /^\/api\/update$/, (req, res, url) => updateInfo(url)],
    ['POST', /^\/api\/update$/, (req, res) => updateSelfHandler(req, res)],
    ['POST', /^\/api\/update\/rollback$/, () => rollbackHandler()],
  ];

  async function handle(req, res, url) {
    try {
      const pathname = url.pathname;
      let matchedPath = false;
      for (const [method, re, fn] of routes) {
        const m = re.exec(pathname);
        if (!m) continue;
        matchedPath = true;
        if (req.method !== method) continue;
        const writes = WRITE_ROUTES.test(`${method} ${pathname}`);
        let result;
        try {
          result = await fn(req, res, url, m);
        } finally {
          if (writes) noteWrite(/^\/api\/machines\//.test(pathname) ? safeDecode(m[1]) : null);
        }
        if (!res.headersSent) sendJson(res, 200, result ?? { ok: true });
        return;
      }
      req.resume();
      if (matchedPath) throw new HttpError(405, 'Method not allowed', 'bad_method');
      throw new HttpError(404, `Unknown API ${pathname}`, 'not_found');
    } catch (err) {
      req.resume();
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        const body = { error: err.message, code: err.code };
        if (err.reason) body.reason = err.reason;
        if (err.detail) body.detail = err.detail;
        sendJson(res, err.status, body);
        return;
      }
      if (err?.code === 'EBADJSON' || err?.code === 'ENOCLIENT') {
        sendJson(res, 409, { error: err.message, code: 'not_initialized' });
        return;
      }
      log(`ui api: ${err?.stack || err}`);
      sendJson(res, 500, { error: err?.message || String(err), code: 'internal' });
    }
  }

  async function close() {
    while (launches.length) dropLaunch(0);
    if (forwards) {
      try {
        if (typeof forwards.closeAll === 'function') await forwards.closeAll();
        else for (const f of (await forwards.list()) || []) await forwards.stop(f?.localPort ?? f);
      } catch { /* ignore */ }
    }
    await lock();
  }

  return { handle, issueLaunch, takeLaunch, checkAutoLock, lock, isLocked, close };
}
