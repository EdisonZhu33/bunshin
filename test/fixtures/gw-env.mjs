// Test helper for gateway tests: a temp bunshin tree (via tmpenv.mjs) with an initialized gate,
// a peer for this client, and machines.json entries that reach the gate through the local
// transport running test/fixtures/stub-gate.mjs (env BUNSHIN_GATE_SCRIPT). Every MCP-client
// config path is redirected into the temp tree; the fake ssh / fake claude fixtures are used.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupTempEnv } from './tmpenv.mjs';
import { initGate, upsertPeer } from '../../src/core/gatestore.js';
import { saveMachines } from '../../src/core/clientstore.js';
import { toOpenSshPublic } from '../../src/core/keys.js';
import { JsonRpcPeer } from '../../src/core/mcp.js';

export const STUB_GATE = fileURLToPath(new URL('./stub-gate.mjs', import.meta.url));
export const FAKE_SSH = fileURLToPath(new URL('./fake-ssh.mjs', import.meta.url));
export const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
export const BIN = fileURLToPath(new URL('../../bin/bunshin.mjs', import.meta.url));

/** A fresh OpenSSH ed25519 public key line. */
export function pubLine(comment) {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return toOpenSshPublic(publicKey, comment);
}

/**
 * Set up the temp tree and process.env. Machines: t1 (local, full access), t2 (local, unknown
 * peer: the gate refuses), dead (ssh route to 192.0.2.1: the fake ssh fails with exit 255).
 * @param {string} prefix
 */
export function setupGatewayEnv(prefix = 'bt-gw-') {
  const t = setupTempEnv(prefix);
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  const extra = {
    BUNSHIN_GATE_SCRIPT: STUB_GATE,
    BUNSHIN_SSH: FAKE_SSH,
    BUNSHIN_CLAUDE_BIN: FAKE_CLAUDE,
    BUNSHIN_CLAUDE_JSON: path.join(t.root, 'claude.json'),
    BUNSHIN_CLAUDE_MD: path.join(t.root, 'claude', 'CLAUDE.md'),
    BUNSHIN_AGENTS_MD: path.join(t.root, 'codex', 'AGENTS.md'),
    BUNSHIN_CODEX_CONFIG: path.join(t.root, 'codex', 'config.toml'),
    FAKE_CLAUDE_LOG: path.join(t.root, 'claude.log'),
  };
  Object.assign(process.env, extra);
  const work = path.join(t.root, 'work');
  fs.mkdirSync(work, { recursive: true });
  initGate({ id: 'tgate', name: '测试机', os: process.platform === 'win32' ? 'windows' : 'linux' });
  upsertPeer({ id: 'master', name: 'master', keys: { ai: pubLine('bunshin:master:ai') }, caps: 'full' });
  const pidFile = path.join(t.root, 'gate.pid');
  const gateLog = path.join(t.root, 'gate.log');
  const local = (peer, env = {}) => ({ peer, gateDir: t.gate, env: { STUB_GATE_PIDFILE: pidFile, STUB_GATE_LOG: gateLog, ...env } });
  const machines = [
    { id: 't1', name: '测试机', os: 'linux', transport: 'local', local: local('master'), notes: '' },
    { id: 't2', name: 't2', os: 'linux', transport: 'local', local: local('nobody') },
    { id: 'dead', name: 'dead', os: 'linux', routes: [{ host: '192.0.2.1', port: 22, user: 'alice' }] },
  ];
  saveMachines({ version: 1, machines });
  return {
    ...t,
    work,
    pidFile,
    gateLog,
    local,
    machines,
    env: { ...process.env },
    setMachines: (list) => saveMachines({ version: 1, machines: list }),
  };
}

/**
 * Spawn `bunshin gateway` and return an MCP client on it.
 * @param {object} env
 */
export function startGatewayProcess(env) {
  const child = spawn(process.execPath, [BIN, 'gateway'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const stderr = [];
  child.stderr.on('data', (d) => stderr.push(d));
  const client = new JsonRpcPeer(child.stdout, child.stdin, { defaultTimeoutMs: 60000 });
  const notifications = [];
  client.setFallbackNotificationHandler((method, params) => notifications.push({ method, params }));
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  return {
    child,
    client,
    notifications,
    exited,
    stderr: () => Buffer.concat(stderr).toString('utf8'),
    call: (name, args = {}, extra = {}) => client.request('tools/call', { name, arguments: args, ...extra }),
    async stop() {
      child.stdin.end();
      const t = setTimeout(() => child.kill('SIGKILL'), 8000);
      const code = await exited;
      clearTimeout(t);
      return code;
    },
  };
}

/** Concatenated text of an MCP result. */
export function text(result) {
  return (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
}

/**
 * The other end of a loop-ssh ProxyCommand connection (see loop-ssh.mjs): a TCP listener on
 * 127.0.0.1 that plays sshd with a forced command. Each connection names the remote command
 * and gets a gate process (`node <script> gate --peer <peer> --key ai`) whose stdio and exit
 * code travel in frames. A connection that does not start with the token is dropped: gate
 * processes run commands, and nothing but this test's own ssh may reach them.
 * @param {{peer?:string, script?:string, env?:object}} [opts] script: default the stub gate
 * @returns {Promise<{port:number, token:string, commands:string[], close:()=>Promise<void>}>}
 *   commands: the remote command of every accepted connection
 */
export async function startLoopSshd({ peer = 'master', script = STUB_GATE, env = {} } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const commands = [];
  const children = new Set();
  const socks = new Set();
  const frame = (type, payload = Buffer.alloc(0)) => {
    const head = Buffer.alloc(5);
    head[0] = type;
    head.writeUInt32BE(payload.length, 1);
    return Buffer.concat([head, payload]);
  };
  const server = net.createServer((sock) => {
    socks.add(sock);
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    let child = null;
    sock.on('close', () => {
      socks.delete(sock);
      child?.kill();
    });
    const start = (line) => {
      let hello = null;
      try {
        hello = JSON.parse(line);
      } catch { /* dropped below */ }
      const given = Buffer.from(String(hello?.token ?? ''));
      if (given.length !== token.length || !crypto.timingSafeEqual(given, Buffer.from(token)) || typeof hello.command !== 'string') {
        sock.destroy();
        return false;
      }
      commands.push(hello.command);
      child = spawn(process.execPath, [script, 'gate', '--peer', peer, '--key', 'ai'], {
        env: { ...process.env, ...env, SSH_ORIGINAL_COMMAND: hello.command },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      children.add(child);
      child.stdin.on('error', () => {});
      child.stdout.on('data', (d) => sock.write(frame(0, d)));
      child.stderr.on('data', (d) => sock.write(frame(2, d)));
      child.on('close', (code, signal) => {
        children.delete(child);
        if (!sock.destroyed) sock.end(frame(3, Buffer.from([signal ? 255 : code ?? 255])));
      });
      return true;
    };
    sock.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      if (!child) {
        const nl = buf.indexOf(10);
        if (nl < 0) {
          if (buf.length > 65536) sock.destroy();
          return;
        }
        const line = buf.subarray(0, nl).toString('utf8');
        buf = buf.subarray(nl + 1);
        if (!start(line)) return;
      }
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(1);
        if (buf.length < 5 + len) break;
        const type = buf[0];
        const payload = buf.subarray(5, 5 + len);
        buf = buf.subarray(5 + len);
        if (type === 0) child.stdin.write(payload);
        else if (type === 1) child.stdin.end();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    token,
    commands,
    close: () => new Promise((resolve) => {
      for (const c of children) c.kill();
      for (const s of socks) s.destroy();
      server.close(() => resolve());
    }),
  };
}
