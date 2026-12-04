// Handlers of the gateway's own tools (DESIGN §8.3): machines, run_many, transfer, forward, doctor.

import { textResult, errorResult } from '../core/mcp.js';
import { loadMachines, getMachine } from '../core/clientstore.js';
import { CAPS, capApplies } from '../core/policy.js';
import { helloMachine } from './conn.js';
import { transfer, formatBytes } from './transfer.js';
import { runDoctor, formatDoctor } from './doctor.js';

const PROGRESS_EVERY_MS = 2000;

function capsLine(caps, osn) {
  const by = { auto: [], confirm: [], deny: [] };
  for (const c of CAPS) {
    if (osn !== 'unknown' && !capApplies(c, osn)) continue;
    const m = caps?.[c];
    (by[m] || by.deny).push(c);
  }
  return `auto: ${by.auto.join(', ') || '-'} | confirm: ${by.confirm.join(', ') || '-'} | deny: ${by.deny.join(', ') || '-'}`;
}

function indent(text, pad = '    ') {
  return String(text).split(/\r?\n/).map((l) => (l ? pad + l : l)).join('\n');
}

/**
 * `machines {refresh?}`: every machine with online state (parallel hello, cached 60 s; it waits
 * up to 8 s per machine, 25 s for machines behind a jump host or relay), route, effective caps,
 * desktop availability and notes.
 * @param {object} args
 * @param {{notesShown?:(id:string, notes:string)=>void}} [ctx] notesShown: told about every
 *   notes text printed here, so the gateway does not attach the same text to a later result
 */
export async function machinesTool(args = {}, { notesShown } = {}) {
  const list = loadMachines().machines;
  if (!list.length) {
    return textResult('No machines are configured. Ask the user to add one (bunshin UI → 添加机器, or `bunshin machine add` / `bunshin pair create`).');
  }
  const results = await Promise.all(list.map((m) => helloMachine(m, { refresh: Boolean(args.refresh) })));
  const online = results.filter((r) => r.ok).length;
  const out = [`${list.length} machine(s), ${online} online. Pass the id as \`machine\` to the other tools.`, ''];
  list.forEach((m, i) => {
    const r = results[i];
    const h = r.hello || {};
    const osn = h.os || m.os || 'unknown';
    const name = h.name || m.name || m.id;
    if (!r.ok) {
      const why = r.code === 'EGATE' ? `refused by the gate: ${r.error}` : `offline: ${r.error}`;
      out.push(`## ${m.id} — ${name} (${osn}) — ${why}`);
      if (m.notes) out.push(`  local note: ${m.notes}`);
      out.push('');
      return;
    }
    out.push(`## ${m.id} — ${name} (${osn}) — online via ${r.route} (${r.ms} ms)`);
    out.push(`  caps: ${capsLine(h.caps, osn)}`);
    if (osn === 'windows') {
      const d = h.desktop || {};
      out.push(`  desktop: ${d.available ? `available${d.user ? ` (user ${d.user}${d.elevated ? ', elevated' : ''})` : ''}` : 'not available (nobody logged in or helper not running)'}`);
    }
    if (h.version) out.push(`  bunshin ${h.version}${h.engineVersion ? `, engine ${h.engineVersion}` : ', engine not installed'}`);
    if (m.notes) out.push(`  local note: ${m.notes}`);
    const notes = String(h.notes || '').trim();
    if (notes) notesShown?.(m.id, notes);
    out.push(notes ? `  notes:\n${indent(notes)}` : '  notes: (none)');
    out.push('');
  });
  return textResult(out.join('\n').trimEnd());
}

function resultText(r) {
  return (r?.content || []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
}

/**
 * `run_many {machines[], command, timeout_s?}`: parallel `run`, combined output per machine.
 * A cancelled call (ctx.signal) tells the gates that already run the command and never sends
 * it to a machine whose connection was not open yet. ctx.unseenNotes: the gateway's notes
 * hook; a machine's notes the AI has not seen yet go into that machine's section, as with a
 * single `run` (CONTRACTS §Q).
 */
export async function runManyTool(args = {}, { pool, signal, unseenNotes }) {
  const ids = Array.isArray(args.machines) ? [...new Set(args.machines.map(String))] : [];
  if (!ids.length) return errorResult('machines must be a non-empty array of machine ids.');
  if (typeof args.command !== 'string' || !args.command.trim()) return errorResult('command is required.');
  const unknown = ids.filter((id) => !getMachine(id));
  if (unknown.length) return errorResult(`Unknown machine(s): ${unknown.join(', ')}. Call machines to see the configured machines.`);
  const runArgs = { command: args.command };
  if (args.timeout_s !== undefined) runArgs.timeout_s = args.timeout_s;
  const conns = ids.map((id) => pool.get(getMachine(id)));
  const results = await Promise.all(conns.map((conn) => conn.call('run', runArgs, { signal })));
  // Notes are taken (and counted as shown) only for a result that goes out: a cancelled call
  // sends nothing.
  const notes = signal?.aborted ? [] : conns.map((conn) => unseenNotes?.(conn) || null);
  const failed = results.filter((r) => r?.isError).length;
  const text = ids.map((id, i) => {
    const r = results[i];
    return `=== ${id}${r?.isError ? ' (error)' : ''} ===\n${resultText(r)}${notes[i] ? `\n\n${notes[i].text}` : ''}`;
  }).join('\n\n');
  return failed === ids.length ? errorResult(text) : textResult(text);
}

/**
 * `transfer {from, to, overwrite?, resume?, sync?, verify?}` (§8.5).
 * @param {object} args
 * @param {{notifyProgress?:Function, signal?:AbortSignal, progressEveryMs?:number}} ctx
 *   progressEveryMs: interval of the progress notifications (tests shorten it)
 */
export async function transferTool(args = {}, { notifyProgress, signal, progressEveryMs = PROGRESS_EVERY_MS } = {}) {
  if (typeof args.from !== 'string' || typeof args.to !== 'string') return errorResult('from and to are required ("<machine>:<path>" or "local:<path>").');
  let timer = null;
  let latest = null;
  let sent = -1;
  // MCP wants a progress value that increases with every notification: nothing is sent while
  // the value stands still (hashing, a stalled link), and it never passes the total (bytes of
  // a copy that had to be redone are counted twice).
  const report = (p) => {
    if (!p) return;
    const total = p.total || undefined;
    const value = total === undefined ? p.bytes : Math.min(p.bytes, total);
    if (!(value > sent)) return;
    sent = value;
    notifyProgress(value, total, `${p.files}/${p.fileCount} file(s), ${formatBytes(value)}${total ? ` of ${formatBytes(total)}` : ''}`);
  };
  if (notifyProgress) {
    // Every 2 s while bytes move (only when the client asked).
    timer = setInterval(() => report(latest), progressEveryMs);
    timer.unref?.();
  }
  try {
    const r = await transfer({
      from: args.from,
      to: args.to,
      overwrite: args.overwrite === true,
      resume: args.resume !== false,
      sync: args.sync === true,
      verify: args.verify !== false,
    }, {
      signal,
      onProgress: (p) => {
        latest = p;
      },
    });
    // The final value, once (skipped when the last tick already sent it).
    if (notifyProgress && !signal?.aborted) report(latest);
    return r.ok ? textResult(r.text) : errorResult(r.text);
  } catch (err) {
    return errorResult(`Transfer failed: ${err.message}`);
  } finally {
    if (timer) clearInterval(timer);
  }
}

/** `forward {action, machine?, remote_port?, local_port?}`. */
export async function forwardTool(args = {}, { forwards, signal }) {
  const action = args.action;
  if (action === 'list') {
    const list = forwards.list();
    if (!list.length) return textResult('No active port forwards.');
    return textResult(list.map((f) => `127.0.0.1:${f.localPort} -> ${f.machine}:127.0.0.1:${f.remotePort} (since ${f.started}, ${f.connections} connection(s), ${f.active} active${f.lastError ? `, last error: ${f.lastError}` : ''})`).join('\n'));
  }
  if (action === 'stop') {
    if (args.local_port === undefined) return errorResult('stop needs local_port.');
    return forwards.stop(Number(args.local_port)) ? textResult(`Stopped forward on 127.0.0.1:${args.local_port}.`) : errorResult(`No forward on local port ${args.local_port}.`);
  }
  if (action === 'start') {
    if (!args.machine || args.remote_port === undefined) return errorResult('start needs machine and remote_port.');
    try {
      const r = await forwards.start({ machine: String(args.machine), remotePort: args.remote_port, localPort: args.local_port ?? 0, signal });
      return textResult(`Forwarding 127.0.0.1:${r.localPort} -> ${r.machine}:127.0.0.1:${r.remotePort}. Connect to 127.0.0.1:${r.localPort} on this machine; it lasts as long as this bunshin gateway (stop with action "stop").`);
    } catch (err) {
      return errorResult(err.message);
    }
  }
  return errorResult('action must be start, stop or list.');
}

/** `doctor {machine?}` (§10). */
export async function doctorTool(args = {}) {
  const r = await runDoctor({ machineId: args.machine ? String(args.machine) : undefined });
  const fails = r.lines.filter((l) => l.level === 'FAIL').length;
  const warns = r.lines.filter((l) => l.level === 'WARN').length;
  return textResult(`${formatDoctor(r)}\n\n${fails} FAIL, ${warns} WARN.`);
}

const HANDLERS = { machines: machinesTool, run_many: runManyTool, transfer: transferTool, forward: forwardTool, doctor: doctorTool };

/**
 * Run a gateway tool.
 * @param {string} name
 * @param {object} args
 * @param {{pool:import('./conn.js').ConnPool, forwards:import('./forward.js').ForwardManager,
 *          notifyProgress?:(progress:number, total?:number, message?:string)=>void,
 *          signal?:AbortSignal, notesShown?:(id:string, notes:string)=>void}} ctx
 *   signal: aborted when the client cancelled the call
 * @returns {Promise<object>} MCP result
 */
export async function callGatewayTool(name, args, ctx) {
  const h = HANDLERS[name];
  if (!h) return errorResult(`Unknown tool ${name}`);
  try {
    return await h(args || {}, ctx);
  } catch (err) {
    return errorResult(`${name} failed: ${err.message}`);
  }
}
