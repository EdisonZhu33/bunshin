// SSH transport (DESIGN §8.2, §8.4): ssh argument building, route fallback, one-shot calls,
// and the local (test) transport that spawns the gate directly.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { appDir, isWindows, windowsPathLookup, windowsSystemExe } from './platform.js';
import { clientPaths, keyPaths, loadState, saveState, validateRoute } from './clientstore.js';
import { validateId } from './gatestore.js';
import { encodeArg } from './b64arg.js';
import { agentPubFiles } from './agent.js';
import { ensureDir } from './store.js';

const RECORD_LIMIT = 1024 * 1024;
const RECENT_MS = 60000;
const FAILED_MS = 60000;
const MAX_REPLY_LINE = 16 * 1024 * 1024;
/** Extra reply time for a machine behind a jump host or relay (two handshakes instead of one). */
const HOP_EXTRA_MS = 30000;
/**
 * A caller that gives up on an attempt this old without a single byte back has likely met a
 * dead route (a blackholed address answers nothing until ssh's own ConnectTimeout). Longer
 * through a jump host or relay, where two handshakes take a while on a healthy route too.
 */
const GIVE_UP_MS = 5000;
const GIVE_UP_HOP_MS = 15000;
/**
 * The most time the gate's "a dialog is open" lines may add to a one-shot's limit in total:
 * the gate's longest dialog (600 s, confirmTimeoutSec) plus the 15 s margin. A gate that keeps
 * sending the line cannot hold a call open for ever.
 */
const CONFIRM_EXTEND_MAX_MS = (600 + 15) * 1000;
/** First bytes of a line the gate writes to stderr to tell the client something (CONTRACTS §E.4). */
const SIGNAL_PREFIX = '{"bunshin":';
/** machineId -> {routeIndex, t}: routes that worked recently in this process. */
const recent = new Map();
/** routeKey -> time of the last failed connection attempt in this process. */
const failed = new Map();

/** Identity of a route of a machine (independent of its position in machine.routes). */
function routeKey(machine, route) {
  return `${machine?.id}\0${JSON.stringify([String(route?.host ?? ''), Number(route?.port) || 22, route?.user ?? null, route?.jump ?? '', route?.via ?? ''])}`;
}

/**
 * ssh's ConnectTimeout for a route, in seconds. Through a jump host or relay the banner arrives
 * only after the first hop is up. An ssh still running after this long is connected (a dead
 * route has exited 255 by then), which is why a give-up after it says nothing about the route.
 */
function connectTimeoutSec(route) {
  return route?.jump || route?.via ? 30 : 8;
}

/** When the route failed within the last minute, else 0. */
function failedAt(machine, route, now = Date.now()) {
  const t = failed.get(routeKey(machine, route));
  return t !== undefined && now - t < FAILED_MS ? t : 0;
}

/**
 * Remember that a connection attempt on a route of `machine` got nowhere (ssh exit 255 before
 * anything arrived, or the caller gave up waiting). For a minute new connections try the
 * machine's other routes first, so one dead route (a LAN address away from home) is not paid
 * for on every call even when no caller waits long enough to reach the fallback.
 * @param {object} machine
 * @param {number} routeIndex
 */
export function noteRouteFailure(machine, routeIndex) {
  const route = machine?.routes?.[routeIndex];
  if (!route) return;
  failed.set(routeKey(machine, route), Date.now());
  if (recent.get(machine.id)?.routeIndex === routeIndex) recent.delete(machine.id);
}

/**
 * Extra time a whole call may need when the first direct routes of a machine are dead: ssh gives
 * each its ConnectTimeout before the next route is tried. Allows for up to two such routes (a
 * home LAN address and a second one) in front of the working one; hop routes are covered by
 * replyTimeoutMs already. For limits measured from the start of a call, not per attempt.
 * @param {object} machine
 * @returns {number} ms
 */
export function routeFallbackMs(machine) {
  const routes = machine?.routes || [];
  return routes.slice(0, -1).filter((r) => !(r?.jump || r?.via)).slice(0, 2).reduce((t, r) => t + connectTimeoutSec(r) * 1000, 0);
}

/** True when any route of the machine goes through a jump host or a relay. */
export function hasHop(machine) {
  return (machine?.routes || []).some((r) => Boolean(r?.jump || r?.via));
}

/**
 * Time to wait for a reply from `machine`: `baseMs`, plus 30 s when a route has a hop.
 * Meant as the time allowed after the latest connection attempt started (RoutedProcess
 * 'attempt' / `attemptAt`), not for the whole call: every route gets the full time.
 * @param {object} machine
 * @param {number} baseMs
 */
export function replyTimeoutMs(machine, baseMs) {
  return baseMs + (hasHop(machine) ? HOP_EXTRA_MS : 0);
}

/**
 * Windows' OpenSSH client (ssh.exe/scp.exe) hangs when it is started from inside an SSH session
 * on Windows (sshd's non-interactive session): it either never connects or never exits.
 * Verified on OpenSSH_for_Windows 9.5p2. Fail fast with a clear message instead of hanging.
 * Set BUNSHIN_ALLOW_SSH_IN_SSHD=1 to try anyway.
 */
export function assertWindowsSshUsable() {
  if (!isWindows || process.env.BUNSHIN_SSH || process.env.BUNSHIN_ALLOW_SSH_IN_SSHD) return;
  if (process.env.SSH_CONNECTION || process.env.SSH_CLIENT) {
    const err = new Error('On Windows, ssh.exe hangs when started inside an SSH session. Run this bunshin command from a terminal on the Windows desktop (or from the bunshin UI) instead.');
    err.code = 'ESSHINSSHD';
    throw err;
  }
}

/**
 * ssh executable (BUNSHIN_SSH overrides; Windows prefers System32\OpenSSH\ssh.exe).
 * Throws on Windows inside an ssh session (assertWindowsSshUsable).
 */
export function sshBinary() {
  if (process.env.BUNSHIN_SSH) return process.env.BUNSHIN_SSH;
  assertWindowsSshUsable();
  if (isWindows) {
    // Never the bare name: it would be looked up in the current directory first (the gate's is
    // the account's profile folder, writable by a peer with write).
    const p = windowsSystemExe(['System32', 'OpenSSH', 'ssh.exe']);
    return fs.existsSync(p) ? p : (windowsPathLookup('ssh.exe') || p);
  }
  return 'ssh';
}

/**
 * Remote command string `bunshin <mode> [<base64url(JSON arg)>]` (becomes SSH_ORIGINAL_COMMAND).
 * @param {string} mode
 * @param {any} [arg] omitted when null/undefined
 */
export function remoteCommand(mode, arg) {
  if (!/^[a-z][a-z0-9-]*$/.test(mode)) throw new Error(`Invalid mode "${mode}"`);
  return arg === undefined || arg === null ? `bunshin ${mode}` : `bunshin ${mode} ${encodeArg(arg)}`;
}

/**
 * A path as an ssh `-o` value. ssh's config parser splits on whitespace, treats `'` and `"` as
 * quotes and collapses `\\` (so Windows paths get forward slashes, which Win32-OpenSSH accepts);
 * path options are %-token expanded, so a literal `%` becomes `%%`.
 * @param {string} p
 */
function cfgPath(p) {
  let v = String(p);
  if (isWindows) v = v.replace(/\\/g, '/');
  return quoteCfg(v.replace(/%/g, '%%'));
}

/** Double-quote a config value containing whitespace or quote characters. */
function quoteCfg(v) {
  return /[\s'"]/.test(v) ? `"${v}"` : v;
}

/** An IdentityFile path for `-i` (not parsed as a config line, but %-token expanded). */
function identityArg(p) {
  return String(p).replace(/%/g, '%%');
}

/** Human label of a route. */
export function routeLabel(route) {
  if (!route) return '?';
  const host = route.host?.includes(':') ? `[${route.host}]` : route.host;
  const hop = route.jump ? ` via ${route.jump}` : route.via ? ` 经 ${route.via} 中转` : '';
  return `${route.user ? route.user + '@' : ''}${host}:${route.port || 22}${hop}`;
}

/** Options that keep ssh from creating or using any ControlMaster socket. */
const NO_MUX = Object.freeze(['-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no']);
/** Length of a control socket's file name (hex characters). */
const CONTROL_NAME_LEN = 40;
// A unix socket path holds 104 bytes with its NUL on macOS (108 on Linux). ssh first binds
// `<ControlPath>.<16 random characters>`, so the directory may use what is left after the
// slash, the name and that 17-byte suffix (one byte kept in reserve).
const MAX_CONTROL_DIR = 104 - 1 - 1 - CONTROL_NAME_LEN - 17 - 1;
const isAliasJump = (jump) => typeof jump === 'string' && /^[A-Za-z0-9_.-]+$/.test(jump);

/**
 * Control socket path of one bunshin session: the directory plus a name derived from the
 * machine id, the key kind and the whole route, hops included. ssh's own `%C` hashes only
 * host, port, user and ProxyJump: two machines with the same address behind different relays
 * or alias jumps (both are a ProxyCommand to ssh) would share one master, and a session that
 * rides an existing master does no key exchange, so the pinned host key of the second machine
 * would never be checked.
 * @param {string} dir
 * @param {object} machine needs id
 * @param {object} route {host, port, user, jump, via}
 * @param {'ai'|'admin'} [keyKind]
 * @returns {string}
 */
export function controlPath(dir, machine, route, keyKind = 'ai') {
  const r = validateRoute(route);
  const name = crypto.createHash('sha256')
    .update(`${machine.id}\0${keyKind}\0${JSON.stringify([r.host, r.port, r.user, r.jump ?? '', r.via ?? ''])}`)
    .digest('hex').slice(0, CONTROL_NAME_LEN);
  return `${String(dir).replace(/\/+$/, '')}/${name}`;
}

/**
 * ssh argv for one route (DESIGN §8.2).
 * @param {object} machine machines.json entry (needs id)
 * @param {object} route {host, port, user, jump}
 * @param {{identity?:string, agentSock?:string, identityFiles?:string[], controlDir?:string,
 *          jumpControlDir?:string, key?:'ai'|'admin', knownHosts?:string, remote?:string}} [opts]
 *   identity: private key path (default HOME_B/keys/ai). agentSock: use the in-process agent
 *   instead (keys selected with `-i <pub>`). POSIX passes the socket as `IdentityAgent=<sock>`
 *   so a `-J` jump host still authenticates with the user's own SSH_AUTH_SOCK; Windows uses
 *   `IdentityAgent=SSH_AUTH_SOCK` (a pipe path does not survive the config parser), so a caller
 *   spawning ssh itself must set env SSH_AUTH_SOCK=<agentSock> there (spawnMode does).
 *   remote: command.
 *   controlDir: share the connection through a ControlMaster socket in that directory, named
 *   by controlPath() (POSIX clients only). Without it connection sharing is switched off
 *   explicitly, so a `ControlMaster auto` in the user's own ssh config can never turn a bunshin
 *   session into a master (an admin-key master would answer `manage` without the passphrase).
 * @returns {string[]}
 */
export function sshArgs(machine, route, opts = {}) {
  validateId(machine?.id, 'machine id');
  const r = validateRoute(route);
  const knownHosts = opts.knownHosts || clientPaths().knownHosts;
  const a = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'IdentitiesOnly=yes',
    '-o', `ConnectTimeout=${connectTimeoutSec(r)}`,
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'LogLevel=ERROR',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${cfgPath(knownHosts)}`,
    '-o', `HostKeyAlias=bunshin-${machine.id}`,
    '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PreferredAuthentications=publickey',
  ];
  if (opts.agentSock) {
    const files = opts.identityFiles || agentPubFiles(opts.agentSock);
    if (!files.length) throw new Error('No public key files known for this agent socket');
    a.push('-o', isWindows ? 'IdentityAgent=SSH_AUTH_SOCK' : `IdentityAgent=${cfgPath(opts.agentSock)}`);
    for (const f of files) a.push('-i', identityArg(f));
  } else {
    a.push('-o', 'IdentityAgent=none', '-i', identityArg(opts.identity || keyPaths().ai));
  }
  if (opts.controlDir && !isWindows) {
    const cp = controlPath(opts.controlDir, machine, r, opts.key || 'ai').replace(/%/g, '%%');
    a.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${quoteCfg(cp)}`, '-o', 'ControlPersist=60');
  } else {
    a.push(...NO_MUX);
  }
  a.push('-p', String(r.port));
  if (r.jump) {
    // With jumpControlDir a plain alias jump goes through our own inner ssh whose jump
    // connection is shared between connections (its own ControlMaster: only the first
    // connection pays the jump host's handshake). -W uses a direct-tcpip channel, not a
    // session, so the Windows forced-command quirk (controlDirFor) does not apply.
    // Everything else keeps -J: the inner ssh is then the user's own login to the jump host and
    // follows the user's config (their own master there, a password or 2FA prompt for
    // `pair join` on a tty). That is safe: the jump connection only carries a -W channel, the
    // bunshin session itself is the outer ssh, which has NO_MUX or our own controlPath above,
    // and its host key is checked end to end against our pin.
    if (opts.jumpControlDir && !isWindows && isAliasJump(r.jump)) {
      a.push('-o', `ProxyCommand=${jumpProxyCommand(r.jump, opts.jumpControlDir)}`);
    } else {
      a.push('-J', r.jump);
    }
  }
  if (r.via) a.push('-o', `ProxyCommand=${relayProxyCommand(r.via, r.host, r.port)}`);
  a.push(r.user ? `${r.user}@${r.host}` : r.host);
  if (opts.remote) a.push(opts.remote);
  return a;
}

/**
 * ssh ProxyCommand for a route with `via`: `bunshin relay-pipe VIA HOST PORT` (this same node
 * and app), which pipes the connection through VIA's gate (`tcp` mode, `relay` capability).
 * POSIX ssh runs it with `sh -c "exec ..."`; Windows ssh.exe starts it directly.
 */
export function relayProxyCommand(via, host, port) {
  validateId(via, 'relay machine id');
  const q = isWindows ? (s) => `"${String(s).replace(/"/g, '')}"` : (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const parts = [process.execPath, path.join(appDir(), 'bin', 'bunshin.mjs'), 'relay-pipe', via, host, String(port || 22)];
  return parts.map(q).join(' ').replace(/%/g, '%%');
}

/**
 * ProxyCommand equivalent to `-J jump` for a plain alias (POSIX only). With `dir` the jump
 * connection is a shared ControlMaster in it (`dir` must not contain % or quotes; the outer ssh
 * expands %h/%p and turns %%C into %C for the inner ssh's ControlPath; `%C` is right here: the
 * master's target is the jump host itself). Without `dir` it is what OpenSSH's own ProxyJump
 * runs, `ssh -W '[%h]:%p' jump`: the user's own login to the jump host under the user's config
 * (sshArgs passes `-J` itself in that case).
 * @param {string} jump
 * @param {string} [dir]
 */
export function jumpProxyCommand(jump, dir) {
  const q = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
  const ssh = q(sshBinary().replace(/%/g, '%%'));
  if (!dir) return [ssh, '-W', "'[%h]:%p'", q(jump)].join(' ');
  return [
    ssh, '-o', 'BatchMode=yes',
    '-o', 'ControlMaster=auto', '-o', q(`ControlPath=${dir.replace(/\/+$/, '')}/%%C`), '-o', 'ControlPersist=60',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-W', "'[%h]:%p'", q(jump),
  ].join(' ');
}

// A long client home can prevent OpenSSH from binding either kind of socket. Use a short
// namespace per client home and effective user so gateways, CLIs and relay-pipe children
// find the same masters. Never follow a pre-created link or use someone else's directory.
function shortControlDir(homeControlDir) {
  const uid = process.geteuid();
  const name = crypto.createHash('sha256').update(`${uid}\0${homeControlDir}`).digest('hex').slice(0, 24);
  const dir = `/tmp/bunshin-${name}`;
  const tmp = fs.statSync('/tmp');
  if (!tmp.isDirectory() || tmp.uid !== 0 || ((tmp.mode & 0o022) && !(tmp.mode & 0o1000))) return undefined;
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const st = fs.lstatSync(dir);
  if (st.isDirectory() && st.uid === uid && (st.mode & 0o777) === 0o700) return dir;
  return undefined;
}

function controlSocketDir({ jump = false } = {}) {
  const homeControlDir = clientPaths().cm;
  let dir = jump ? path.join(homeControlDir, 'j') : homeControlDir;
  try {
    if (Buffer.byteLength(dir) > MAX_CONTROL_DIR || (jump && /[%'"\s]/.test(dir))) {
      const short = shortControlDir(homeControlDir);
      if (!short) return undefined;
      dir = jump ? path.join(short, 'j') : short;
    } else if (jump) {
      ensureDir(homeControlDir, { mode: 0o700 });
    }
    return ensureDir(dir, { mode: 0o700 });
  } catch {
    return undefined;
  }
}

function jumpControlDirFor(opts, routes) {
  if (isWindows || opts.controlMaster === false || process.env.BUNSHIN_NO_JUMP_MUX) return undefined;
  if (routes.some((r) => isAliasJump(r?.jump))) return controlSocketDir({ jump: true });
  return undefined;
}

/**
 * ControlMaster directory for sessions to `machine`, or undefined (no sharing).
 * Only for the ai key file: an admin-key or agent session is never shared (a master that
 * outlives it would answer `manage` without the passphrase).
 * Never for Windows targets: Win32-OpenSSH's sshd runs every session of a shared connection
 * with the forced command's SSH_ORIGINAL_COMMAND of the first one (observed with OpenSSH for
 * Windows 9.5 on Windows 11), so a second `bunshin hello` over a master opened by `tcp` would
 * run `tcp`.
 */
function controlDirFor(opts, machine) {
  if (isWindows || opts.agentSock || opts.controlMaster === false) return undefined;
  if (machine?.os !== 'linux' && machine?.os !== 'macos') return undefined;
  if ((opts.key || 'ai') !== 'ai' || opts.identity) return undefined;
  return controlSocketDir();
}

function rememberRoute(machine, routeIndex) {
  recent.set(machine.id, { routeIndex, t: Date.now() });
  failed.delete(routeKey(machine, machine.routes?.[routeIndex]));
  try {
    const s = loadState();
    let changed = false;
    if (s.routes[machine.id] !== routeIndex) {
      s.routes[machine.id] = routeIndex;
      changed = true;
    }
    const last = Date.parse(s.lastSeen[machine.id] || '') || 0;
    if (Date.now() - last > 60000) {
      s.lastSeen[machine.id] = new Date().toISOString();
      changed = true;
    }
    if (changed) saveState(s);
  } catch { /* state is a cache */ }
}

/** Forget in-process route knowledge (tests). */
export function resetRouteCache() {
  recent.clear();
  failed.clear();
}

/** True when stderr text collected so far has a line the gate wrote for the client. */
function hasSignalLine(chunks) {
  const text = Buffer.concat(chunks).toString('latin1');
  return text.startsWith(SIGNAL_PREFIX) || text.includes(`\n${SIGNAL_PREFIX}`);
}

function lastLine(s) {
  const lines = String(s || '').trim().split(/\r?\n/).filter(Boolean);
  return lines[lines.length - 1] || '';
}

/**
 * A ChildProcess-like object over one or more ssh attempts. Until the connection is confirmed
 * (first stdout byte, a stderr line from the gate that starts with `{"bunshin":`, or the connect
 * window elapsing) stdin is recorded (up to 1 MB, then backpressure) so it can be replayed to
 * the next route when ssh exits 255 without output.
 * A route that worked within the last minute is not held at 1 MB; it stops recording instead.
 * Any exit 255 drops the route from the in-process "recently good" cache; a route that failed
 * before it was confirmed is tried last for a minute (noteRouteFailure).
 * Events: 'spawn', 'attempt'(k, routeIndex) each time ssh is started on a route,
 * 'connected'(routeIndex), 'exit'(code, signal), 'close'(code, signal).
 * `attemptAt` is the start time of the latest attempt and `attempts` their number: a caller
 * gets this object after the first 'attempt' was emitted, and measures its own reply timeout
 * from `attemptAt` and every later 'attempt' so that each route gets the whole time.
 */
class RoutedProcess extends EventEmitter {
  constructor(machine, opts, start) {
    super();
    this.machine = machine;
    this.opts = opts;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new Writable({
      highWaterMark: 64 * 1024,
      write: (chunk, _enc, cb) => this._stdinWrite(chunk, cb),
      final: (cb) => this._stdinFinal(cb),
      // autoDestroy runs this after a normal finish too: then the child's stdin must be left to
      // flush what it still buffers (a slow link can hold hundreds of KB) and close by itself.
      destroy: (err, cb) => {
        if (err || !this._stdinEnded) {
          try {
            this.child?.stdin.destroy();
          } catch { /* ignore */ }
        }
        cb(err);
      },
    });
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.confirmed = false;
    this.failures = [];
    this._recorded = [];
    this._recordedBytes = 0;
    this._stdinEnded = false;
    this._heldCb = null;
    this._drainCb = null;
    this._spawned = false;
    this._finished = false;
    this._noHold = false;
    this.attempts = 0;
    this.attemptAt = Date.now();
    const n = machine.routes.length;
    let order = [start.idx, ...[...Array(n).keys()].filter((i) => i !== start.idx)];
    if (!start.explicit) {
      // Routes that just failed go last (the oldest failure first), unless the caller named one.
      const now = Date.now();
      const when = (i) => failedAt(machine, machine.routes[i], now);
      order = [...order.filter((i) => !when(i)), ...order.filter((i) => when(i)).sort((a, b) => when(a) - when(b))];
    }
    this.order = opts.noFallback ? [order[0]] : order;
    this.routeIndex = this.order[0];
    this._fast = start.fast && this.routeIndex === start.idx;
    this._controlDir = controlDirFor(opts, machine);
    this._jumpControlDir = jumpControlDirFor(opts, this.order.map((i) => machine.routes[i]));
    queueMicrotask(() => this._attempt(0));
  }

  get pid() {
    return this.child?.pid;
  }

  /**
   * True while the current attempt has not been confirmed and ssh could still be connecting:
   * at least `minMs` (default: the give-up time of the route) and less than the route's
   * ConnectTimeout since it started. A caller that gives up in that window has likely met a
   * dead route; after it ssh is connected and only the gate is silent (an upload that has not
   * been answered yet), so the route must not be tried last.
   * @param {number} [minMs]
   */
  stillConnecting(minMs) {
    if (this.confirmed || this._finished || !this.child) return false;
    const route = this.machine.routes[this.routeIndex];
    const min = minMs ?? (route?.jump || route?.via ? GIVE_UP_HOP_MS : GIVE_UP_MS);
    const elapsed = Date.now() - this.attemptAt;
    return elapsed >= min && elapsed < connectTimeoutSec(route) * 1000;
  }

  kill(signal) {
    // Given up on before anything came back, after a while but before ssh's ConnectTimeout:
    // the route is likely dead.
    if (this.stillConnecting()) noteRouteFailure(this.machine, this.routeIndex);
    this.killed = true;
    if (!this.child || this._finished) return false;
    try {
      return this.child.kill(signal);
    } catch {
      return false;
    }
  }

  _attempt(k) {
    const idx = this.order[k];
    const route = this.machine.routes[idx];
    this.routeIndex = idx;
    if (this.killed) {
      this._finish(null, 'SIGTERM');
      return;
    }
    const env = { ...process.env, ...(this.opts.env || {}) };
    // POSIX names the agent in IdentityAgent=<sock>; Windows needs it in the environment.
    if (this.opts.agentSock && isWindows) env.SSH_AUTH_SOCK = this.opts.agentSock;
    let bin;
    let child;
    try {
      const args = sshArgs(this.machine, route, { ...this.opts, controlDir: this._controlDir, jumpControlDir: this._jumpControlDir });
      // sshBinary() can throw (Windows, inside an ssh session) and so can spawn(). This runs
      // from a microtask or a 'close' handler, where a throw would be an uncaught exception
      // that takes the whole gateway down: every failure has to end in _fail().
      bin = sshBinary();
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true });
    } catch (err) {
      this._fail(err);
      return;
    }
    this.child = child;
    this.attempts++;
    this.attemptAt = Date.now();
    const errChunks = [];
    let errBytes = 0;
    let gotStdout = false;

    child.once('spawn', () => {
      if (!this._spawned) {
        this._spawned = true;
        this.emit('spawn');
      }
    });
    child.once('error', (err) => {
      if (child !== this.child) return;
      this._fail(err.code === 'ENOENT' ? new Error(`ssh not found (${bin}); install the OpenSSH client.`) : err);
    });
    child.stdin.on('error', () => {});
    child.stdin.on('drain', () => {
      const cb = this._drainCb;
      this._drainCb = null;
      cb?.();
    });
    for (const c of this._recorded || []) child.stdin.write(c);
    if (this._stdinEnded) child.stdin.end();

    child.stdout.on('data', (d) => {
      gotStdout = true;
      if (!this.confirmed) this._confirm(errChunks);
      if (!this.stdout.write(d)) {
        child.stdout.pause();
        this.stdout.once('drain', () => child.stdout.resume());
      }
    });
    child.stderr.on('data', (d) => {
      if (this.confirmed) {
        this.stderr.write(d);
        return;
      }
      errChunks.push(d);
      errBytes += d.length;
      // A line from the gate proves the gate was reached, like a first stdout byte: hand it on
      // at once and stay on this route (the gate may be waiting for a person to answer a
      // confirm dialog, which can take longer than the connect window).
      if (errBytes <= 65536 && hasSignalLine(errChunks)) this._confirm(errChunks);
    });
    child.once('close', (code, signal) => {
      if (child !== this.child || this._finished) return;
      clearTimeout(this._windowTimer);
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      // A connection failure: stop treating this route as recently good.
      if (code === 255 && recent.get(this.machine.id)?.routeIndex === idx) recent.delete(this.machine.id);
      // Not when the caller killed it: a connected ssh that gets SIGTERM exits 255 as well, and
      // kill() has already judged the route by how long it stayed silent.
      if (code === 255 && !this.confirmed && !gotStdout && !this.killed) noteRouteFailure(this.machine, idx);
      if (!this.confirmed && !this.killed && code === 255 && !gotStdout && this._recorded && k + 1 < this.order.length) {
        this.failures.push({ routeIndex: idx, route, stderr });
        this._attempt(k + 1);
        return;
      }
      if (!this.confirmed) {
        if (this.failures.length) {
          for (const f of [...this.failures, { routeIndex: idx, route, stderr }]) {
            this.stderr.write(`route ${f.routeIndex + 1} (${routeLabel(f.route)}): ${lastLine(f.stderr) || 'connection failed'}\n`);
          }
        } else if (stderr) {
          this.stderr.write(stderr + '\n');
        }
      }
      this._finish(code, signal);
    });

    // A route that worked moments ago is not held back at the record limit (large `put`
    // streams start at full speed); it can still fall back while the recording is complete.
    this._noHold = this._fast && k === 0;
    const windowMs = this.opts.connectWindowMs ?? (route?.jump || route?.via ? 35000 : 12000);
    this._windowTimer = setTimeout(() => this._confirm(errChunks), windowMs);
    this.emit('attempt', k, idx);
  }

  _confirm(errChunks) {
    if (this.confirmed || this._finished) return;
    this.confirmed = true;
    clearTimeout(this._windowTimer);
    if (errChunks.length) {
      this.stderr.write(Buffer.concat(errChunks));
      errChunks.length = 0;
    }
    this._recorded = null;
    const cb = this._heldCb;
    this._heldCb = null;
    cb?.();
    rememberRoute(this.machine, this.routeIndex);
    this.emit('connected', this.routeIndex);
  }

  _stdinWrite(chunk, cb) {
    if (this._finished || !this.child) return cb();
    const ok = this.child.stdin.write(chunk);
    if (!this.confirmed && this._recorded) {
      this._recorded.push(chunk);
      this._recordedBytes += chunk.length;
      if (this._recordedBytes < RECORD_LIMIT) return cb();
      if (!this._noHold) {
        this._heldCb = cb;
        return;
      }
      // Fast path: keep streaming; this attempt can no longer be replayed on another route.
      this._recorded = null;
    }
    if (ok) cb();
    else this._drainCb = cb;
  }

  _stdinFinal(cb) {
    this._stdinEnded = true;
    if (this.child && !this._finished) this.child.stdin.end();
    cb();
  }

  _fail(err) {
    if (this._finished) return;
    this.spawnError = err;
    if (!this._spawned) this.emit('spawn-error', err);
    this.stderr.write(`${err.message}\n`);
    this._finish(255, null);
  }

  _finish(code, signal) {
    if (this._finished) return;
    this._finished = true;
    clearTimeout(this._windowTimer);
    this.exitCode = code;
    this.signalCode = signal;
    for (const k of ['_heldCb', '_drainCb']) {
      const cb = this[k];
      this[k] = null;
      cb?.();
    }
    this.emit('exit', code, signal);
    this.stdout.end();
    this.stderr.end();
    const waitEnd = (s) => new Promise((res) => {
      if (s.readableEnded || s.readableFlowing !== true) return res();
      s.once('end', res);
      s.once('close', res);
    });
    Promise.all([waitEnd(this.stdout), waitEnd(this.stderr)]).then(() => setImmediate(() => this.emit('close', code, signal)));
  }
}

function startRoute(machine, opts) {
  const n = machine.routes.length;
  if (Number.isInteger(opts.routeIndex) && opts.routeIndex >= 0 && opts.routeIndex < n) return { idx: opts.routeIndex, fast: false, explicit: true };
  const r = recent.get(machine.id);
  if (r && Date.now() - r.t < RECENT_MS && r.routeIndex < n) return { idx: r.routeIndex, fast: true };
  let s;
  try {
    s = loadState().routes[machine.id];
  } catch { /* ignore */ }
  return { idx: Number.isInteger(s) && s >= 0 && s < n ? s : 0, fast: false };
}

/**
 * Spawn ssh for `machine`, trying routes in order (remembered route first, routes that failed
 * within the last minute last). Resolves once the first ssh process has spawned; when it exits
 * 255 with no stdout inside the connect window the next route is tried transparently (stdin
 * written so far is replayed). Rejects when ssh cannot be started at all.
 * @param {object} machine
 * @param {{remote?:string, key?:'ai'|'admin', agentSock?:string, identity?:string, routeIndex?:number,
 *          noFallback?:boolean, connectWindowMs?:number, env?:object, controlMaster?:boolean}} [opts]
 * @returns {Promise<{proc: RoutedProcess, routeIndex:number}>}
 */
export function connectWithFallback(machine, opts = {}) {
  if (!machine || !Array.isArray(machine.routes) || !machine.routes.length) {
    return Promise.reject(new Error(`Machine ${machine?.id} has no routes`));
  }
  if (opts.key === 'admin' && !opts.agentSock && !opts.identity) {
    return Promise.reject(new Error('The admin key is locked; unlock it with the management passphrase first.'));
  }
  try {
    // Fail here with the explanation instead of once per route inside the attempts.
    assertWindowsSshUsable();
  } catch (err) {
    return Promise.reject(err);
  }
  const proc = new RoutedProcess(machine, opts, startRoute(machine, opts));
  return new Promise((resolve, reject) => {
    proc.once('spawn', () => resolve({ proc, routeIndex: proc.routeIndex }));
    proc.once('spawn-error', reject);
  });
}

function spawnLocal(machine, mode, arg, opts) {
  const L = machine.local || {};
  const kind = opts.key || L.key || 'ai';
  const gateArgs = opts.pair ? ['--pair', String(opts.pair)] : ['--peer', String(L.peer || ''), '--key', kind];
  const env = { ...process.env, ...(L.env || {}), ...(opts.env || {}), SSH_ORIGINAL_COMMAND: remoteCommand(mode, arg) };
  const map = { gateDir: 'BUNSHIN_GATE_DIR', engineDir: 'BUNSHIN_ENGINE_DIR', home: 'BUNSHIN_HOME', runDir: 'BUNSHIN_RUN_DIR', root: 'BUNSHIN_ROOT' };
  for (const [k, v] of Object.entries(map)) if (L[k]) env[v] = L[k];
  const child = spawn(process.execPath, [path.join(appDir(), 'bin', 'bunshin.mjs'), 'gate', ...gateArgs], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stdin.on('error', () => {});
  child.routeIndex = 0;
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve({ proc: child, routeIndex: 0 }));
    child.once('error', reject);
  });
}

/**
 * Start `bunshin <mode> [arg]` on `machine` (ssh with route fallback, or the local transport
 * when machine.transport === 'local').
 * @param {object} machine
 * @param {string} mode
 * @param {any} arg JSON-serializable, or null
 * @param {{key?:'ai'|'admin', agentSock?:string, routeIndex?:number, pair?:string}} [opts]
 *   pair: local transport only — run the gate as `--pair <token>`.
 * @returns {Promise<{proc: import('node:child_process').ChildProcess|RoutedProcess, routeIndex:number}>}
 */
export async function spawnMode(machine, mode, arg, opts = {}) {
  if (!machine) throw new Error('machine required');
  const remote = remoteCommand(mode, arg);
  if (machine.transport === 'local') return spawnLocal(machine, mode, arg, opts);
  return connectWithFallback(machine, { ...opts, remote });
}

/** stderr text without the lines the gate wrote for the client (they are not error text). */
function withoutSignalLines(text) {
  return String(text || '').split(/\r?\n/).filter((l) => !l.startsWith(SIGNAL_PREFIX)).join('\n').trim();
}

/**
 * Run a mode that answers with one JSON line and return the parsed object.
 * Errors: code 'ECONNECT' (ssh exit 255), 'ETIMEDOUT', 'EPROTO' (no/invalid reply).
 * @param {object} machine
 * @param {string} mode
 * @param {any} [arg]
 * @param {{timeoutMs?:number, input?:string|Buffer, key?:'ai'|'admin', agentSock?:string, routeIndex?:number,
 *   confirmExtendMaxMs?:number}} [opts]
 *   timeoutMs: time allowed after the latest connection attempt started (each route gets all
 *   of it); default replyTimeoutMs(machine, 15000). While the gate says it is waiting for a
 *   person (`{"bunshin":"confirm","timeoutSec":n}` on stderr, n at most 600) the limit grows by
 *   n + 15 s, by confirmExtendMaxMs in total at most: default 615 s, 0 for `hello` and
 *   `status` (they never open a dialog, and callers use their limit as a hard one).
 * @returns {Promise<any>}
 */
export async function oneShot(machine, mode, arg, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? replyTimeoutMs(machine, 15000);
  const { proc } = await spawnMode(machine, mode, arg, opts);
  return new Promise((resolve, reject) => {
    let done = false;
    const out = [];
    let outLen = 0;
    const errs = [];
    let errLen = 0;
    let sigBuf = '';
    let timer = null;
    let deadline = 0;
    const extendMax = Math.max(0, Number(opts.confirmExtendMaxMs ?? (mode === 'hello' || mode === 'status' ? 0 : CONFIRM_EXTEND_MAX_MS)) || 0);
    let extended = 0;

    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        try {
          proc.kill();
        } catch { /* ignore */ }
        reject(err);
        return;
      }
      resolve(value);
      proc.stdout.resume();
      if (proc.exitCode === null) {
        const t = setTimeout(() => {
          try {
            proc.kill();
          } catch { /* ignore */ }
        }, 5000);
        t.unref?.();
        proc.once('exit', () => clearTimeout(t));
      }
    };
    const parse = (buf) => {
      const text = buf.toString('utf8').replace(/\r$/, '').trim();
      try {
        finish(null, JSON.parse(text));
      } catch {
        const e = new Error(`Unexpected reply to ${mode} from ${machine.id}: ${text.slice(0, 200)}`);
        e.code = 'EPROTO';
        finish(e);
      }
    };
    const arm = (ms) => {
      if (done) return;
      clearTimeout(timer);
      deadline = Date.now() + ms;
      timer = setTimeout(() => {
        // Nothing came back on this route in the whole time, and ssh has not reached its
        // ConnectTimeout yet (after it the connection is up and only the gate is slow): try the
        // others first next time. A deliberate reply timeout counts however short it was.
        if (proc.confirmed === false && proc.stillConnecting?.(0)) noteRouteFailure(machine, proc.routeIndex);
        const e = new Error(`Timed out after ${timeoutMs} ms waiting for ${mode} reply from ${machine.id}`);
        e.code = 'ETIMEDOUT';
        finish(e);
      }, Math.max(0, ms));
    };
    // The first attempt started before this function got the process; the clock starts again
    // with every further route, so a dead first route does not use up the time of the next.
    arm(timeoutMs - (Number.isFinite(proc.attemptAt) ? Date.now() - proc.attemptAt : 0));
    proc.on('attempt', () => arm(timeoutMs));
    const onSignal = (line) => {
      let sig;
      try {
        sig = JSON.parse(line);
      } catch {
        return;
      }
      if (sig?.bunshin !== 'confirm') return;
      const sec = Number(sig.timeoutSec);
      // The gate answers by itself when its dialog times out; the margin covers the way back.
      // Bounded in total, so a faulty or hostile gate that repeats the line cannot keep the
      // call (and its ssh child) alive for ever.
      const want = ((Number.isFinite(sec) && sec >= 0 ? Math.min(sec, 600) : 60) + 15) * 1000;
      const add = Math.min(want, extendMax - extended);
      if (add <= 0) return;
      extended += add;
      arm(deadline - Date.now() + add);
    };

    proc.stdout.on('data', (d) => {
      if (done) return;
      const nl = d.indexOf(10);
      if (nl >= 0) {
        out.push(d.subarray(0, nl));
        parse(Buffer.concat(out));
        return;
      }
      out.push(d);
      outLen += d.length;
      if (outLen > MAX_REPLY_LINE) {
        const e = new Error(`Reply to ${mode} from ${machine.id} is too large`);
        e.code = 'EPROTO';
        finish(e);
      }
    });
    proc.stderr.on('data', (d) => {
      if (errLen < 65536) {
        errs.push(d);
        errLen += d.length;
      }
      if (done) return;
      sigBuf += d.toString('utf8');
      let nl;
      while ((nl = sigBuf.indexOf('\n')) >= 0) {
        const line = sigBuf.slice(0, nl).replace(/\r$/, '');
        sigBuf = sigBuf.slice(nl + 1);
        if (line.startsWith(SIGNAL_PREFIX)) onSignal(line);
      }
      if (sigBuf.length > 65536) sigBuf = '';
    });
    proc.once('close', (code) => {
      if (done) return;
      const buf = Buffer.concat(out);
      if (buf.toString('utf8').trim()) return parse(buf);
      const stderr = withoutSignalLines(Buffer.concat(errs).toString('utf8'));
      const e = code === 255
        ? new Error(`Cannot reach ${machine.id}: ${lastLine(stderr) || 'ssh connection failed'}`)
        : new Error(`${mode} on ${machine.id} ended (exit ${code}) without a reply${stderr ? ': ' + lastLine(stderr) : ''}`);
      e.code = code === 255 ? 'ECONNECT' : 'EPROTO';
      e.stderr = stderr;
      e.status = code;
      finish(e);
    });
    if (opts.input !== undefined && opts.input !== null) proc.stdin.end(opts.input);
    else proc.stdin.end();
  });
}
