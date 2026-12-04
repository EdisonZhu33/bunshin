// `manage` mode (DESIGN §5.5): line-delimited JSON-RPC over stdio for an admin key. Every
// mutation: atomic write -> syncAuthorizedKeys() -> audit entry (mode "manage", tool = method).
// Errors are JSON-RPC errors with an integer code: E_PARAMS, E_DENIED, E_APPLY.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { JsonRpcPeer } from '../core/mcp.js';
import { jsonLine } from '../core/jsonl.js';
import { VERSION } from '../core/version.js';
import { appDir, gateDir, osName } from '../core/platform.js';
import { readJson, writeJsonAtomic } from '../core/store.js';
import { CAPS, MODES, corePaths, coversCorePath, decide, isExpired, presetCaps, startupPaths, windowsSystemExe } from '../core/policy.js';
import {
  DEFAULT_FEATURES, ID_RE, TOKEN_RE, gatePaths, listPairs, loadGate, loadPeers, readNotes, removePair, removePeer,
  saveGate, savePair, savePeers, upsertPeer, writeNotes,
} from '../core/gatestore.js';
import { syncAuthorizedKeys } from '../core/authkeys.js';
import { createPairSecret } from '../core/pairing.js';
import { queryAudit } from '../core/log.js';
import { engineInfo } from './engine.js';
import { desktopInfo, helperElevated } from './desktop-client.js';
import { systemStatus } from './sysinfo.js';
import { watchAccess } from './session-watch.js';

/** The caller may not do this (lost manage, suspended, removed). */
export const E_DENIED = -32001;
/** A parameter is wrong; nothing was changed. */
export const E_PARAMS = -32602;
/** The value was valid but its side effect on the machine failed; nothing was saved. */
export const E_APPLY = -32002;
const RUN_LEVEL_TIMEOUT_MS = 30000;

function rpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** True when `peer` can use manage right now (admin key, not suspended/expired, manage != deny). */
export function canManage(peer, { os = osName, now = new Date() } = {}) {
  return Boolean(peer && peer.keys?.admin && !peer.suspended && !isExpired(peer.expires, now) && decide(peer, 'manage', { os, now }).mode !== 'deny');
}

const FEATURE_TYPES = {
  protect: 'bool', protectExtra: 'paths', protectAllow: 'paths', auditLog: 'bool', auditRetentionDays: [1, 3650],
  notify: 'bool', trayActivity: 'bool', confirmTimeoutSec: [5, 600], autoUpdate: 'bool', desktopElevated: 'bool',
};

/**
 * Validate a partial features object (known keys, right types). Only the fields present are
 * checked. A `protectAllow` entry that is, or lies inside, one of bunshin's own data
 * directories (permission list, keys, pairing and helper tokens) is refused: those are never
 * released. An entry that merely contains one (`~`, a whole drive) stays valid; it releases
 * the sensitive paths below it and the path check keeps bunshin's own paths closed anyway.
 * @param {object} f
 * @returns {object} the validated copy
 */
export function validateFeatures(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw rpcError(E_PARAMS, 'features must be an object');
  const out = {};
  for (const [k, v] of Object.entries(f)) {
    const t = FEATURE_TYPES[k];
    if (!t) throw rpcError(E_PARAMS, `Unknown feature "${k}" (known: ${Object.keys(DEFAULT_FEATURES).join(', ')})`);
    if (t === 'bool') {
      if (typeof v !== 'boolean') throw rpcError(E_PARAMS, `${k} must be true or false`);
    } else if (t === 'paths') {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) throw rpcError(E_PARAMS, `${k} must be an array of paths`);
    } else if (!Number.isInteger(v) || v < t[0] || v > t[1]) {
      throw rpcError(E_PARAMS, `${k} must be an integer from ${t[0]} to ${t[1]}`);
    }
    out[k] = t === 'paths' ? v.map((x) => x.trim()) : v;
  }
  for (const entry of out.protectAllow || []) {
    if (coversCorePath(entry)) throw rpcError(E_PARAMS, `protectAllow: "${entry}" belongs to bunshin itself and cannot be released.`);
  }
  return out;
}

/** Whether a switch of gate.json features has an effect on this machine (for the UI). */
export function featureSupport({ os = osName } = {}) {
  return {
    // The helper's run level is a scheduled-task setting; there is no helper elsewhere.
    desktopElevated: os === 'windows' || Boolean(process.env.BUNSHIN_SET_RUN_LEVEL_CMD),
    // Unattended updates are not done on Windows (CONTRACTS J.4).
    autoUpdate: os !== 'windows',
    // Job notices reach the AI on every OS.
    notify: true,
    trayActivity: os === 'windows',
  };
}

/**
 * Set the desktop helper's run level: `desktop/set-run-level.ps1 -Elevated <0|1>` (changes the
 * scheduled task and restarts the helper), or the command in BUNSHIN_SET_RUN_LEVEL_CMD with
 * the same arguments (tests). The script prints one JSON line.
 * @returns {Promise<'Highest'|'Limited'>}
 */
function setRunLevel(elevated) {
  const args = ['-Elevated', elevated ? '1' : '0'];
  const override = process.env.BUNSHIN_SET_RUN_LEVEL_CMD;
  const [cmd, argv] = override
    ? [override, args]
    : [windowsSystemExe(['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe']), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(appDir(), 'desktop', 'set-run-level.ps1'), ...args]];
  return new Promise((resolve, reject) => {
    execFile(cmd, argv, { timeout: RUN_LEVEL_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      let reply = null;
      for (const line of String(stdout || '').split(/\r?\n/).reverse()) {
        try {
          const j = JSON.parse(line.replace(/^\uFEFF/, '').trim());
          if (j && typeof j === 'object' && typeof j.ok === 'boolean') {
            reply = j;
            break;
          }
        } catch { /* not the reply line */ }
      }
      if (!err && reply?.ok === true) return resolve(reply.runLevel === 'Highest' || reply.runLevel === 'Limited' ? reply.runLevel : elevated ? 'Highest' : 'Limited');
      const why = (reply && reply.ok === false && reply.error) || (err?.killed ? `no answer within ${RUN_LEVEL_TIMEOUT_MS / 1000} s` : '')
        || String(stderr || '').trim().split(/\r?\n/).pop() || err?.message || 'the script gave no result';
      reject(rpcError(E_APPLY, `The desktop helper's run level could not be changed, so desktopElevated was left as it was: ${why}`));
    });
  });
}

// GATE/desktop-run-level.json: the desktopElevated value the run-level script last applied
// successfully. gate.json alone cannot tell whether a stored value ever reached the scheduled
// task: earlier versions stored the switch without applying it.
const RUN_LEVEL_FILE = 'desktop-run-level.json';

function appliedRunLevel() {
  try {
    const r = readJson(path.join(gateDir(), RUN_LEVEL_FILE), null);
    return typeof r?.elevated === 'boolean' ? r.elevated : null;
  } catch {
    return null;
  }
}

function noteRunLevel(elevated) {
  try {
    writeJsonAtomic(path.join(gateDir(), RUN_LEVEL_FILE), { elevated, at: new Date().toISOString() });
  } catch { /* only costs one more run of the script later */ }
}

/**
 * Does setting desktopElevated to `want` need the run-level script? Yes when it changes the
 * stored value. When it does not, the stored value may still never have been applied (it was
 * set while the switch had no effect): then the helper's own report decides. Once a value was
 * applied it is not applied again for the same value, even when the helper still reports
 * otherwise (a standard user's helper is never elevated, an admin's with UAC off always is):
 * that would restart the helper on every save.
 */
async function runLevelNeeded(want, stored, helperState) {
  if (want !== stored) return true;
  if (appliedRunLevel() === want) return false;
  const real = await helperState();
  if (typeof real !== 'boolean') return false; // cannot tell (no helper): as before
  if (real === want) {
    noteRunLevel(want);
    return false;
  }
  return true;
}

/**
 * The one way features are changed (manage `features.set`, `bunshin gate features`, the UI):
 * validate, apply side effects, save. When a side effect fails nothing is saved.
 * Side effect: `desktopElevated` on Windows sets the helper task's run level and restarts the
 * helper, when the value changes or when the stored value was never applied and the helper
 * runs otherwise (see runLevelNeeded). On other systems the value is only stored (see featureSupport()).
 * @param {object} patch partial features
 * @param {{os?:string, helperElevated?:() => Promise<boolean|null>}} [opts] helperElevated
 *   replaces the helper's `ping` report (tests)
 * @returns {Promise<{features:object, applied:{desktopElevated?:'Highest'|'Limited'}}>}
 * @throws {Error} with an integer `code`: E_PARAMS (invalid patch) or E_APPLY (side effect failed)
 */
export async function setFeatures(patch, { os = osName, helperElevated: helperState = helperElevated } = {}) {
  const f = validateFeatures(patch);
  const gate = loadGate();
  const before = { ...DEFAULT_FEATURES, ...(gate.features || {}) };
  const applied = {};
  if (f.desktopElevated !== undefined && featureSupport({ os }).desktopElevated
    && await runLevelNeeded(f.desktopElevated, before.desktopElevated, helperState)) {
    applied.desktopElevated = await setRunLevel(f.desktopElevated);
    noteRunLevel(f.desktopElevated);
  }
  // Read again: the side effect took a while and another manager may have saved meanwhile.
  const now = loadGate();
  now.features = { ...DEFAULT_FEATURES, ...(now.features || {}), ...f };
  saveGate(now);
  return { features: now.features, applied };
}

/** Drop pairing records that were used, or expired, more than a day ago. */
function prunePairs(now = Date.now()) {
  for (const p of listPairs()) {
    const exp = Date.parse(p.expires || '') || 0;
    const used = Date.parse(p.usedAt || '') || 0;
    if ((p.used && now - used > 86400000) || (!p.used && exp && now - exp > 86400000)) removePair(p.token);
  }
  // What the pairing handler leaves next to a record: `<token>.used` (single use) and a
  // `<token>.lock` of a gate that was killed go with their record (pruned here, or cancelled);
  // a takeover's temp file `<token>.lock.<pid>.<hex>` left by a crash goes after an hour.
  const dir = gatePaths().pair;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const records = new Set(names.filter((n) => /^[0-9a-f]{32}\.json$/.test(n)).map((n) => n.slice(0, 32)));
  for (const n of names) {
    const m = /^([0-9a-f]{32})\.(used|lock|lock\.\d+\.[0-9a-f]{8})$/.exec(n);
    if (!m) continue;
    const f = path.join(dir, n);
    try {
      if (m[2].startsWith('lock.')) {
        if (now - fs.statSync(f).mtimeMs > 3600000) fs.unlinkSync(f);
      } else if (!records.has(m[1])) {
        fs.unlinkSync(f);
      }
    } catch { /* gone meanwhile */ }
  }
}

/**
 * Validate the capabilities a pairing code hands out. A preset name stays a name; an object
 * must have known capability names and the modes auto|confirm|deny (anything else would only
 * fail later, in the middle of a join).
 * @returns {Record<string,string>} the complete set (missing = deny)
 */
function pairCaps(caps) {
  if (typeof caps === 'string') return presetCaps(caps);
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) throw rpcError(E_PARAMS, 'caps must be a preset name or a caps object');
  for (const [cap, mode] of Object.entries(caps)) {
    if (!CAPS.includes(cap)) throw rpcError(E_PARAMS, `caps: unknown capability "${cap}" (known: ${CAPS.join(', ')})`);
    if (!MODES.includes(mode)) throw rpcError(E_PARAMS, `caps: invalid mode "${mode}" for ${cap} (use auto, confirm or deny)`);
  }
  return { ...presetCaps('none'), ...caps };
}

/**
 * Create a pairing token (DESIGN §9.2): token, 32-byte seed, ephemeral key line in
 * authorized_keys (`--pair <token>` with expiry), record pair/<token>.json.
 * Usable directly by `bunshin pair create` when the gate dir is writable.
 * kind 'join' (default): a machine joins this master; `caps` = what it gets here (default none).
 * kind 'accessor': another machine becomes an accessor of this one and nothing else; `caps`
 * is required, must grant something, and `manage` is never handed out this way.
 * @param {{ttlSec?:number, caps?:string|object, kind?:'join'|'accessor', now?:number}} [opts]
 * @returns {{token:string, seedB64:string, expires:string, expiresEpoch:number}}
 */
export function createPair({ ttlSec = 600, caps = 'none', kind, now = Date.now() } = {}) {
  const ttl = Number(ttlSec);
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 7 * 86400) throw rpcError(E_PARAMS, 'ttlSec must be an integer from 60 to 604800');
  if (kind !== undefined && kind !== 'join' && kind !== 'accessor') throw rpcError(E_PARAMS, 'kind must be "join" or "accessor"');
  const full = pairCaps(caps);
  let stored = caps;
  if (kind === 'accessor') {
    stored = { ...full, manage: 'deny' };
    if (Object.values(stored).every((m) => m === 'deny')) throw rpcError(E_PARAMS, 'An accessor code needs caps that grant something (a preset such as "full" or a caps object); manage cannot be granted this way.');
  }
  prunePairs(now);
  const s = createPairSecret();
  const expMs = now + ttl * 1000;
  const rec = {
    token: s.token, expires: new Date(expMs).toISOString(), caps: stored, ...(kind === 'accessor' ? { kind } : {}),
    used: false, publicLine: s.publicLine, created: new Date(now).toISOString(),
  };
  savePair(rec);
  syncAuthorizedKeys();
  return { token: s.token, seedB64: s.seedB64, expires: rec.expires, expiresEpoch: Math.floor(expMs / 1000) };
}

/** Public view of pending pairing records. */
export function pairList() {
  return listPairs().map(({ token, expires, caps, kind, used, created, usedAt, usedBy }) => ({ token, expires, caps, kind: kind === 'accessor' ? 'accessor' : 'join', used: Boolean(used), created, usedAt, usedBy }));
}

/**
 * When the automatic updater of this machine last checked (ISO time), or null: `checked` of
 * GATE/update-state.json, read as src/ops/autoupdate.js reads it (a missing or unreadable file
 * is "never"). The module is loaded only here, so the other manage calls do not load the
 * updater.
 * @returns {Promise<string|null>}
 */
export async function lastAutoCheck() {
  try {
    const { updateStateFile } = await import('../ops/autoupdate.js');
    const state = JSON.parse(fs.readFileSync(updateStateFile(), 'utf8'));
    const checked = state && typeof state === 'object' ? Number(state.checked) : NaN;
    return Number.isFinite(checked) && checked > 0 ? new Date(checked).toISOString() : null;
  } catch {
    return null; // never checked, unreadable, or a time out of range
  }
}

/** The protected paths no switch releases (CONTRACTS, policy.js), for display. */
function fixedPaths() {
  try {
    return { core: corePaths(), startup: startupPaths() };
  } catch {
    return null;
  }
}

/**
 * `info` result: gate.json + {version, engineVersion, os, desktop, featureSupport, fixedPaths,
 * lastAutoCheck}. desktop carries `hint` (the reason a desktop tool would give) when the helper
 * is not usable on a machine that can have one.
 */
export async function manageInfo() {
  const gate = loadGate();
  return {
    ...gate,
    version: VERSION,
    engineVersion: engineInfo().version,
    os: osName,
    desktop: await desktopInfo({ machine: gate.machineId }),
    featureSupport: featureSupport(),
    fixedPaths: fixedPaths(),
    lastAutoCheck: await lastAutoCheck(),
  };
}

function countManagers(peers) {
  return peers.filter((p) => canManage(p)).length;
}

/**
 * Method table. `mutation` methods are audited and followed by an authorized_keys sync.
 * Handlers get (params, ctx).
 */
const METHODS = {
  info: { fn: () => manageInfo() },
  'peers.list': { fn: () => loadPeers().peers },
  'peers.upsert': {
    mutation: true,
    summary: (p) => `upsert ${p?.peer?.id ?? ''}`,
    fn(p) {
      if (!p?.peer || typeof p.peer !== 'object') throw rpcError(E_PARAMS, 'peers.upsert needs {peer}');
      const before = loadPeers();
      const hadManagers = countManagers(before.peers);
      const peer = upsertPeer(p.peer);
      if (hadManagers > 0 && countManagers(loadPeers().peers) === 0 && p.force !== true) {
        savePeers(before);
        throw rpcError(E_PARAMS, `This change would leave no peer able to manage this machine; pass force:true to do it anyway.`);
      }
      return peer;
    },
  },
  'peers.remove': {
    mutation: true,
    summary: (p) => `remove ${p?.id ?? ''}`,
    fn(p, ctx) {
      if (typeof p?.id !== 'string') throw rpcError(E_PARAMS, 'peers.remove needs {id}');
      const peers = loadPeers().peers;
      const target = peers.find((x) => x.id === p.id);
      if (!target) throw rpcError(E_PARAMS, `No peer "${p.id}" on this machine`);
      if (p.id === ctx.peerId && canManage(target) && countManagers(peers) <= 1 && p.force !== true) {
        throw rpcError(E_PARAMS, `${p.id} is the last peer that can manage this machine; pass force:true to remove it anyway.`);
      }
      return { ok: removePeer(p.id) };
    },
  },
  'peers.suspendAll': {
    mutation: true,
    summary: (p) => `suspend all except ${Array.isArray(p?.except) ? p.except.map(String).join(',') : ''}${p?.includeSelf === true ? ' (caller included)' : ''}`,
    fn(p, ctx) {
      // Everything is checked before anything changes: a single id instead of a list used to
      // count as "no exceptions" and suspended everyone, the caller included.
      if (p?.except !== undefined && (!Array.isArray(p.except) || p.except.some((x) => typeof x !== 'string' || !ID_RE.test(x)))) {
        throw rpcError(E_PARAMS, 'peers.suspendAll: except must be an array of peer ids');
      }
      if (p?.includeSelf !== undefined && typeof p.includeSelf !== 'boolean') throw rpcError(E_PARAMS, 'peers.suspendAll: includeSelf must be true or false');
      // The caller stays unless it asks to go too: once suspended, only someone at this
      // machine can bring it back. Naming itself in `except` always keeps it.
      const except = new Set(p?.except || []);
      if (p?.includeSelf !== true && ctx?.peerId) except.add(ctx.peerId);
      const data = loadPeers();
      let count = 0;
      const kept = [];
      for (const peer of data.peers) {
        if (peer.suspended) continue;
        if (except.has(peer.id)) {
          kept.push(peer.id);
          continue;
        }
        peer.suspended = true;
        count++;
      }
      if (count) savePeers(data);
      return { count, kept };
    },
  },
  'features.set': {
    mutation: true,
    summary: (p) => `features ${Object.keys(p?.features || {}).join(',')}`,
    async fn(p) {
      const r = await setFeatures(p?.features);
      // The features stay at the top level (what this method always returned); `features`
      // and `applied` are added for callers that want the two apart.
      return { ...r.features, features: r.features, applied: r.applied };
    },
  },
  'notes.get': { fn: () => ({ content: readNotes() }) },
  'notes.set': {
    mutation: true,
    summary: () => 'notes',
    fn(p) {
      if (typeof p?.content !== 'string') throw rpcError(E_PARAMS, 'notes.set needs {content}');
      writeNotes(p.content);
      return { ok: true };
    },
  },
  'logs.query': {
    fn(p) {
      const q = p || {};
      return queryAudit({ since: q.since, until: q.until, peer: q.peer, q: q.q, limit: q.limit ?? 200 });
    },
  },
  status: { fn: () => systemStatus({ gate: loadGate() }) },
  'pair.create': {
    mutation: true,
    summary: (p) => `pair create${p?.kind === 'accessor' ? ' (accessor)' : ''} ttl=${p?.ttlSec ?? 600} caps=${typeof p?.caps === 'string' ? p.caps : p?.caps ? 'custom' : 'none'}`,
    fn: (p) => createPair({ ttlSec: p?.ttlSec ?? 600, caps: p?.caps ?? 'none', kind: p?.kind }),
  },
  'pair.list': { fn: () => pairList() },
  'pair.cancel': {
    mutation: true,
    summary: (p) => `pair cancel ${String(p?.token || '').slice(0, 8)}`,
    fn(p) {
      if (typeof p?.token !== 'string' || !TOKEN_RE.test(p.token)) throw rpcError(E_PARAMS, 'pair.cancel needs {token}');
      return { ok: removePair(p.token) };
    },
  },
};

/** Names of the manage methods. */
export const MANAGE_METHODS = Object.keys(METHODS);

/** Start the access watch of this session (session-watch.js); `override` replaces it (tests). */
function startWatch(ctx, opts, override) {
  return (override || watchAccess)(ctx, opts) || { stop() {} };
}

/** A method's audit summary; a summary function that throws on odd input never costs the entry. */
function summaryOf(m, method, params) {
  try {
    return String(m.summary?.(params) ?? method);
  } catch {
    return method;
  }
}

/**
 * Serve manage JSON-RPC on ctx.stdin/ctx.stdout until stdin EOF, or until the caller loses
 * access (suspended, removed, expired, key replaced, manage withdrawn): then exit 3.
 * @param {object} ctx gate context (admin key)
 * @param {{watch?:Function}} [opts] watch replaces watchAccess (tests)
 * @returns {Promise<number>} exit code
 */
export async function runManage(ctx, { watch: watchFn } = {}) {
  const t0 = Date.now();
  const auth = await ctx.authorize({ tool: 'manage', caps: ['manage'], summary: 'manage session' });
  if (!auth.ok) {
    ctx.stdout.write(jsonLine({ ok: false, error: auth.error, code: 'E_DENIED' }));
    ctx.audit({ tool: 'manage', cap: 'manage', decision: 'deny', ok: false, ms: Date.now() - t0, summary: 'manage session', error: auth.error });
    return 3;
  }
  ctx.audit({ tool: 'connect', cap: 'manage', decision: auth.decision, ok: true, ms: 0, summary: 'manage session' });
  const rpc = new JsonRpcPeer(ctx.stdin, ctx.stdout);
  let finish = () => {};
  const watch = startWatch(ctx, {
    caps: ['manage'],
    onLost: (message) => {
      // Same end as a call that finds the caller gone, without waiting for a call. The line
      // gives the client the reason for the closed session.
      ctx.audit({ tool: 'session', cap: 'manage', decision: 'deny', ok: false, ms: Date.now() - t0, summary: 'manage session', result: 'revoked', error: String(message) });
      try {
        ctx.stdout.write(jsonLine({ ok: false, error: String(message), code: 'E_DENIED' }));
      } catch { /* the client is gone */ }
      finish(3);
    },
  }, watchFn);
  return new Promise((resolve) => {
    let done = false;
    finish = (code) => {
      if (done) return;
      done = true;
      watch.stop();
      rpc.close();
      resolve(code);
    };
    rpc.setFallbackRequestHandler(async (method, params) => {
      const m = Object.prototype.hasOwnProperty.call(METHODS, method) ? METHODS[method] : null;
      if (!m) throw rpcError(-32601, `Method not found: ${method}`);
      const start = Date.now();
      // Re-check on every call: the caller may have lost manage (or been suspended) meanwhile.
      const a = await ctx.authorize({ tool: method, caps: ['manage'], summary: method });
      if (!a.ok) {
        if (m.mutation) ctx.audit({ tool: method, cap: 'manage', decision: 'deny', ok: false, ms: Date.now() - start, summary: summaryOf(m, method, params), error: a.error });
        if (a.fatal) setImmediate(() => finish(3));
        throw rpcError(E_DENIED, a.error);
      }
      try {
        const result = await m.fn(params ?? {}, ctx);
        if (m.mutation) {
          syncAuthorizedKeys();
          ctx.audit({ tool: method, cap: 'manage', decision: a.decision, ok: true, ms: Date.now() - start, summary: summaryOf(m, method, params) });
        }
        return result;
      } catch (err) {
        if (m.mutation) ctx.audit({ tool: method, cap: 'manage', decision: a.decision, ok: false, ms: Date.now() - start, summary: summaryOf(m, method, params), error: err.message });
        if (!Number.isInteger(err.code)) throw rpcError(E_PARAMS, err.message);
        throw err;
      }
    });
    rpc.on('close', () => finish(0));
    for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.once(s, () => finish(0));
  });
}
