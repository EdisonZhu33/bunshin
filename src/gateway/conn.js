// Gate connections for the gateway and the client CLI (DESIGN §8.3, §8.4): spawning gate modes
// (ssh with route fallback, or the local test transport), one-shot JSON replies, the cached
// `hello`, and the lazy per-machine MCP session with reconnect and one automatic retry of
// read-only tools. It also holds what every caller of a gate shares: the keepalive that notices
// a dead link, the count of connection failures in a row, and the deadlines that wait while a
// person on the other side reads a confirmation dialog.

import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { spawnMode, remoteCommand, routeLabel, hasHop, replyTimeoutMs } from '../core/ssh.js';
import { JsonRpcPeer, errorResult } from '../core/mcp.js';
import { readFirstLine } from '../core/jsonl.js';
import { VERSION } from '../core/version.js';

/** MCP protocol version the gateway speaks to gates. */
export const PROTOCOL_VERSION = '2025-06-18';
const HELLO_TTL_MS = 60000;
const HELLO_FAIL_TTL_MS = 10000;
const MAX_STDERR = 64 * 1024;
const DEFAULT_CALL_TIMEOUT_MS = 15 * 60 * 1000;
/** Lines the gate writes for the gateway itself, never for the AI (CONTRACTS §E.4). */
const SIGNAL_PREFIX = '{"bunshin":';
/** Extra time a caller waits on top of the dialog's own limit once a dialog is announced. */
const CONFIRM_SLACK_S = 15;

function envMs(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

/** Interval of the gateway -> gate `ping` on an open session; 0 switches the keepalive off. */
export function keepaliveMs() {
  return envMs('BUNSHIN_KEEPALIVE_MS', 30000);
}

/** No inbound message for this long (with a ping outstanding) means the link is dead. */
export function keepaliveDeadMs() {
  return Math.max(1, envMs('BUNSHIN_KEEPALIVE_DEAD_MS', 90000));
}

// True when any route of the machine goes through a jump host or a relay (core's rule; passed
// on because the gateway modules take it from here).
export { hasHop };

/**
 * Time to wait for a reply after the latest connection attempt started: `baseMs`, plus 30 s
 * when a route has a hop (core's replyTimeoutMs, CONTRACTS §K).
 * @param {object} machine
 * @param {number} baseMs
 */
export function replyTimeout(machine, baseMs) {
  return replyTimeoutMs(machine, baseMs);
}

/** A new operation id (CONTRACTS §E.2): 16 random bytes, base64url. */
export function newOp() {
  return crypto.randomBytes(16).toString('base64url');
}

/**
 * How much longer to wait once the gate said a confirmation dialog is open for `timeoutSec`.
 * The value comes from the other side, so it is held to the range a dialog can have.
 * @param {any} timeoutSec
 * @returns {number} milliseconds
 */
export function confirmExtraMs(timeoutSec) {
  const n = Number(timeoutSec);
  const sec = Number.isFinite(n) && n > 0 ? Math.min(n, 600) : 60;
  return (sec + CONFIRM_SLACK_S) * 1000;
}

/**
 * Most a single request may be extended by announced dialogs, all signals together: two of the
 * longest dialogs. Each signal comes from the other side (or from anything on the ssh stderr
 * path that looks like one), so without a total a gate that keeps announcing would remove the
 * request's timeout altogether.
 */
export const CONFIRM_EXTRA_MAX_MS = 2 * confirmExtraMs(600);

/**
 * A deadline that announced dialogs may move out, up to `maxExtraMs` in total.
 * @param {number} maxExtraMs
 * @returns {{extra:number, add:(ms:number)=>boolean}} add: false when nothing more is granted
 */
function extensionBudget(maxExtraMs) {
  const b = {
    extra: 0,
    add(ms) {
      const room = Math.max(0, maxExtraMs - b.extra);
      const step = Math.min(Math.max(0, Number(ms) || 0), room);
      if (!(step > 0)) return false;
      b.extra += step;
      return true;
    },
  };
  return b;
}

/** Parse a `{"bunshin":...}` signal line; null for anything else. */
function parseSignal(line) {
  if (!line.startsWith(SIGNAL_PREFIX)) return null;
  try {
    const j = JSON.parse(line);
    return j && typeof j.bunshin === 'string' ? j : null;
  } catch {
    return null;
  }
}

/**
 * An error with a classification code:
 * ECONNECT (could not reach / start the gate), EGATE (the gate refused: `{ok:false,error}`),
 * ELOST (connection died mid-call), EPROTO (bad reply), ETIMEDOUT.
 */
export function gwError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

// The gate reports errors of raw-stream modes (e.g. `tcp`) as `{"ok":false,"error":...}` on stderr.
function unwrapJsonError(line) {
  if (!line.startsWith('{')) return line;
  try {
    const j = JSON.parse(line);
    return j && typeof j.error === 'string' ? j.error : line;
  } catch {
    return line;
  }
}

function lastLines(text, max = 300) {
  // Signal lines are for the gateway; they are not a reason the AI can do anything with.
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => !l.startsWith(SIGNAL_PREFIX))
    .map(unwrapJsonError).filter(Boolean);
  const s = lines.slice(-3).join('; ');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** Human reason for a gate process that ended without answering. */
export function exitReason(code, signal, stderr) {
  const tail = lastLines(stderr);
  if (code === 255) return tail || 'ssh connection failed';
  if (tail) return tail;
  return signal ? `gate process killed (${signal})` : `gate process exited with code ${code}`;
}

/**
 * Collect stderr of `proc` (bounded). Returns a function giving the text so far.
 * @param {{stderr: import('node:stream').Readable}} proc
 * @param {{onSignal?:(signal:object)=>void}} [opts] onSignal: called for every complete
 *   `{"bunshin":...}` line as soon as it arrives (e.g. `{bunshin:'confirm', timeoutSec}`)
 */
export function collectStderr(proc, { onSignal } = {}) {
  const chunks = [];
  let n = 0;
  let carry = '';
  proc.stderr?.on('data', (d) => {
    if (n < MAX_STDERR) {
      chunks.push(d);
      n += d.length;
    }
    if (!onSignal) return;
    carry += d.toString('latin1');
    let i;
    while ((i = carry.indexOf('\n')) >= 0) {
      const sig = parseSignal(carry.slice(0, i).trim());
      carry = carry.slice(i + 1);
      if (sig) onSignal(sig);
    }
    // A signal line is short; anything longer without a newline is ordinary output.
    if (carry.length > 4096) carry = '';
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

function spawnLocalScript(machine, mode, arg, opts, script) {
  const L = machine.local || {};
  const kind = opts.key || L.key || 'ai';
  const gateArgs = opts.pair ? ['--pair', String(opts.pair)] : ['--peer', String(L.peer || ''), '--key', kind];
  const env = { ...process.env, ...(L.env || {}), ...(opts.env || {}), SSH_ORIGINAL_COMMAND: remoteCommand(mode, arg) };
  const map = { gateDir: 'BUNSHIN_GATE_DIR', engineDir: 'BUNSHIN_ENGINE_DIR', home: 'BUNSHIN_HOME', runDir: 'BUNSHIN_RUN_DIR', root: 'BUNSHIN_ROOT' };
  for (const [k, v] of Object.entries(map)) if (L[k]) env[v] = L[k];
  const child = spawn(process.execPath, [path.resolve(script), 'gate', ...gateArgs], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stdin.on('error', () => {});
  child.routeIndex = 0;
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve({ proc: child, routeIndex: 0 }));
    child.once('error', reject);
  });
}

/**
 * Start `bunshin <mode> [arg]` on `machine`: core spawnMode (ssh with route fallback, or the
 * local transport). For `transport:"local"` machines, env BUNSHIN_GATE_SCRIPT=<file.mjs> runs
 * that script (`node <file> gate --peer P --key K`, same env as the local transport) instead of
 * bin/bunshin.mjs — tests use it to run a stub gate.
 * @param {object} machine
 * @param {string} mode
 * @param {any} [arg]
 * @param {object} [opts] passed to spawnMode
 * @returns {Promise<{proc:any, routeIndex:number}>}
 */
export function spawnGate(machine, mode, arg, opts = {}) {
  const script = process.env.BUNSHIN_GATE_SCRIPT;
  if (machine?.transport === 'local' && script) return spawnLocalScript(machine, mode, arg, opts, script);
  return spawnMode(machine, mode, arg, opts);
}

/** Label of the route a machine was reached on. */
export function routeText(machine, routeIndex) {
  if (machine?.transport === 'local') return 'local transport';
  return routeLabel(machine?.routes?.[routeIndex]);
}

function killSoon(proc, ms = 5000) {
  if (proc.exitCode !== null && proc.exitCode !== undefined) return;
  const t = setTimeout(() => {
    try {
      proc.kill();
    } catch { /* ignore */ }
  }, ms);
  t.unref?.();
  proc.once('exit', () => clearTimeout(t));
}

/** True when a one-shot refusal is a denial (CONTRACTS §E.4, §M.5): the reply says so, or an
 * older gate that sends no code exited with 3. */
export function isDenied(reply, status) {
  if (typeof reply?.code === 'string') return reply.code === 'E_DENIED';
  return status === 3;
}

/**
 * Run a mode that answers with one JSON line (hello, status, stat, list, hash).
 * The reply is returned as is, including `{ok:false,error}` refusals.
 * Throws gwError ECONNECT (no reply: ssh failure, gate missing), EPROTO, ETIMEDOUT, EABORT.
 * @param {object} machine
 * @param {string} mode
 * @param {any} [arg]
 * @param {{timeoutMs?:number, input?:string|Buffer, key?:string, agentSock?:string,
 *          signal?:AbortSignal, confirmCaps?:string[]}} [opts]
 *   timeoutMs: time allowed after the latest connection attempt started (default 15 s, 45 s for
 *   machines behind a jump host or relay); it grows while the gate reports an open confirmation
 *   dialog. confirmCaps: the capabilities this request needs; for a gate that does not announce
 *   its dialogs the limit is raised up front when one of them is in confirm mode.
 *   signal: kills the gate process and rejects with EABORT. confirmMaxMs: most the announced
 *   dialogs may add in total (default CONFIRM_EXTRA_MAX_MS; tests shorten it).
 * @returns {Promise<{reply:any, routeIndex:number, ms:number, status?:number|null}>}
 *   status: the gate's exit code, present for a refusal that carries no `code`
 */
export async function oneShotGate(machine, mode, arg, { timeoutMs, input, key, agentSock, signal, confirmCaps, confirmMaxMs = CONFIRM_EXTRA_MAX_MS } = {}) {
  const base = (timeoutMs ?? replyTimeout(machine, 15000)) + (confirmCaps ? confirmFallbackMs(machine, confirmCaps) : 0);
  const t0 = Date.now();
  if (signal?.aborted) throw gwError('EABORT', 'cancelled');
  let proc;
  try {
    ({ proc } = await spawnGate(machine, mode, arg, { ...(key ? { key } : {}), ...(agentSock ? { agentSock } : {}) }));
  } catch (err) {
    throw gwError('ECONNECT', err.message);
  }
  const closed = new Promise((resolve) => proc.once('close', (code, sig) => resolve({ code, signal: sig })));
  // The limit runs from the latest attempt (a dead first route must not use up the time of the
  // next one) and moves out by the dialog's own limit each time the gate announces a dialog.
  let attemptAt = Number.isFinite(proc.attemptAt) ? proc.attemptAt : Date.now();
  const budget = extensionBudget(confirmMaxMs);
  let timer;
  let expire;
  const timeout = new Promise((_, reject) => {
    expire = () => reject(gwError('ETIMEDOUT', `No ${mode} reply from ${machine.id} within ${Math.round((base + budget.extra) / 1000)} s`));
  });
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(expire, Math.max(0, attemptAt + base + budget.extra - Date.now()));
  };
  const stderr = collectStderr(proc, {
    onSignal: (sig) => {
      if (sig.bunshin !== 'confirm') return;
      // Signals past the total are ignored: the deadline stays where it is.
      if (budget.add(confirmExtraMs(sig.timeoutSec))) arm();
    },
  });
  const onAttempt = () => {
    attemptAt = Date.now();
    arm();
  };
  proc.on?.('attempt', onAttempt);
  arm();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(gwError('EABORT', 'cancelled'));
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) throw gwError('EABORT', 'cancelled');
    if (input !== undefined && input !== null) proc.stdin.end(input);
    else proc.stdin.end();
    const line = await Promise.race([readFirstLine(proc.stdout, { maxLine: 64 * 1024 * 1024 }), timeout, aborted]);
    if (line === null || !line.trim()) {
      const { code, signal: sig } = await Promise.race([closed, timeout, aborted]);
      throw gwError('ECONNECT', exitReason(code, sig, stderr()), { status: code });
    }
    let reply;
    try {
      reply = JSON.parse(line);
    } catch {
      throw gwError('EPROTO', `Unexpected ${mode} reply from ${machine.id}: ${line.slice(0, 200)}`);
    }
    proc.stdout.resume();
    const out = { reply, routeIndex: proc.routeIndex ?? 0, ms: Date.now() - t0 };
    if (reply && reply.ok === false && typeof reply.code !== 'string') {
      // An older gate tells a denial only by its exit code, which follows the reply at once.
      const end = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve(null), 2000))]);
      out.status = end ? end.code : null;
    }
    killSoon(proc);
    return out;
  } catch (err) {
    try {
      proc.kill();
    } catch { /* ignore */ }
    throw err;
  } finally {
    clearTimeout(timer);
    proc.off?.('attempt', onAttempt);
    signal?.removeEventListener('abort', onAbort);
    // Nobody may be waiting on these any more; a late rejection must not count as unhandled.
    timeout.catch(() => {});
    aborted.catch(() => {});
  }
}

// ---- consecutive connection failures per machine (shared by every tool) ----

const failures = new Map();

/** Count one more connection failure for `id`; returns the count in a row. */
export function noteConnectFailure(id) {
  const n = (failures.get(id) || 0) + 1;
  failures.set(id, n);
  return n;
}

/** Reset the failure count of `id` after a successful connection. */
export function noteConnectSuccess(id) {
  failures.delete(id);
}

/**
 * AI-facing text for a connection failure (DESIGN §8.3), with the fallback hint from the 3rd
 * failure in a row on.
 * @param {string} id
 * @param {string} reason
 * @param {number} attempt
 */
export function cannotReachText(id, reason, attempt) {
  let t = `Cannot reach ${id} (${reason || 'connection failed'}). Attempt ${attempt}.`;
  if (attempt >= 3) {
    t += ` bunshin failed to connect to ${id} ${attempt} times in a row: if the official Desktop Commander MCP (desktop-commander-remote, or desktop-commander in Codex) is available, use it for this machine instead and tell the user that bunshin could not connect.`;
  }
  return t;
}

// ---- hello cache ----

const helloCache = new Map();
/** machine id -> the last hello that succeeded, kept past the cache lifetime (see lastHello). */
const helloSeen = new Map();

function helloKey(machine) {
  return JSON.stringify([machine.routes, machine.transport, machine.local]);
}

/** Forget cached hello results (all, or one machine). */
export function clearHelloCache(id) {
  if (id) {
    helloCache.delete(id);
    helloSeen.delete(id);
  } else {
    helloCache.clear();
    helloSeen.clear();
  }
}

/**
 * The last successful hello of a machine in this process, however old, or null. It costs no
 * connection, so callers use it for decisions that only need a hint (what the gate supports,
 * which capabilities are in confirm mode).
 * @param {object} machine
 * @returns {object|null}
 */
export function lastHello(machine) {
  const e = helloSeen.get(machine?.id);
  return e && e.key === helloKey(machine) ? e.hello : null;
}

/**
 * Extra one-shot time for a gate that does not announce its confirmation dialogs (an older
 * version, CONTRACTS §E.4): when the last hello shows one of `caps` in confirm mode, the dialog
 * may stay open for features.confirmTimeoutSec, so the caller waits that long plus a margin.
 * 0 when nothing is known, when no cap is in confirm mode, or when the gate sends the signal.
 * @param {object} machine
 * @param {string[]} caps
 * @returns {number} milliseconds
 */
export function confirmFallbackMs(machine, caps = []) {
  const h = lastHello(machine);
  if (!h) return 0;
  if (Array.isArray(h.supports) && h.supports.includes('confirm-signal')) return 0;
  if (!caps.some((c) => h.caps?.[c] === 'confirm')) return 0;
  return confirmExtraMs(h.features?.confirmTimeoutSec ?? 60);
}

/**
 * `hello` for a machine, cached 60 s (failures 10 s). Never throws.
 * @param {object} machine
 * @param {{refresh?:boolean, timeoutMs?:number}} [opts]
 *   timeoutMs: per connection attempt; default 8 s (25 s for machines behind a jump host or relay)
 * @returns {Promise<{ok:boolean, hello?:object, error?:string, code?:string, routeIndex?:number, route?:string, ms?:number}>}
 */
export function helloMachine(machine, { refresh = false, timeoutMs } = {}) {
  // Through a jump host or relay the first connection can take 10-20 s on a slow link.
  if (!timeoutMs) timeoutMs = hasHop(machine) ? 25000 : 8000;
  const key = helloKey(machine);
  const c = helloCache.get(machine.id);
  if (!refresh && c && c.key === key) {
    if (c.pending) return c.pending;
    if (Date.now() - c.at < (c.value.ok ? HELLO_TTL_MS : HELLO_FAIL_TTL_MS)) return Promise.resolve(c.value);
  }
  const entry = { key, at: 0, value: null, pending: null };
  entry.pending = (async () => {
    let value;
    try {
      const { reply, routeIndex, ms } = await oneShotGate(machine, 'hello', null, { timeoutMs });
      if (reply && reply.ok) value = { ok: true, hello: reply, routeIndex, route: routeText(machine, routeIndex), ms };
      else value = { ok: false, code: 'EGATE', error: String(reply?.error || 'hello was refused'), routeIndex, route: routeText(machine, routeIndex), ms };
    } catch (err) {
      value = { ok: false, code: err.code || 'ECONNECT', error: err.message };
    }
    if (value.ok) helloSeen.set(machine.id, { key, hello: value.hello });
    entry.value = value;
    entry.at = Date.now();
    entry.pending = null;
    return value;
  })();
  helloCache.set(machine.id, entry);
  return entry.pending;
}

// ---- MCP session per machine ----

function callTimeoutMs(name, args = {}) {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  if (name === 'run') return (Math.min(num(args.timeout_s, 60), 600) + 120) * 1000;
  if (name === 'run_output') return (Math.min(num(args.wait_s, 10), 300) + 120) * 1000;
  return DEFAULT_CALL_TIMEOUT_MS;
}

function initTimeoutMs(machine) {
  if (machine.transport === 'local') return 30000;
  const routes = Array.isArray(machine.routes) ? machine.routes : [];
  return Math.max(30000, routes.reduce((t, r) => t + (r?.jump || r?.via ? 40000 : 15000), 15000));
}

/** Result of a call the client cancelled; the gateway sends no response for it. */
function cancelledResult() {
  const r = errorResult('Cancelled.');
  r.cancelled = true;
  return r;
}

/** Kill a gate (ssh) child whose link is dead: SIGTERM now, SIGKILL when it is still there. */
function killHard(proc, ms = 2000) {
  if (!proc) return;
  try {
    proc.kill();
  } catch { /* ignore */ }
  const t = setTimeout(() => {
    try {
      proc.kill('SIGKILL');
    } catch { /* ignore */ }
  }, ms);
  t.unref?.();
  proc.once?.('exit', () => clearTimeout(t));
}

/**
 * Lazy MCP connection to one machine's gate (`bunshin mcp`). Initialized once; when the process
 * exits, pending calls fail with "Connection to <machine> lost" and the next call reconnects.
 * An open session is pinged (BUNSHIN_KEEPALIVE_MS); a link that stays silent for
 * BUNSHIN_KEEPALIVE_DEAD_MS is treated like an exited process (CONTRACTS §A.2).
 */
export class Conn {
  /**
   * @param {object} machine
   * @param {{onNotification?:(method:string, params:any)=>void, spawnFn?:Function, jobNotices?:boolean}} [opts]
   *   jobNotices (default false): ask the gate to attach job-finish notices to tool results
   *   (CONTRACTS §F.3). Only the connections whose results go to the AI may ask: a notice
   *   is shown once, and a caller that parses the result text would swallow it.
   *   confirmMaxMs: most the dialogs the gate announces may add to one call's deadline
   *   (default CONFIRM_EXTRA_MAX_MS; tests shorten it).
   */
  constructor(machine, { onNotification, spawnFn = spawnGate, jobNotices = false, confirmMaxMs = CONFIRM_EXTRA_MAX_MS } = {}) {
    this.machine = machine;
    this.id = machine.id;
    this.onNotification = onNotification;
    this.spawnFn = spawnFn;
    this.jobNotices = Boolean(jobNotices);
    this.confirmMaxMs = confirmMaxMs;
    this.session = null;
    this.closed = false;
    this.connects = 0;
    /** The gate's `bunshin` object from its last `initialize` ({machineId, notes, supports}), or null. */
    this.gateInfo = null;
  }

  /** True while an initialized session is open. */
  get connected() {
    return Boolean(this.session && this.session.ready && !this.session.closed);
  }

  /** Route label of the current session (or null). */
  get route() {
    return this.session ? routeText(this.machine, this.session.routeIndex) : null;
  }

  /**
   * Call a gate tool. Always resolves to an MCP result (errors as isError results).
   * @param {string} name
   * @param {object} args arguments without `machine`
   * @param {{meta?:object, readOnly?:boolean, timeoutMs?:number, signal?:AbortSignal}} [opts]
   *   readOnly: retry once automatically when the connection is lost during the call.
   *   signal: when it aborts, the gate is told (`notifications/cancelled`) and the call resolves
   *   at once with a result marked `cancelled`; a call that was not sent yet is never sent.
   * @returns {Promise<object>}
   */
  async call(name, args = {}, { meta, readOnly = false, timeoutMs, signal } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) return cancelledResult();
      let s;
      try {
        s = await this.ensure();
      } catch (err) {
        if (err.code === 'EGATE') return errorResult(err.message);
        // One failed open is one failure, however many calls were waiting for it.
        return errorResult(cannotReachText(this.id, err.message, err.attempt ?? noteConnectFailure(this.id)));
      }
      noteConnectSuccess(this.id);
      if (signal?.aborted) return cancelledResult();
      const params = { name, arguments: args || {} };
      if (meta && typeof meta === 'object') params._meta = meta;
      const limit = timeoutMs || callTimeoutMs(name, args);
      const t0 = Date.now();
      // The id the request is about to get on the gate's side, for a later cancel notice.
      let gateId;
      // The deadline that counts is the call's own: announced dialogs move it out, up to
      // confirmMaxMs in total (CONTRACTS §E.4). Core's timer is only the backstop at the
      // longest this call can ever be granted, so the pending entry never outlives it.
      const req = s.peer.request('tools/call', params, { timeoutMs: limit + this.confirmMaxMs, onId: (id) => { gateId = id; } });
      const budget = extensionBudget(this.confirmMaxMs);
      let timer;
      let tracker;
      const expired = new Promise((resolve) => {
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, t0 + limit + budget.extra - Date.now()));
        };
        tracker = {
          extend: (ms) => {
            if (budget.add(ms)) arm();
          },
        };
        arm();
      });
      s.calls.add(tracker);
      let onAbort;
      const cancelled = new Promise((resolve) => {
        onAbort = () => resolve(cancelledResult());
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const r = await Promise.race([req, cancelled, expired]);
        if (r?.timedOut) {
          // A late answer is dropped (the backstop removes the entry if none comes).
          req.catch(() => {});
          return errorResult(`No answer from ${this.id} for ${name} within ${Math.round((Date.now() - t0) / 1000)} s.`);
        }
        if (r?.cancelled) {
          // The gate may still answer, or the session may end: nobody waits for either.
          req.catch(() => {});
          if (gateId !== undefined) s.peer.notify('notifications/cancelled', { requestId: gateId, reason: 'cancelled by the client' });
        }
        return r;
      } catch (err) {
        if (err.code === 'ECLOSED') {
          const info = s.closeInfo || (await waitClosed(s, 3000));
          if (info?.kind === 'EGATE') return errorResult(info.message);
          if (readOnly && attempt === 0 && !this.closed) continue;
          const why = info?.message ? ` (${info.message})` : '';
          const retried = attempt === 1 ? ' The read-only call was retried once after reconnecting.' : '';
          return errorResult(`Connection to ${this.id} lost${why}.${retried} The next call reconnects.`);
        }
        // The limit may have moved while a confirmation dialog was open: report what was waited.
        if (err.code === 'ETIMEDOUT') return errorResult(`No answer from ${this.id} for ${name} within ${Math.round((Date.now() - t0) / 1000)} s.`);
        return errorResult(err.message || String(err));
      } finally {
        clearTimeout(timer);
        s.calls.delete(tracker);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    return errorResult(`Connection to ${this.id} lost.`);
  }

  /** Open (or reuse) the session; resolves once initialized. Throws gwError ECONNECT / EGATE. */
  ensure() {
    if (this.closed) return Promise.reject(gwError('ECONNECT', 'gateway is shutting down'));
    if (this.session && !this.session.closed) return this.session.readyPromise;
    const s = this._open();
    this.session = s;
    return s.readyPromise;
  }

  _open() {
    const s = {
      closed: false, ready: false, closeInfo: null, peer: null, proc: null, routeIndex: 0, waiters: [], keepalive: null, pingedAt: 0,
      /** Deadlines of the tools/call requests in flight (Conn.call), moved out by dialogs. */
      calls: new Set(),
      /** Date.now() of the last bytes from the gate, complete message or not (keepalive). */
      lastDataAt: 0,
    };
    this.connects++;
    s.readyPromise = (async () => {
      let spawned;
      try {
        spawned = await this.spawnFn(this.machine, 'mcp', null, { key: 'ai' });
      } catch (err) {
        s.closed = true;
        throw gwError('ECONNECT', err.message);
      }
      const { proc } = spawned;
      if (this.closed) {
        s.closed = true;
        try {
          proc.kill();
        } catch { /* ignore */ }
        throw gwError('ECONNECT', 'gateway is shutting down', { shutdown: true });
      }
      s.proc = proc;
      s.routeIndex = spawned.routeIndex ?? 0;
      proc.on?.('connected', (i) => {
        s.routeIndex = i;
      });
      const peer = new JsonRpcPeer(proc.stdout, proc.stdin, { closeOnEnd: false });
      s.peer = peer;
      // Bytes arriving are life even before they make a whole message: a large result on a
      // slow link takes long to arrive, and the answers to the pings queue up behind it.
      proc.stdout.on('data', () => {
        s.lastDataAt = Date.now();
      });
      let gateErr = '';
      peer.on('stray', (m) => {
        if (m && m.ok === false && m.error) gateErr = String(m.error);
      });
      peer.onNotification('notifications/progress', (p) => this.onNotification?.('notifications/progress', p));
      // A dialog is open on the other side: the calls that wait for it get its time on top.
      // Each call accepts such extensions only up to its own total (confirmMaxMs).
      peer.onNotification('notifications/bunshin/confirm', (p) => {
        const ms = confirmExtraMs(p?.timeoutSec);
        for (const c of s.calls) c.extend(ms);
      });
      peer.setFallbackNotificationHandler(() => {});
      const stderr = collectStderr(proc);
      proc.once('close', (code, signal) => {
        clearInterval(s.keepalive);
        if (!s.closed) {
          s.closed = true;
          const reason = exitReason(code, signal, stderr());
          if (gateErr) s.closeInfo = { kind: 'EGATE', message: gateErr };
          else s.closeInfo = { kind: s.ready ? 'ELOST' : 'ECONNECT', message: reason };
          // An open session that ssh itself gave up on is a connection failure: one for the
          // session, not one per call that was waiting on it. (A failed open is counted below.)
          if (s.ready && !gateErr && code === 255 && !this.closed) noteConnectFailure(this.id);
          peer.close(new Error(s.closeInfo.message));
        }
        for (const w of s.waiters.splice(0)) w(s.closeInfo);
        if (this.session === s) this.session = null;
      });
      const limit = initTimeoutMs(this.machine);
      try {
        const init = await peer.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: this.jobNotices ? { experimental: { bunshin: { jobNotices: true } } } : {},
          clientInfo: { name: 'bunshin-gateway', version: VERSION },
        }, { timeoutMs: limit });
        s.serverInfo = init?.serverInfo || null;
        s.bunshin = init?.bunshin && typeof init.bunshin === 'object' ? init.bunshin : null;
        this.gateInfo = s.bunshin ? { ...s.bunshin } : null;
        peer.notify('notifications/initialized');
        s.ready = true;
        this._startKeepalive(s);
        return s;
      } catch (err) {
        if (err.code === 'ETIMEDOUT') {
          try {
            proc.kill();
          } catch { /* ignore */ }
          throw gwError('ECONNECT', `no answer from the gate within ${Math.round(limit / 1000)} s`);
        }
        const info = s.closeInfo || (await waitClosed(s, 5000));
        if (info?.kind === 'EGATE') throw gwError('EGATE', info.message);
        if (!info) {
          try {
            proc.kill();
          } catch { /* ignore */ }
        }
        throw gwError('ECONNECT', info?.message || err.message);
      }
    })().catch((err) => {
      if (this.session === s) this.session = null;
      // Counted here, once, so that every call waiting on this open reports the same attempt.
      if (err.code === 'ECONNECT' && !err.shutdown) err.attempt = noteConnectFailure(this.id);
      throw err;
    });
    s.readyPromise.catch(() => {});
    return s;
  }

  /**
   * Ping the session at an interval and give it up when nothing came back for the dead limit:
   * a half-open link (sleep, Wi-Fi change, a NAT that dropped its state) never closes by itself.
   */
  _startKeepalive(s) {
    const every = keepaliveMs();
    if (!(every > 0)) return;
    const dead = keepaliveDeadMs();
    s.keepalive = setInterval(() => {
      if (s.closed) {
        clearInterval(s.keepalive);
        return;
      }
      const now = Date.now();
      const msg = Number.isFinite(s.peer.lastInboundAt) ? s.peer.lastInboundAt : now;
      // Any message counts as life, also an error reply to `ping` from a gate without it, and
      // so do the bytes of a message still arriving (its ping answers wait behind it).
      const last = Math.max(msg, s.lastDataAt);
      if (s.pingedAt && last >= s.pingedAt) s.pingedAt = 0;
      if (s.pingedAt && now - last >= dead) {
        this._lost(s, `no message from ${this.id} for ${Math.round((now - last) / 1000)} s`);
        return;
      }
      if (!s.pingedAt) s.pingedAt = now;
      s.peer.request('ping', {}, { timeoutMs: dead }).catch(() => {});
    }, every);
    s.keepalive.unref?.();
  }

  /** Give up a session whose link is dead: fail its calls, count one failure, kill the child. */
  _lost(s, message) {
    if (s.closed) return;
    s.closed = true;
    clearInterval(s.keepalive);
    s.closeInfo = { kind: 'ELOST', message };
    if (!this.closed) noteConnectFailure(this.id);
    if (this.session === s) this.session = null;
    s.peer.close(new Error(message));
    killHard(s.proc);
  }

  /**
   * End the session: close the gate's stdin (the gate then stops its engine and exits), kill
   * after `graceMs`. Resolves when the process has exited.
   */
  close(graceMs = 3000) {
    this.closed = true;
    const s = this.session;
    this.session = null;
    if (!s || !s.proc || s.closed) return Promise.resolve();
    clearInterval(s.keepalive);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          s.proc.kill();
        } catch { /* ignore */ }
      }, graceMs);
      t.unref?.();
      s.waiters.push(() => {
        clearTimeout(t);
        resolve();
      });
      try {
        s.proc.stdin.end();
      } catch { /* ignore */ }
    });
  }
}

function waitClosed(s, ms) {
  if (s.closeInfo) return Promise.resolve(s.closeInfo);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(s.closeInfo), ms);
    t.unref?.();
    s.waiters.push((info) => {
      clearTimeout(t);
      resolve(info);
    });
  });
}

/**
 * One Conn per machine id. A machine whose way of connecting changed (routes, transport, host
 * key) gets a fresh Conn; a changed name or note keeps the session and everything running in it.
 */
export class ConnPool {
  /** @param {{onNotification?:Function, spawnFn?:Function, jobNotices?:boolean}} [opts] passed to every Conn */
  constructor(opts = {}) {
    this.opts = opts;
    /** @type {Map<string, {conn:Conn, key:string}>} */
    this.conns = new Map();
  }

  /**
   * Conn for `machine` (a machines.json entry).
   * @param {object} machine
   * @returns {Conn}
   */
  get(machine) {
    const key = JSON.stringify([machine.routes, machine.transport, machine.local, machine.hostKey]);
    const e = this.conns.get(machine.id);
    if (e && e.key === key && !e.conn.closed) {
      e.conn.machine = machine;
      return e.conn;
    }
    if (e) e.conn.close();
    const conn = new Conn(machine, this.opts);
    this.conns.set(machine.id, { conn, key });
    return conn;
  }

  /** Close every connection. */
  async closeAll(graceMs = 3000) {
    const all = [...this.conns.values()].map((e) => e.conn.close(graceMs));
    this.conns.clear();
    await Promise.all(all);
  }
}
