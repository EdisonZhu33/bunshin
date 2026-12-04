// Helpers for gate tests: temp environment with an initialized gate and a fake engine, peer keys,
// spawning `bunshin gate` like sshd does (forced command + SSH_ORIGINAL_COMMAND), MCP client.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setupTempEnv } from './tmpenv.mjs';
import { keyFromSeed } from '../../src/core/keys.js';
import { encodeArg } from '../../src/core/b64arg.js';
import { JsonRpcPeer } from '../../src/core/mcp.js';
import { initGate } from '../../src/core/gatestore.js';
import { lineReader } from '../../src/core/jsonl.js';

export const BIN = fileURLToPath(new URL('../../bin/bunshin.mjs', import.meta.url));
export const FAKE_ENGINE = fileURLToPath(new URL('./fake-engine.mjs', import.meta.url));

/** A fresh ed25519 public key line. */
export function newKeyLine(comment = 'test') {
  return keyFromSeed(crypto.randomBytes(32), comment).publicLine;
}

/**
 * Install the fake engine as `<dir>/node_modules/@wonderwhy-er/desktop-commander/dist/index.js`.
 * @param {string} dir engine dir (npm prefix)
 */
export function installFakeEngine(dir) {
  const pkg = path.join(dir, 'node_modules', '@wonderwhy-er', 'desktop-commander');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@wonderwhy-er/desktop-commander', version: '0.3.4', type: 'module' }));
  fs.writeFileSync(path.join(pkg, 'dist', 'index.js'), `import ${JSON.stringify(pathToFileURL(FAKE_ENGINE).href)};\n`);
}

/**
 * Temp env (HOME, USERPROFILE, BUNSHIN_*), fake engine, initialized gate `box`, a work dir and a
 * TMPDIR inside the temp root. Sets process.env for the test process.
 * @param {string} prefix
 */
export function gateEnv(prefix = 'bt-gate-') {
  const env = setupTempEnv(prefix);
  installFakeEngine(env.engine);
  const work = path.join(env.root, 'work');
  const tmp = path.join(env.root, 'tmp');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  process.env.TMPDIR = tmp;
  env.env.TMPDIR = tmp;
  initGate({ id: 'box', name: 'Box' });
  return { ...env, work, tmp };
}

/**
 * Spawn the gate as sshd would for a forced command.
 * @param {{peer?:string, key?:string, pair?:string, mode?:string, arg?:any, raw?:string, env?:object, cwd?:string, fp?:string}} o
 *   fp: adds `--fp <fingerprint>` to the forced command (the key that "authenticated")
 */
export function spawnGate({ peer, key = 'ai', pair, mode, arg, raw, env = {}, cwd, fp } = {}) {
  const gateArgs = pair ? ['--pair', pair] : ['--peer', peer, '--key', key, ...(fp !== undefined ? ['--fp', fp] : [])];
  const e = { ...process.env, ...env };
  if (raw !== undefined) e.SSH_ORIGINAL_COMMAND = raw;
  else if (mode) e.SSH_ORIGINAL_COMMAND = arg === undefined ? `bunshin ${mode}` : `bunshin ${mode} ${encodeArg(arg)}`;
  else delete e.SSH_ORIGINAL_COMMAND;
  const child = spawn(process.execPath, [BIN, 'gate', ...gateArgs], { env: e, cwd: cwd || process.env.HOME, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  child.stderrText = '';
  child.stderr.on('data', (d) => {
    child.stderrText += d.toString();
  });
  child.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return child;
}

/** Collect a child's whole stdout and its exit code. */
export async function runToEnd(child, input) {
  const chunks = [];
  child.stdout.on('data', (d) => chunks.push(d));
  if (input !== undefined) child.stdin.end(input);
  else child.stdin.end();
  const { code } = await child.exited;
  await new Promise((r) => setImmediate(r));
  return { code, out: Buffer.concat(chunks), stderr: child.stderrText };
}

/** Run a one-line mode; returns {code, reply, stderr}. */
export async function oneLine(opts, input) {
  const r = await runToEnd(spawnGate(opts), input);
  const text = r.out.toString('utf8');
  const nl = text.indexOf('\n');
  let reply = null;
  try {
    reply = JSON.parse(nl >= 0 ? text.slice(0, nl) : text);
  } catch { /* none */ }
  return { ...r, reply, text };
}

const clients = new Set();

/** MCP client over a spawned `mcp` gate. */
export class McpClient {
  constructor(child) {
    this.child = child;
    clients.add(this);
    child.once('exit', () => clients.delete(this));
    this.rpc = new JsonRpcPeer(child.stdout, child.stdin, { defaultTimeoutMs: 30000 });
    this.stray = [];
    this.rpc.on('stray', (m) => this.stray.push(m));
    this.notifications = [];
    this.rpc.setFallbackNotificationHandler((method, params) => this.notifications.push({ method, params }));
  }

  /**
   * Spawn an `mcp` gate and initialize it. `capabilities` (default {}) is sent in `initialize`;
   * the result is kept in `init`, notifications from the gate in `notifications`.
   */
  static async open(opts = {}) {
    const { capabilities = {}, ...spawnOpts } = opts;
    const c = new McpClient(spawnGate({ ...spawnOpts, mode: 'mcp' }));
    c.init = await c.rpc.request('initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: 'test', version: '0' } });
    c.rpc.notify('notifications/initialized');
    return c;
  }

  async tools() {
    return (await this.rpc.request('tools/list', {})).tools;
  }

  call(name, args = {}, opts) {
    return this.rpc.request('tools/call', { name, arguments: args }, opts);
  }

  /** Text of a tools/call result. */
  async text(name, args = {}, opts) {
    const r = await this.call(name, args, opts);
    return { text: (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'), isError: Boolean(r.isError), result: r };
  }

  /** End stdin and wait for the gate to exit. */
  async close() {
    this.child.stdin.end();
    return this.child.exited;
  }
}

/**
 * Test teardown: end every still-open MCP session (SIGKILL after 3 s) and kill every job
 * process group recorded under `gateDir`, so a failed test never leaves processes behind.
 * @param {string} [gateDir]
 */
export async function teardown(gateDir) {
  await Promise.all([...clients].map(async (c) => {
    c.child.stdin.end();
    const t = setTimeout(() => c.child.kill('SIGKILL'), 3000);
    await c.child.exited;
    clearTimeout(t);
  }));
  const jobs = gateDir ? path.join(gateDir, 'jobs') : null;
  for (const id of jobs && fs.existsSync(jobs) ? fs.readdirSync(jobs) : []) {
    try {
      const { pid } = JSON.parse(fs.readFileSync(path.join(jobs, id, 'meta.json'), 'utf8'));
      if (process.platform === 'win32') continue;
      process.kill(-pid, 'SIGKILL');
    } catch { /* gone */ }
  }
}

/** Resolve after `ms`. */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until fn() is truthy (polling), or throw after `ms`. */
export async function waitFor(fn, ms = 5000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** True when a process with `pid` exists. */
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Audit entries written so far (all monthly files). */
export function readAudit(gateDir) {
  const dir = path.join(gateDir, 'logs');
  let out = [];
  for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!/^audit-.*\.jsonl$/.test(n)) continue;
    out = out.concat(fs.readFileSync(path.join(dir, n), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  }
  return out;
}

/** Read newline JSON lines from a stream into an array (for manage tests). */
export function collectLines(stream) {
  const lines = [];
  lineReader(stream, (l) => lines.push(l));
  return lines;
}
