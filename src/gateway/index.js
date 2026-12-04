// The gateway (DESIGN §8.3): the single MCP server the AI sees, on stdio. tools/list is static
// (no network at startup); gate tools are routed to the machine's lazily opened gate session,
// gateway tools run here.

import crypto from 'node:crypto';
import { JsonRpcPeer, errorResult } from '../core/mcp.js';
import { loadMachines, getMachine } from '../core/clientstore.js';
import { appendGatewayLog, pruneGatewayLog } from '../core/log.js';
import { VERSION } from '../core/version.js';
import { ID_RE } from '../core/gatestore.js';
import { loadCatalog } from './catalog.js';
import { ConnPool, newOp } from './conn.js';
import { ForwardManager } from './forward.js';
import { callGatewayTool } from './tools.js';
import { maybeAutoUpdate } from './autoupdate.js';

/** Delay before the daily features.autoUpdate check, so it never slows down startup. */
const AUTO_UPDATE_DELAY_MS = 30000;
/** Characters of an error text kept in a gateway log line. */
const LOG_ERROR_MAX = 200;

/** Protocol versions the gateway accepts from clients (newest last). */
export const SUPPORTED_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const DEFAULT_PROTOCOL = '2025-06-18';

/** Server instructions for the AI (≤ 1200 chars). */
export const INSTRUCTIONS = [
  'bunshin lets you operate the user\'s other machines: run commands, read and write files, transfer files and directories, forward ports, and on Windows take screenshots and use keyboard/mouse.',
  'Every machine tool needs a `machine` argument (a machine id). Call `machines` first: it lists the machines, whether they are online, your permissions and each machine\'s notes. Notes also come with a machine\'s first result; read them before working on it.',
  'Prefer `run` for shell commands: one call runs the command and returns its output (long commands: run_output; work that must survive disconnects: job_start). Use `transfer` to copy files between machines ("<machine>:<path>", "local:<path>" = this machine).',
  'Permissions are set by the user on each machine. When something is denied, tell the user instead of working around it.',
  'The first call to a machine may take 10-20 s (relayed or slow links); later calls reuse the connection.',
  'If a bunshin tool fails to connect 3 times in a row (connection errors, not permission denials or a command\'s own failure), fall back to the official Desktop Commander MCP (`desktop-commander-remote`; `desktop-commander` in Codex) if it is available and tell the user.',
].join('\n');

function machinesSafe() {
  try {
    return loadMachines().machines;
  } catch {
    return [];
  }
}

function knownIds() {
  const ids = machinesSafe().map((m) => m.id);
  return ids.length ? ids.join(', ') : 'none configured';
}

/** Short audit summary of a call: command or path(s), never contents. */
function summarize(name, args = {}) {
  if (typeof args.command === 'string') return args.command;
  if (name === 'transfer') return `${args.from} -> ${args.to}`;
  if (name === 'forward') return `${args.action} ${args.machine || ''}:${args.remote_port ?? ''} local ${args.local_port ?? ''}`.trim();
  if (name === 'run_many') return `${(args.machines || []).join(',')}: ${args.command}`;
  for (const k of ['path', 'file_path', 'source', 'id']) if (typeof args[k] === 'string') return args.destination ? `${args[k]} -> ${args.destination}` : args[k];
  if (Array.isArray(args.paths)) return args.paths.join(', ');
  return '';
}

function resultText(result) {
  return (result?.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
}

/** Notes text as compared and shown: line ends unified, outer blank space dropped. */
function cleanNotes(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim();
}

/** The notes text in a `notes_get` result: its first item ('' for the gate's "no notes" text). */
function notesOf(result) {
  const first = result?.content?.[0];
  const text = cleanNotes(first?.type === 'text' ? first.text : '');
  return text === '(no notes)' ? '' : text;
}

/**
 * Start the gateway MCP server on a stream pair (default: process stdio).
 * @param {{input?:import('node:stream').Readable, output?:import('node:stream').Writable, log?:boolean,
 *          autoUpdate?:boolean, autoUpdateDelayMs?:number, autoUpdateFn?:Function}} [opts]
 *   autoUpdate (default true): run the features.autoUpdate check once, 30 s after start
 *   (autoUpdateDelayMs / autoUpdateFn replace the delay and the check in tests).
 * @returns {Promise<{server:JsonRpcPeer, pool:ConnPool, forwards:ForwardManager, closed:Promise<void>, close:()=>Promise<void>}>}
 */
export async function startGateway({
  input = process.stdin, output = process.stdout, log = true,
  autoUpdate = true, autoUpdateDelayMs = AUTO_UPDATE_DELAY_MS, autoUpdateFn = maybeAutoUpdate,
} = {}) {
  const catalog = await loadCatalog();
  // The check must never take the gateway down, whatever it does: a throw, a rejection, or an
  // update module that is not there.
  if (autoUpdate) setTimeout(() => Promise.resolve().then(() => autoUpdateFn()).catch(() => {}), autoUpdateDelayMs).unref();
  // Relay connections started by this process (ssh ProxyCommand `bunshin relay-pipe`) carry
  // this id, so one approval on a relay machine covers them all (CONTRACTS §E.2).
  if (!process.env.BUNSHIN_OP) process.env.BUNSHIN_OP = newOp();
  if (log) {
    try {
      pruneGatewayLog();
    } catch { /* housekeeping only */ }
  }
  const server = new JsonRpcPeer(input, output, { closeOnEnd: true });
  const pool = new ConnPool({
    // These connections carry results to the AI, so they ask the gate for job-finish notices.
    jobNotices: true,
    onNotification: (method, params) => {
      // Progress of a gate call: the token is the AI client's own, relay as is.
      if (method === 'notifications/progress') server.notify(method, params);
    },
  });
  const forwards = new ForwardManager();

  // ---- notes reach the AI on first use (CONTRACTS §Q) ----
  /** `<machine id>\0<sha256 of notes>` of every notes text the AI has been shown. */
  const shownNotes = new Set();
  const notesKey = (id, notes) => `${id}\0${crypto.createHash('sha256').update(notes).digest('hex')}`;
  const notesShown = (id, notes) => {
    const text = cleanNotes(notes);
    if (text) shownNotes.add(notesKey(id, text));
  };
  /**
   * The machine's notes as one text item when the AI has not seen this text yet (then counted
   * as shown), else null. Used after every gate tool result, also by `run_many` for each machine.
   * @param {import('./conn.js').Conn} conn
   */
  const unseenNotes = (conn) => {
    const info = conn?.gateInfo;
    // An older gate sends no `bunshin` object: nothing is known, nothing is attached.
    if (!info || typeof info.notes !== 'string') return null;
    const text = cleanNotes(info.notes);
    if (!text) return null;
    const key = notesKey(conn.id, text);
    if (shownNotes.has(key)) return null;
    shownNotes.add(key);
    return { type: 'text', text: `[bunshin] Notes for ${conn.id} (written by the machine's owner; shown once per session):\n${text}` };
  };
  /** After a gate tool call: attach the machine's notes when the AI has not seen this text yet. */
  const withNotes = async (conn, name, args, result) => {
    const info = conn.gateInfo;
    // An older gate sends no `bunshin` object: nothing is known, nothing is attached.
    if (!info || typeof info.notes !== 'string') return result;
    // The notes tools print or replace the text themselves: nothing is attached to them.
    if (name === 'notes_get') {
      if (!result?.isError) {
        info.notes = notesOf(result);
        notesShown(conn.id, info.notes);
      }
      return result;
    }
    if (name === 'notes_set') {
      if (result?.isError) return result;
      // The text changed on the machine: read it back over the same session, so the next
      // result carries what the notes say now.
      const now = await conn.call('notes_get', {}, { timeoutMs: 20000 }).catch(() => null);
      if (!now || now.isError || !Array.isArray(now.content)) return result;
      info.notes = notesOf(now);
      // Anything the gate attached to that reply (a job-finish notice is shown only once)
      // belongs to the AI, not to this internal read.
      const extra = now.content.slice(1);
      return extra.length && Array.isArray(result.content) ? { ...result, content: [...result.content, ...extra] } : result;
    }
    if (!Array.isArray(result?.content)) return result;
    const item = unseenNotes(conn);
    return item ? { ...result, content: [...result.content, item] } : result;
  };

  // ---- cancellation (CONTRACTS §M.4) ----
  /** request id -> AbortController of every tools/call in flight. */
  const inflight = new Map();
  server.onNotification('notifications/cancelled', (params) => {
    inflight.get(params?.requestId)?.abort();
  });

  server.onRequest('initialize', (params) => {
    const asked = params?.protocolVersion;
    return {
      protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : DEFAULT_PROTOCOL,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'bunshin', version: VERSION },
      instructions: INSTRUCTIONS,
    };
  });
  server.onRequest('ping', () => ({}));
  server.onRequest('tools/list', () => ({ tools: catalog.list(machinesSafe()) }));
  server.onRequest('tools/call', async (params, msg) => {
    const name = params?.name;
    const args = params?.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {};
    const meta = params?._meta && typeof params._meta === 'object' ? params._meta : undefined;
    const t0 = Date.now();
    const abort = new AbortController();
    const signal = abort.signal;
    const reqId = msg?.id;
    if (reqId !== undefined && reqId !== null) inflight.set(reqId, abort);
    let machineId = null;
    let result;
    try {
      if (catalog.isGatewayTool(name)) {
        const token = meta?.progressToken;
        const notifyProgress = token !== undefined && token !== null
          ? (progress, total, message) => server.notify('notifications/progress', { progressToken: token, progress, ...(total !== undefined ? { total } : {}), ...(message ? { message } : {}) })
          : undefined;
        machineId = args.machine || null;
        result = await callGatewayTool(name, args, { pool, forwards, notifyProgress, signal, notesShown, unseenNotes });
      } else if (catalog.isGateTool(name)) {
        machineId = typeof args.machine === 'string' ? args.machine : null;
        delete args.machine;
        if (!machineId) {
          result = errorResult(`Missing required argument "machine". Known machines: ${knownIds()}.`);
        } else if (!ID_RE.test(machineId) || !getMachineSafe(machineId)) {
          result = errorResult(`Unknown machine "${machineId}". Known machines: ${knownIds()}. Call machines for details.`);
        } else {
          const conn = pool.get(getMachineSafe(machineId));
          result = await conn.call(name, args, { meta, readOnly: catalog.isRetrySafe(name), signal });
          if (!signal.aborted) result = await withNotes(conn, name, args, result);
        }
      } else {
        const err = new Error(`Unknown tool: ${name}`);
        err.code = -32602;
        throw err;
      }
    } finally {
      if (inflight.get(reqId) === abort) inflight.delete(reqId);
    }
    const cancelled = signal.aborted;
    if (log) {
      const failed = cancelled || Boolean(result?.isError);
      appendGatewayLog({
        machine: machineId, tool: name, ok: !failed, ms: Date.now() - t0, summary: summarize(name, args),
        // The start of the reason is enough to find a failed call again; results are not logged.
        ...(failed ? { error: (cancelled ? 'cancelled by the client' : resultText(result)).slice(0, LOG_ERROR_MAX) } : {}),
      });
    }
    // A cancelled request gets no response (MCP): the handler never settles, so nothing is sent.
    if (cancelled) return new Promise(() => {});
    return result;
  });
  server.setFallbackNotificationHandler(() => {});

  let closing = null;
  const close = () => {
    if (!closing) {
      closing = (async () => {
        server.close();
        for (const c of inflight.values()) c.abort();
        // Both wait for their child processes: the caller exits right after this resolves.
        await Promise.all([forwards.closeAll(), pool.closeAll()]);
      })();
    }
    return closing;
  };
  const closed = new Promise((resolve) => server.once('close', () => close().then(resolve)));
  return { server, pool, forwards, catalog, closed, close };
}

function getMachineSafe(id) {
  try {
    return getMachine(id);
  } catch {
    return null;
  }
}
