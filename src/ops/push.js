// Push install (DESIGN §9.1): from the master, over the user's own SSH access, install bunshin
// on a Linux/macOS machine, grant the master full+manage there, pin the host key and verify.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { getMachine, loadConfig, loadMachines, readClientKeys, upsertMachine, validateRoute } from '../core/clientstore.js';
import { openManage } from '../core/manage-client.js';
import { isGateInitialized, loadPeers, validateId } from '../core/gatestore.js';
import { PRESETS } from '../core/policy.js';
import { parsePublicLine } from '../core/keys.js';
import { oneShot, sshBinary } from '../core/ssh.js';
import { VERSION } from '../core/version.js';
import { isWindows, windowsPathLookup, windowsSystemExe } from '../core/platform.js';
import { makeBundle } from './bundle.js';
import { NO_ADMIN_WARNING } from './pair.js';

/** Remote install root as a shell expression (install.sh's default, BUNSHIN_ROOT honored). */
const REMOTE_R = '${BUNSHIN_ROOT:-$HOME/.local/share/bunshin}';
const MIN_FREE_KB = 500 * 1024;

/** Single-quote for POSIX sh. */
/** ssh-keyscan (BUNSHIN_SSH_KEYSCAN overrides). Never the bare name on Windows: it is looked up in the current directory first. */
function keyscanBinary() {
  if (process.env.BUNSHIN_SSH_KEYSCAN) return process.env.BUNSHIN_SSH_KEYSCAN;
  if (!isWindows) return 'ssh-keyscan';
  const p = windowsSystemExe(['System32', 'OpenSSH', 'ssh-keyscan.exe']);
  return fs.existsSync(p) ? p : (windowsPathLookup('ssh-keyscan.exe') || p);
}

export function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * Parse `user@host` (user optional).
 * @param {string} spec
 * @returns {{user:string|undefined, host:string}}
 */
export function parseSshTarget(spec) {
  const s = String(spec || '').trim();
  const at = s.lastIndexOf('@');
  const user = at > 0 ? s.slice(0, at) : undefined;
  const host = at >= 0 ? s.slice(at + 1) : s;
  const r = validateRoute({ host, user, port: 22 });
  return { user: r.user, host: r.host };
}

/** ssh argv for the user's own SSH access (their keys, agent and ~/.ssh/config). */
export function userSshArgs({ host, user, port, jump }, remote) {
  const a = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ServerAliveInterval=15', '-o', 'LogLevel=ERROR'];
  if (port) a.push('-p', String(port));
  if (jump) a.push('-J', jump);
  a.push(user ? `${user}@${host}` : host);
  if (remote) a.push(remote);
  return a;
}

/**
 * Parse `ssh -G` output (one `key value` per line, keys in lower case).
 * @param {string} text
 * @returns {{hostname?:string, port?:number, user?:string, proxy:boolean}}
 *   proxy: the configuration reaches the host through a ProxyJump or ProxyCommand
 */
export function parseSshG(text) {
  const o = { proxy: false };
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^(\S+)\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'hostname' && value) o.hostname = value;
    else if (key === 'user' && value) o.user = value;
    else if (key === 'port' && /^\d+$/.test(value)) o.port = Number(value);
    else if ((key === 'proxyjump' || key === 'proxycommand') && value && value.toLowerCase() !== 'none') o.proxy = true;
  }
  return o;
}

/**
 * What the user's ssh configuration makes of `[user@]host` (`ssh -G`): the real host name,
 * port and user of a `Host` alias. The user's ssh applies them by itself, but bunshin's own
 * connections name the port on the command line, where it overrides the configuration: a route
 * stored as alias + port 22 fails for an alias with `Port 2222`.
 * @param {{host:string, user?:string, jump?:string}} target
 * @param {{spawn?:Function}} [deps]
 * @returns {{hostname?:string, port?:number, user?:string, proxy:boolean}|null} null when ssh
 *   could not tell (an ssh without -G, a broken configuration): the caller keeps what it has
 */
export function resolveUserSsh(target, { spawn: run = spawnSync } = {}) {
  let r;
  try {
    r = run(sshBinary(), ['-G', ...(target.jump ? ['-J', target.jump] : []), target.user ? `${target.user}@${target.host}` : target.host], {
      encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
  if (!r || r.error || r.status !== 0) return null;
  const o = parseSshG(r.stdout);
  return o.hostname || o.port ? o : null;
}

/**
 * The route to store for a pushed machine. With `--port` the target is taken as given. Without
 * it the user's ssh configuration decides: its port, and its host name unless the alias goes
 * through a ProxyJump / ProxyCommand of the configuration (bunshin's ssh reads the same
 * configuration, and only the alias keeps that hop).
 * @param {{host:string, user?:string, port?:number, jump?:string}} target
 * @param {ReturnType<typeof resolveUserSsh>} resolved
 * @param {string} [remoteUser] the account the probe ran as
 * @returns {{host:string, port:number, user?:string, jump?:string}}
 */
export function pushRoute(target, resolved, remoteUser) {
  let host = target.host;
  let port = target.port || 22;
  if (!target.port && resolved) {
    if (resolved.port) port = resolved.port;
    if (resolved.hostname && !resolved.proxy) {
      try {
        host = validateRoute({ host: resolved.hostname, port }).host;
      } catch { /* not a host name bunshin can store: keep the alias */ }
    }
  }
  const user = target.user || remoteUser || resolved?.user;
  return { host, port, ...(user ? { user } : {}), ...(target.jump ? { jump: target.jump } : {}) };
}

/**
 * Run a remote command over the user's ssh. `input` (string/Buffer or a file path via
 * `inputFile`) goes to its stdin.
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 */
function userSsh(target, remote, { input, inputFile, onLine, timeoutMs = 30 * 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(sshBinary(), userSshArgs(target, remote), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    const err = [];
    let pending = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const feed = (buf, sink) => {
      sink.push(buf);
      if (!onLine) return;
      pending += buf.toString('utf8');
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      for (const l of lines) if (l.trim()) onLine(l);
    };
    child.stdout.on('data', (d) => feed(d, out));
    child.stderr.on('data', (d) => feed(d, err));
    child.stdin.on('error', () => {});
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new Error(`ssh not found (${sshBinary()}); install the OpenSSH client.`) : e);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (onLine && pending.trim()) onLine(pending);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
    if (inputFile) fs.createReadStream(inputFile).on('error', () => child.stdin.end()).pipe(child.stdin);
    else child.stdin.end(input ?? '');
  });
}

const lastLine = (s) => String(s || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';

/** Probe script (sent to `sh -s`): one key=value per line. */
const PROBE = `
echo "os=$(uname -s 2>/dev/null)"
echo "arch=$(uname -m 2>/dev/null)"
echo "home=$HOME"
echo "user=$(id -un 2>/dev/null)"
nv=""
for c in "$(command -v node 2>/dev/null)" "$HOME/.local/node/bin/node" "${REMOTE_R}/node/bin/node"; do
  if [ -n "$c" ] && [ -x "$c" ]; then nv=$("$c" -v 2>/dev/null) && break; fi
done
echo "node=$nv"
echo "free=$(df -kP "$HOME" 2>/dev/null | awk 'NR==2 {print $4}')"
if [ -f "${REMOTE_R}/bin/bunshin" ]; then echo "bunshin=yes"; fi
if command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1; then echo "download=yes"; fi
echo "probe=done"
`;

/** Parse probe output into an object. */
export function parseProbe(text) {
  const o = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([a-z]+)=(.*)$/.exec(line.trim());
    if (m) o[m[1]] = m[2].trim();
  }
  return o;
}

/**
 * Keys of a peer id the master knows: its own client keys (id = config.machineId) or a peer of
 * the master's local gate.
 * @param {string} id
 * @returns {{ai:string|null, admin:string|null, name:string}|null}
 */
export function knownPeerKeys(id) {
  const config = loadConfig();
  if (id === config.machineId) {
    const k = readClientKeys();
    return { ai: k.ai, admin: k.admin, name: config.name };
  }
  try {
    if (isGateInitialized()) {
      const p = loadPeers().peers.find((x) => x.id === id);
      if (p && (p.keys?.ai || p.keys?.admin)) return { ai: p.keys.ai || null, admin: p.keys.admin || null, name: p.name || id };
    }
  } catch { /* gate data not readable */ }
  return null;
}

/**
 * Look a peer id up in the permission lists of the managed machines (as the UI's known peers
 * do); needs the unlocked admin key.
 * @param {string} id
 * @param {string} agentSock
 * @returns {Promise<{ai:string|null, admin:string|null, name:string}|null>}
 */
export async function remotePeerKeys(id, agentSock) {
  for (const m of loadMachines().machines) {
    let session;
    try {
      session = await openManage(m, { agentSock, timeoutMs: 10000 });
      const r = await session.call('peers.list');
      const p = (Array.isArray(r) ? r : r?.peers || []).find((x) => x.id === id);
      if (p && (p.keys?.ai || p.keys?.admin)) return { ai: p.keys.ai || null, admin: p.keys.admin || null, name: p.name || id };
    } catch { /* machine offline or no manage right: try the next one */ } finally {
      session?.close();
    }
  }
  return null;
}

/** Remote shell lines that add or replace a peer with the given keys and caps. */
function peerAddScript(id, keys, caps, name) {
  const add = [`sh "$B" peer add ${shq(id)}`];
  if (keys.ai) add.push(`--ai-key ${shq(keys.ai)}`);
  if (keys.admin) add.push(`--admin-key ${shq(keys.admin)}`);
  add.push(`--caps ${shq(caps)}`, `--name ${shq(name || id)}`);
  const cmd = add.join(' ');
  // `peer add` on an existing id may refuse: replace the entry then.
  return `if ! ${cmd} </dev/null >/dev/null 2>"$T/err"; then sh "$B" peer remove ${shq(id)} </dev/null >/dev/null 2>&1 || true; ${cmd} </dev/null >/dev/null || { cat "$T/err" >&2; exit 1; }; fi`;
}

/**
 * Push-install bunshin to a Linux/macOS machine (DESIGN §9.1).
 * @param {{id:string, ssh:string, port?:number, jump?:string, name?:string, caps?:string, grants?:string[], agentSock?:string}} opts
 *   caps: the master's caps on the new machine (default full+manage). grants: `<peerId>:<preset>`;
 *   their keys come from this machine's own keys / gate peers, or (with `agentSock`, the
 *   unlocked admin key) from the permission lists of the managed machines.
 * @param {(msg:string)=>void} [onProgress]
 * @returns {Promise<{machine:object, hello:object}>}
 */
export async function pushMachine({ id, ssh, port, jump, name, caps = 'full+manage', grants = [], agentSock }, onProgress = () => {}) {
  validateId(id, 'machine id');
  const config = loadConfig();
  if (id === config.machineId) throw new Error(`"${id}" is this machine's own id; pick another id for the new machine.`);
  const own = readClientKeys();
  if (!own.ai) throw new Error('This machine has no ai key; run `bunshin init` first.');
  if (!PRESETS.includes(caps)) throw new Error(`Unknown preset "${caps}" (use ${PRESETS.join(', ')})`);
  const tgt = parseSshTarget(ssh);
  const target = { ...tgt, port: port ? Number(port) : undefined, jump: jump || undefined };
  validateRoute({ host: target.host, port: target.port || 22, user: target.user, jump: target.jump });
  const grantList = [];
  for (const g of grants || []) {
    const i = String(g).lastIndexOf(':');
    const peerId = i > 0 ? g.slice(0, i) : '';
    const preset = i > 0 ? g.slice(i + 1) : '';
    validateId(peerId, 'peer id in --grant');
    if (!PRESETS.includes(preset)) throw new Error(`--grant ${g}: unknown preset "${preset}" (use ${PRESETS.join(', ')})`);
    if (peerId === config.machineId) throw new Error(`--grant ${g}: this machine is added automatically (use --caps)`);
    const keys = knownPeerKeys(peerId) || (agentSock ? await remotePeerKeys(peerId, agentSock) : null);
    if (!keys) throw new Error(`--grant ${g}: unknown peer "${peerId}"; only identities in a permission list this machine can read are known.`);
    grantList.push({ peerId, preset, keys });
  }

  // Without a management key this machine can use the new one but not manage it; the install
  // itself does not need the key, so say it and go on.
  if (!own.admin) onProgress(`注意：${NO_ADMIN_WARNING}`);
  // What the user's ssh configuration says about the target (an alias with its own Port).
  const resolved = target.port ? null : resolveUserSsh(target);

  // 1. Probe.
  onProgress(`[1/6] 探测 ${tgt.user ? tgt.user + '@' : ''}${tgt.host} …`);
  const probe = await userSsh(target, 'sh -s', { input: PROBE, timeoutMs: 60000 });
  const info = parseProbe(probe.stdout);
  if (probe.code === 255) throw new Error(`Cannot connect with ssh: ${lastLine(probe.stderr) || 'connection failed'} (check that \`ssh ${tgt.user ? tgt.user + '@' : ''}${tgt.host}\` works without a password prompt)`);
  if (info.probe !== 'done' || !info.os) throw new Error(`The target did not run a POSIX shell (${lastLine(probe.stderr) || 'no output'}). Windows targets: use a pairing code (\`bunshin pair create\`).`);
  if (!/^(Linux|Darwin)$/.test(info.os)) throw new Error(`Unsupported target OS "${info.os}" (Linux and macOS only)`);
  const free = Number(info.free);
  if (Number.isFinite(free) && free > 0 && free < MIN_FREE_KB) throw new Error(`Only ${Math.round(free / 1024)} MB free in ${info.home} on the target; bunshin needs about 500 MB.`);
  if (!info.node && info.download !== 'yes') throw new Error('The target has neither Node.js >= 20 nor curl/wget to download it.');
  const remoteUser = target.user || info.user;
  const targetOs = info.os === 'Darwin' ? 'macos' : 'linux';
  onProgress(`      ${info.os} ${info.arch}，用户 ${remoteUser}，node ${info.node || '无（将自动下载）'}，可用 ${Number.isFinite(free) ? Math.round(free / 1024) + ' MB' : '?'}`);

  // 2. Bundle and upload.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-push-'));
  try {
    const b = makeBundle(path.join(tmp, `bunshin-${VERSION}.tgz`));
    onProgress(`[2/6] 上传安装包（${Math.round(b.size / 1024)} KB）…`);
    const remoteTgz = `${REMOTE_R}/incoming/bunshin-${VERSION}.tgz`;
    const up = await userSsh(target, `sh -c 'mkdir -p "${REMOTE_R}/incoming" && cat > "${remoteTgz}.part" && mv -f "${remoteTgz}.part" "${remoteTgz}"'`, { inputFile: b.file, timeoutMs: 10 * 60000 });
    if (up.code !== 0) throw new Error(`Upload failed: ${lastLine(up.stderr) || 'exit ' + up.code}`);

    // 3. Remote install.
    onProgress('[3/6] 在目标机器上安装（Node、引擎、守门程序）…');
    const installArgs = ['--bundle', '"$TGZ"', '--gate', '--no-mcp', '--yes', '--id', shq(id)];
    if (name) installArgs.push('--name', shq(name));
    const installScript = [
      'set -e',
      `TGZ="${remoteTgz}"`,
      'T=$(mktemp -d)',
      'trap \'rm -rf "$T"\' EXIT',
      'tar -xzf "$TGZ" -C "$T"',
      'S=$(ls -d "$T"/*/install/install.sh | head -n 1)',
      `sh "$S" ${installArgs.join(' ')} </dev/null`,
    ].join('\n');
    const inst = await userSsh(target, 'sh -s', { input: installScript, onLine: (l) => onProgress(`      ${l}`), timeoutMs: 30 * 60000 });
    if (inst.code !== 0) throw new Error(`Remote install failed (exit ${inst.code}): ${lastLine(inst.stderr) || lastLine(inst.stdout)}`);

    // 4. Permissions on the target: the master (+ grants).
    onProgress(`[4/6] 授权本机 ${config.machineId}（${caps}）${grantList.length ? `及 ${grantList.map((g) => `${g.peerId}:${g.preset}`).join(', ')}` : ''} …`);
    const peerLines = [
      'set -e',
      `B="${REMOTE_R}/bin/bunshin"`,
      'T=$(mktemp -d)',
      'trap \'rm -rf "$T"\' EXIT',
      peerAddScript(config.machineId, own, caps, config.name),
      ...grantList.map((g) => peerAddScript(g.peerId, g.keys, g.preset, g.keys.name)),
      'sh "$B" gate sync </dev/null >/dev/null',
    ];
    const pa = await userSsh(target, 'sh -s', { input: peerLines.join('\n'), timeoutMs: 120000 });
    if (pa.code !== 0) throw new Error(`Granting access on the target failed: ${lastLine(pa.stderr) || lastLine(pa.stdout)}`);

    // 5. Host key.
    onProgress('[5/6] 读取并固定目标的 SSH 主机密钥 …');
    const hk = await userSsh(target, 'cat /etc/ssh/ssh_host_ed25519_key.pub', { timeoutMs: 60000 });
    let hostKey = null;
    try {
      const k = parsePublicLine(hk.stdout);
      if (k.type === 'ssh-ed25519') hostKey = `${k.type} ${k.b64}`;
    } catch { /* fallback below */ }
    const route = pushRoute(target, resolved, remoteUser);
    if (!hostKey && !target.jump && !resolved?.proxy) {
      const ks = spawnSync(keyscanBinary(), ['-t', 'ed25519', '-p', String(route.port), route.host], { encoding: 'utf8', timeout: 20000, windowsHide: true });
      for (const l of String(ks.stdout || '').split(/\r?\n/)) {
        try {
          const k = parsePublicLine(l);
          if (k.type === 'ssh-ed25519') {
            hostKey = `${k.type} ${k.b64}`;
            break;
          }
        } catch { /* comment line */ }
      }
    }
    if (!hostKey) throw new Error('Could not read the target\'s ed25519 SSH host key (/etc/ssh/ssh_host_ed25519_key.pub).');
    const existing = getMachine(id);
    let machine = upsertMachine({
      id,
      name: name || existing?.name || id,
      os: targetOs,
      routes: [route, ...(existing?.routes || []).filter((r) => !(r.host === route.host && (r.port || 22) === route.port && (r.jump || '') === (route.jump || '')))],
      hostKey,
    });

    // 6. Verify with the bunshin ai key.
    onProgress('[6/6] 用 bunshin 密钥验证连接 …');
    const hello = await oneShot(machine, 'hello', null, { timeoutMs: 30000, routeIndex: 0 });
    if (!hello?.ok) throw new Error(`Verification failed: ${hello?.error || 'no hello'}`);
    if (hello.caps?.run !== 'auto' && caps !== 'readonly' && caps !== 'none') throw new Error(`Verification: run is ${hello.caps?.run} on ${id}, expected auto`);
    // Without --name, a new entry takes the target's own name (its hostname or `gate init --name`).
    if (!name && !existing?.name && typeof hello.name === 'string' && hello.name && hello.name !== machine.name) {
      machine = upsertMachine({ id, name: hello.name });
    }
    onProgress(`完成：${id}（${hello.name || name || id}，${hello.os}，bunshin ${hello.version}）`);
    return { machine, hello };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
