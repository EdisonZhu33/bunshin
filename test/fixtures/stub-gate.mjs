#!/usr/bin/env node
// Minimal stand-in for the bunshin gate, for gateway tests. The gateway's local transport runs
// it instead of bin/bunshin.mjs when env BUNSHIN_GATE_SCRIPT points here:
//   node stub-gate.mjs gate --peer <id> --key ai|admin    (SSH_ORIGINAL_COMMAND = "bunshin <mode> [b64arg]")
// It reads the real gate data (BUNSHIN_GATE_DIR) through the core stores and implements the
// DESIGN §5.2 modes hello, status, mcp, get, put, stat, list, hash, tcp in a simple way.
// Test hooks (env, also settable per machine through machines.json local.env):
//   STUB_GATE_LOG=<file>        append {pid, mode, arg} per invocation
//   STUB_GATE_PIDFILE=<file>    mcp mode writes its pid there
//   STUB_GATE_GET_LIMIT=<n>     get sends at most n body bytes, then exits 1 (a dropped connection)
// Opt-in behaviors (same way; nothing changes without them):
//   STUB_GATE_HELLO_DELAY=<ms>      hello answers after this long
//   STUB_GATE_HELLO_EXTRA=<json>    fields merged into the hello reply
//   STUB_GATE_ADMIN_REFUSE=1        every request over the admin key is refused
//   STUB_GATE_LENGTH=1              get / hash honor `length` like the current gate
//   STUB_GATE_GET_EXTRA=<n>         get sends n more bytes after the file (a file that grew)
//   STUB_GATE_GET_STALL=<n>         get sends n body bytes and then hangs until it is killed
//   STUB_GATE_LIST_TRUNCATED=1      list answers with `truncated: true`
//   STUB_GATE_LIST_EXTRA=<json>     array of entries (or rel strings) appended to a listing
//   STUB_GATE_LIST_ROOT=<dir>       only listings of this directory get the two above
//   STUB_GATE_DENY=<mode,...>       these modes are denied as a declined dialog: exit 3, reply
//       with code E_DENIED and confirm "deny" (a refusal of the whole operation)
//   STUB_GATE_DENY_NOCODE=1         ... without code and confirm (an older gate: only exit 3 tells)
//   STUB_GATE_DENY_PATH=<text>      put / get / stat of a path containing <text> is refused like
//       a protected path: exit 3, code E_DENIED, no cap / confirm (with DENY_NOCODE: exit 3 only)
//   STUB_GATE_PUT_BUSY=1            put of a file answers code E_BUSY (another upload runs)
//   STUB_GATE_CONFIRM=<what>:<timeoutSec>:<delayMs>   a confirmation dialog: <what> is a
//       one-shot mode (the signal line goes to stderr, the answer follows after delayMs) or
//       tool/<name> (mcp: notifications/bunshin/confirm, the result follows after delayMs)
//   STUB_GATE_CONFIRM_REPEAT=<ms>   ... and the signal is sent again every <ms> while waiting
//       (a faulty gate that keeps announcing)
//   STUB_GATE_DELAY=<mode>:<ms>     that one-shot mode answers late, without announcing anything
//       (an older gate with a dialog open)
//   STUB_GATE_MCP_LOG=<file>        mcp mode appends {pid, event, ...}: initialize (params),
//       call (id, name, arguments), cancelled (params)
//   STUB_GATE_INIT_DELAY=<ms>       initialize answers after this long
//   STUB_GATE_BUNSHIN=1             initialize carries bunshin: {machineId, notes, supports}
//   STUB_GATE_SILENT=1              mcp: nothing is answered after initialize (a dead link
//       whose process stays)
//   STUB_GATE_TRICKLE=<ms>          mcp: every tools/call result is written in 20 pieces over
//       <ms>; ping answers wait behind it in the same stream (a large result on a slow link)
// MCP tools: run, notes_get, notes_set (not listed), status, read_file, write_file, create_directory.
//   read_file on a file named "crash-once" exits mid-call the first time (marker file next to it).
//   write_file to a file named "crash-now" always exits mid-call.

import crypto from 'node:crypto';
import { VERSION } from '../../src/core/version.js';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Writable } from 'node:stream';
import { decodeArg } from '../../src/core/b64arg.js';
import { loadGate, getPeer, readNotes, gatePaths } from '../../src/core/gatestore.js';
import { decide, effectiveCaps, timeMs } from '../../src/core/policy.js';
import { JsonRpcPeer, textResult, errorResult } from '../../src/core/mcp.js';
import { jsonLine } from '../../src/core/jsonl.js';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const peerId = opt('--peer');
const keyKind = opt('--key') || 'ai';
const [, mode = 'hello', b64] = String(process.env.SSH_ORIGINAL_COMMAND || 'bunshin hello').split(' ');

function reply(obj) {
  process.stdout.write(jsonLine(obj));
}

function die(error, code = 3, extra = {}) {
  process.stdout.write(jsonLine({ ok: false, error, ...extra }), () => process.exit(code));
}

const E = process.env;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait `delayMs`; with STUB_GATE_CONFIRM_REPEAT call `again` at that interval meanwhile. */
async function dialogWait(delayMs, again) {
  const every = Number(E.STUB_GATE_CONFIRM_REPEAT) || 0;
  const t = every > 0 ? setInterval(again, every) : null;
  await sleep(delayMs);
  if (t) clearInterval(t);
}

/** STUB_GATE_CONFIRM for `what` (a mode or tool/<name>): {timeoutSec, delayMs} or null. */
function confirmFor(what) {
  const [w, sec, delay] = String(E.STUB_GATE_CONFIRM || '').split(':');
  return w && w === what ? { timeoutSec: Number(sec) || 60, delayMs: Number(delay) || 0 } : null;
}

function mcpLog(event, data = {}) {
  if (E.STUB_GATE_MCP_LOG) fs.appendFileSync(E.STUB_GATE_MCP_LOG, JSON.stringify({ pid: process.pid, event, ...data }) + '\n');
}

if (process.env.STUB_GATE_LOG) {
  let arg = null;
  try {
    arg = decodeArg(b64) ?? null;
  } catch { /* logged as null */ }
  fs.appendFileSync(process.env.STUB_GATE_LOG, JSON.stringify({ pid: process.pid, mode, arg }) + '\n');
}

const gate = loadGate({ optional: true });
const peer = peerId ? getPeer(peerId) : null;

function allowed(cap) {
  return decide(peer, cap, { os: gate.os }).mode !== 'deny';
}

function hello() {
  return {
    ok: true,
    machineId: gate.machineId,
    name: gate.name,
    os: gate.os,
    version: VERSION,
    engineVersion: '0.3.4',
    caps: effectiveCaps(peer, { os: gate.os }),
    desktop: { available: false },
    notes: readNotes(),
    features: { protect: gate.features.protect, auditLog: gate.features.auditLog },
    time: new Date().toISOString(),
    ...(E.STUB_GATE_HELLO_EXTRA ? JSON.parse(E.STUB_GATE_HELLO_EXTRA) : {}),
  };
}

function status() {
  return {
    ok: true,
    machineId: gate.machineId,
    os: gate.os,
    hostname: 'stub',
    uptimeSec: Math.round(os.uptime()),
    time: new Date().toISOString(),
    cpu: { count: 1, load1: 0 },
    mem: { totalMB: 1024, freeMB: 512 },
    disks: [{ mount: '/', totalGB: 100, freeGB: 3, usedPct: 97 }],
    gpus: [],
    desktop: { available: false, locked: false },
    version: VERSION,
    engineVersion: '0.3.4',
    warnings: ['disk / almost full (3 GB free)'],
  };
}

// Paths of the transfer modes are taken like the real gate takes them: `~` and relative paths
// start at the home directory (a temp directory in tests), never at the test's working
// directory, which is the repository.
function gatePath(p) {
  if (typeof p !== 'string' || !p || path.isAbsolute(p)) return p;
  const rest = p === '~' ? '' : p.startsWith('~/') ? p.slice(2) : p;
  return path.join(os.homedir(), rest);
}

async function main() {
  const arg = decodeArg(b64);
  if (['stat', 'list', 'hash', 'get', 'put'].includes(mode) && arg && typeof arg.path === 'string') arg.path = gatePath(arg.path);
  if (keyKind === 'admin' && E.STUB_GATE_ADMIN_REFUSE) return die(`Peer ${peerId} has no management key on this machine`);
  if (keyKind === 'admin' && mode !== 'hello' && mode !== 'manage') return die('The admin key may only be used for manage', 2);
  const dialog = mode === 'mcp' ? null : confirmFor(mode);
  if (dialog) {
    const signal = () => process.stderr.write(jsonLine({ bunshin: 'confirm', timeoutSec: dialog.timeoutSec }));
    signal();
    await dialogWait(dialog.delayMs, signal);
  }
  const [slowMode, slowMs] = String(E.STUB_GATE_DELAY || '').split(':');
  if (slowMode === mode) await sleep(Number(slowMs) || 0);
  if (String(E.STUB_GATE_DENY || '').split(',').includes(mode)) {
    return die(`Permission denied on ${gate.machineId}: the user declined`, 3, E.STUB_GATE_DENY_NOCODE ? {} : { code: 'E_DENIED', confirm: 'deny' });
  }
  if (E.STUB_GATE_DENY_PATH && ['put', 'get', 'stat'].includes(mode) && String(decodeArg(b64)?.path ?? '').includes(E.STUB_GATE_DENY_PATH)) {
    return die(`${decodeArg(b64).path} is a protected file on ${gate.machineId}`, 3, E.STUB_GATE_DENY_NOCODE ? {} : { code: 'E_DENIED' });
  }
  switch (mode) {
    case 'hello':
      if (E.STUB_GATE_HELLO_DELAY) await sleep(Number(E.STUB_GATE_HELLO_DELAY));
      reply(hello());
      return;
    case 'status':
      reply(status());
      return;
    case 'mcp':
      return mcp();
    case 'stat':
    case 'list':
    case 'hash':
    case 'get':
      if (!allowed('transfer') || !allowed('read')) return die('transfer is not granted', 1);
      return { stat, list, hash, get }[mode](arg);
    case 'put':
      if (!allowed('transfer') || !allowed('write')) return die('transfer is not granted', 1);
      return put(arg);
    case 'tcp':
      if (!allowed('forward')) return die('forward is not granted', 1);
      return tcp(arg);
    default:
      return die(`Unknown mode ${mode}`, 2);
  }
}

// ---- transfer modes ----

const PART = '.bunshin-part';

function stat({ path: p }) {
  let st = null;
  try {
    st = fs.statSync(p);
  } catch { /* missing */ }
  let ps = 0;
  try {
    ps = fs.statSync(p + PART).size;
  } catch { /* none */ }
  reply({ ok: true, exists: Boolean(st), isDir: Boolean(st?.isDirectory()), size: st ? st.size : 0, mtime: st ? st.mtime.toISOString() : null, partSize: ps });
}

function list({ path: root }) {
  const entries = [];
  const walk = (dir, rel) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      const st = fs.statSync(path.join(dir, d.name));
      if (st.isDirectory()) {
        entries.push({ rel: r, isDir: true, size: 0, mtime: st.mtime.toISOString() });
        walk(path.join(dir, d.name), r);
      } else {
        entries.push({ rel: r, isDir: false, size: st.size, mtime: st.mtime.toISOString() });
      }
    }
  };
  walk(root, '');
  const special = !E.STUB_GATE_LIST_ROOT || path.resolve(E.STUB_GATE_LIST_ROOT) === path.resolve(root);
  if (special && E.STUB_GATE_LIST_EXTRA) {
    for (const x of JSON.parse(E.STUB_GATE_LIST_EXTRA)) {
      entries.push(typeof x === 'string' ? { rel: x, isDir: false, size: 1, mtime: new Date().toISOString() } : x);
    }
  }
  reply({ ok: true, root, entries, skipped: 0, ...(special && E.STUB_GATE_LIST_TRUNCATED ? { truncated: true } : {}) });
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function hash({ path: p, offset = 0, length }) {
  if (E.STUB_GATE_LENGTH && (length !== undefined || offset)) {
    const all = fs.readFileSync(p);
    const part = all.subarray(offset, length === undefined ? all.length : Math.min(all.length, offset + length));
    return reply({ ok: true, sha256: crypto.createHash('sha256').update(part).digest('hex'), size: part.length });
  }
  reply({ ok: true, sha256: sha256File(p), size: fs.statSync(p).size });
}

function get({ path: p, offset = 0, length }) {
  const st = fs.statSync(p);
  const cut = E.STUB_GATE_LENGTH && length !== undefined ? Math.min(length, Math.max(0, st.size - offset)) : null;
  process.stdout.write(jsonLine({ ok: true, size: st.size, mtime: st.mtime.toISOString(), mode: st.mode & 0o777, ...(cut !== null ? { length: cut } : {}) }));
  const stall = E.STUB_GATE_GET_STALL !== undefined && E.STUB_GATE_GET_STALL !== '' ? Number(E.STUB_GATE_GET_STALL) : null;
  const limit = stall ?? (cut !== null ? cut : Number(process.env.STUB_GATE_GET_LIMIT || 0));
  if (stall === 0 || cut === 0) {
    if (stall === 0) setInterval(() => {}, 1000);
    else process.stdout.write('', () => process.exit(0));
    return;
  }
  const rs = fs.createReadStream(p, { start: offset, ...(limit > 0 ? { end: offset + limit - 1 } : {}) });
  rs.pipe(process.stdout, { end: false });
  rs.on('end', () => {
    // Stalled: the bytes are out, and nothing more comes until the caller gives up.
    if (stall !== null) return void setInterval(() => {}, 1000);
    const extra = Number(E.STUB_GATE_GET_EXTRA || 0);
    if (extra > 0) process.stdout.write(Buffer.alloc(extra, 0x58));
    process.stdout.write('', () => process.exit(cut === null && limit > 0 && offset + limit < st.size ? 1 : 0));
  });
}

function put({ path: p, offset = 0, size, mtime, mkdirs = true, overwrite = false, dir = false }) {
  if (dir === true) {
    fs.mkdirSync(p, { recursive: true });
    return reply({ ok: true });
  }
  if (E.STUB_GATE_PUT_BUSY) return die(`Another upload to ${p} is in progress on ${gate.machineId}; wait for it to end or cancel it, then try again.`, 1, { code: 'E_BUSY' });
  if (fs.existsSync(p) && !overwrite) return die(`${p} exists`, 1);
  if (mkdirs) fs.mkdirSync(path.dirname(p), { recursive: true });
  const part = p + PART;
  let cur = 0;
  try {
    cur = fs.statSync(part).size;
  } catch { /* none */ }
  if (offset !== 0 && offset !== cur) return die(`offset ${offset} does not match the partial file (${cur} bytes)`, 1);
  const fd = fs.openSync(part, offset > 0 ? 'r+' : 'w');
  fs.ftruncateSync(fd, offset);
  let pos = offset;
  process.stdin.on('data', (d) => {
    fs.writeSync(fd, d, 0, d.length, pos);
    pos += d.length;
  });
  process.stdin.on('end', () => {
    fs.closeSync(fd);
    const t = timeMs(mtime);
    if (size !== undefined && pos !== size) {
      if (!Number.isNaN(t)) fs.utimesSync(part, new Date(), new Date(t));
      return die(`incomplete: ${pos} of ${size} bytes`, 1);
    }
    if (!Number.isNaN(t)) fs.utimesSync(part, new Date(), new Date(t));
    fs.renameSync(part, p);
    reply({ ok: true, size: pos, sha256: sha256File(p) });
  });
}

function tcp({ port, host = '127.0.0.1' }) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return die('host must be localhost', 1);
  const sock = net.connect({ port, host });
  sock.on('error', (err) => {
    process.stderr.write(`tcp: ${err.message}\n`);
    process.exit(1);
  });
  sock.on('connect', () => {
    process.stdin.pipe(sock);
    sock.pipe(process.stdout);
  });
  // Exit only after stdout has flushed: stdout is an async pipe, and process.exit() would drop
  // queued bytes (the real gate waits for the drain the same way).
  sock.on('close', () => process.stdout.end(() => process.exit(0)));
}

// ---- mcp mode ----

const TOOLS = [
  { name: 'run', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  { name: 'notes_get', inputSchema: { type: 'object', properties: {} } },
  { name: 'status', inputSchema: { type: 'object', properties: {} } },
  { name: 'read_file', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'write_file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'create_directory', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
];
const CAP = { run: 'run', notes_get: 'read', notes_set: 'write', status: 'read', read_file: 'read', write_file: 'write', create_directory: 'write' };

function runCommand(command, timeoutS = 60) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutS * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const so = Buffer.concat(out).toString('utf8');
      const se = Buffer.concat(err).toString('utf8');
      resolve(textResult(`exit=${code} (${Date.now() - t0} ms)\n${so}${se ? `[stderr]\n${se}` : ''}`));
    });
  });
}

async function callTool(name, args = {}) {
  const cap = CAP[name];
  if (!cap) return errorResult(`Unknown tool ${name}`);
  const d = decide(peer, cap, { os: gate.os });
  if (d.mode === 'deny') return errorResult(`Permission denied on ${gate.machineId}: ${d.reason}.`);
  switch (name) {
    case 'run':
      return runCommand(args.command, Number(args.timeout_s) || 60);
    case 'notes_get':
      return textResult(readNotes());
    case 'notes_set':
      fs.writeFileSync(gatePaths().notes, String(args.content ?? ''));
      return textResult('Notes saved.');
    case 'status':
      return textResult(JSON.stringify(status()));
    case 'read_file': {
      if (path.basename(args.path) === 'crash-once') {
        const marker = args.path + '.crashed';
        if (!fs.existsSync(marker)) {
          fs.writeFileSync(marker, String(process.pid));
          process.exit(1);
        }
      }
      return textResult(fs.readFileSync(args.path, 'utf8'));
    }
    case 'write_file':
      if (path.basename(args.path) === 'crash-now') process.exit(1);
      fs.mkdirSync(path.dirname(args.path), { recursive: true });
      fs.writeFileSync(args.path, String(args.content ?? ''));
      return textResult(`Successfully wrote to ${args.path}`);
    case 'create_directory':
      fs.mkdirSync(args.path, { recursive: true });
      return textResult(`Created ${args.path}`);
    default:
      return errorResult(`Unknown tool ${name}`);
  }
}

/**
 * stdout for the mcp peer with STUB_GATE_TRICKLE: a tools/call result (a response carrying
 * `content`) goes out in 20 pieces over `ms`; everything written meanwhile waits behind it.
 */
function trickleOut(ms) {
  const put = (b) => new Promise((resolve) => process.stdout.write(b, resolve));
  return new Writable({
    write(chunk, _enc, cb) {
      (async () => {
        if (!chunk.toString('utf8').includes('"content"')) return put(chunk);
        const step = Math.max(1, Math.ceil(chunk.length / 20));
        for (let i = 0; i < chunk.length; i += step) {
          await put(chunk.subarray(i, i + step));
          await sleep(ms / 20);
        }
      })().then(() => cb(), cb);
    },
  });
}

function mcp() {
  if (process.env.STUB_GATE_PIDFILE) fs.writeFileSync(process.env.STUB_GATE_PIDFILE, String(process.pid));
  const rpc = new JsonRpcPeer(process.stdin, E.STUB_GATE_TRICKLE ? trickleOut(Number(E.STUB_GATE_TRICKLE)) : process.stdout);
  const never = new Promise(() => {});
  let silent = false;
  rpc.onRequest('initialize', async (p) => {
    mcpLog('initialize', { params: p });
    if (E.STUB_GATE_INIT_DELAY) await sleep(Number(E.STUB_GATE_INIT_DELAY));
    if (E.STUB_GATE_SILENT) silent = true;
    return {
      protocolVersion: p?.protocolVersion || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'bunshin-gate', version: VERSION },
      ...(E.STUB_GATE_BUNSHIN ? { bunshin: { machineId: gate.machineId, notes: readNotes(), supports: ['confirm-signal'] } } : {}),
    };
  });
  rpc.onRequest('ping', () => (silent ? never : {}));
  rpc.onRequest('tools/list', () => (silent ? never : { tools: TOOLS }));
  rpc.onRequest('tools/call', async (p, msg) => {
    if (silent) return never;
    mcpLog('call', { id: msg?.id, name: p?.name, arguments: p?.arguments });
    const token = p?._meta?.progressToken;
    if (token !== undefined) rpc.notify('notifications/progress', { progressToken: token, progress: 1, total: 2 });
    const dialog = confirmFor(`tool/${p?.name}`);
    if (dialog) {
      const signal = () => rpc.notify('notifications/bunshin/confirm', { timeoutSec: dialog.timeoutSec, caps: [CAP[p?.name]] });
      signal();
      await dialogWait(dialog.delayMs, signal);
    }
    return callTool(p?.name, p?.arguments);
  });
  rpc.onNotification('notifications/cancelled', (p) => mcpLog('cancelled', { params: p }));
  rpc.setFallbackNotificationHandler(() => {});
  rpc.on('close', () => process.exit(0));
}

// Dispatch last, so every constant above is initialized.
if (!gate) die('gate not initialized');
else if (!peer) die(`Peer ${peerId} is not known on this machine`);
else if (peer.suspended) die(`Peer ${peerId} is suspended`);
else main().catch((err) => die(err.message, 1));
