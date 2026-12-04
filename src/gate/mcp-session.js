// `mcp` mode (DESIGN §5.3): an MCP server over stdio for exactly one peer. Tools are the
// engine snapshot (minus hidden) plus native tools; every call is authorized (caps, paths,
// confirmation), audited, then forwarded to the engine or run natively.

import fs from 'node:fs';
import path from 'node:path';
import { JsonRpcPeer, errorResult } from '../core/mcp.js';
import { jsonLine } from '../core/jsonl.js';
import { VERSION } from '../core/version.js';
import { readNotes } from '../core/gatestore.js';
import {
  Engine, ENGINE_RULES, HIDDEN_ENGINE_TOOLS, PDF_RUN_REASON, engineArgs, engineCallCaps, enginePathArgs, enginePdfCall, engineRefusal, engineToolDefs,
} from './engine.js';
import { NATIVE_TOOLS, nativeRule, runSession } from './tools-native.js';
import { RunManager, pendingJobNotices, pruneRunLogs } from './jobs.js';
import { resetDesktopCache } from './desktop-client.js';
import { gateSupports } from './index.js';
import { watchAccess } from './session-watch.js';

/** MCP protocol versions this server accepts from clients. */
export const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const DEFAULT_PROTOCOL = '2025-06-18';

/**
 * Every tool a gate can offer (engine snapshot minus hidden + native tools), as static
 * definitions. The gateway lists these without contacting the gate.
 * @returns {{name:string, description:string, inputSchema:object, annotations?:object}[]}
 */
export function gateToolCatalog() {
  return [...engineToolDefs(), ...NATIVE_TOOLS.map((t) => structuredClone(t))];
}

/**
 * Capabilities a call to `name` with `args` needs, or null for an unknown tool. For engine
 * tools this depends on the arguments (a PDF target needs `run` too, see engine.js).
 */
export function toolCaps(ctx, name, args = {}) {
  const native = nativeRule(name);
  if (native) return native.caps(args, ctx);
  return engineCallCaps(name, args, { os: ctx.os });
}

/**
 * Tools this peer may use right now (every needed cap is auto or confirm).
 * @param {object} ctx gate context
 */
export function visibleTools(ctx) {
  const ok = (caps) => caps && caps.every((c) => ctx.decide(c).mode !== 'deny');
  const out = [];
  for (const t of engineToolDefs()) if (ok(toolCaps(ctx, t.name))) out.push(t);
  for (const t of NATIVE_TOOLS) {
    const rule = nativeRule(t.name);
    if (rule.os && rule.os !== ctx.os) continue;
    if (ok(rule.caps({}, ctx))) out.push(structuredClone(t));
  }
  return out;
}

function clip(s, n = 300) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) : t;
}

function engineSummary(name, args, paths) {
  switch (name) {
    case 'start_process':
      return args.command;
    case 'move_file':
      return paths.join(' -> ');
    case 'start_search':
      return `${paths[0] || ''} (${args.searchType || 'files'}: ${args.pattern ?? ''})`;
    case 'set_config_value':
      return `set ${args.key}`;
    case 'get_config':
      return 'get config';
    default:
      if (paths.length) return paths.join(', ');
      if (args.pid !== undefined) return `pid ${args.pid}`;
      if (args.sessionId !== undefined) return `search ${args.sessionId}`;
      return '';
  }
}

/** Set `value` at location `at` (`['options', 'script', 0, 'path']`) inside `obj`. */
function setAt(obj, at, value) {
  let cur = obj;
  for (let i = 0; i < at.length - 1; i++) cur = cur[at[i]];
  cur[at[at.length - 1]] = value;
}

/** Summary paths: each checked path once, in argument order. */
function uniquePaths(paths) {
  return [...new Set(paths.map((p) => p.value))];
}

// --- result filtering: listings and search results must not reveal protected paths ---------

const LIST_ROW = /^\[(DIR|FILE)\] (.+)$/;
const SEARCH_ROWS = [/^📄 (.+?):(\d+) - /u, /^ {3}(.+?):(\d+) · /u, /^📁 (.+)$/u];

function filterText(text, pathOf, readable) {
  let hidden = 0;
  const lines = String(text).split('\n').filter((line) => {
    const p = pathOf(line.replace(/\r$/, ''));
    if (!p || readable(p)) return true;
    hidden++;
    return false;
  });
  if (hidden) lines.push(`[bunshin: ${hidden} entr${hidden === 1 ? 'y' : 'ies'} in protected or disallowed paths hidden]`);
  return lines.join('\n');
}

function filterResult(ctx, name, args, result) {
  if (!result || !Array.isArray(result.content)) return result;
  let pathOf;
  if (name === 'list_directory') {
    const root = args.path;
    pathOf = (line) => {
      const m = LIST_ROW.exec(line);
      return m ? path.join(root, m[2]) : null;
    };
  } else if (name === 'start_search' || name === 'get_more_search_results') {
    pathOf = (line) => {
      for (const re of SEARCH_ROWS) {
        const m = re.exec(line);
        if (m) return m[1];
      }
      return null;
    };
  } else {
    return result;
  }
  const readable = ctx.readFilter();
  return {
    ...result,
    content: result.content.map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? { ...c, text: filterText(c.text, pathOf, readable) } : c)),
  };
}

// --- tools/call --------------------------------------------------------------------------------

/**
 * Finished jobs of this accessor that were not announced yet, as extra text items after the
 * tool's own content. Only for clients that asked for them in `initialize` (the gateway's MCP
 * server): the notices are marked announced when read, and a client that prints or parses the
 * result text would consume them without showing them to the AI.
 */
function withJobNotices(ctx, result) {
  if (!ctx.jobNotices || ctx.exiting || ctx.features?.notify === false) return result;
  let notices = [];
  try {
    notices = pendingJobNotices(ctx.peerId) || [];
  } catch { /* a notice must never fail a call */ }
  if (!Array.isArray(notices) || !notices.length || !result || !Array.isArray(result.content)) return result;
  return { ...result, content: [...result.content, ...notices.map((text) => ({ type: 'text', text: String(text) }))] };
}

/**
 * Handle one tools/call: authorize, run, filter, audit.
 * @param {object} ctx gate context (with ctx.engine, ctx.runs)
 * @param {{name:string, arguments?:object}} params
 */
export async function callTool(ctx, params) {
  return withJobNotices(ctx, await runTool(ctx, params));
}

async function runTool(ctx, params) {
  const t0 = Date.now();
  const name = String(params?.name ?? '');
  let args = params?.arguments ?? {};
  const audit = (e) => ctx.audit({ tool: name, ms: Date.now() - t0, ...e });
  if (typeof args !== 'object' || Array.isArray(args)) return errorResult(`Arguments of ${name} must be an object.`);
  // Engine calls are checked and forwarded in the form the engine itself would turn them into
  // (a JSON string `content` becomes the page operations it holds), so both see one value.
  if (!nativeRule(name)) args = engineArgs(name, args);

  // Everything below (capabilities of the call, which session `run` uses) is worked out from
  // the peer record, so bring it up to date first: a permission changed a moment ago must
  // apply to this call, not to the next one.
  const lost = ctx.refresh?.();
  if (lost) {
    audit({ cap: '-', decision: 'deny', ok: false, summary: '', error: lost });
    ctx.requestExit?.(3, lost);
    return errorResult(lost);
  }

  const native = nativeRule(name);
  const rule = native ? null : !HIDDEN_ENGINE_TOOLS.has(name) && Object.hasOwn(ENGINE_RULES, name) && ENGINE_RULES[name];
  if (!native && !rule) {
    audit({ cap: '-', decision: 'deny', ok: false, summary: '', error: 'unknown tool' });
    return errorResult(`Unknown tool "${name}" on ${ctx.machineId}.`);
  }
  if (native?.os && native.os !== ctx.os) return errorResult(`${name} is only available on Windows machines; ${ctx.machineId} runs ${ctx.os}.`);
  // Windows `run` with session auto: the session follows `admin`, which the owner may change
  // while a confirm dialog is open (the session watcher refreshes the peer record meanwhile).
  // Choose it once, here, so the capabilities that are authorized and the session the handler
  // runs in come from the same record: a copy of the arguments with the session written out.
  if (name === 'run' && ctx.os === 'windows') args = { ...args, session: runSession(args, ctx) };

  let caps;
  let paths = [];
  let summary;
  let pdf = false;
  try {
    caps = toolCaps(ctx, name, args);
    if (rule) {
      const refusal = engineRefusal(name, args);
      if (refusal) {
        audit({ cap: caps.join('+') || 'any', decision: 'deny', ok: false, summary: clip(args.path), error: refusal });
        return errorResult(refusal);
      }
      // Whether the call falls under the PDF rule is decided here, before authorize: the
      // capabilities it needs depend on it.
      pdf = enginePdfCall(name, args, { os: ctx.os });
      paths = enginePathArgs(name, args, { os: ctx.os });
    }
    summary = native ? native.summary(args) : engineSummary(name, args, uniquePaths(paths));
  } catch (err) {
    audit({ cap: (caps || []).join('+') || 'any', decision: 'deny', ok: false, summary: '', error: err.message });
    return errorResult(`Invalid arguments for ${name}: ${err.message}`);
  }
  summary = clip(summary);
  const capText = caps.join('+') || 'any';
  // What the person at the machine is asked to approve may say more than the audit log keeps
  // (`input`: the text that will be typed is shown in the dialog, never written to the log).
  let askSummary = summary;
  if (typeof native?.confirmSummary === 'function') {
    try {
      askSummary = clip(native.confirmSummary(args) ?? summary);
    } catch { /* the audit form is the fallback */ }
  }

  const auth = await ctx.authorize({ tool: name, caps, paths: paths.map((p) => ({ kind: p.kind, path: p.value })), summary: askSummary });
  if (!auth.ok) {
    // Say why a file tool asks for `run` (or `admin`, on Windows), or the denial looks like a mistake.
    const why = pdf && (auth.cap === 'run' || auth.cap === 'admin') ? ` ${PDF_RUN_REASON}${auth.cap === 'admin' ? ' (and, on Windows, admin)' : ''}.` : '';
    const error = `${auth.error}${why}`;
    audit({ cap: capText, decision: 'deny', ok: false, summary, error });
    if (auth.fatal) ctx.requestExit?.(3, auth.error);
    return errorResult(error);
  }

  let result;
  let callArgs = args;
  // The tray shows activity from here until the result is there (a long `run` included).
  const stopActivity = ctx.activityWhile?.(`${name}${summary ? ' ' + clip(summary, 60) : ''}`);
  try {
    if (native) {
      result = await native.handler(ctx, args);
    } else {
      // Forward the normalized absolute paths that were checked, so the engine acts on exactly them.
      callArgs = structuredClone(args);
      let refused = null;
      paths.forEach((p, i) => {
        const abs = auth.paths[i];
        setAt(callArgs, p.at, abs);
        if (!p.notDir || refused) return;
        // The engine answers a directory with a recursive listing that no filter sees.
        let isDir = false;
        try {
          isDir = fs.statSync(abs).isDirectory();
        } catch { /* missing: the engine reports it */ }
        if (isDir) refused = `${p.value} is a directory; ${name} reads files. Use list_directory to list it.`;
      });
      if (refused) {
        result = errorResult(refused);
      } else {
        result = await ctx.engine.call(name, callArgs);
        result = filterResult(ctx, name, callArgs, result);
      }
    }
  } catch (err) {
    result = errorResult(err.code === 'ECLOSED' && !err.message.startsWith('Engine') ? `Engine connection lost on ${ctx.machineId}: ${err.message}` : err.message);
  } finally {
    try {
      stopActivity?.();
    } catch { /* never fails a call */ }
  }
  const ok = !result?.isError;
  audit({ cap: capText, decision: auth.decision, ok, summary, ...(ok ? {} : { error: clip(result?.content?.[0]?.text, 200) }) });
  return result ?? errorResult(`${name} returned nothing.`);
}

const envMs = (name, def) => {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
};

/**
 * Serve MCP on ctx.stdin/ctx.stdout until stdin EOF, a signal, the peer losing access, or the
 * gateway going silent. Ends by killing the engine tree and every non-job run; jobs survive.
 * @param {object} ctx gate context
 * @param {{autoUpdate?:(o:{trigger:string})=>Promise<any>}} [opts] autoUpdate: replaces the
 *   auto-update trigger (tests)
 * @returns {Promise<number>} exit code
 */
export function runMcp(ctx, { autoUpdate } = {}) {
  const t0 = Date.now();
  ctx.engine = new Engine({ machineId: ctx.machineId });
  ctx.runs = new RunManager({ os: ctx.os });
  try {
    pruneRunLogs(3);
  } catch { /* best effort */ }
  const rpc = new JsonRpcPeer(ctx.stdin, ctx.stdout);
  // confirm.js announces an open dialog through this (GateContext.signalConfirm).
  ctx.notifyClient = (method, params) => rpc.notify(method, params);

  // Half-open connections: when the network drops without a FIN, sshd keeps this process (and
  // the engine and every command it started) for hours. A gateway that supports it pings every
  // 30 s whatever it is waiting for; once the first ping was seen, silence means it is gone.
  const idleMs = envMs('BUNSHIN_GATE_IDLE_MS', 120000);
  const idleTickMs = Math.max(20, envMs('BUNSHIN_GATE_IDLE_TICK_MS', 5000));
  let armed = false;
  let idleStrikes = 0;
  // JsonRpcPeer.lastInboundAt is the time of the last valid message; a peer object without it
  // falls back to "any bytes on stdin".
  let lastBytes = Date.now();
  if (typeof rpc.lastInboundAt !== 'number') {
    ctx.stdin.on?.('data', () => {
      lastBytes = Date.now();
    });
  }
  const lastInbound = () => (typeof rpc.lastInboundAt === 'number' ? rpc.lastInboundAt : lastBytes);

  return new Promise((resolve) => {
    let done = false;
    let watch = null;
    let idleTimer = null;
    const finish = (code) => {
      if (done) return;
      done = true;
      ctx.exiting = true;
      watch?.stop();
      clearInterval(idleTimer);
      ctx.engine.kill();
      ctx.runs.killAll();
      rpc.close();
      for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.off(s, onSignal);
      resolve(code);
    };
    const onSignal = () => finish(0);
    for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(s, onSignal);
    const sessionAudit = (result, summary, ok = false) => ctx.audit({ tool: 'session', cap: '-', decision: ok ? 'auto' : 'deny', ok, ms: Date.now() - t0, result, summary });
    // The response is written in a microtask after the handler resolves; exit after it. A reason
    // goes out last as a `{"ok":false,"error":...}` line (like a refused connection), so a call
    // the gateway sends before it sees the exit fails with that reason, not "connection lost".
    let exitAsked = false;
    ctx.requestExit = (code, reason) => {
      if (exitAsked) return;
      exitAsked = true;
      ctx.exiting = true;
      // Jobs are detached on purpose and keep running; the entry says the session was ended.
      if (code === 3 && reason) sessionAudit('revoked', reason);
      setImmediate(() => {
        if (reason && !done) {
          try {
            ctx.stdout.write(jsonLine({ ok: false, error: reason, code: 'E_DENIED' }));
          } catch { /* stdout gone */ }
        }
        finish(code);
      });
    };
    process.once('exit', () => {
      ctx.engine.kill();
      ctx.runs.killAll();
    });

    // Access is re-checked while the session is open, not only when a call arrives: a
    // suspended, removed or expired accessor (or a replaced key) ends the session with what it
    // started. Losing `run` alone keeps the session and stops what `run` had started.
    watch = watchAccess(ctx, {
      caps: [],
      watch: ['run'],
      onLost: (message) => ctx.requestExit(3, message),
      onDenied: (cap) => {
        const reason = ctx.decide(cap).reason;
        ctx.runs.killAll();
        // The engine holds the processes started with start_process; it starts again on the
        // next engine call.
        ctx.engine.kill({ final: false });
        // Closing the helper connection ends a desktop-session `run` that is in progress.
        resetDesktopCache();
        sessionAudit('revoked', `${cap} was withdrawn (${reason}); the commands started in this session were stopped`);
      },
    });

    if (idleMs > 0) {
      idleTimer = setInterval(() => {
        if (!armed || done) return;
        if (Date.now() - lastInbound() <= idleMs) {
          idleStrikes = 0;
          return;
        }
        // Two ticks in a row: the second gives queued stdin a chance to be read after a
        // blocking call.
        if (++idleStrikes < 2) return;
        sessionAudit('idle', `no message from the gateway for ${Math.round((Date.now() - lastInbound()) / 1000)} s`, true);
        finish(0);
      }, idleTickMs);
      idleTimer.unref?.();
    }

    let updateAsked = false;
    const triggerAutoUpdate = () => {
      if (updateAsked) return;
      updateAsked = true;
      // On machines that only run a gate nothing else would ever start an update. Not
      // awaited: it asks the network and must never delay the session.
      (async () => {
        const fn = autoUpdate || (await import('../ops/autoupdate.js')).maybeAutoUpdate;
        await fn?.({ trigger: 'gate' });
      })().catch(() => {});
    };

    rpc.onRequest('initialize', (p) => {
      ctx.jobNotices = p?.capabilities?.experimental?.bunshin?.jobNotices === true;
      setImmediate(triggerAutoUpdate);
      let notes = '';
      try {
        notes = String(readNotes() || '');
      } catch { /* no notes */ }
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(p?.protocolVersion) ? p.protocolVersion : DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'bunshin-gate', version: VERSION },
        // Read by the bunshin gateway; other clients ignore it.
        bunshin: { machineId: ctx.machineId, notes, supports: gateSupports() },
      };
    });
    rpc.onRequest('ping', () => {
      armed = true;
      return {};
    });
    rpc.onRequest('tools/list', () => {
      const lost = ctx.refresh();
      if (lost) {
        ctx.requestExit(3, lost);
        const err = new Error(lost);
        err.code = -32001;
        throw err;
      }
      return { tools: visibleTools(ctx) };
    });
    rpc.onRequest('tools/call', (p) => callTool(ctx, p));
    rpc.on('close', () => finish(0));
    ctx.stdout.on?.('error', () => finish(0));
  });
}
