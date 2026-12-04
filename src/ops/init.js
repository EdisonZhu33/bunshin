// Client home setup shared by `bunshin init` and the accessor branch of `pair join`: the home
// without a management key, this machine as its own machine and peer (`init --self`), and
// bringing a management key that was created later to the local self peer (CONTRACTS §I).

import fs from 'node:fs';
import { hostname, isWindows, launcherPath, osName, shellQuotePath } from '../core/platform.js';
import {
  clientPaths, getMachine, keyPaths, loadConfig, loadMachines, readClientKeys, removeMachine, saveConfig, saveMachines, upsertMachine,
} from '../core/clientstore.js';
import { defaultMachineId, getPeer, loadPeers, savePeers, upsertPeer, validateId } from '../core/gatestore.js';
import { syncAuthorizedKeys } from '../core/authkeys.js';
import { generateAiKey, parsePublicLine } from '../core/keys.js';
import { ensureDir, writeTextAtomic } from '../core/store.js';
import { gateAccessState, gateDeniedText } from './gate-access.js';
import { localSshd } from './sshd-info.js';

/** Fixed comment for a management key passed on a command line (nothing in it needs quoting). */
export const ADMIN_KEY_COMMENT = 'bunshin-admin';

/**
 * `<type> <base64> bunshin-admin` for a public key line: the body with a fixed comment, safe to
 * put between double quotes in sh, cmd and PowerShell.
 * @param {string} line
 */
export function adminKeyArg(line) {
  const k = parsePublicLine(line);
  return `${k.type} ${k.b64} ${ADMIN_KEY_COMMENT}`;
}

/** Same key material (type + base64), whatever the comment. */
function sameKey(a, b) {
  const body = (l) => String(l || '').trim().split(/\s+/).slice(0, 2).join(' ');
  return Boolean(a && b && body(a) === body(b));
}

/**
 * Client home without the admin key (same layout as core initClient): directories, config.json,
 * the ai key, machines.json and known_hosts. Idempotent.
 * @param {{id?:string, name?:string}} [opts]
 * @returns {{config:object, created:{config:boolean, ai:boolean, admin:boolean}}}
 */
export function initWithoutAdmin({ id, name } = {}) {
  const p = clientPaths();
  const k = keyPaths();
  if (id !== undefined) validateId(id, 'machine id');
  const dirOpts = isWindows ? {} : { mode: 0o700 };
  ensureDir(p.dir, dirOpts);
  ensureDir(p.keys, dirOpts);
  ensureDir(p.logs, dirOpts);
  const created = { config: false, ai: false, admin: false };
  let config = loadConfig({ optional: true });
  if (!config) {
    config = { version: 1, machineId: id || defaultMachineId(), name: name || hostname(), os: osName, created: new Date().toISOString() };
    saveConfig(config);
    created.config = true;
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
  if (!fs.existsSync(p.machines)) saveMachines({ version: 1, machines: [] });
  if (!fs.existsSync(p.knownHosts)) writeTextAtomic(p.knownHosts, '', { mode: 0o600 });
  return { config, created };
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * Add this machine to its own machines.json (route 127.0.0.1:<sshd port>) and, with a gate, its
 * own keys as a peer.
 *
 * An existing self peer keeps its caps, until, paths, suspended, expires and note: the owner may
 * have restricted or suspended the local AI on purpose, and running the installer again must not
 * hand everything back. Only keys that are missing are filled in. A new self peer gets
 * full+manage. When the machine id changed since the self entries were written, the old self
 * peer and the old machine entry are renamed (settings kept) instead of leaving them next to
 * fresh ones.
 * @param {object} config
 * @param {{port?:number}} [opts]
 * @returns {{machine:object, peer:boolean, peerCreated:boolean, renamedFrom:string|null, keyMismatch:string[]}}
 *   keyMismatch: key kinds for which the self peer holds another key than this client has now
 *   (left alone; `bunshin peer set` changes them)
 */
export function addSelf(config, { port } = {}) {
  const sshd = localSshd();
  if (!sshd.hostKey) throw new Error(`No ed25519 SSH host key at ${sshd.hostKeyFile}; install and start the OpenSSH server first.`);
  const id = config.machineId;
  const keys = readClientKeys();
  const gateState = gateAccessState();
  if (gateState === 'denied') throw new Error(gateDeniedText());

  // A self peer written under an earlier machine id: it holds this client's ai key.
  let renamedFrom = null;
  if (gateState === 'ok' && keys.ai) {
    const data = loadPeers();
    const old = data.peers.find((p) => p.id !== id && sameKey(p.keys?.ai, keys.ai));
    if (old) {
      if (data.peers.some((p) => p.id === id)) {
        // Both exist (an earlier run failed half way): the stale one would block the key.
        data.peers = data.peers.filter((p) => p !== old);
      } else {
        renamedFrom = old.id;
        if (!old.name || old.name === old.id) old.name = config.name;
        old.id = id;
      }
      savePeers(data);
    }
  }
  // The machine entry of the old self. Never touch anything when an entry for the current id
  // exists: the installers run `init --self` on every install and repair, and other entries on
  // the same computer (another account, a tunnel to a local port) share this sshd's host key and
  // a loopback route without being the self entry.
  let carried = null;
  if (!getMachine(id)) {
    const others = loadMachines().machines.filter((m) => m.id !== id && m.transport !== 'local');
    if (renamedFrom) {
      // The self peer was just renamed: its old id is the old machine entry's id.
      carried = others.find((m) => m.id === renamedFrom) || null;
    } else {
      // No self peer to go by (no gate, or none that holds this client's key): an entry that
      // looks exactly like what an earlier `init --self` wrote (only loopback routes to this
      // sshd's port as this user, with its host key). At most one is renamed.
      const ports = new Set([sshd.port, port].filter(Boolean).map(Number));
      const sameUser = (u) => (isWindows ? String(u || '').toLowerCase() === String(sshd.user || '').toLowerCase() : u === sshd.user);
      carried = others.find((m) => m.hostKey === sshd.hostKey && (m.routes || []).length > 0
        && m.routes.every((r) => LOOPBACK.has(r.host) && sameUser(r.user) && ports.has(Number(r.port || 22)))) || null;
      if (carried) renamedFrom = carried.id;
    }
    if (carried) removeMachine(carried.id);
  }
  const machine = upsertMachine({
    ...(carried?.notes ? { notes: carried.notes } : {}),
    ...(carried?.added ? { added: carried.added } : {}),
    id,
    name: config.name,
    os: osName,
    routes: [{ host: '127.0.0.1', port: port || sshd.port, user: sshd.user }],
    hostKey: sshd.hostKey,
  });

  let peer = false;
  let peerCreated = false;
  const keyMismatch = [];
  if (gateState === 'ok') {
    const existing = getPeer(id);
    if (!existing) {
      upsertPeer({ id, name: config.name, keys: { ai: keys.ai, admin: keys.admin }, caps: 'full+manage', suspended: false });
      peerCreated = true;
    } else {
      const fill = {};
      for (const kind of ['ai', 'admin']) {
        if (!keys[kind]) continue;
        if (!existing.keys?.[kind]) fill[kind] = keys[kind];
        else if (!sameKey(existing.keys[kind], keys[kind])) keyMismatch.push(kind);
      }
      if (Object.keys(fill).length) upsertPeer({ id, keys: fill });
    }
    syncAuthorizedKeys();
    peer = true;
  }
  return { machine, peer, peerCreated, renamedFrom, keyMismatch };
}

/**
 * The command that registers this client's management key on a gate by hand (run on that
 * machine, elevated on Windows).
 * @param {string} peerId the id that gate knows this machine by
 * @param {string} adminLine this client's admin.pub line
 * @param {{launcher?:string}} [opts]
 */
export function adminKeyCommand(peerId, adminLine, { launcher = 'bunshin' } = {}) {
  return `${launcher} peer set ${peerId} --admin-key "${adminKeyArg(adminLine)}"`;
}

/**
 * After `bunshin init` created the management key later than the rest (an install without a
 * passphrase): give it to this machine's own peer on the local gate, so the UI and `manage`
 * can manage this machine.
 * @param {object} config
 * @returns {{state:'updated'|'present'|'no-gate'|'no-self-peer'|'denied'|'no-key'|'mismatch', command?:string, error?:string}}
 *   'denied': the gate data cannot be written from this terminal; `command` is what to run in
 *   an elevated one.
 */
export function adminKeyToSelfPeer(config) {
  const keys = readClientKeys();
  if (!keys.admin) return { state: 'no-key' };
  const id = config.machineId;
  const command = adminKeyCommand(id, keys.admin, { launcher: shellQuotePath(launcherPath()) });
  const gateState = gateAccessState();
  if (gateState === 'missing') return { state: 'no-gate' };
  if (gateState === 'denied') return { state: 'denied', command };
  let peer;
  try {
    peer = getPeer(id);
  } catch (err) {
    return { state: 'denied', command, error: err.message };
  }
  if (!peer) return { state: 'no-self-peer' };
  if (peer.keys?.admin) return sameKey(peer.keys.admin, keys.admin) ? { state: 'present' } : { state: 'mismatch', command };
  try {
    upsertPeer({ id, keys: { admin: keys.admin } });
    syncAuthorizedKeys();
  } catch (err) {
    if (err.code === 'EACCES' || err.code === 'EPERM') return { state: 'denied', command, error: err.message };
    throw err;
  }
  return { state: 'updated' };
}
