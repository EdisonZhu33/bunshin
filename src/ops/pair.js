// Pairing codes (DESIGN §9.2): `pair create` on the master, `pair join` on the new machine; and
// accessor codes (`pair create --accessor` on the machine to be accessed, `pair join` on the
// machine that runs the AI), which need neither sshd nor a gate on the joining side.

import fs from 'node:fs';
import path from 'node:path';
import { isWindows, osName } from '../core/platform.js';
import { getMachine, isClientInitialized, loadConfig, readClientKeys, upsertMachine, validateRoute } from '../core/clientstore.js';
import { gatePaths, getPair, getPeer, initGate, loadGate, loadPeers, removePair, upsertPeer } from '../core/gatestore.js';
import { createPair as createGatePair } from '../gate/manage.js';
import { syncAuthorizedKeys } from '../core/authkeys.js';
import { decodeCode, encodeCode } from '../core/pairing.js';
import { keyFromSeed, parsePublicLine } from '../core/keys.js';
import { startAgent } from '../core/agent.js';
import { oneShot } from '../core/ssh.js';
import { openManage, unlockAdmin } from '../core/manage-client.js';
import { appendAudit } from '../core/log.js';
import { presetCaps, timeMs } from '../core/policy.js';
import { canWriteDir, elevationHint, gateAccessState, gateDeniedText } from './gate-access.js';
import { localSshd, reachableAddresses, sshdConfigPort } from './sshd-info.js';
import { initWithoutAdmin } from './init.js';

export { localSshd, reachableAddresses, sshdConfigPort };

/** Where the one-liners download the installers from (BUNSHIN_INSTALL_BASE / --base-url override). */
export const RAW_BASE = 'https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/install';
const DEFAULT_TTL_SEC = 600;
const MAX_TTL_SEC = 7 * 86400;

/** Printed by `pair create`, `pair join` and `push` when this machine has no management key. */
export const NO_ADMIN_WARNING = 'No management key yet: this machine will not be able to change permissions on the other side. Run "bunshin init" (sets a passphrase), then "bunshin machine admin-key <id>".';

/**
 * Base URL of the one-line installers: `baseUrl`, else BUNSHIN_INSTALL_BASE, else RAW_BASE.
 * The value ends up inside shell commands people paste, so anything but a plain http(s) URL
 * is refused.
 * @param {string} [baseUrl]
 */
export function installBase(baseUrl) {
  const raw = String(baseUrl || process.env.BUNSHIN_INSTALL_BASE || RAW_BASE).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[A-Za-z0-9._~:/?#[\]@!*+,=%-]+$/.test(raw)) {
    throw new Error(`Invalid installer base URL "${raw}" (expected http(s)://host/path without spaces or quotes)`);
  }
  return raw;
}

/**
 * Copy-paste commands for the other machine. `linux`, `windows` and `join` keep their meaning
 * (the UI reads them); `offline` is the alternative that downloads nothing.
 * @param {string} code
 * @param {{baseUrl?:string, accessor?:boolean}} [opts] accessor: commands for an accessor code
 *   (install the client part only, without sshd or a gate, then join)
 * @returns {{linux:string, windows:string, join:string, offline:string}}
 */
export function pairCommands(code, { baseUrl, accessor = false } = {}) {
  const base = installBase(baseUrl);
  // A non-default base is also handed to the installer, which fetches the app from the same place.
  const custom = base !== RAW_BASE;
  const join = `bunshin pair join ${code}`;
  if (accessor) {
    // The machine that joins with an accessor code only connects out (CONTRACTS §P): install.sh
    // without --gate and install.ps1 -ClientOnly ($cl=1 in the one-line form) set up the client
    // alone. install.sh joins afterwards; install.ps1 joins itself with the code in $c / -Pair
    // and refuses a join code in that mode.
    return {
      linux: `curl -fsSL ${base}/install.sh | ${custom ? `BUNSHIN_INSTALL_BASE=${base} ` : ''}sh && ~/.local/bin/bunshin pair join ${code}`,
      windows: `${custom ? `$env:BUNSHIN_INSTALL_BASE='${base}'; ` : ''}$c='${code}'; $cl=1; irm ${base}/install.ps1 | iex`,
      join,
      offline: [
        '不联网下载的做法：把 bunshin 文件夹拷到那台机器，在文件夹里运行：',
        `  Linux / macOS：sh install/install.sh --from-dir . && ~/.local/bin/bunshin pair join ${code}`,
        `  Windows（以管理员身份打开 PowerShell）：powershell -NoProfile -ExecutionPolicy Bypass -File install\\install.ps1 -FromDir . -ClientOnly -Pair ${code}`,
      ].join('\n'),
    };
  }
  return {
    linux: `curl -fsSL ${base}/install.sh | ${custom ? `BUNSHIN_INSTALL_BASE=${base} ` : ''}sh -s -- --pair ${code}`,
    windows: `${custom ? `$env:BUNSHIN_INSTALL_BASE='${base}'; ` : ''}$c='${code}'; irm ${base}/install.ps1 | iex`,
    join,
    offline: [
      '不联网下载的做法：把 bunshin 文件夹拷到新机器，在文件夹里运行：',
      `  Linux / macOS：sh install/install.sh --from-dir . --pair ${code}`,
      `  Windows（以管理员身份打开 PowerShell）：powershell -NoProfile -ExecutionPolicy Bypass -File install\\install.ps1 -FromDir . -Pair ${code}`,
    ].join('\n'),
  };
}

function expiryMs(secret) {
  const expMs = timeMs(secret?.expires);
  if (Number.isNaN(expMs)) throw new Error('pair.create returned no valid expiry');
  return expMs;
}

/** Routes for a pairing code: plain `{host, port, user}` only, never a jump host or a relay. */
function codeRoutes(routes) {
  return (routes || []).filter((r) => r && !r.jump && !r.via).map((r) => ({ host: r.host, port: r.port || 22, ...(r.user ? { user: r.user } : {}) }));
}

/**
 * Check what a pairing code needs from the master's description, before any token is created.
 * @param {{id:string, name:string, os:string, routes:object[], hostKey:string, keys:{ai?:string|null, admin?:string|null}}} master
 * @returns {object} the `m` part of the code
 */
export function pairMasterInfo(master) {
  const routes = codeRoutes(master.routes);
  if (!routes.length) throw new Error('No network address found for this machine; connect it to a LAN or Tailscale first.');
  if (!master.hostKey) throw new Error('No ed25519 SSH host key found for this machine; is the OpenSSH server installed?');
  const keys = {};
  if (master.keys?.ai) keys.ai = master.keys.ai;
  if (master.keys?.admin) keys.admin = master.keys.admin;
  if (!keys.ai && !keys.admin) throw new Error('This machine has no client keys; run `bunshin init` first.');
  return { id: master.id, name: master.name, os: master.os, routes, hostKey: master.hostKey, keys };
}

/**
 * Build a pairing code from a pair.create result and the master's description.
 * @param {{token:string, seedB64:string, expires:any}} secret
 * @param {{id:string, name:string, os:string, routes:object[], hostKey:string, keys:{ai?:string|null, admin?:string|null}}} master
 * @param {{baseUrl?:string}} [opts]
 * @returns {{code:string, commands:{linux:string, windows:string, join:string, offline:string}, expires:string}}
 */
export function buildPairCode(secret, master, { baseUrl } = {}) {
  const expMs = expiryMs(secret);
  const m = pairMasterInfo(master);
  const code = encodeCode({ v: 1, t: secret.token, s: secret.seedB64, e: Math.floor(expMs / 1000), m });
  return { code, commands: pairCommands(code, { baseUrl }), expires: new Date(expMs).toISOString() };
}

/**
 * Local pair.create (DESIGN §5.5 / §9.2) on this machine's gate: the gate's own createPair()
 * (token + seed, pairing record with the ephemeral public key, authorized_keys sync) plus an
 * audit entry, as the manage method would write.
 * @param {{ttlSec?:number, caps?:string|object, now?:number, kind?:'join'|'accessor'}} [opts]
 * @returns {{token:string, seedB64:string, expires:string, expiresEpoch:number}}
 */
export function pairCreateLocal({ ttlSec = DEFAULT_TTL_SEC, caps = 'none', now = Date.now(), kind } = {}) {
  const ttl = Math.round(Number(ttlSec));
  if (!Number.isFinite(ttl) || ttl < 60 || ttl > MAX_TTL_SEC) throw new Error(`Pairing code lifetime must be between 1 minute and 7 days (got ${ttlSec} s)`);
  const r = createGatePair({ ttlSec: ttl, caps, now, ...(kind ? { kind } : {}) });
  appendAudit({ peer: 'local', key: 'local', mode: 'manage', tool: 'pair.create', cap: 'manage', decision: 'auto', ok: true, ms: 0, summary: `expires ${r.expires}${kind === 'accessor' ? ' (accessor)' : ''}` });
  return r;
}

/** Drop a pairing record made by this process after a later step failed. */
function cancelLocal(token) {
  try {
    removePair(token);
    syncAuthorizedKeys();
  } catch { /* the record expires by itself */ }
}

/**
 * True when this process can really write the local gate data: the directory is not hidden
 * from it and a file can be created in the pairing directory. (`fs.access(dir, W_OK)` passes
 * for any directory on Windows, whatever its ACL.)
 */
function gateWritable() {
  return gateAccessState() !== 'denied' && canWriteDir(gatePaths().pair);
}

/**
 * Create an accessor code on this machine (the one that will be accessed): CONTRACTS §P.
 * @param {{ttlSec?:number, caps?:string|object, now?:number, baseUrl?:string}} opts
 */
function createAccessorPair({ ttlSec, caps = 'full', now, baseUrl }) {
  const state = gateAccessState();
  if (state === 'missing') throw new Error('This machine is not set up to be accessed yet (no gate data); run `bunshin gate init`, or the installer with the gate role, first.');
  if (state === 'denied' || !canWriteDir(gatePaths().pair)) {
    throw new Error(`${gateDeniedText()} An accessor code is created on the machine that will be accessed and needs write access to its gate data.`);
  }
  const gate = loadGate();
  const config = isClientInitialized() ? loadConfig({ optional: true }) : null;
  const self = config ? getMachine(config.machineId) : null;
  const sshd = localSshd();
  const selfRoute = self?.routes?.find((r) => !r.jump && !r.via) || null;
  const port = selfRoute?.port || sshd.port;
  const user = selfRoute?.user || sshd.user;
  const routes = reachableAddresses().map((host) => ({ host, port, user }));
  const hostKey = self?.hostKey || sshd.hostKey;
  if (!routes.length) throw new Error('No network address found for this machine; connect it to a LAN or Tailscale first.');
  if (!hostKey) throw new Error(`No ed25519 SSH host key at ${sshd.hostKeyFile}; install and start the OpenSSH server first.`);
  // The whole set is stored (missing = deny), and management is never handed out by a code.
  const grant = { ...presetCaps('none'), ...(typeof caps === 'string' ? presetCaps(caps) : caps), manage: 'deny' };
  const secret = pairCreateLocal({ ttlSec, caps: grant, now, kind: 'accessor' });
  let built;
  try {
    // A gate module that does not know `kind` would store a join record, and the other side
    // would then be registered as a machine of this one instead of as an accessor.
    if (getPair(secret.token)?.kind !== 'accessor') throw new Error('The gate code installed here cannot create accessor codes; update bunshin on this machine first.');
    const expMs = expiryMs(secret);
    const m = { id: gate.machineId, name: gate.name || gate.machineId, os: gate.os || osName, user, routes, hostKey };
    const code = encodeCode({ v: 1, t: secret.token, s: secret.seedB64, e: Math.floor(expMs / 1000), m, k: 'a' });
    built = { code, commands: pairCommands(code, { baseUrl, accessor: true }), expires: new Date(expMs).toISOString() };
  } catch (err) {
    cancelLocal(secret.token);
    throw err;
  }
  return { ...built, via: 'local', kind: 'accessor', caps: grant, warnings: [] };
}

/**
 * Create a pairing code on the master (DESIGN §9.2). When this process can write the local gate
 * data the token is created directly; otherwise through `manage pair.create` on this machine's
 * own machines.json entry (id = config.machineId) with the unlocked admin key. Everything the
 * code needs (keys, addresses, host key) is checked before a token exists, and a token whose
 * code could not be built is cancelled again.
 *
 * `accessor: true` creates an accessor code instead (CONTRACTS §P): run on the machine that
 * will be accessed; whoever joins with it becomes an accessor with `caps` (default full, never
 * manage) and nothing is registered on the joining machine.
 * @param {{ttlSec?:number, passphrase?:string|(()=>Promise<string>), agentSock?:string, now?:number,
 *          accessor?:boolean, caps?:string|object, baseUrl?:string}} [opts]
 * @returns {Promise<{code:string, commands:{linux:string, windows:string, join:string, offline:string}, expires:string,
 *          via:'local'|'manage', kind:'join'|'accessor', warnings:string[]}>}
 */
export async function createPair({ ttlSec = DEFAULT_TTL_SEC, passphrase, agentSock, now, accessor = false, caps, baseUrl } = {}) {
  installBase(baseUrl);
  if (accessor) return createAccessorPair({ ttlSec, caps, now, baseUrl });
  const config = loadConfig();
  const keys = readClientKeys();
  const self = getMachine(config.machineId);
  const sshd = localSshd();
  const selfRoute = self?.routes?.find((r) => !r.jump && !r.via) || null;
  const port = selfRoute?.port || sshd.port;
  const user = selfRoute?.user || sshd.user;
  const routes = reachableAddresses().map((host) => ({ host, port, user }));
  const hostKey = self?.hostKey || sshd.hostKey;
  const master = { id: config.machineId, name: config.name, os: config.os || osName, routes, hostKey, keys };
  pairMasterInfo(master);
  const warnings = keys.admin ? [] : [NO_ADMIN_WARNING];

  if (gateWritable()) {
    if (gateAccessState() === 'missing') initGate({ id: config.machineId, name: config.name });
    const secret = pairCreateLocal({ ttlSec, now });
    try {
      return { ...buildPairCode(secret, master, { baseUrl }), via: 'local', kind: 'join', warnings };
    } catch (err) {
      cancelLocal(secret.token);
      throw err;
    }
  }

  // The gate data is there but this terminal may not write it (Windows without elevation):
  // go through the gate itself, as the management key holder.
  if (!self) {
    throw new Error(`Cannot write the gate data here (${gatePaths().dir}) and this machine (${config.machineId}) is not in its own machine list, so the code cannot be created with the management key either: ${elevationHint()}, or run the installer again.`);
  }
  let unlocked = null;
  let sock = agentSock;
  if (!sock) {
    const pass = typeof passphrase === 'function' ? await passphrase() : passphrase;
    if (!pass) throw new Error(`The management passphrase is needed to create a pairing code from this terminal (or ${elevationHint()}).`);
    unlocked = await unlockAdmin(pass);
    sock = unlocked.sock;
  }
  let session;
  let token = null;
  try {
    session = await openManage(self, { agentSock: sock });
    const secret = await session.call('pair.create', { ttlSec, caps: 'none' });
    token = typeof secret?.token === 'string' ? secret.token : null;
    return { ...buildPairCode(secret, master, { baseUrl }), via: 'manage', kind: 'join', warnings };
  } catch (err) {
    if (token) {
      try {
        await session.call('pair.cancel', { token });
      } catch { /* the token expires by itself */ }
    }
    throw err;
  } finally {
    session?.close();
    await unlocked?.close();
  }
}

/** Same key material (type + base64) on both sides, comments ignored; both missing counts as equal. */
function sameKeyBody(a, b) {
  const body = (l) => (l ? String(l).trim().split(/\s+/).slice(0, 2).join(' ') : '');
  return body(a) === body(b);
}

function bareHostKey(line) {
  const k = parsePublicLine(line);
  return `${k.type} ${k.b64}`;
}

/**
 * Send `arg` to the pairing line of the machine described by a code, with the code's ephemeral
 * key (served from the in-process agent, never written to disk).
 */
async function sendPair(p, target, arg, { timeoutMs }) {
  const { privateKey, publicLine } = keyFromSeed(p.seed, 'bunshin:pair');
  const agent = await startAgent([{ privateKey, publicLine }]);
  const knownHosts = path.join(agent.dir, 'known_hosts');
  fs.writeFileSync(knownHosts, `bunshin-${target.id} ${target.hostKey}\n`, { mode: 0o600 });
  try {
    return await oneShot(target, 'pair', arg, { agentSock: agent.sock, knownHosts, pair: p.t, timeoutMs, controlMaster: false });
  } finally {
    await agent.close();
  }
}

function refused(what, reply) {
  const err = new Error(`${what}: ${reply?.error || 'no reply'}`);
  if (reply?.code) err.code = reply.code;
  return err;
}

/**
 * Join with an accessor code (CONTRACTS §P.2): this machine only connects out. It gets a client
 * home with an ai key when it has none (no passphrase asked), tells the target its id and ai
 * key over the pairing line, and adds the target to its own machine list with the host key
 * from the code. No gate, no sshd and no key of anyone else is set up here.
 */
async function joinAccessor(p, { onProgress, masterOverride, timeoutMs, replace }) {
  const m = p.m;
  onProgress(`配对码有效：用它可以访问 ${m.name || m.id}（${m.id}），${new Date(p.e * 1000).toLocaleString()} 前有效`);
  const hostKey = bareHostKey(m.hostKey);
  const routes = (m.routes || []).map((r) => validateRoute({ host: r.host, port: r.port || 22, user: r.user || m.user }));

  if (!isClientInitialized() || !readClientKeys().ai) {
    const r = initWithoutAdmin({});
    onProgress(`已创建本机的客户端目录（ID ${r.config.machineId}，只有 ai 密钥，没有管理密码）`);
  }
  const config = loadConfig();
  const own = readClientKeys();
  if (config.machineId === m.id) throw new Error(`This machine's id (${config.machineId}) is the same as the target's; give one of them another id (bunshin init --id <id>).`);
  const existing = getMachine(m.id);
  if (existing?.hostKey && existing.hostKey !== hostKey && !replace) {
    throw new Error(`Machine "${m.id}" is already in this machine's list with a different host key. If the machine was reinstalled, run the command again with --replace; otherwise remove or rename the existing entry first.`);
  }

  const target = { id: m.id, name: m.name || m.id, os: m.os || 'unknown', routes, hostKey, ...(masterOverride || {}) };
  onProgress(`连接 ${m.id}（${target.routes?.map((r) => `${r.host}:${r.port || 22}`).join('，') || 'local'}）…`);
  let reply;
  try {
    reply = await sendPair(p, target, { kind: 'accessor', id: config.machineId, name: config.name, os: osName, keys: { ai: own.ai } }, { timeoutMs });
  } catch (err) {
    throw new Error(`Could not reach ${m.id}: ${err.message}`);
  }
  if (!reply || reply.ok !== true) throw refused(`${m.id} refused the pairing`, reply);
  if (reply.kind !== 'accessor') throw new Error(`${m.id} answered as if this were a code for joining a master; update bunshin on ${m.id} and create a new code.`);

  // Only now, after the target accepted: the code's routes first, then what was there before.
  const same = (a, b) => a.host === b.host && (a.port || 22) === (b.port || 22) && (a.user || '') === (b.user || '');
  const keep = replace ? [] : (existing?.routes || []).filter((r) => !routes.some((x) => same(x, r)));
  const machine = upsertMachine({
    id: m.id,
    name: existing?.name && existing.name !== existing.id ? existing.name : (reply.machine?.name || m.name || m.id),
    os: reply.machine?.os || m.os || existing?.os || 'unknown',
    routes: [...routes, ...keep],
    hostKey,
  });
  onProgress(`已加入机器列表：${machine.id}（${machine.routes.map((r) => `${r.host}:${r.port}`).join('，')}）`);
  return { kind: 'accessor', machineId: config.machineId, targetId: m.id, targetName: machine.name, masterId: m.id, masterName: machine.name };
}

/**
 * Join with a pairing code.
 *
 * A join code (DESIGN §9.2 steps 1-5): set up the gate if needed, tell the master about this
 * machine over SSH with the code's ephemeral key, and only after the master accepted add it
 * here as a `full+manage` peer. A refused or failed join therefore leaves no access behind.
 * A peer that already exists under the master's id with other keys stops the join before the
 * master is contacted, unless `replace` is set.
 *
 * An accessor code: see joinAccessor().
 * @param {string} code
 * @param {{onProgress?:(msg:string)=>void, masterOverride?:object, timeoutMs?:number, now?:number, replace?:boolean}} [opts]
 *   masterOverride: merged into the machine object the code describes (tests: `{transport:'local', local:{...}}`).
 * @returns {Promise<{kind:'join'|'accessor', masterId:string, masterName:string, machineId:string, targetId?:string, targetName?:string}>}
 */
export async function joinPair(code, { onProgress = () => {}, masterOverride, timeoutMs = 30000, now, replace = false } = {}) {
  const p = decodeCode(code, now !== undefined ? { now } : {});
  if (p.kind === 'accessor' || p.k === 'a') return joinAccessor(p, { onProgress, masterOverride, timeoutMs, replace });
  const m = p.m;
  onProgress(`配对码有效：主控 ${m.name || m.id}（${m.id}），${new Date(p.e * 1000).toLocaleString()} 前有效`);

  // 1. Gate data (and the client home if present, for the id and our own keys).
  const state = gateAccessState();
  if (state === 'denied') throw new Error(gateDeniedText());
  const config = isClientInitialized() ? loadConfig() : null;
  let gate = state === 'ok' ? loadGate() : null;
  if (!gate) {
    gate = initGate(config ? { id: config.machineId, name: config.name } : {});
    onProgress(`已初始化守门程序：本机 ID ${gate.machineId}`);
  }
  if (gate.machineId === m.id) throw new Error(`This machine's id (${gate.machineId}) is the same as the master's; reinstall with --id <another id>.`);

  // 2. Nothing is written yet. What would stop the grant later is found now, before the master
  //    records this machine.
  const wanted = { ai: m.keys.ai || null, admin: m.keys.admin || null };
  const existing = getPeer(m.id);
  if (existing && !replace && !(sameKeyBody(existing.keys?.ai, wanted.ai) && sameKeyBody(existing.keys?.admin, wanted.admin))) {
    throw new Error(`A peer "${m.id}" already exists on this machine with different keys. If the master got new keys, run the command again with --replace; otherwise remove it first (bunshin peer remove ${m.id}).`);
  }
  for (const other of loadPeers().peers) {
    if (other.id === m.id) continue;
    for (const mine of [wanted.ai, wanted.admin]) {
      if (mine && [other.keys?.ai, other.keys?.admin].some((k) => k && sameKeyBody(k, mine))) {
        throw new Error(`The master's key is already registered on this machine as peer "${other.id}"; remove that peer first (bunshin peer remove ${other.id}).`);
      }
    }
  }
  const sshd = localSshd();
  if (!sshd.hostKey) throw new Error(`No ed25519 SSH host key at ${sshd.hostKeyFile}; install and start the OpenSSH server first.`);
  const own = config ? readClientKeys() : { ai: null, admin: null };
  if (config && !own.admin) onProgress(`注意：${NO_ADMIN_WARNING}`);

  // 3. Introduce this machine to the master with the ephemeral key.
  const arg = {
    id: gate.machineId,
    name: gate.name,
    os: osName,
    user: sshd.user,
    port: sshd.port,
    addresses: reachableAddresses(),
    hostKey: sshd.hostKey,
    keys: { ai: own.ai || null, admin: own.admin || null },
  };
  const master = { id: m.id, name: m.name || m.id, os: m.os || 'unknown', routes: m.routes, hostKey: m.hostKey, ...(masterOverride || {}) };
  onProgress(`连接主控（${master.routes?.map((r) => `${r.host}:${r.port || 22}`).join('，') || 'local'}）…`);
  let reply;
  try {
    reply = await sendPair(p, master, arg, { timeoutMs });
  } catch (err) {
    throw new Error(`Could not reach the master ${m.id}: ${err.message}`);
  }
  if (!reply || reply.ok !== true) throw refused('The master refused the pairing', reply);
  const masterId = reply.masterId || m.id;

  // 4. The master accepted: now it becomes a peer with full+manage here.
  try {
    upsertPeer({ id: m.id, name: m.name || m.id, keys: wanted, caps: 'full+manage', suspended: false, ...(existing ? {} : { note: 'added by pairing' }) });
    syncAuthorizedKeys();
  } catch (err) {
    throw new Error(`The master ${masterId} recorded this machine, but granting it access here failed: ${err.message}. Fix that, then run: bunshin peer add ${m.id} --ai-key "<the master's ai key>" --caps full+manage`);
  }
  onProgress(`已授权主控 ${m.id}（full+manage）`);
  onProgress(`配对成功：主控 ${masterId} 已记录本机 ${gate.machineId}`);
  return { kind: 'join', masterId, masterName: m.name || masterId, machineId: gate.machineId };
}

/** Default pairing lifetime in seconds. */
export { DEFAULT_TTL_SEC };

/** True on Windows (for callers that phrase hints). */
export const pairingOnWindows = isWindows;
