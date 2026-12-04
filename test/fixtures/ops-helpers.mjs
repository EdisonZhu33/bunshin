// Helpers for ops tests: a fake engine prefix (serves the pinned tool snapshot), tarballs,
// and a child-process environment confined to temp dirs.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');
export const ENGINE_PKG_REL = path.join('node_modules', '@wonderwhy-er', 'desktop-commander');

/**
 * Create an engine npm prefix whose "Desktop Commander" is a tiny MCP server listing the tools
 * of engine/dc-tools-<ver>.json (so checkEngine() passes) and answering read_file.
 * @param {string} dir prefix to create
 * @param {{version?:string, tools?:object[]}} [opts]
 */
export function makeFakeEngineDir(dir, { version = '0.3.4', tools } = {}) {
  const snap = JSON.parse(fs.readFileSync(path.join(REPO, 'engine', 'dc-tools-0.3.4.json'), 'utf8'));
  const list = tools || snap.tools;
  const pkg = path.join(dir, ENGINE_PKG_REL);
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { '@wonderwhy-er/desktop-commander': version } }));
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@wonderwhy-er/desktop-commander', version, type: 'module' }));
  const src = `import fs from 'node:fs';
const TOOLS = ${JSON.stringify(list)};
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.id === null) continue;
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-dc', version: '${version}' } } });
    else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    else if (msg.method === 'tools/call' && msg.params?.name === 'read_file') {
      let text;
      try { text = fs.readFileSync(msg.params.arguments.path, 'utf8'); } catch (e) { text = 'Error: ' + e.message; }
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } });
    } else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } });
  }
});
setInterval(() => {}, 1 << 30);
`;
  fs.writeFileSync(path.join(pkg, 'dist', 'index.js'), src);
  return dir;
}

/** tar -czf `out` of the contents of `dir` (entries ./...). */
export function makeTgz(dir, out) {
  const r = spawnSync('tar', ['-czf', out, '-C', dir, '.'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`);
  return out;
}

/** Entry names of a .tgz. */
export function tgzList(file) {
  const r = spawnSync('tar', ['-tzf', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`tar -t failed: ${r.stderr}`);
  return r.stdout.split('\n').filter(Boolean);
}

/**
 * A PATH with the directory of the running node first, then system dirs only (no
 * ~/.local/bin, so the real `claude` / `codex` are never found by tests).
 */
export function testPath() {
  const nodeDir = path.dirname(fs.realpathSync(process.execPath));
  return [nodeDir, '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter);
}

/**
 * A fresh temp tree for one installation and the env that points every bunshin path into it.
 * @param {string} prefix
 * @param {{engineDir?:boolean}} [opts] engineDir: also set BUNSHIN_ENGINE_DIR (default: ROOT/engine)
 */
export function installEnv(prefix, { engineDir = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const p = {
    root,
    home: path.join(root, 'home'),
    bhome: path.join(root, 'home', '.bunshin'),
    gate: path.join(root, 'gate'),
    broot: path.join(root, 'broot'),
    run: path.join(root, 'run'),
    engine: path.join(root, 'broot', 'engine'),
    authKeys: path.join(root, 'home', '.ssh', 'authorized_keys'),
  };
  fs.mkdirSync(p.home, { recursive: true });
  const env = {
    PATH: testPath(),
    LANG: 'C.UTF-8',
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    HOME: p.home,
    USERPROFILE: p.home,
    BUNSHIN_HOME: p.bhome,
    BUNSHIN_GATE_DIR: p.gate,
    BUNSHIN_ROOT: p.broot,
    BUNSHIN_RUN_DIR: p.run,
    BUNSHIN_AUTHORIZED_KEYS: p.authKeys,
  };
  if (engineDir) env.BUNSHIN_ENGINE_DIR = p.engine;
  return { ...p, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** A throwaway ed25519 host key line for BUNSHIN_SSHD_HOST_KEY (written to `file`). */
export async function writeHostKey(file) {
  const crypto = await import('node:crypto');
  const { toOpenSshPublic } = await import('../../src/core/keys.js');
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const line = toOpenSshPublic(privateKey, 'host@example');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, line + '\n');
  return line.split(' ').slice(0, 2).join(' ');
}

export const BIN = path.join(REPO, 'bin', 'bunshin.mjs');

/**
 * Run the bunshin CLI as installation E (see installEnv).
 * @param {{env:object}} E
 * @param {string[]} args
 * @param {object} [extra] extra environment
 * @param {object} [opts] spawnSync options (input, timeout ...)
 */
export function cli(E, args, extra = {}, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { env: { ...E.env, ...extra }, encoding: 'utf8', timeout: 60000, ...opts });
}

/**
 * A machines.json entry that reaches installation B's real gate over the local transport (no
 * ssh): the gate runs as `bunshin gate --peer <peer> --key ai|admin` with B's directories.
 * @param {object} B installEnv() result of the target
 * @param {{id:string, peer:string, os?:string, name?:string, env?:object}} o peer: the id B knows the caller by
 */
export function localMachine(B, { id, peer, os: osn = 'linux', name, env = {} }) {
  return {
    id,
    name: name || id,
    os: osn,
    transport: 'local',
    local: {
      peer,
      gateDir: B.gate,
      home: B.bhome,
      root: B.broot,
      runDir: B.run,
      env: { HOME: B.home, USERPROFILE: B.home, BUNSHIN_AUTHORIZED_KEYS: B.authKeys, ...env },
    },
  };
}

/** Add (or replace) entries in installation A's machines.json without going through the CLI. */
export function addMachines(A, ...machines) {
  const file = path.join(A.bhome, 'machines.json');
  let data = { version: 1, machines: [] };
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* new */ }
  for (const m of machines) {
    data.machines = data.machines.filter((x) => x.id !== m.id);
    data.machines.push(m);
  }
  fs.mkdirSync(A.bhome, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

/** Read a JSON file. */
export function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Two installations for a client/target test: A has a client home (ai key only unless
 * `passphrase`), B has a gate that knows A as peer `peer` with `caps`, and A's machines.json
 * reaches B as machine `machine` over the local transport.
 * @param {string} prefix
 * @param {{a?:string, b?:string, peer?:string, machine?:string, caps?:string, passphrase?:string}} [o]
 */
export function clientAndTarget(prefix, { a = 'alice-pc', b = 'gpu1', peer, machine, caps = 'full', passphrase } = {}) {
  const A = installEnv(`${prefix}a-`);
  const B = installEnv(`${prefix}b-`);
  const must = (r, what) => {
    if (r.status !== 0) throw new Error(`${what} failed: ${r.stderr || r.stdout}`);
    return r;
  };
  if (passphrase) must(cli(A, ['init', '--id', a, '--passphrase-env', 'TP'], { TP: passphrase }), 'init A');
  else must(cli(A, ['init', '--id', a, '--no-admin']), 'init A');
  must(cli(B, ['gate', 'init', '--id', b]), 'gate init B');
  const peerId = peer || a;
  const add = ['peer', 'add', peerId, '--ai-key', `@${path.join(A.bhome, 'keys', 'ai.pub')}`, '--caps', caps];
  if (passphrase) add.push('--admin-key', `@${path.join(A.bhome, 'keys', 'admin.pub')}`);
  must(cli(B, add), 'peer add on B');
  const m = localMachine(B, { id: machine || b, peer: peerId });
  addMachines(A, m);
  return { A, B, machine: m, peerId, cleanup: () => { A.cleanup(); B.cleanup(); } };
}
