// Gate entry (DESIGN §5.1): the forced command of every bunshin key. Verifies the peer, parses
// SSH_ORIGINAL_COMMAND, gates by key kind and dispatches to the mode handler. GateContext holds
// the per-connection state every handler uses: peer (re-read when peers.json changes),
// decisions, path checks, confirmation and audit.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isElevated, osName } from '../core/platform.js';
import { VERSION } from '../core/version.js';
import { jsonLine } from '../core/jsonl.js';
import { decodeArg } from '../core/b64arg.js';
import { fingerprint } from '../core/keys.js';
import { ID_RE, gatePaths, getPeer, loadGate, peersMtime, readNotes } from '../core/gatestore.js';
import {
  CAPS, checkPath, corePaths, decide, effectiveCaps, isExpired, isInside, isProtectedName, normalizePath, profileAlias, protectedPaths, timeMs,
} from '../core/policy.js';
import { appendAudit, pruneAudit } from '../core/log.js';
import { mtimeMs } from '../core/store.js';
import { confirmCaps, confirmTimeoutSec } from './confirm.js';
import { touchGrant, validOp } from './confirm-grants.js';
import { desktopInfo, desktopSupported, getDesktop } from './desktop-client.js';
import { engineInfo } from './engine.js';

/** Modes reachable with a peer key (DESIGN §5.2). */
export const MODES = ['hello', 'status', 'mcp', 'get', 'put', 'stat', 'list', 'hash', 'tcp', 'manage'];

/**
 * Parse SSH_ORIGINAL_COMMAND `bunshin <mode> [<b64arg>]`. Missing -> hello.
 * @param {string|undefined} cmd
 * @param {string[]} [modes]
 * @returns {{mode:string, argText:string}|{error:string}}
 */
export function parseOriginalCommand(cmd, modes = MODES) {
  if (cmd === undefined || cmd === null || !String(cmd).trim()) return { mode: 'hello', argText: '' };
  const parts = String(cmd).trim().split(/\s+/);
  if (parts[0] !== 'bunshin' || parts.length > 3) return { error: 'Unknown command; this key only accepts "bunshin <mode> [arg]".' };
  const mode = parts[1] || 'hello';
  if (!modes.includes(mode)) return { error: `Unknown mode "${mode}" (bunshin ${VERSION} supports ${modes.join(', ')}).` };
  return { mode, argText: parts[2] || '' };
}

function whenText(v) {
  const ms = timeMs(v);
  return Number.isNaN(ms) ? String(v) : new Date(ms).toISOString();
}

/**
 * Why `peer` may not use `key` on this machine right now, or null when it may.
 * @param {object|null} peer
 * @param {string} peerId
 * @param {string} key 'ai' | 'admin'
 * @param {string} machineId
 * @param {string} [fp] fingerprint of the key that authenticated (`--fp` of the forced command).
 *   sshd fixes the forced command when a connection authenticates and applies it to every later
 *   channel of that connection, so a key that was replaced meanwhile is recognized only by
 *   comparing this with the key registered now. Absent: no such check.
 */
export function accessProblem(peer, peerId, key, machineId, fp) {
  if (!peer) return `${peerId} is not allowed on ${machineId} (no such peer in its permission list).`;
  if (peer.suspended) return `Access to ${machineId} for ${peerId} is suspended; ask the user to resume it in the bunshin UI.`;
  if (isExpired(peer.expires)) return `Access to ${machineId} for ${peerId} expired at ${whenText(peer.expires)}; ask the user to extend it.`;
  if (!peer.keys?.[key]) return `The ${key} key of ${peerId} is not registered on ${machineId}.`;
  if (fp !== undefined && fp !== null && fp !== '') {
    let current = null;
    try {
      current = fingerprint(peer.keys[key]);
    } catch { /* a stored line that cannot be parsed matches nothing */ }
    if (current !== fp) return `This key is no longer authorized for ${peerId} on ${machineId} (it was replaced).`;
  }
  return null;
}

/** Protocol abilities of this gate, carried in `hello` and in the `initialize` result of `mcp` mode. */
export function gateSupports() {
  const list = ['keepalive', 'op', 'confirm-signal', 'fp', 'notes-init', 'accessor', 'xfer-length'];
  // Unattended updates are not done on Windows (they need an elevated helper rebuild).
  if (osName !== 'windows') list.push('autoupdate');
  return list;
}

const ACTIVITY_MS = Math.max(50, Number(process.env.BUNSHIN_ACTIVITY_MS) || 8000);
/** After a tray lookup found no helper, how long notices are dropped before looking again. */
const TRAY_RETRY_MS = Math.max(50, Number(process.env.BUNSHIN_TRAY_RETRY_MS) || 30000);

/** Per-connection state shared by all mode handlers. */
export class GateContext {
  /**
   * @param {{gate:object, peer:object, peerId:string, key:string, mode:string, fp?:string,
   *          stdin?:import('node:stream').Readable, stdout?:import('node:stream').Writable,
   *          stderr?:import('node:stream').Writable, peersMtime?:number}} opts
   *   fp: fingerprint of the key that authenticated; peersMtime: mtime of peers.json taken
   *   before `peer` was read (so a change in between is seen by the first refresh)
   */
  constructor({ gate, peer, peerId, key, mode, fp, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, peersMtime: pm }) {
    this.gate = gate;
    this.peer = peer;
    this.peerId = peerId;
    this.key = key;
    this.mode = mode;
    this.fp = fp;
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = stderr;
    this.os = osName;
    this.sessionAllowed = new Set();
    this._peersMtime = pm ?? peersMtime();
    this._gateMtime = mtimeMs(gatePaths().gateJson);
  }

  get machineId() {
    return this.gate.machineId;
  }

  get peerName() {
    return this.peer?.name || this.peerId;
  }

  get features() {
    return this.gate.features || {};
  }

  /**
   * Features as used for path checks (gate.json features). The engine's state dir
   * (~/.claude-server-commander) is among core policy's default protected paths.
   */
  get policyFeatures() {
    return this.features;
  }

  /**
   * Re-read peers.json / gate.json when their mtime changed and re-evaluate, on every call,
   * what time alone can change (the peer's `expires`) and the key fingerprint. Returns a
   * message when this peer lost access (removed, suspended, expired, key gone or replaced;
   * an unreadable list fails closed), else null. Never throws.
   */
  refresh() {
    try {
      const gm = mtimeMs(gatePaths().gateJson);
      if (gm !== this._gateMtime) {
        this._gateMtime = gm;
        try {
          this.gate = loadGate();
        } catch { /* keep the previous gate.json */ }
      }
      const pm = peersMtime();
      if (pm !== this._peersMtime || this._peersUnread) {
        this._peersMtime = pm;
        try {
          this.peer = getPeer(this.peerId);
          this._peersUnread = false;
        } catch (err) {
          this.peer = null;
          // Try again at the next call even when the mtime stays the same (a half-written file).
          this._peersUnread = true;
          return `The permission list on ${this.machineId} cannot be read (${err.message}); access is denied until it is fixed.`;
        }
      }
      return accessProblem(this.peer, this.peerId, this.key, this.machineId, this.fp);
    } catch (err) {
      return `Access to ${this.gate?.machineId ?? 'this machine'} cannot be checked (${err?.message || err}); it is denied until that is fixed.`;
    }
  }

  /** decide() for this peer on this OS. */
  decide(cap) {
    return decide(this.peer, cap, { os: this.os });
  }

  /** checkPath() for this peer with this machine's features. */
  checkPath(kind, p) {
    return checkPath(this.peer, kind, p, { os: this.os, features: this.policyFeatures });
  }

  /**
   * Authorize one action: refresh the peer, decide every cap, check every path, then ask for
   * confirmation for caps in `confirm` mode.
   *
   * One-shot modes pass `oneShot: true` and hand through what the request carried: `op` (the
   * operation id shared by every request of one transfer or one tunnel), `opRoot` (the path
   * the operation is rooted at on this machine) and `opCaps` (the capabilities the whole
   * operation needs here). With a valid `op` one answer covers the operation
   * (confirm-grants.js); without it every process asks, as before. `opRoot` and `opCaps` only
   * shape the dialog and the remembered answer: this request is authorized for its own
   * capabilities and its own paths whatever they say.
   * @param {{tool:string, caps?:string[], paths?:{kind:'read'|'write', path:string}[], summary?:string,
   *          op?:string, opRoot?:string, opCaps?:string[], oneShot?:boolean, opAncestorOk?:boolean}} req
   * @returns {Promise<{ok:boolean, decision:'auto'|'confirm'|'deny', error?:string, code?:string, cap?:string, fatal?:boolean, paths?:string[]}>}
   *   paths: normalized absolute paths (same order); fatal: the peer lost access entirely;
   *   code 'E_DENIED' and cap (the capability that was refused, if one) on a denial
   */
  async authorize({ tool, caps = [], paths = [], summary = '', op, opRoot, opCaps, oneShot = false, opAncestorOk }) {
    const deny = (error, extra = {}) => ({ ok: false, decision: 'deny', error, code: 'E_DENIED', ...extra });
    // Refresh the peer, decide every cap and check every path: a denial, or what needs asking.
    const check = () => {
      const lost = this.refresh();
      if (lost) return { denied: deny(lost, { fatal: true }) };
      const toConfirm = [];
      let decision = 'auto';
      for (const cap of caps) {
        const d = this.decide(cap);
        if (d.mode === 'deny') return { denied: deny(this.denyMessage(cap, d.reason), { cap }) };
        if (d.mode === 'confirm') {
          decision = 'confirm';
          if (oneShot || !this.sessionAllowed.has(cap)) toConfirm.push(cap);
        }
      }
      const norm = [];
      for (const p of paths) {
        if (typeof p.path !== 'string' || !p.path) return { denied: deny(`${tool} needs a ${p.kind} path (a non-empty string).`) };
        const r = this.checkPath(p.kind, p.path);
        if (!r.ok) return { denied: deny(r.reason) };
        norm.push(r.path);
      }
      return { toConfirm, decision, norm };
    };
    const first = check();
    if (first.denied) return first.denied;
    const { toConfirm, decision, norm } = first;
    if (toConfirm.length) {
      const text = summary ? `${tool}: ${summary}` : tool;
      const c = await confirmCaps(this, toConfirm, text, oneShot ? this._oneShotConfirm({ tool, norm, summary, op, opRoot, opCaps, opAncestorOk }) : undefined);
      if (!c.allowed) return deny(c.error, { confirm: c.decision });
      // The dialog can stay open for minutes. The owner may have withdrawn a permission or cut
      // the AI off meanwhile, or an `until` may have passed: the session watchers only stop what
      // is already running, so decide everything again before the action starts.
      const again = check();
      if (again.denied) return again.denied;
      // A capability that turned from auto to confirm while the dialog was open was not part of
      // that dialog, and a path whose checked form changed is not what the dialog showed.
      const asked = new Set(toConfirm);
      const unasked = again.toConfirm.filter((cap) => !asked.has(cap));
      const moved = again.norm.some((p, i) => p !== norm[i]);
      if (unasked.length || moved) {
        return deny(`The permissions of ${this.peerId} on ${this.machineId} changed while the confirmation dialog was open, so this ${tool} request was not carried out. Try again.`, unasked.length ? { cap: unasked[0] } : {});
      }
    }
    return { ok: true, decision, paths: norm };
  }

  /** What a one-shot request touches and what an "allow" in its dialog would cover. */
  _oneShotConfirm({ tool, norm, summary, op, opRoot, opCaps, opAncestorOk }) {
    const out = { oneShot: true, op: validOp(op) || undefined };
    if (norm.length) {
      // Looking at and creating the parent directories of a destination belongs to the
      // operation: `stat`, and `put` of a directory (a file upload also checks its part file).
      const ancestorOk = opAncestorOk ?? (tool === 'stat' || (tool === 'put' && norm.length === 1));
      out.target = { path: norm[0], ancestorOk };
      out.grantTarget = { path: norm[0] };
      // The root is supplied by the accessor: it widens the answer only when it really
      // contains this request, and the dialog names it.
      if (typeof opRoot === 'string' && opRoot) {
        try {
          const root = normalizePath(opRoot, { os: this.os });
          const o = { os: this.os };
          if (isInside(norm[0], root, o) || (ancestorOk && isInside(root, norm[0], o))) out.grantTarget = { path: root };
        } catch { /* not a path: ignored */ }
      }
    } else {
      out.target = { text: String(summary) };
      out.grantTarget = out.target;
    }
    // Capabilities of the whole operation that are in confirm mode here: named in the dialog
    // and remembered with it. Unknown names and denied capabilities are left out.
    out.dialogCaps = Array.isArray(opCaps) ? opCaps.filter((c) => typeof c === 'string' && CAPS.includes(c) && this.decide(c).mode === 'confirm') : [];
    return out;
  }

  /**
   * Tell the client that a confirmation dialog is open, so it can extend its deadline:
   * `mcp` mode sends the notification `notifications/bunshin/confirm`, one-shot modes write
   * one JSON line to stderr (confirm.js sends it only for requests with an operation id; an
   * older gateway would show an unknown stderr line to the AI as the reason of a failure).
   * @param {{timeoutSec:number, caps:string[]}} info
   */
  signalConfirm({ timeoutSec, caps }) {
    if (this.mode === 'mcp') {
      this.notifyClient?.('notifications/bunshin/confirm', { timeoutSec, caps });
      return;
    }
    try {
      this.stderr.write(jsonLine({ bunshin: 'confirm', timeoutSec }));
    } catch { /* stderr gone */ }
  }

  /** Called when this gate process ends: keep the operation's remembered answer fresh. */
  touchGrants() {
    if (this._grantOp) touchGrant(this, { op: this._grantOp });
  }

  /** Short English denial text for the AI. */
  denyMessage(cap, reason) {
    if (/not supported on/.test(reason)) return `Permission denied on ${this.machineId}: ${cap} is ${reason}.`;
    return `Permission denied on ${this.machineId}: ${reason}. Ask the user to grant ${cap} to ${this.peerId} on ${this.machineId} in the bunshin UI (权限).`;
  }

  /** Append an audit entry for this connection (peer, key and mode filled in). */
  audit(entry) {
    return appendAudit({ peer: this.peerId, key: this.key, mode: this.mode, ...entry });
  }

  /** The desktop helper client, or null. */
  desktop() {
    return getDesktop();
  }

  /** One tray activity notice (Windows, fire-and-forget, when features.trayActivity). */
  activity(text) {
    if (this.features.trayActivity === false || !desktopSupported()) return;
    // A helper that cannot be reached is looked for again only after TRAY_RETRY_MS: the tray
    // is a courtesy and must never cost a call anything, but an MCP session can live for days
    // and the helper may start later (the user logs in, the helper is restarted).
    const now = Date.now();
    const retryAt = this._trayRetryAt || 0;
    if (now < retryAt) return;
    const retry = retryAt > 0;
    // One lookup per back-off period, also while notices of other calls are in flight.
    if (retry) this._trayRetryAt = now + TRAY_RETRY_MS;
    const miss = () => {
      this._trayRetryAt = Date.now() + TRAY_RETRY_MS;
    };
    const params = { peer: this.peerName, text: String(text).slice(0, 120) };
    // After a miss, getDesktop() may still answer from its own negative cache: ask it to look
    // again (it holds no live client at that point, so nothing is replaced).
    getDesktop().then((d) => d || (retry ? getDesktop({ fresh: true }) : null)).then((d) => {
      if (!d) return miss();
      this._trayRetryAt = 0;
      d.send('activity', params);
    }).catch(miss);
  }

  /**
   * Show activity in the tray now and every 8 s until the returned function is called (the
   * helper falls back to idle 10 s after the last notice). Never throws, never delays the
   * caller; a no-op when features.trayActivity is off. Without a helper the repeats cost
   * nothing (activity() backs off), and a helper that appears during a long call is used.
   * @param {string} text
   * @returns {() => void} stop
   */
  activityWhile(text) {
    try {
      if (this.features.trayActivity === false || !desktopSupported()) return () => {};
      this.activity(text);
      const timer = setInterval(() => this.activity(text), ACTIVITY_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    } catch {
      return () => {};
    }
  }

  /**
   * A fast predicate "may this peer see path p in a listing?" for filtering engine listings and
   * search results: protected paths (and their real paths) and the peer's read allow-list.
   * Directory real paths are memoized for the call.
   * @returns {(p:string)=>boolean}
   */
  readFilter() {
    const osn = this.os;
    const home = os.homedir();
    const features = this.policyFeatures;
    const fold = osn === 'windows' || osn === 'macos';
    const sep = osn === 'windows' ? '\\' : '/';
    const P = osn === 'windows' ? path.win32 : path.posix;
    const norm = (p) => normalizePath(p, { os: osn, home, cwd: home });
    const dirCache = new Map();
    const realDir = (d) => {
      if (!dirCache.has(d)) {
        let r = d;
        try {
          r = norm(fs.realpathSync.native(d));
        } catch { /* missing */ }
        dirCache.set(d, r);
      }
      return dirCache.get(d);
    };
    const real = (p) => {
      try {
        return norm(fs.realpathSync.native(p));
      } catch {
        return p;
      }
    };
    const withReal = (list) => [...new Set(list.flatMap((p) => [p, real(p)]))];
    const key = (p) => (fold ? p.toLowerCase() : p);
    const inside = (c, parent) => {
      const a = key(c);
      const b = key(parent);
      return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
    };
    // bunshin's own data, key and run directories are hidden whatever the switches say.
    const core = withReal(corePaths({ os: osn, home }).read);
    const protect = features.protect !== false;
    const prot = protect ? withReal(protectedPaths({ os: osn, home, features })) : [];
    // For a path in another user profile (Windows) the list without protectAllow applies:
    // releasing a place in the own profile does not release it for everybody else's.
    const protOthers = protect && osn === 'windows' ? withReal(protectedPaths({ os: osn, home, features: { protectExtra: features.protectExtra } })) : prot;
    const allowProt = withReal((features.protectAllow || []).filter((x) => typeof x === 'string' && x).map(norm));
    const readList = (this.peer?.paths?.read || []).filter((x) => typeof x === 'string' && x);
    const allowRead = withReal(readList.map(norm));
    return (p) => {
      let n;
      try {
        n = norm(p);
      } catch {
        return false;
      }
      const cands = [n];
      const r = P.join(realDir(P.dirname(n)), P.basename(n));
      if (r !== n) cands.push(r);
      for (const c of cands) {
        const alias = profileAlias(c, { os: osn, home });
        if (core.some((pp) => inside(c, pp)) || (alias && core.some((pp) => inside(alias, pp)))) return false;
        if (!protect || allowProt.some((a) => inside(c, a))) continue;
        if (isProtectedName(c, { os: osn })) return false;
        if (prot.some((pp) => inside(c, pp))) return false;
        if (alias && protOthers.some((pp) => inside(alias, pp))) return false;
      }
      if (allowRead.length && !cands.every((c) => allowRead.some((a) => inside(c, a)))) return false;
      return true;
    };
  }
}

let pruned = false;
function pruneOnce(gate) {
  if (pruned) return;
  pruned = true;
  try {
    // Whatever features.auditLog says: switching the log off must not keep old entries for ever.
    pruneAudit(Number(gate.features?.auditRetentionDays) || 90);
  } catch { /* best effort */ }
}

/** `hello` reply (DESIGN §5.2). */
export async function helloReply(ctx) {
  const d = await desktopInfo({ machine: ctx.machineId });
  const f = ctx.features;
  let elevated = null;
  if (ctx.os === 'windows') {
    try {
      // Whether `run` in the service session really is elevated (group membership alone is not).
      elevated = Boolean(isElevated());
    } catch { /* unknown */ }
  }
  return {
    ok: true,
    machineId: ctx.machineId,
    name: ctx.gate.name || ctx.machineId,
    os: ctx.os,
    version: VERSION,
    engineVersion: engineInfo().version,
    peer: ctx.peerId,
    key: ctx.key,
    caps: effectiveCaps(ctx.peer, { os: ctx.os }),
    // hint: why the helper is not usable (the text a desktop tool would fail with); only where a
    // helper can exist and none is usable (desktopInfo leaves it out otherwise).
    desktop: { available: Boolean(d.available), user: d.user ?? null, elevated: Boolean(d.elevated), ...(d.available || !d.hint ? {} : { hint: String(d.hint) }) },
    notes: readNotes(),
    features: {
      protect: f.protect !== false,
      auditLog: f.auditLog !== false,
      confirmTimeoutSec: confirmTimeoutSec(f),
      notify: f.notify !== false,
      autoUpdate: f.autoUpdate === true,
    },
    service: { elevated },
    node: process.version,
    supports: gateSupports(),
    time: new Date().toISOString(),
  };
}

const SYNC_LOCK_STALE_MS = 30000;

/**
 * Upgrade path for key lines written by a version that did not put `--fp` into the forced
 * command: the update that installs this version is carried out by the old updater, which does
 * not rewrite authorized_keys, so the lines would stay unbound for ever. A gate started by
 * sshd without `--fp` therefore rewrites them once before serving; from the next connection
 * on the lines name their key. Only the process that creates the lock does it (parallel
 * one-shot processes skip it), and no failure may stop the session.
 */
async function syncKeyLinesOnce() {
  const lock = path.join(gatePaths().dir, 'authkeys-sync.lock');
  let held = false;
  try {
    for (let i = 0; i < 2 && !held; i++) {
      try {
        fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
        held = true;
      } catch (err) {
        if (err.code !== 'EEXIST' || i > 0) return;
        if (Date.now() - fs.statSync(lock).mtimeMs <= SYNC_LOCK_STALE_MS) return;
        fs.rmSync(lock, { force: true }); // left by a process that was killed
      }
    }
    const { syncAuthorizedKeys } = await import('../core/authkeys.js');
    syncAuthorizedKeys();
  } catch { /* a read-only or locked file: the session goes on with the lines as they are */ } finally {
    if (held) {
      try {
        fs.rmSync(lock, { force: true });
      } catch { /* ignore */ }
    }
  }
}

/**
 * Run the gate for one SSH connection: `bunshin gate --peer <id> --key ai|admin [--fp <fingerprint>]`.
 * Exit codes: 0 ok, 1 operation failed, 2 bad command/argument, 3 access denied.
 * @param {{peer:string, key:string, fp?:string, stdin?:any, stdout?:any, stderr?:any, env?:object}} opts
 * @returns {Promise<number>}
 */
export async function runGate({ peer: peerId, key, fp, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env }) {
  // The mode is needed before anything can fail: in `tcp` mode stdout is the raw byte stream
  // of the tunnel (piped into the user's socket or into ssh as a ProxyCommand), so every
  // error, also those of the checks below, goes to stderr there.
  const cmd = parseOriginalCommand(env.SSH_ORIGINAL_COMMAND);
  const tcp = cmd.error ? /^\s*bunshin\s+tcp(\s|$)/.test(String(env.SSH_ORIGINAL_COMMAND ?? '')) : cmd.mode === 'tcp';
  const errOut = tcp ? stderr : stdout;
  const reply = (obj) => stdout.write(jsonLine(obj));
  const t0 = Date.now();
  let gate;
  try {
    gate = loadGate();
  } catch (err) {
    errOut.write(jsonLine({ ok: false, error: err.message, code: 'E_DENIED', fatal: true }));
    return 3;
  }
  pruneOnce(gate);
  const machineId = gate.machineId;
  // `fatal` on a refusal: it is about this peer, key or mode, never about one path, so a caller
  // that runs many one-shots for one operation (a directory transfer) stops at the first one
  // instead of failing every remaining file the same way.
  const fail = (error, code, mode = 'connect') => {
    errOut.write(jsonLine({ ok: false, error, ...(code === 2 ? { code: 'E_PARAMS' } : { code: 'E_DENIED', fatal: true }) }));
    appendAudit({ peer: String(peerId || '?'), key: String(key || '?'), mode, tool: mode, cap: '-', decision: 'deny', ok: false, ms: Date.now() - t0, summary: '', error });
    return code;
  };
  if (typeof peerId !== 'string' || !ID_RE.test(peerId)) return fail('Invalid --peer in the forced command.', 3);
  if (key !== 'ai' && key !== 'admin') return fail('Invalid --key in the forced command (ai or admin).', 3);
  let peer;
  const pm = peersMtime();
  try {
    peer = getPeer(peerId);
  } catch (err) {
    return fail(`The permission list on ${machineId} cannot be read (${err.message}).`, 3);
  }
  const problem = accessProblem(peer, peerId, key, machineId, fp);
  if (problem) return fail(problem, 3);

  if (cmd.error) return fail(cmd.error, 2);
  const { mode } = cmd;
  if (key === 'admin' && mode !== 'manage' && mode !== 'hello') return fail(`The admin key of ${peerId} is only for manage and hello; use the ai key for ${mode}.`, 3, mode);
  if (key === 'ai' && mode === 'manage') return fail(`manage needs the admin key (unlocked with the management passphrase); the ai key cannot change permissions on ${machineId}.`, 3, mode);
  let arg;
  try {
    arg = decodeArg(cmd.argText);
  } catch (err) {
    return fail(err.message, 2, mode);
  }

  if ((fp === undefined || fp === null || fp === '') && env.SSH_CONNECTION) await syncKeyLinesOnce();

  const ctx = new GateContext({ gate, peer, peerId, key, mode, fp, stdin, stdout, stderr, peersMtime: pm });
  switch (mode) {
    case 'hello': {
      const r = await helloReply(ctx);
      reply(r);
      ctx.audit({ tool: 'hello', cap: '-', decision: 'auto', ok: true, ms: Date.now() - t0, summary: '' });
      return 0;
    }
    case 'status': {
      const caps = effectiveCaps(peer, { os: ctx.os });
      if (Object.values(caps).every((m) => m === 'deny')) return fail(`${peerId} has no capabilities on ${machineId}.`, 3, mode);
      const { systemStatus } = await import('./sysinfo.js');
      reply(await systemStatus({ gate }));
      ctx.audit({ tool: 'status', cap: '-', decision: 'auto', ok: true, ms: Date.now() - t0, summary: '' });
      return 0;
    }
    case 'mcp': {
      const { runMcp } = await import('./mcp-session.js');
      ctx.audit({ tool: 'connect', cap: '-', decision: 'auto', ok: true, ms: 0, summary: 'mcp session' });
      return runMcp(ctx);
    }
    case 'get':
    case 'put':
    case 'stat':
    case 'list':
    case 'hash': {
      const { runTransfer } = await import('./transfer.js');
      try {
        return await runTransfer(ctx, mode, arg);
      } finally {
        ctx.touchGrants();
      }
    }
    case 'tcp': {
      const { runTcp } = await import('./tcp.js');
      try {
        return await runTcp(ctx, arg, { stderr });
      } finally {
        ctx.touchGrants();
      }
    }
    case 'manage': {
      const { runManage } = await import('./manage.js');
      return runManage(ctx);
    }
    default:
      return fail(`Unknown mode "${mode}".`, 2, mode);
  }
}

/**
 * `bunshin gate --pair <token>`: the master side of pairing (DESIGN §9.2 step 4).
 * @param {{token:string, stdout?:any, env?:object}} opts
 */
export async function runPairGate(opts) {
  const { runPair } = await import('./pair-handler.js');
  return runPair(opts);
}
