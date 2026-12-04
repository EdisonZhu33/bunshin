// Client home store (DESIGN §2.2): config.json, machines.json, known_hosts, keys, state.json.

import fs from 'node:fs';
import path from 'node:path';
import { homeDir, hostname, osName, isWindows } from './platform.js';
import { ensureDir, readJson, readText, writeJsonAtomic, writeTextAtomic } from './store.js';
import { generateAdminKey, generateAiKey, parsePublicLine } from './keys.js';
import { defaultMachineId, validateId } from './gatestore.js';

const OS_VALUES = ['windows', 'linux', 'macos', 'unknown'];

/** Paths inside HOME_B. */
export function clientPaths() {
  const dir = homeDir();
  return {
    dir,
    config: path.join(dir, 'config.json'),
    machines: path.join(dir, 'machines.json'),
    knownHosts: path.join(dir, 'known_hosts'),
    keys: path.join(dir, 'keys'),
    logs: path.join(dir, 'logs'),
    state: path.join(dir, 'state.json'),
    cm: path.join(dir, 'cm'),
  };
}

/** Key file paths inside HOME_B/keys. */
export function keyPaths() {
  const k = clientPaths().keys;
  return {
    ai: path.join(k, 'ai'),
    aiPub: path.join(k, 'ai.pub'),
    adminPem: path.join(k, 'admin.pem'),
    adminPub: path.join(k, 'admin.pub'),
  };
}

const dirOpts = () => (isWindows ? {} : { mode: 0o700 });

/** True when config.json exists. */
export function isClientInitialized() {
  return fs.existsSync(clientPaths().config);
}

/**
 * Load config.json. Throws (code 'ENOCLIENT') when missing unless `optional` (then null).
 * @param {{optional?:boolean}} [opts]
 */
export function loadConfig({ optional = false } = {}) {
  const c = readJson(clientPaths().config, null);
  if (!c && !optional) {
    const err = new Error('bunshin is not initialized on this machine (config.json missing); run `bunshin init`.');
    err.code = 'ENOCLIENT';
    throw err;
  }
  return c;
}

/** Write config.json atomically. */
export function saveConfig(c) {
  writeJsonAtomic(clientPaths().config, c, { mode: 0o600 });
}

/**
 * Create the client home (idempotent): dirs, config.json, ai key, admin key (needs
 * `passphrase` only when keys/admin.pem does not exist yet), machines.json, known_hosts.
 * @param {{id?:string, name?:string, passphrase?:string}} [opts]
 * @returns {{config:object, created:{config:boolean, ai:boolean, admin:boolean}}}
 */
export function initClient({ id, name, passphrase } = {}) {
  const p = clientPaths();
  const k = keyPaths();
  if (id !== undefined) validateId(id, 'machine id');
  if (!fs.existsSync(k.adminPem) && !passphrase) throw new Error('A management passphrase is required to create the admin key');
  ensureDir(p.dir, dirOpts());
  ensureDir(p.keys, dirOpts());
  ensureDir(p.logs, dirOpts());
  const created = { config: false, ai: false, admin: false };

  let config = readJson(p.config, null);
  if (!config) {
    config = { version: 1, machineId: id || defaultMachineId(), name: name || hostname(), os: osName, created: new Date().toISOString() };
    created.config = true;
    saveConfig(config);
  } else if ((id && config.machineId !== id) || (name && config.name !== name)) {
    if (id) config.machineId = id;
    if (name) config.name = name;
    saveConfig(config);
  }

  if (!fs.existsSync(k.ai)) {
    if (fs.existsSync(k.aiPub)) fs.unlinkSync(k.aiPub);
    generateAiKey(k.ai, `bunshin:${config.machineId}:ai`);
    created.ai = true;
  }
  if (!fs.existsSync(k.adminPem)) {
    const { pem, publicLine } = generateAdminKey(passphrase, `bunshin:${config.machineId}:admin`);
    writeTextAtomic(k.adminPem, pem, { mode: 0o600 });
    writeTextAtomic(k.adminPub, publicLine + '\n', { mode: 0o644 });
    created.admin = true;
  }
  if (!fs.existsSync(p.machines)) saveMachines({ version: 1, machines: [] });
  if (!fs.existsSync(p.knownHosts)) writeTextAtomic(p.knownHosts, '', { mode: 0o600 });
  return { config, created };
}

/** Public key lines of this client: {ai, admin} (null when missing). */
export function readClientKeys() {
  const k = keyPaths();
  const read = (f) => {
    const t = readText(f, '').trim();
    return t || null;
  };
  return { ai: read(k.aiPub), admin: read(k.adminPub) };
}

/** Load machines.json -> {version, machines:[]}. */
export function loadMachines() {
  const m = readJson(clientPaths().machines, { version: 1, machines: [] });
  if (!Array.isArray(m.machines)) m.machines = [];
  return m;
}

/** Write machines.json atomically (accepts {version, machines} or a bare array). */
export function saveMachines(m) {
  const obj = Array.isArray(m) ? { version: 1, machines: m } : { version: 1, ...m, machines: m.machines || [] };
  writeJsonAtomic(clientPaths().machines, obj, { mode: 0o600 });
}

/** Machine by id, or null. */
export function getMachine(id) {
  return loadMachines().machines.find((x) => x.id === id) || null;
}

const HOST_RE = /^[A-Za-z0-9_.:%[\]-]+$/;

/** Throw unless `r` is a usable route {host, port?, user?, jump?, via?}. Returns a normalized copy. */
export function validateRoute(r) {
  if (!r || typeof r !== 'object') throw new Error('route must be an object {host, port, user}');
  const host = String(r.host || '').trim();
  if (!host || host.startsWith('-') || !HOST_RE.test(host)) throw new Error(`Invalid route host "${r.host}"`);
  const port = r.port === undefined || r.port === null || r.port === '' ? 22 : Number(r.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid route port "${r.port}"`);
  const out = { host, port };
  if (r.user !== undefined && r.user !== null && r.user !== '') {
    const user = String(r.user);
    // No '/': `<user>@<host>` must never read as an ssh:// URI. ('@' and backslash stay allowed
    // for Windows logins such as alice@example.com or EXAMPLE\alice.)
    if (user.startsWith('-') || /[\x00-\x1f\x7f/]/.test(user) || user.length > 128) throw new Error(`Invalid route user "${r.user}"`);
    out.user = user;
  }
  if (r.jump) {
    const jump = String(r.jump).trim();
    if (jump.startsWith('-') || !/^[A-Za-z0-9_.:%@,[\]-]+$/.test(jump)) throw new Error(`Invalid jump host "${r.jump}"`);
    out.jump = jump;
  }
  if (r.via) {
    // `via`: another bunshin machine relays the TCP connection (its gate's `tcp` mode, `relay` cap).
    const via = String(r.via).trim();
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(via)) throw new Error(`Invalid relay machine id "${r.via}"`);
    if (out.jump) throw new Error('A route uses either jump (an ssh jump host) or via (a bunshin relay machine), not both');
    if (/[%[\]]/.test(host)) throw new Error(`Route host "${host}" cannot be used with via`);
    out.via = via;
  }
  return out;
}

/**
 * Create or update a machine (shallow merge by id). Validates id, os and routes. When `hostKey`
 * is given it is pinned in HOME_B/known_hosts.
 * @param {object} m
 * @returns {object} stored machine
 */
export function upsertMachine(m) {
  if (!m || typeof m !== 'object') throw new Error('machine object required');
  validateId(m.id, 'machine id');
  const data = loadMachines();
  const idx = data.machines.findIndex((x) => x.id === m.id);
  const base = idx >= 0 ? data.machines[idx] : { id: m.id, name: m.id, os: 'unknown', routes: [], hostKey: null, notes: '', added: new Date().toISOString() };
  const next = { ...base, ...m };
  if (!OS_VALUES.includes(next.os)) throw new Error(`Invalid os "${next.os}" (windows, linux, macos or unknown)`);
  if (next.transport !== 'local') {
    if (!Array.isArray(next.routes) || !next.routes.length) throw new Error(`Machine ${m.id} needs at least one route`);
    next.routes = next.routes.map(validateRoute);
  }
  if (next.hostKey) {
    const k = parsePublicLine(next.hostKey);
    next.hostKey = `${k.type} ${k.b64}`;
  }
  if (idx >= 0) data.machines[idx] = next;
  else data.machines.push(next);
  saveMachines(data);
  if (next.hostKey && next.transport !== 'local') pinHostKey(next.id, next.hostKey);
  return next;
}

/** Remove a machine, its known_hosts entry and remembered route. Returns true when it existed. */
export function removeMachine(id) {
  const data = loadMachines();
  const n = data.machines.length;
  data.machines = data.machines.filter((x) => x.id !== id);
  if (data.machines.length === n) return false;
  saveMachines(data);
  try {
    pinHostKey(id, null);
  } catch { /* ignore */ }
  const s = loadState();
  if (s.routes?.[id] !== undefined || s.lastSeen?.[id] !== undefined) {
    delete s.routes[id];
    delete s.lastSeen[id];
    saveState(s);
  }
  return true;
}

/**
 * Pin `hostKeyLine` for alias `bunshin-<machineId>` in HOME_B/known_hosts, replacing only that
 * alias's entries. `null` removes the entry. Accepts `type b64 [comment]` or `host type b64`.
 * @param {string} machineId
 * @param {string|null} hostKeyLine
 */
export function pinHostKey(machineId, hostKeyLine) {
  validateId(machineId, 'machine id');
  const file = clientPaths().knownHosts;
  const alias = `bunshin-${machineId}`;
  const old = readText(file, '');
  const kept = old.split(/\r?\n/).filter((l) => l.trim() && l.trim().split(/\s+/)[0] !== alias);
  if (hostKeyLine) {
    const k = parsePublicLine(hostKeyLine);
    kept.push(`${alias} ${k.type} ${k.b64}`);
  }
  ensureDir(clientPaths().dir, dirOpts());
  writeTextAtomic(file, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o600 });
}

/** Load state.json -> {routes:{}, lastSeen:{}}. */
export function loadState() {
  const s = readJson(clientPaths().state, { routes: {}, lastSeen: {} });
  s.routes = s.routes && typeof s.routes === 'object' ? s.routes : {};
  s.lastSeen = s.lastSeen && typeof s.lastSeen === 'object' ? s.lastSeen : {};
  return s;
}

/** Write state.json atomically. */
export function saveState(s) {
  writeJsonAtomic(clientPaths().state, s, { mode: 0o600 });
}
