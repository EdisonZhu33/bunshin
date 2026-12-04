// Command execution for the gate (DESIGN §5.4): the `run` tool (waits up to its timeout, then
// keeps the command running inside this gate process for run_output / run_kill) and detached
// jobs that survive the connection (job_start / job_list / job_output / job_stop).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isWindows, osName, nodePath } from '../core/platform.js';
import { gatePaths, loadGate } from '../core/gatestore.js';
import { decodeOutput, stripClixml } from '../core/codec.js';
import { ensureDir, mtimeMs, readJson, readText, writeJsonAtomic } from '../core/store.js';
import { desktopSupported, getDesktop, pidAlive } from './desktop-client.js';
import { windowsSystemExe } from '../core/policy.js';

/** stdout budget of one result: first 20 KB + last 80 KB. */
export const OUT_HEAD = 20 * 1024;
export const OUT_TAIL = 80 * 1024;
const ERR_HEAD = 8 * 1024;
const ERR_TAIL = 24 * 1024;
const WINDOW = 2 * 1024 * 1024;
const EXIT_GRACE_MS = 500;
/** Largest slice one paged read (run_output / job_output with `offset`) returns. */
export const PAGE_MAX = OUT_HEAD + OUT_TAIL;
/** Finished runs whose log stays readable with `offset` in this session. */
const FINISHED_KEEP = 20;
/** Tolerance between a Windows process creation time and our clock around the spawn. */
const KEY_SLACK_MS = 2000;

/** PowerShell prefix that makes output UTF-8 and silences progress records (DESIGN §5.4). */
export const PS_PREFIX = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;$ProgressPreference='SilentlyContinue';";

// ---------------------------------------------------------------------------------------------
// Process helpers

/**
 * Kill a process tree. POSIX: SIGKILL to the process group (processes are spawned detached, so
 * pid = pgid), falling back to the pid. Windows: `taskkill /PID <pid> /T /F`.
 * @param {number} pid
 */
export function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (isWindows) {
    try {
      // By absolute path: a bare name is searched in the current directory (the account's profile
      // folder, writable by a peer with write) before PATH (NEW-bare-exe-cwd-hijack).
      spawnSync(systemExe('System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
    } catch { /* ignore */ }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch { /* already gone */ }
  }
}

const STD_DIRS = new Set(['/bin', '/usr/bin', '/usr/local/bin', '/sbin', '/usr/sbin']);

function pathKey(env) {
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
}

/** Find an executable on PATH (plus standard dirs on POSIX). */
export function findExecutable(name, env = process.env) {
  const sep = isWindows ? ';' : ':';
  // Absolute entries only: a relative one ('.', 'bin') is resolved against the current directory,
  // which for the gate is the account's profile folder (writable by a peer with write).
  const dirs = String(env[pathKey(env)] || '').split(sep).map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter((d) => d && path.isAbsolute(d));
  if (!isWindows) dirs.push('/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin');
  const exts = isWindows ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const d of dirs) {
    for (const e of exts) {
      const f = path.join(d, name + e);
      try {
        if (fs.statSync(f).isFile()) {
          if (!isWindows) fs.accessSync(f, fs.constants.X_OK);
          return f;
        }
      } catch { /* next */ }
    }
  }
  return null;
}

/** Environment for commands: inherited, with the node directory on PATH. */
export function commandEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  const key = pathKey(env);
  const nodeDir = path.dirname(nodePath());
  const sep = isWindows ? ';' : ':';
  const parts = String(env[key] || '').split(sep).filter(Boolean);
  const has = parts.some((p) => (isWindows ? p.toLowerCase() === nodeDir.toLowerCase() : p === nodeDir));
  if (!has) env[key] = [...parts, nodeDir].join(sep);
  env.BUNSHIN_NODE_DIR = nodeDir;
  return env;
}

/** Absolute path under %SystemRoot% (validated; see windowsSystemExe in src/core/policy.js). */
function systemExe(...rel) {
  return windowsSystemExe(rel);
}

function powershellExe() {
  return systemExe('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// ---------------------------------------------------------------------------------------------
// Process identity: a pid alone says nothing after the process ended, because the OS hands the
// number to the next process. A start key is compared before a recorded pid is trusted or killed.

let bootIdCache;
function linuxBootId() {
  if (bootIdCache === undefined) {
    try {
      bootIdCache = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch {
      bootIdCache = '';
    }
  }
  return bootIdCache;
}

/**
 * Field 22 (start time in clock ticks since boot) of a `/proc/<pid>/stat` line. The command
 * name (field 2) may contain spaces and parentheses, so fields are counted after the last `)`.
 * @param {string} text
 * @returns {string|null}
 */
export function parseProcStatStart(text) {
  const s = String(text || '');
  const i = s.lastIndexOf(')');
  if (i < 0) return null;
  const f = s.slice(i + 1).trim().split(/\s+/); // f[0] is field 3
  return /^\d+$/.test(f[19] || '') ? f[19] : null;
}

/**
 * Parse `<pid> <start text>` lines (`ps -o pid= -o lstart=`, the PowerShell listing below).
 * @param {string} text
 * @returns {Map<number,string>}
 */
export function parseStartKeyLines(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (m) map.set(Number(m[1]), m[2].replace(/\s+/g, ' '));
  }
  return map;
}

/**
 * Start keys of several processes with one lookup (Windows needs a PowerShell start for it).
 * @param {number[]} pids
 * @returns {Map<number,string|null>} null: not running or the identity cannot be read
 */
export function processStartKeys(pids) {
  const out = new Map();
  for (const p of pids || []) out.set(p, null);
  const list = [...out.keys()].filter((p) => Number.isInteger(p) && p > 0);
  if (!list.length) return out;
  try {
    if (process.platform === 'linux') {
      for (const pid of list) {
        try {
          const start = parseProcStatStart(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
          // The tick count restarts with every boot, so the boot id is part of the identity.
          if (start) out.set(pid, `${linuxBootId()}:${start}`);
        } catch { /* gone */ }
      }
    } else if (isWindows) {
      const r = spawnSync(powershellExe(), windowsKeyArgs(list), {
        encoding: 'latin1', windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'],
      });
      addWindowsKeys(out, r.stdout);
    } else {
      const r = spawnSync('ps', ['-o', 'pid=', '-o', 'lstart=', '-p', list.join(',')], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      });
      for (const [pid, key] of parseStartKeyLines(r.stdout)) if (out.has(pid)) out.set(pid, key);
    }
  } catch { /* unknown */ }
  return out;
}

/** PowerShell arguments that print `<pid> <CreationDate in UTC ticks>` for each live pid. */
function windowsKeyArgs(list) {
  const filter = list.map((p) => `ProcessId=${p}`).join(' OR ');
  const ps = "$ErrorActionPreference='SilentlyContinue'; "
    + `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { `
    + "[Console]::Out.WriteLine(('{0} {1}' -f $_.ProcessId, $_.CreationDate.ToUniversalTime().Ticks)) }";
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps];
}

function addWindowsKeys(out, stdout) {
  for (const [pid, key] of parseStartKeyLines(stdout)) if (out.has(pid) && /^\d+$/.test(key)) out.set(pid, key);
}

/**
 * processStartKeys without blocking the gate: on Windows the PowerShell start (about a second)
 * runs in the background; elsewhere the lookup is cheap and done at once.
 * @param {number[]} pids
 * @returns {Promise<Map<number,string|null>>}
 */
export function processStartKeysAsync(pids) {
  if (!isWindows) return Promise.resolve(processStartKeys(pids));
  const out = new Map();
  for (const p of pids || []) out.set(p, null);
  const list = [...out.keys()].filter((p) => Number.isInteger(p) && p > 0);
  if (!list.length) return Promise.resolve(out);
  return new Promise((resolve) => {
    try {
      const child = execFile(powershellExe(), windowsKeyArgs(list), { encoding: 'latin1', windowsHide: true, timeout: 20000 }, (err, stdout) => {
        addWindowsKeys(out, stdout);
        resolve(out);
      });
      child.stdin?.end();
    } catch {
      resolve(out);
    }
  });
}

/**
 * Creation time (ms since the epoch) in a Windows start key (UTC ticks since 0001-01-01), else
 * null (the keys of other systems carry no wall-clock time).
 * @param {string|null} key
 * @returns {number|null}
 */
export function keyCreatedMs(key) {
  if (typeof key !== 'string' || !/^\d{15,20}$/.test(key)) return null;
  return Number((BigInt(key) - 621355968000000000n) / 10000n);
}

/**
 * Stable identity of a process: Linux boot id + `/proc/<pid>/stat` field 22, macOS
 * `ps -o lstart=`, Windows Win32_Process CreationDate (UTC ticks). null when unknown.
 * @param {number} pid
 * @returns {string|null}
 */
export function processStartKey(pid) {
  return processStartKeys([pid]).get(pid) ?? null;
}

let selfKeyCache;
/**
 * Start key of this gate process. On Windows it is not looked up here (a PowerShell start on the
 * `run` path): RunManager reads it in the background with the keys of its commands, and until
 * then this returns null.
 */
function selfStartKey() {
  if (selfKeyCache === undefined) {
    if (isWindows) return null;
    selfKeyCache = processStartKey(process.pid);
  }
  return selfKeyCache;
}

// ---------------------------------------------------------------------------------------------
// systemd-logind (Linux): with KillUserProcesses=yes every process left in the ssh session's
// scope is killed when that session ends, detached or not.

// The kill settings are properties of logind's Manager object (KillUserProcesses, KillOnlyUsers,
// KillExcludeUsers), not of the User object, which carries only Linger of what matters here.

/** `Name=value` of loginctl's property output; null when the property is not printed. */
function loginctlValue(text, name) {
  const m = new RegExp(`^${name}=(.*)$`, 'm').exec(String(text || ''));
  return m ? m[1].trim() : null;
}

function loginctlBool(text, name) {
  const v = loginctlValue(text, name);
  if (v === null) return null;
  if (/^(yes|true|1)$/i.test(v)) return true;
  return /^(no|false|0)$/i.test(v) ? false : null;
}

function loginctlList(text, name) {
  const v = loginctlValue(text, name);
  return v === null ? null : v.split(/\s+/).filter(Boolean);
}

/**
 * Parse `loginctl show-session --property=KillUserProcesses --property=KillOnlyUsers
 * --property=KillExcludeUsers` (without a session id loginctl shows the manager's properties).
 * @param {string} text
 * @returns {{killUserProcesses:boolean|null, killOnlyUsers:string[]|null, killExcludeUsers:string[]|null}}
 *   null = not printed
 */
export function parseLoginctlManager(text) {
  return {
    killUserProcesses: loginctlBool(text, 'KillUserProcesses'),
    killOnlyUsers: loginctlList(text, 'KillOnlyUsers'),
    killExcludeUsers: loginctlList(text, 'KillExcludeUsers'),
  };
}

/**
 * Parse `loginctl show-user <uid> --property=Linger`.
 * @param {string} text
 * @returns {{linger:boolean|null}} null = not reported
 */
export function parseLoginctlUser(text) {
  return { linger: loginctlBool(text, 'Linger') };
}

/**
 * Whether logind kills the session processes of `user` at logout, as its manager_shall_kill()
 * decides: a user in KillExcludeUsers is spared; otherwise a non-empty KillOnlyUsers decides
 * alone (it overrides KillUserProcesses); otherwise KillUserProcesses. logind's default
 * exclusion of root shows up as KillExcludeUsers=root; an empty or unprinted list spares no
 * one, which is the cautious reading (a scope that is not needed costs little, a job killed at
 * logout costs the work).
 * @param {ReturnType<typeof parseLoginctlManager>|null} manager
 * @param {string} user
 * @returns {boolean|null} null = unknown
 */
export function logindShallKill(manager, user) {
  if (!manager) return null;
  if (manager.killExcludeUsers?.includes(user)) return false;
  if (manager.killOnlyUsers?.length) return manager.killOnlyUsers.includes(user);
  return manager.killUserProcesses;
}

/**
 * What logind does with the processes of `user`, from the output of the two loginctl calls
 * (null for a call that failed).
 * @param {string|null} managerText output of `loginctl show-session --property=Kill...`
 * @param {string|null} userText output of `loginctl show-user <uid> --property=Linger`
 * @param {string} user user name
 * @returns {{killProcesses:boolean|null, linger:boolean|null}}
 */
export function logindStateFrom(managerText, userText, user) {
  return {
    killProcesses: managerText === null ? null : logindShallKill(parseLoginctlManager(managerText), user),
    linger: userText === null ? null : parseLoginctlUser(userText).linger,
  };
}

let logindCache;
/**
 * What logind does with this user's processes (asked once per process, 2 s limit per call).
 * @returns {{killProcesses:boolean|null, linger:boolean|null}}
 */
export function logindUserState() {
  if (logindCache !== undefined) return logindCache;
  logindCache = { killProcesses: null, linger: null };
  if (process.platform !== 'linux') return logindCache;
  try {
    const exe = findExecutable('loginctl');
    if (!exe) return logindCache;
    const ask = (args) => {
      const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
      return r.status === 0 ? r.stdout : null;
    };
    const me = os.userInfo();
    logindCache = logindStateFrom(
      ask(['show-session', '--property=KillUserProcesses', '--property=KillOnlyUsers', '--property=KillExcludeUsers']),
      ask(['show-user', String(me.uid), '--property=Linger']),
      me.username,
    );
  } catch { /* unknown */ }
  return logindCache;
}

function scopeArgs(unit) {
  return ['--user', '--scope', '--quiet', '--collect', `--unit=${unit}`];
}

let scopeCache;
/** How long a job started through systemd-run is watched for an early failure of systemd-run. */
const SCOPE_START_CHECK_MS = 300;
/**
 * Path of `systemd-run` when jobs should start in a transient user scope, else null.
 *
 * Only when logind kills this user's session processes (KillUserProcesses=yes, or the user is
 * named in KillOnlyUsers; see logindShallKill): there the ssh session's scope is killed at
 * logout, while a scope of the user manager lives as long as the manager (with lingering: until
 * reboot). Otherwise (the default) the session scope is the safer place, because it is left
 * alone at logout while the user manager, and every scope in it, stops with the last session
 * unless lingering is on. Probed once per gate process with the options the real start uses.
 */
function jobScopeRunner() {
  if (scopeCache !== undefined) return scopeCache;
  scopeCache = null;
  if (process.platform !== 'linux' || logindUserState().killProcesses !== true) return null;
  try {
    const exe = findExecutable('systemd-run');
    if (!exe) return null;
    const unit = `bunshin-probe-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    const r = spawnSync(exe, [...scopeArgs(unit), '/bin/sh', '-c', ':'], { timeout: 2000, stdio: 'ignore' });
    if (r.status === 0) scopeCache = exe;
  } catch { /* stay in the session scope */ }
  return scopeCache;
}

/**
 * argv for running `command` with a shell.
 * POSIX default `bash -lc` (node dir re-added to PATH after the login profile) else `sh -c`.
 * Windows default PowerShell 5.1 with the UTF-8 prefix; `cmd` uses `chcp 65001`.
 * @param {string} command
 * @param {{shell?:string, os?:string}} [opts]
 * @returns {{file:string, args:string[], label:string, verbatim?:boolean}}
 */
export function shellCommand(command, { shell, os: osn = osName } = {}) {
  if (typeof command !== 'string' || !command.trim()) throw new Error('command must be a non-empty string');
  if (osn === 'windows') {
    switch (shell || 'powershell') {
      case 'powershell':
        return {
          file: systemExe('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          // The epilogue makes the exit code the last command's (a failed native command as the
          // last statement otherwise ends -Command with 1), as for jobs.
          args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_PREFIX + command + '\r\n' + PS_JOB_EPILOGUE],
          label: 'powershell',
        };
      case 'cmd':
        return { file: process.env.ComSpec || systemExe('System32', 'cmd.exe'), args: ['/d', '/s', '/c', `"chcp 65001>nul & ${command}"`], label: 'cmd', verbatim: true };
      case 'bash':
        return { file: 'bash', args: ['-lc', command], label: 'bash' };
      case 'sh':
        return { file: 'sh', args: ['-c', command], label: 'sh' };
      default:
        throw new Error(`Unknown shell "${shell}" (use powershell, cmd, bash or sh)`);
    }
  }
  switch (shell || 'bash') {
    case 'bash': {
      const bash = findExecutable('bash');
      if (!bash) {
        if (shell === 'bash') throw new Error('bash is not installed on this machine; use shell "sh"');
        return { file: '/bin/sh', args: ['-c', command], label: 'sh' };
      }
      // A login profile may reset PATH; put bunshin's node dir back without touching the rest.
      const nodeDir = path.dirname(nodePath());
      const fix = STD_DIRS.has(nodeDir) ? '' : 'case ":$PATH:" in *":$BUNSHIN_NODE_DIR:"*) ;; *) PATH="$PATH:$BUNSHIN_NODE_DIR"; export PATH ;; esac\n';
      return { file: bash, args: ['-lc', fix + command], label: 'bash' };
    }
    case 'sh':
      return { file: '/bin/sh', args: ['-c', command], label: 'sh' };
    case 'powershell': {
      const pwsh = findExecutable('pwsh');
      if (!pwsh) throw new Error('PowerShell (pwsh) is not installed on this machine');
      return { file: pwsh, args: ['-NoProfile', '-NonInteractive', '-Command', command], label: 'pwsh' };
    }
    case 'cmd':
      throw new Error('shell "cmd" is only available on Windows');
    default:
      throw new Error(`Unknown shell "${shell}" (use bash or sh)`);
  }
}

/** Expand `~` and check that a working directory exists. Returns an absolute path or undefined. */
export function resolveCwd(cwd) {
  if (cwd === undefined || cwd === null || cwd === '') return undefined;
  if (typeof cwd !== 'string') throw new Error('cwd must be a string');
  let p = cwd;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
  p = path.resolve(p);
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    throw new Error(`Working directory ${cwd} does not exist`);
  }
  if (!st.isDirectory()) throw new Error(`Working directory ${cwd} is not a directory`);
  return p;
}

// ---------------------------------------------------------------------------------------------
// Output capture

/** Bytes to drop from the end of `buf` so it does not stop inside a UTF-8 sequence. */
function incompleteUtf8Tail(buf) {
  const n = buf.length;
  for (let i = 1; i <= Math.min(3, n); i++) {
    const b = buf[n - i];
    if ((b & 0xc0) === 0x80) continue; // continuation byte
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return need > i ? i : 0;
  }
  return 0;
}

/** Bytes to skip at the start of `buf` so it starts on a UTF-8 character boundary. */
function leadingContinuation(buf) {
  let i = 0;
  while (i < Math.min(3, buf.length) && (buf[i] & 0xc0) === 0x80) i++;
  return i;
}

/**
 * Output of one stream: the first `head` bytes are kept forever, plus a sliding window of the
 * most recent 2 MB, so any range can be rendered as head + tail with an omission note.
 */
export class Capture {
  constructor(head, tail) {
    this.headMax = head;
    this.tailMax = tail;
    this.headBuf = Buffer.alloc(0);
    this.chunks = [];
    this.size = 0;
    this.dropped = 0;
    this.total = 0;
  }

  push(buf) {
    if (!buf.length) return;
    if (this.headBuf.length < this.headMax) this.headBuf = Buffer.concat([this.headBuf, buf.subarray(0, this.headMax - this.headBuf.length)]);
    this.chunks.push(buf);
    this.size += buf.length;
    this.total += buf.length;
    while (this.chunks.length > 1 && this.size - this.chunks[0].length >= WINDOW) {
      const c = this.chunks.shift();
      this.size -= c.length;
      this.dropped += c.length;
    }
  }

  /** Available bytes of [from, to). */
  range(from, to) {
    const a = Math.max(from, this.dropped);
    if (a >= to) return Buffer.alloc(0);
    const all = Buffer.concat(this.chunks);
    return all.subarray(a - this.dropped, to - this.dropped);
  }

  /** End position safe to read up to while the process still runs (not inside a UTF-8 char). */
  safeEnd() {
    const last = this.range(Math.max(0, this.total - 4), this.total);
    return this.total - incompleteUtf8Tail(last);
  }

  /**
   * Render bytes [from, to) as {head, tail, omitted}: everything when it fits the budget, else
   * the first `head` and last `tail` bytes (cut on UTF-8 boundaries).
   */
  render(from, to) {
    const len = to - from;
    if (len <= 0) return { head: Buffer.alloc(0), tail: Buffer.alloc(0), omitted: 0 };
    if (len <= this.headMax + this.tailMax && from >= this.dropped) return { head: this.range(from, to), tail: Buffer.alloc(0), omitted: 0 };
    let head;
    if (from < this.headBuf.length) head = this.headBuf.subarray(from, Math.min(this.headBuf.length, from + this.headMax));
    else head = from >= this.dropped ? this.range(from, from + this.headMax) : Buffer.alloc(0);
    head = head.subarray(0, head.length - incompleteUtf8Tail(head));
    let tail = this.range(Math.max(to - this.tailMax, from + head.length), to);
    tail = tail.subarray(leadingContinuation(tail));
    return { head, tail, omitted: Math.max(0, len - head.length - tail.length) };
  }
}

function decodeStream(buf, osn, isErr) {
  const t = decodeOutput(buf, { os: osn });
  return isErr && osn === 'windows' ? stripClixml(t) : t;
}

/** Text of a rendered range, with an omission note that says how to read the rest. */
function renderText(parts, osn, isErr, hint) {
  let text = decodeStream(parts.head, osn, isErr);
  if (parts.omitted > 0) {
    if (text && !text.endsWith('\n')) text += '\n';
    text += `[... ${parts.omitted} bytes omitted${hint ? `; ${hint}` : ''} ...]\n`;
    text += decodeStream(parts.tail, osn, isErr);
  }
  return text;
}

/** Compose `<status line>\n<stdout>[stderr]\n<stderr>`. */
function composeResult(status, out, err) {
  let text = status + '\n';
  if (out) text += out.endsWith('\n') ? out : out + '\n';
  if (err) text += '[stderr]\n' + (err.endsWith('\n') ? err : err + '\n');
  return text.replace(/\n$/, '');
}

/**
 * Check the paging arguments of run_output / job_output.
 * @param {any} offset
 * @param {any} length
 * @returns {{offset:number, length:number}} bytes; length defaults to and is capped at PAGE_MAX
 */
export function pageArgs(offset, length) {
  const off = Number(offset);
  if (!Number.isInteger(off) || off < 0) throw new Error('offset must be a non-negative whole number of bytes');
  let len = PAGE_MAX;
  if (length !== undefined && length !== null) {
    len = Number(length);
    if (!Number.isInteger(len) || len < 1) throw new Error('length must be a positive whole number of bytes');
    len = Math.min(len, PAGE_MAX);
  }
  return { offset: off, length: len };
}

/**
 * Read bytes [offset, offset+length) of a log file. The slice never ends inside a UTF-8
 * character unless it ends at the end of a log that will not grow (`complete`), so a reader
 * that continues at `end` gets every character whole.
 * @param {string} file
 * @param {number} offset
 * @param {number} length
 * @param {{complete?:boolean}} [opts]
 * @returns {{buf:Buffer, start:number, end:number, size:number, missing:boolean}} missing: the
 *   file does not exist (the slice is empty); the caller tells a log that was never written
 *   from one that was deleted
 */
export function readLogSlice(file, offset, length, { complete = true } = {}) {
  let size = 0;
  let buf = Buffer.alloc(0);
  let missing = false;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      size = fs.fstatSync(fd).size;
      const n = Math.max(0, Math.min(length, size - offset));
      if (n > 0) {
        buf = Buffer.alloc(n);
        buf = buf.subarray(0, fs.readSync(fd, buf, 0, n, offset));
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    missing = err?.code === 'ENOENT';
  }
  let end = offset + buf.length;
  if (buf.length && !(complete && end >= size)) {
    const cut = incompleteUtf8Tail(buf);
    // A slice shorter than one character is returned as it is: the reader must always advance.
    if (cut > 0 && cut < buf.length) {
      buf = buf.subarray(0, buf.length - cut);
      end -= cut;
    }
  }
  return { buf, start: offset, end, size, missing };
}

/** `[bytes a-b of n; next_offset=b]` line that ends a paged result. */
export function pageTrailer(page, growing) {
  const more = growing || page.end < page.size;
  return `[bytes ${page.start}-${page.end} of ${page.size}${growing ? ' so far' : ''}; ${more ? `next_offset=${page.end}` : 'end of output'}]`;
}

// ---------------------------------------------------------------------------------------------
// run / run_output / run_kill

/** Directory for full output logs of long runs (GATE/runs). */
export function runLogDir() {
  return path.join(gatePaths().dir, 'runs');
}

const PIDS_RE = /^(\d+)\.pids$/;
/**
 * How often a RunManager touches the logs it keeps (see _keepLogsFresh); well below the 3 days
 * after which pruneRunLogs deletes a log.
 */
const LOG_TOUCH_MS = 6 * 3600000;

/**
 * Delete run logs older than `days` (best effort). The `.pids` file of a gate process that is
 * alive stays whatever its age: a session can be open for days. The logs a live gate still
 * needs stay young because it touches them (RunManager._keepLogsFresh).
 */
export function pruneRunLogs(days = 3) {
  const dir = runLogDir();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - days * 86400000;
  for (const n of names) {
    const m = PIDS_RE.exec(n);
    if (m && pidAlive(Number(m[1]))) continue;
    const f = path.join(dir, n);
    try {
      if (fs.statSync(f).mtimeMs < cutoff) fs.unlinkSync(f);
    } catch { /* ignore */ }
  }
}

/**
 * Kill what gate processes that died without cleaning up (SIGKILL, out of memory, power-safe
 * crash) left running, from their `GATE/runs/<gatePid>.pids` records, then delete the records.
 * A recorded process is killed only while its start key still matches; a gate pid that is
 * alive (and, where its key is readable, still the same process) is left alone. Asynchronous so
 * that on Windows the identity lookups (a PowerShell start each) never hold up a session start.
 * @param {{lookup?:(pids:number[])=>Promise<Map<number,string|null>>}} [opts]
 * @returns {Promise<number>} process trees killed
 */
export async function reapOrphanRuns({ lookup = processStartKeysAsync } = {}) {
  const dir = runLogDir();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  // Every record is read before the first lookup is awaited: the session that started this
  // reap goes on meanwhile, and its pruneRunLogs may delete an old record of a dead gate.
  const records = [];
  for (const n of names) {
    const m = PIDS_RE.exec(n);
    if (!m) continue;
    const file = path.join(dir, n);
    let data = null;
    try {
      data = readJson(file, null);
    } catch { /* torn write: no usable records */ }
    records.push({ gatePid: Number(m[1]), file, data });
  }
  let killed = 0;
  for (const { gatePid, file, data } of records) {
    const gateKey = typeof data?.gate?.key === 'string' && data.gate.key ? data.gate.key : null;
    if (gatePid === process.pid) {
      // Our own record, unless an earlier process with this pid left it behind.
      if (!gateKey) continue;
      if (selfKeyCache === undefined) selfKeyCache = (await lookup([process.pid])).get(process.pid) ?? null;
      if (selfKeyCache === null || gateKey === selfKeyCache) continue;
    } else if (pidAlive(gatePid)) {
      const now = gateKey ? (await lookup([gatePid])).get(gatePid) ?? null : null;
      // Without a readable identity the gate counts as alive: never kill on a guess.
      if (!gateKey || now === null || now === gateKey) continue;
    }
    const runs = (Array.isArray(data?.runs) ? data.runs : []).filter((r) => Number.isInteger(r?.pid) && r.pid > 0 && typeof r.key === 'string' && r.key && pidAlive(r.pid));
    const keys = runs.length ? await lookup(runs.map((r) => r.pid)) : new Map();
    for (const r of runs) {
      if (keys.get(r.pid) !== r.key) continue;
      killTree(r.pid);
      killed++;
    }
    try {
      fs.unlinkSync(file);
    } catch { /* another gate was faster */ }
  }
  return killed;
}

function statusLine(rec) {
  const ms = (rec.endedAt || Date.now()) - rec.started;
  if (!rec.done) return `status=running id=${rec.id} (${ms} ms so far)`;
  if (rec.code === null || rec.code === undefined) return `exit=${rec.signal ? 'signal ' + rec.signal : 'unknown'} (${ms} ms)`;
  return `exit=${rec.code} (${ms} ms)`;
}

/**
 * Foreground commands of one gate session. Each is spawned in its own process group (POSIX) so
 * run_kill and session end can kill the whole tree.
 */
export class RunManager {
  /**
   * @param {{os?:string, reap?:boolean, deferKeys?:boolean, keyLookup?:Function}} [opts]
   *   reap: clean up after crashed gate processes (in the background); deferKeys: read the start
   *   keys of commands after `run` returned, in one batch (default on Windows, where a lookup
   *   is a PowerShell start); keyLookup: the batch lookup (tests); logTouchMs: how often the
   *   logs of this manager are touched (tests)
   */
  constructor({ os: osn = osName, reap = true, deferKeys = isWindows, keyLookup = processStartKeysAsync, logTouchMs = LOG_TOUCH_MS } = {}) {
    this.os = osn;
    this.runs = new Map();
    /** Finished runs whose log is kept for paged reads: id -> {id, logFile, done, code, ...}. */
    this.finished = new Map();
    this._pidsWritten = false;
    this._deferKeys = deferKeys;
    this._keyLookup = keyLookup;
    this._keysBusy = false;
    this._keysAgain = false;
    this._logTouchMs = logTouchMs;
    this._touchTimer = null;
    if (reap) {
      try {
        reapOrphanRuns().catch(() => { /* best effort */ });
      } catch { /* best effort */ }
    }
  }

  /**
   * Keep the logs of this manager's runs (running ones and finished ones kept for paged reads)
   * younger than pruneRunLogs' cutoff while this gate lives: the cutoff goes by mtime, and a
   * command that prints nothing for days, or a session open for days, would otherwise lose its
   * log to the pruning of any other session. The timer stops when no log is left to keep.
   */
  _keepLogsFresh() {
    if (this._touchTimer) return;
    this._touchTimer = setInterval(() => {
      const files = [...this.runs.values()].filter((r) => r.hasLog).map((r) => r.logFile)
        .concat([...this.finished.values()].map((f) => f.logFile));
      if (!files.length) {
        clearInterval(this._touchTimer);
        this._touchTimer = null;
        return;
      }
      const now = new Date();
      for (const f of files) {
        try {
          fs.utimesSync(f, now, now);
        } catch { /* deleted meanwhile: a paged read reports it */ }
      }
    }, this._logTouchMs);
    this._touchTimer.unref?.();
  }

  /**
   * Record the running commands of this gate process in GATE/runs/<pid>.pids so the next gate
   * can end them if this one dies without running its exit handler. Also on Windows: whether
   * the ssh session's job object ends a command when the gate dies is not something to rely on
   * (a multiplexed connection can outlive the gate process). A run is recorded once its start
   * key is known, so on Windows only about a second after it started.
   */
  _savePids() {
    const file = path.join(runLogDir(), `${process.pid}.pids`);
    try {
      const runs = [...this.runs.values()].filter((r) => !r.done && r.startKey).map((r) => ({ id: r.id, pid: r.pid, key: r.startKey }));
      if (!runs.length) {
        if (this._pidsWritten) {
          this._pidsWritten = false;
          fs.unlinkSync(file);
        }
        return;
      }
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ gate: { pid: process.pid, key: selfStartKey() }, runs }) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
      this._pidsWritten = true;
    } catch { /* best effort */ }
  }

  /**
   * Start `command` and wait up to `timeout_s` (default 60, max 600).
   * @param {{command:string, cwd?:string, timeout_s?:number, shell?:string}} args
   * @returns {Promise<{text:string, running:boolean, id:string, code:number|null}>}
   */
  async start(args) {
    const sh = shellCommand(args.command, { shell: args.shell, os: this.os });
    const cwd = resolveCwd(args.cwd);
    const timeoutS = Math.max(1, Math.min(600, Number(args.timeout_s) || 60));
    const id = 'r' + crypto.randomBytes(4).toString('hex');
    const dir = runLogDir();
    ensureDir(dir, isWindows ? {} : { mode: 0o700 });
    const logFile = path.join(dir, `${id}.log`);
    const rec = {
      id, command: args.command, started: Date.now(), endedAt: 0, done: false, code: null, signal: null,
      out: new Capture(OUT_HEAD, OUT_TAIL), err: new Capture(ERR_HEAD, ERR_TAIL),
      readOut: 0, readErr: 0, logFile, logFd: null, keepLog: false, killed: '', waiters: new Set(), child: null, startKey: null,
    };
    // The log is written synchronously: it is what paged reads return, so it must hold every
    // byte the moment a result mentions it, also after killAll() and while the gate exits.
    try {
      rec.logFd = fs.openSync(logFile, 'w', 0o600);
    } catch { /* no log: results still carry head and tail */ }
    // The log stays readable with offset after it was closed (at the end of the command).
    rec.hasLog = rec.logFd !== null;
    if (rec.hasLog) this._keepLogsFresh();
    const closeLog = () => {
      if (rec.logFd === null) return;
      try {
        fs.closeSync(rec.logFd);
      } catch { /* ignore */ }
      rec.logFd = null;
    };
    const log = (d) => {
      if (rec.logFd === null) return;
      try {
        fs.writeSync(rec.logFd, d);
      } catch { /* disk full: the log, and with it paged reads, stay incomplete */ }
    };
    rec.closeLog = closeLog;
    const spawnedFrom = Date.now();
    const child = spawn(sh.file, sh.args, {
      cwd, env: commandEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: !isWindows,
      windowsHide: true, windowsVerbatimArguments: Boolean(sh.verbatim),
    });
    rec.child = child;
    rec.pid = child.pid;
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (err) => reject(new Error(`Cannot start ${sh.label}: ${err.message}`)));
    }).catch((err) => {
      closeLog();
      try {
        fs.unlinkSync(logFile);
      } catch { /* ignore */ }
      throw err;
    });
    rec.spawnWindow = [spawnedFrom, Date.now()];
    if (!this._deferKeys) rec.startKey = processStartKey(child.pid);
    this.runs.set(id, rec);
    if (this._deferKeys) this._lookupKeys();
    else this._savePids();
    child.stdout.on('data', (d) => {
      rec.out.push(d);
      log(d);
    });
    child.stderr.on('data', (d) => {
      rec.err.push(d);
      log(d);
    });
    const finish = (code, signal) => {
      if (rec.done) return;
      rec.done = true;
      rec.code = code;
      rec.signal = signal;
      rec.endedAt = Date.now();
      clearTimeout(rec.graceTimer);
      // Every byte is in the log by now (the streams are closed or destroyed).
      closeLog();
      this._savePids();
      for (const w of rec.waiters) w();
      rec.waiters.clear();
      // A waiting call reports the end before this runs; a run nobody waits for (it was past
      // its timeout, or killAll() ended it) gives up its buffers now.
      setImmediate(() => this._compact(rec));
    };
    child.once('close', (code, signal) => finish(code, signal));
    // A background process may keep stdout open after the shell exits: do not wait for it.
    child.once('exit', (code, signal) => {
      // From here on the pid may belong to another process (Windows frees it with the handle).
      rec.exited = true;
      rec.graceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, EXIT_GRACE_MS);
    });
    await this._wait(rec, timeoutS * 1000);
    return this._reportAfterWait(rec, true);
  }

  _wait(rec, ms) {
    if (rec.done || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        rec.waiters.delete(done);
        resolve();
      }
      rec.waiters.add(done);
    });
  }

  /**
   * Read the start keys of the commands that have none yet, in one background lookup, then
   * record them (deferKeys). A key is taken only for a process that has not exited and whose
   * creation time, where the key carries one, is that of our spawn: a pid that was freed in
   * the meantime may already belong to another process, which must never be recorded.
   */
  _lookupKeys() {
    if (this._keysBusy) {
      this._keysAgain = true;
      return;
    }
    const want = [...this.runs.values()].filter((r) => !r.done && !r.exited && !r.startKey && !r.keyAsked);
    if (!want.length) return;
    for (const r of want) r.keyAsked = true;
    const pids = want.map((r) => r.pid);
    const askSelf = selfKeyCache === undefined;
    if (askSelf) pids.push(process.pid);
    this._keysBusy = true;
    Promise.resolve()
      .then(() => this._keyLookup(pids))
      .then((keys) => {
        if (askSelf && selfKeyCache === undefined) selfKeyCache = keys.get(process.pid) ?? null;
        for (const r of want) {
          const key = keys.get(r.pid) ?? null;
          if (!key || r.done || r.exited) continue;
          const created = keyCreatedMs(key);
          if (created !== null && (created < r.spawnWindow[0] - KEY_SLACK_MS || created > r.spawnWindow[1] + KEY_SLACK_MS)) continue;
          r.startKey = key;
        }
        this._savePids();
      })
      .catch(() => { /* not recorded: the run still works, it is just not reaped after a crash */ })
      .finally(() => {
        this._keysBusy = false;
        if (this._keysAgain) {
          this._keysAgain = false;
          this._lookupKeys();
        }
      });
  }

  /** Output since the last read (first report: from the start) + status. */
  _report(rec, first = false) {
    let o;
    let e;
    if (rec.pending) {
      ({ o, e } = rec.pending);
      rec.pending = null;
    } else {
      const outEnd = rec.done ? rec.out.total : rec.out.safeEnd();
      const errEnd = rec.done ? rec.err.total : rec.err.safeEnd();
      o = rec.out.render(rec.readOut, outEnd);
      e = rec.err.render(rec.readErr, errEnd);
      rec.readOut = outEnd;
      rec.readErr = errEnd;
    }
    if (o.omitted || e.omitted) rec.keepLog = true;
    // The log is inside the gate directory, which no tool may read: point at paging, not at a path.
    const hint = rec.hasLog ? `read all of it with run_output, id "${rec.id}" and offset 0` : '';
    let text = composeResult(statusLine(rec), renderText(o, this.os, false, hint), renderText(e, this.os, true, hint));
    if (!rec.done) {
      rec.keepLog = true;
      text += `\n[Still running. Call run_output with id "${rec.id}" to wait for more output, or run_kill to stop it.${first ? ' It stops when this bunshin connection closes; use job_start for tasks that must survive.' : ''}]`;
    } else {
      if (rec.killed) text += `\n[Stopped by bunshin: ${rec.killed}.]`;
      this._retire(rec);
    }
    return { text, running: !rec.done, id: rec.id, code: rec.code };
  }

  /**
   * _report() for a caller that awaited: another call on the same run (MCP clients may send
   * calls concurrently) can have reported or retired it meanwhile, which drops the buffers
   * _report() reads. Such a run is answered with its status only, like a retired unreported one.
   */
  _reportAfterWait(rec, first = false) {
    if (this.runs.get(rec.id) === rec) return this._report(rec, first);
    const f = this.finished.get(rec.id);
    if (f) f.unreported = false;
    return this._statusOnly(rec, f ? `[Output not repeated here: read it with run_output, id "${rec.id}" and offset 0.]` : '[Output not repeated here: another call on this run returned it.]');
  }

  /** Final status of an ended run without its output, and why the output is not there. */
  _statusOnly(rec, note) {
    let text = `${statusLine(rec)}\n${note}`;
    if (rec.killed) text += `\n[Stopped by bunshin: ${rec.killed}.]`;
    return { text, running: false, id: rec.id, code: rec.code };
  }

  /**
   * A run that ended and was not reported yet keeps only what its report needs: the rendered
   * rest of its output (at most one result's budget, copied out of the 2 MB windows). At most
   * FINISHED_KEEP of them stay; older ones are retired, their output stays readable with offset.
   */
  _compact(rec) {
    if (!rec.done || rec.pending || !rec.out || this.runs.get(rec.id) !== rec) return;
    const copy = (p) => ({ head: Buffer.from(p.head), tail: Buffer.from(p.tail), omitted: p.omitted });
    rec.pending = { o: copy(rec.out.render(rec.readOut, rec.out.total)), e: copy(rec.err.render(rec.readErr, rec.err.total)) };
    rec.readOut = rec.out.total;
    rec.readErr = rec.err.total;
    rec.out = null;
    rec.err = null;
    const ended = [...this.runs.values()].filter((r) => r.pending);
    for (const old of ended.slice(0, Math.max(0, ended.length - FINISHED_KEEP))) this._retire(old, { unreported: true });
  }

  /**
   * Drop a run that ended. unreported: its end was not returned by a plain run_output yet (it
   * was read with offset, or too many ended unread); the next plain run_output gives its status
   * and points at the paged read instead of saying the id is unknown.
   */
  _retire(rec, { unreported = false } = {}) {
    this.runs.delete(rec.id);
    rec.closeLog();
    rec.out = null;
    rec.err = null;
    rec.pending = null;
    if (rec.hasLog && (rec.keepLog || unreported)) {
      // Keep what a paged read needs, not the captured output itself. hasLog: only a run whose
      // log was created gets here, and the paged read words a missing log by it.
      this.finished.set(rec.id, {
        id: rec.id, logFile: rec.logFile, hasLog: true, done: true, code: rec.code, signal: rec.signal, started: rec.started,
        endedAt: rec.endedAt, killed: rec.killed, unreported,
      });
      for (const old of this.finished.keys()) {
        if (this.finished.size <= FINISHED_KEEP) break;
        this._forget(old);
      }
      return;
    }
    try {
      fs.unlinkSync(rec.logFile);
    } catch { /* ignore */ }
  }

  _forget(id) {
    const f = this.finished.get(id);
    if (!f) return;
    this.finished.delete(id);
    try {
      fs.unlinkSync(f.logFile);
    } catch { /* ignore */ }
  }

  _get(id) {
    const rec = this.runs.get(String(id || ''));
    if (!rec) throw new Error(`No running command with id "${id}" in this connection (runs end when the bunshin connection closes; use job_start for long tasks).`);
    return rec;
  }

  /**
   * Without `page.offset`: wait up to `wait_s` (default 10, max 300) for the command to finish,
   * then return the output produced since the last read. With `page.offset`: return that slice
   * of the complete output (stdout and stderr in the order they arrived), also after the
   * command ended; it waits only when `wait_s` is given and does not move the "last read" mark.
   * @param {string} id
   * @param {number} [waitS]
   * @param {{offset?:number, length?:number}} [page]
   */
  async output(id, waitS, page = {}) {
    const paged = page.offset !== undefined && page.offset !== null;
    const w = waitS === undefined || waitS === null ? (paged ? 0 : 10) : Math.max(0, Math.min(300, Number(waitS) || 0));
    if (!paged) {
      const f = this.runs.has(String(id || '')) ? null : this.finished.get(String(id || ''));
      if (f?.unreported) {
        f.unreported = false;
        return this._statusOnly(f, `[Output not repeated here: read it with run_output, id "${f.id}" and offset 0.]`);
      }
      const rec = this._get(id);
      await this._wait(rec, w * 1000);
      return this._reportAfterWait(rec);
    }
    const { offset, length } = pageArgs(page.offset, page.length);
    const key = String(id || '');
    const rec = this.runs.get(key) || this.finished.get(key);
    if (!rec) throw new Error(`No output is kept for run id "${id}" in this connection (a short command returns all of its output at once; runs and their output end with the bunshin connection).`);
    if (!rec.done) await this._wait(rec, w * 1000);
    const slice = readLogSlice(rec.logFile, offset, length, { complete: rec.done });
    // The log is created when the run starts, so a missing one was deleted (pruned after days
    // without a write, or removed by hand): an empty slice would claim the output was empty.
    if (slice.missing) {
      throw new Error(rec.hasLog
        ? `The output of run "${rec.id}" is no longer kept: its log was deleted${rec.done ? '' : ' (the command is still running; run_output without offset shows its new output)'}.`
        : `No output log was written for run "${rec.id}" (it could not be created); results carry the start and the end of its output only.`);
    }
    let body = decodeOutput(slice.buf, { os: this.os });
    if (this.os === 'windows') body = stripClixml(body);
    // One newline separates the slice from the trailer and is never part of the slice, so the
    // pages of a reader that cuts at the trailer join to the exact output.
    const text = `${statusLine(rec)}\n${body}\n${pageTrailer(slice, !rec.done)}`;
    // A run that ended and is read only in pages would otherwise keep its record, and with it
    // the output windows, until the session ends.
    if (rec.done && this.runs.get(key) === rec) this._retire(rec, { unreported: true });
    return { text, running: !rec.done, id: rec.id, code: rec.code, nextOffset: slice.end, total: slice.size };
  }

  /** Kill the command's process tree and return its remaining output. */
  async kill(id) {
    const rec = this._get(id);
    if (!rec.done) {
      killTree(rec.pid);
      await this._wait(rec, 5000);
    }
    const r = this._reportAfterWait(rec);
    return { ...r, text: `Killed ${rec.id}.\n${r.text}` };
  }

  /**
   * Kill every running command. Synchronous: the process exit handler calls it. Also called
   * while the session goes on (the run permission was withdrawn), so the manager stays usable:
   * a killed run keeps its record until run_output has returned its last output and status.
   * Once its close event arrived it holds only that (see _compact), not its log or windows.
   * @param {{reason?:string}} [opts] shown with the final status of each killed run
   */
  killAll({ reason = 'the permission to run commands was withdrawn or the connection is closing' } = {}) {
    for (const rec of this.runs.values()) {
      if (rec.done) continue;
      rec.killed = String(reason);
      killTree(rec.pid);
    }
    // Nothing of this process is left to clean up after: drop the orphan record right away,
    // the close events that would do it may never run when this is the exit handler.
    if (this._pidsWritten) {
      this._pidsWritten = false;
      try {
        fs.unlinkSync(path.join(runLogDir(), `${process.pid}.pids`));
      } catch { /* ignore */ }
    }
  }
}

/**
 * Format a run done by the desktop helper (`{exitCode, stdout, stderr, timedOut}`) like a local run.
 * @param {object} r
 * @param {number} ms
 */
export function formatHelperRun(r, ms) {
  const clipText = (s, head, tail) => {
    const t = String(s || '');
    if (t.length <= head + tail) return t;
    return `${t.slice(0, head)}\n[... ${t.length - head - tail} characters omitted ...]\n${t.slice(-tail)}`;
  };
  const status = r?.timedOut ? `exit=timeout (${ms} ms; the desktop session command was stopped)` : `exit=${r?.exitCode ?? 'unknown'} (${ms} ms)`;
  return composeResult(status, clipText(r?.stdout, OUT_HEAD, OUT_TAIL), clipText(stripClixml(String(r?.stderr || '')), ERR_HEAD, ERR_TAIL));
}

// ---------------------------------------------------------------------------------------------
// Detached jobs: GATE/jobs/<id>/{meta.json, out.log, exit.json, announced}
//
// meta.json   {id, name, command, cwd, peer, started, pid, startKey, node, env}; written before
//             the job starts (pid and startKey null) and completed right after.
// exit.json   {code, ended (ms since epoch), notified: 'desktop'|'none', stopped?}; the wrapper
//             writes {code[, ended]} itself, the finish hook (job-finish.js) completes it.
// announced   empty marker: the end of the job was shown to the AI that started it.

const JOB_ID_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;

/** The job finish hook; the wrappers run it with the node binary of the gate. */
export const JOB_FINISH_HOOK = fileURLToPath(new URL('./job-finish.js', import.meta.url));

/**
 * Variables the finish hook needs to find the same directories as the gate. On Windows the job
 * is created through WMI and does not inherit the gate's environment, so they travel in
 * meta.json. BUNSHIN_JOB_NOTIFY_CMD is the test override of the desktop notification.
 */
export const JOB_ENV_KEYS = Object.freeze(['BUNSHIN_ROOT', 'BUNSHIN_GATE_DIR', 'BUNSHIN_HOME', 'BUNSHIN_RUN_DIR', 'BUNSHIN_ENGINE_DIR', 'BUNSHIN_JOB_NOTIFY_CMD']);

function jobsDir() {
  return gatePaths().jobs;
}

function jobDir(id) {
  if (typeof id !== 'string' || !JOB_ID_RE.test(id)) throw new Error(`Invalid job id "${id}"`);
  return path.join(jobsDir(), id);
}

function newJobId() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
}

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** exit.json of a job directory with `ended` as a number, or null (absent or being written). */
function readExit(dir) {
  const file = path.join(dir, 'exit.json');
  let exit = null;
  try {
    exit = readJson(file, null);
  } catch {
    return null;
  }
  if (!exit || typeof exit !== 'object') return null;
  const code = exit.code === null || exit.code === undefined || exit.code === '' ? null : Number(exit.code);
  // `ended` is a number since this format; older files hold an ISO string, and the minimal
  // file of the Windows wrapper has none until the hook ran: then the file time stands in.
  let endedMs = typeof exit.ended === 'number' ? exit.ended : Date.parse(String(exit.ended ?? ''));
  if (!Number.isFinite(endedMs)) endedMs = mtimeMs(file) || null;
  return { code: Number.isFinite(code) ? code : null, endedMs, stopped: Boolean(exit.stopped), notified: exit.notified ?? null, raw: exit };
}

/**
 * Is `meta.pid` still this job's root process? 'running' only for a matching identity; 'gone'
 * when it certainly is not; 'unverified' when the pid is alive but the identity cannot be
 * compared (no key recorded by an older version, or the lookup failed).
 */
function jobProcessState(meta, keys) {
  const pid = meta.pid;
  if (!pidAlive(pid)) return 'gone';
  const key = keys?.has(pid) ? keys.get(pid) : processStartKey(pid);
  if (process.platform === 'linux') {
    // The stronger check: the job's processes carry its id in their environment. It is the only
    // check for jobs started by a version that recorded no start key.
    let environ = null;
    try {
      environ = fs.readFileSync(`/proc/${pid}/environ`, 'latin1');
    } catch { /* another user's process (a recycled pid) or gone meanwhile */ }
    if (environ !== null) {
      if (!environ.includes(`BUNSHIN_JOB_ID=${meta.id}\0`)) return 'gone';
      return meta.startKey && key && key !== meta.startKey ? 'gone' : 'running';
    }
  }
  if (!meta.startKey || !key) return 'unverified';
  return key === meta.startKey ? 'running' : 'gone';
}

/**
 * Status of a job from its files: running | finished | stopped | unknown.
 * @param {object} meta
 * @param {{keys?:Map<number,string|null>}} [opts] start keys looked up in one batch (listJobs)
 * @returns {{status:string, code:number|null, ended:string|null, endedMs:number|null, detail:string}}
 *   detail (status unknown): 'gone' = the process ended without recording an exit status,
 *   'unverified' = the pid is alive but cannot be shown to be this job
 */
export function jobStatus(meta, { keys } = {}) {
  const exit = readExit(jobDir(meta.id));
  if (exit) {
    return {
      status: exit.stopped ? 'stopped' : 'finished', code: exit.code,
      ended: exit.endedMs ? new Date(exit.endedMs).toISOString() : null, endedMs: exit.endedMs, detail: '',
    };
  }
  const state = jobProcessState(meta, keys);
  return { status: state === 'running' ? 'running' : 'unknown', code: null, ended: null, endedMs: null, detail: state === 'running' ? '' : state };
}

/**
 * Start a detached job. POSIX: `sh -c` wrapper in a new session (setsid via detached spawn)
 * that runs the command with the run shell, records the exit code and runs the finish hook.
 * Windows: a hidden cmd wrapper created through WMI (Win32_Process.Create), so it is outside
 * the SSH session's job object and survives the disconnect.
 * @param {{command:string, cwd?:string, name?:string, peer?:string, os?:string}} opts
 * @returns {Promise<object>} meta {id, name, command, cwd, peer, started, pid, startKey, node, env}
 */
export async function startJob({ command, cwd, name, peer, os: osn = osName }) {
  const sh = shellCommand(command, { os: osn });
  const wd = resolveCwd(cwd) || os.homedir();
  try {
    pruneJobs();
  } catch { /* best effort */ }
  const id = newJobId();
  const dir = path.join(jobsDir(), id);
  ensureDir(jobsDir(), isWindows ? {} : { mode: 0o700 });
  ensureDir(dir, isWindows ? {} : { mode: 0o700 });
  const env = {};
  for (const k of JOB_ENV_KEYS) if (process.env[k]) env[k] = process.env[k];
  const meta = {
    id, name: name ? String(name).slice(0, 200) : '', command, cwd: wd, peer: peer || '', started: new Date().toISOString(),
    pid: null, startKey: null, node: process.execPath, env,
  };
  const metaFile = path.join(dir, 'meta.json');
  // Before the start: the finish hook of a command that ends at once must find it.
  writeJsonAtomic(metaFile, meta);
  try {
    const started = osn === 'windows' ? startWindowsJob(dir, command, wd, id, meta.node) : await startPosixJob(dir, sh, wd, id, meta.node);
    meta.pid = started.pid;
    meta.startKey = started.startKey;
  } catch (err) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore */ }
    throw err;
  }
  writeJsonAtomic(metaFile, meta);
  return meta;
}

async function startPosixJob(dir, sh, cwd, id, node) {
  const outFd = fs.openSync(path.join(dir, 'out.log'), 'a', 0o600);
  // $1 node, $2 hook, the rest is the command. exit.json is written here first so the code is
  // recorded even when the hook cannot run; the hook adds `notified` and never changes the code.
  const script = 'n=$1; h=$2; shift 2; "$@"; code=$?; umask 077; '
    + 'printf \'{"code":%d,"ended":%s000}\\n\' "$code" "$(date +%s)" > "$BUNSHIN_JOB_DIR/exit.json.tmp" '
    + '&& mv -f "$BUNSHIN_JOB_DIR/exit.json.tmp" "$BUNSHIN_JOB_DIR/exit.json"; '
    + '"$n" "$h" "$BUNSHIN_JOB_DIR" "$code" >/dev/null 2>&1 </dev/null; exit 0';
  const wrapper = ['/bin/sh', '-c', script, 'bunshin-job', node, JOB_FINISH_HOOK, sh.file, ...sh.args];
  // `systemd-run --scope` moves itself into the new scope and then execs the wrapper, so the
  // pid, the process group and the environment stay those of the spawned child.
  const runner = jobScopeRunner();
  const spawnWrapper = async (argv) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd, detached: true, stdio: ['ignore', outFd, outFd],
      env: commandEnv({ BUNSHIN_JOB_DIR: dir, BUNSHIN_JOB_ID: id }),
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    // Read while the process surely exists: a command that ends at once must still be identified.
    return { child, pid: child.pid, startKey: processStartKey(child.pid) };
  };
  try {
    if (runner) {
      const started = await spawnWrapper([runner, ...scopeArgs(`bunshin-job-${id}`), ...wrapper]);
      // The probe passed once for this gate process, but systemd-run can still fail before it
      // execs the wrapper (user bus timeout, user manager restarted). The wrapper itself only
      // ever exits 0 after writing exit.json, so an early non-zero exit code without exit.json
      // means the command never ran: stop using the scope and start the wrapper directly. A
      // signal is not taken as that: the wrapper may have been killed after starting the command.
      const early = await new Promise((resolve) => {
        const t = setTimeout(() => resolve(null), SCOPE_START_CHECK_MS);
        started.child.once('exit', (code) => {
          clearTimeout(t);
          resolve({ code });
        });
      });
      if (!early || typeof early.code !== 'number' || early.code === 0 || fs.existsSync(path.join(dir, 'exit.json'))) return { pid: started.pid, startKey: started.startKey };
      scopeCache = null;
      // The job's output is the command's: drop systemd-run's error message.
      try {
        fs.ftruncateSync(outFd, 0);
      } catch { /* the message stays in front of the output */ }
    }
    const started = await spawnWrapper(wrapper);
    return { pid: started.pid, startKey: started.startKey };
  } finally {
    fs.closeSync(outFd);
  }
}

/**
 * Lines appended to a job's PowerShell script so the process exit code is the command's
 * (`powershell -File` ends with 0 after a failed native command): the last statement failed ->
 * its $LASTEXITCODE when that is a non-zero integer, else 1; otherwise 0. `$?` must be read
 * first, every later statement resets it. An explicit `exit N` or a terminating error in the
 * command never reaches these lines and keeps its own code (N, or 1).
 */
export const PS_JOB_EPILOGUE = [
  '$bunshinJobOk = $?',
  'if ($bunshinJobOk) { exit 0 }',
  'if (($LASTEXITCODE -is [int]) -and ($LASTEXITCODE -ne 0)) { exit $LASTEXITCODE }',
  'exit 1',
].join('\r\n');

/**
 * Files of a Windows job: cmd.ps1 (the command, UTF-8 with BOM so PowerShell 5.1 reads it as
 * UTF-8, then the exit epilogue) and run.cmd (redirects the output byte-for-byte to out.log,
 * keeps the exit code in a variable, writes the minimal exit.json through a rename and runs
 * the finish hook with that code).
 * @param {{dir:string, command:string, id:string, node:string, ps:string, hook?:string}} o
 * @returns {{cmdPs1:string, runCmd:string}}
 */
export function windowsJobFiles({ dir, command, id, node, ps, hook = JOB_FINISH_HOOK }) {
  // A `%` in a batch file starts a variable: double it in every path written there.
  const q = (p) => String(p).replace(/%/g, '%%');
  const cmdPs1 = '\uFEFF' + PS_PREFIX + '\r\n' + command + '\r\n' + PS_JOB_EPILOGUE + '\r\n';
  const runCmd = [
    '@echo off',
    `set "BUNSHIN_JOB_ID=${id}"`,
    `"${q(ps)}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${q(dir)}\\cmd.ps1" > "${q(dir)}\\out.log" 2>&1`,
    'set "BUNSHIN_JOB_CODE=%ERRORLEVEL%"',
    `> "${q(dir)}\\exit.json.tmp" echo {"code":%BUNSHIN_JOB_CODE%}`,
    `move /y "${q(dir)}\\exit.json.tmp" "${q(dir)}\\exit.json" >nul 2>&1`,
    `"${q(node)}" "${q(hook)}" "${q(dir)}" %BUNSHIN_JOB_CODE% >nul 2>&1`,
    '',
  ].join('\r\n');
  return { cmdPs1, runCmd };
}

function startWindowsJob(dir, command, cwd, id, node) {
  const ps = powershellExe();
  const files = windowsJobFiles({ dir, command, id, node, ps });
  fs.writeFileSync(path.join(dir, 'cmd.ps1'), files.cmdPs1);
  fs.writeFileSync(path.join(dir, 'run.cmd'), files.runCmd);
  // The creation time is read in the same PowerShell start as the pid: it is the job's identity.
  const launcher = [
    "$ErrorActionPreference='Stop'",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(`"${systemExe('System32', 'cmd.exe')}" /d /c ""${dir}\\run.cmd""`)}; CurrentDirectory = ${psQuote(cwd)} }`,
    "$k = ''",
    "if ($r.ReturnValue -eq 0) { try { $k = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $r.ProcessId)).CreationDate.ToUniversalTime().Ticks } catch { $k = '' } }",
    "[Console]::Out.WriteLine(('{0} {1} {2}' -f $r.ReturnValue, $r.ProcessId, $k))",
  ].join('\r\n');
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(launcher, 'utf16le').toString('base64')], {
    encoding: 'latin1', windowsHide: true, timeout: 60000,
  });
  const m = /^(\d+) (\d+)(?: (\d+))?/m.exec(r.stdout || '');
  if (!m || m[1] !== '0') throw new Error(`Cannot start the job (Win32_Process.Create ${m ? 'returned ' + m[1] : 'failed'}: ${String(r.stderr || '').trim().slice(0, 200)})`);
  return { pid: Number(m[2]), startKey: m[3] || null };
}

function readMeta(id) {
  try {
    const meta = readJson(path.join(jobsDir(), id, 'meta.json'), null);
    return meta && meta.id === id ? meta : null;
  } catch {
    return null;
  }
}

/**
 * Jobs newest first with status.
 * @param {{limit?:number}} [opts]
 * @returns {object[]}
 */
export function listJobs({ limit = 50 } = {}) {
  try {
    pruneJobs();
  } catch { /* best effort */ }
  let names;
  try {
    names = fs.readdirSync(jobsDir());
  } catch {
    return [];
  }
  // Ids sort by second; `started` (ms) orders jobs started within the same second.
  let metas = names
    .filter((n) => JOB_ID_RE.test(n))
    .sort()
    .reverse()
    .slice(0, limit + 20)
    .map(readMeta)
    .filter(Boolean);
  metas.sort((a, b) => (Date.parse(b.started) || 0) - (Date.parse(a.started) || 0));
  metas = metas.slice(0, limit);
  // One identity lookup for all jobs that may still run (on Windows each lookup starts PowerShell).
  const open = metas.filter((m) => pidAlive(m.pid) && !fs.existsSync(path.join(jobsDir(), m.id, 'exit.json'))).map((m) => m.pid);
  const keys = processStartKeys(open);
  return metas.map((meta) => ({ ...meta, ...jobStatus(meta, { keys }) }));
}

/** meta.json of a job (throws when unknown). */
export function getJob(id) {
  const dir = jobDir(id);
  const meta = readJson(path.join(dir, 'meta.json'), null);
  if (!meta) throw new Error(`No job with id "${id}"; use job_list to see jobs.`);
  return meta;
}

/**
 * A job's output, decoded. Without `offset`: the last `tailLines` lines (default 200, max
 * 5000), capped at 100 KB. With `offset`: bytes [offset, offset+length) of the log (at most
 * 100 KB per read) and `page` = {start, end, size} to continue from.
 * @param {string} id
 * @param {{tailLines?:number, offset?:number, length?:number, os?:string}} [opts]
 * @returns {{meta:object, status:object, text:string, page?:object}}
 */
export function jobOutput(id, { tailLines = 200, offset, length, os: osn = osName } = {}) {
  const meta = getJob(id);
  const status = jobStatus(meta);
  const file = path.join(jobDir(id), 'out.log');
  if (offset !== undefined && offset !== null) {
    const a = pageArgs(offset, length);
    const page = readLogSlice(file, a.offset, a.length, { complete: status.status !== 'running' });
    let text = decodeOutput(page.buf, { os: osn });
    if (osn === 'windows') text = stripClixml(text);
    return { meta, status, text, page: { start: page.start, end: page.end, size: page.size } };
  }
  const n = Math.max(1, Math.min(5000, Math.floor(Number(tailLines) || 200)));
  let buf = Buffer.alloc(0);
  let size = 0;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      size = fs.fstatSync(fd).size;
      const len = Math.min(size, 2 * 1024 * 1024);
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      if (len < size) buf = buf.subarray(leadingContinuation(buf));
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* no output yet */ }
  let text = decodeOutput(buf, { os: osn });
  if (osn === 'windows') text = stripClixml(text);
  let lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const cut = lines.length > n;
  lines = lines.slice(-n);
  text = lines.join('\n');
  const limit = OUT_HEAD + OUT_TAIL;
  const clipped = text.length > limit;
  if (clipped) text = text.slice(-limit);
  // The log is inside the gate directory, which no tool may read: point at paging, not at a path.
  if (cut || clipped || size > buf.length) text = `[... earlier output omitted; the log has ${size} bytes, read any part of it with job_output and offset ...]\n` + text;
  return { meta, status, text };
}

/**
 * Stop a job: kill its process tree and record it as stopped. Only a job whose process is
 * verified (jobStatus 'running') is killed; for 'unknown' nothing is touched and `reason` says why.
 * @param {string} id
 * @returns {object} status after the call + {stopped:boolean, reason:string}
 */
export function stopJob(id) {
  const meta = getJob(id);
  const before = jobStatus(meta);
  if (before.status !== 'running') {
    let reason = '';
    if (before.status === 'unknown') {
      reason = before.detail === 'unverified'
        ? `process ${meta.pid} exists but cannot be shown to be this job (its start time cannot be compared), so nothing was killed`
        : 'its process is no longer running and no exit status was recorded (the machine restarted or the job was killed from outside), so there is nothing to stop';
    }
    return { ...before, stopped: false, reason };
  }
  killTree(meta.pid);
  const exitFile = path.join(jobDir(id), 'exit.json');
  try {
    fs.writeFileSync(exitFile, JSON.stringify({ code: null, stopped: true, ended: Date.now(), notified: 'none' }) + '\n', { flag: 'wx', mode: 0o600 });
  } catch { /* the job finished on its own meanwhile */ }
  return { ...jobStatus(meta), stopped: true, reason: '' };
}

/** One-line description of a job status. */
export function jobStatusText(st) {
  if (st.status === 'finished') return `finished exit=${st.code ?? 'unknown'}`;
  return st.status;
}

// --- pruning -----------------------------------------------------------------------------------

const PRUNE_EVERY_MS = 3600000;

/**
 * Remove finished and stopped jobs whose end is older than BUNSHIN_JOB_KEEP_DAYS (default 14;
 * 0 keeps everything), and jobs without an exit status whose process is certainly gone (killed
 * by a reboot or the OOM killer, or the wrapper could not write exit.json on a full disk) once
 * their meta.json and out.log are that old. Runs at most once per hour across all gate processes
 * (stamp file in the jobs directory). Running jobs and jobs whose process cannot be identified
 * ('unverified') are never removed.
 * @param {{now?:number, force?:boolean}} [opts] force: ignore the hourly limit
 * @returns {number} jobs removed
 */
export function pruneJobs({ now = Date.now(), force = false } = {}) {
  const raw = process.env.BUNSHIN_JOB_KEEP_DAYS;
  let days = raw === undefined || raw.trim() === '' ? 14 : Number(raw);
  if (Number.isNaN(days)) days = 14;
  if (!(days > 0)) return 0;
  const dir = jobsDir();
  const stamp = path.join(dir, '.pruned');
  if (!force) {
    let last = NaN;
    try {
      last = Number(readText(stamp, '').trim() || NaN);
    } catch { /* unreadable stamp: prune now */ }
    if (Number.isFinite(last) && now >= last && now - last < PRUNE_EVERY_MS) return 0;
  }
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  // Best effort, and never a reason to skip the clean-up: on a full disk the stamp cannot be
  // written (ENOSPC), and that is when removing old jobs matters most.
  try {
    fs.writeFileSync(stamp, String(now), { mode: 0o600 });
  } catch { /* pruned again on the next call */ }
  const cutoff = now - days * 86400000;
  let removed = 0;
  const remove = (jd) => {
    try {
      fs.rmSync(jd, { recursive: true, force: true });
      removed++;
    } catch { /* next time */ }
  };
  const silent = [];
  for (const n of names) {
    if (!JOB_ID_RE.test(n)) continue;
    const jd = path.join(dir, n);
    const exit = readExit(jd);
    if (exit) {
      if (Number.isFinite(exit.endedMs) && exit.endedMs < cutoff) remove(jd);
      continue;
    }
    // An exit.json that cannot be read is being written right now: leave the job alone.
    if (fs.existsSync(path.join(jd, 'exit.json'))) continue;
    const meta = readMeta(n);
    if (!meta) continue;
    // A running job may be silent for weeks: age alone never removes it, the process check does.
    if (Math.max(mtimeMs(path.join(jd, 'meta.json')), mtimeMs(path.join(jd, 'out.log'))) >= cutoff) continue;
    silent.push({ jd, meta });
  }
  if (silent.length) {
    // One identity lookup for all of them (on Windows each lookup starts PowerShell).
    const keys = processStartKeys(silent.filter((s) => pidAlive(s.meta.pid)).map((s) => s.meta.pid));
    for (const { jd, meta } of silent) {
      if (jobProcessState(meta, keys) === 'gone') remove(jd);
    }
  }
  return removed;
}

// --- telling the AI and the person at the machine that a job ended -----------------------------

function agoText(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

function jobTitle(meta) {
  const t = String(meta.name || meta.command || '').replace(/\s+/g, ' ').trim();
  return t.length > 80 ? t.slice(0, 79) + '…' : t;
}

function announce(dir) {
  try {
    fs.writeFileSync(path.join(dir, 'announced'), '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    return false; // announced by another gate process, or the job is gone
  }
}

// Jobs this process need not look at again, per peer ("<peer>\n<id>").
const settled = new Set();
const NOTICES_PER_CALL = 10;

/**
 * Record that the AI that started job `id` was shown its end (job_output / job_list showed the
 * final status), so no separate notice follows.
 * @param {string} id
 */
export function markJobAnnounced(id) {
  try {
    announce(jobDir(id));
  } catch { /* invalid id */ }
}

/**
 * Finished jobs started by `peerId` that were not announced yet, as notice lines; marks them
 * announced. Call it only for a client that shows the result to the AI (the gate's `callTool`
 * for clients that asked for job notices): what it returns is never returned again.
 * Jobs that were stopped with job_stop, and jobs of a version without notices, are skipped.
 * @param {string} peerId
 * @param {{now?:number}} [opts]
 * @returns {string[]}
 */
export function pendingJobNotices(peerId, { now = Date.now() } = {}) {
  const out = [];
  if (typeof peerId !== 'string' || !peerId) return out;
  let names;
  try {
    names = fs.readdirSync(jobsDir());
  } catch {
    return out;
  }
  for (const id of names.filter((n) => JOB_ID_RE.test(n)).sort()) {
    if (out.length >= NOTICES_PER_CALL) break;
    const mark = `${peerId}\n${id}`;
    if (settled.has(mark)) continue;
    const meta = readMeta(id);
    if (!meta) continue; // being created
    if (meta.peer !== peerId || !meta.node) {
      settled.add(mark);
      continue;
    }
    const dir = path.join(jobsDir(), id);
    const exit = readExit(dir);
    if (!exit) continue; // still running: look again at the next call
    settled.add(mark);
    if (exit.stopped || !announce(dir)) continue;
    const ago = Number.isFinite(exit.endedMs) ? `${agoText(now - exit.endedMs)} ago` : 'earlier';
    out.push(`[bunshin] Job ${id} "${jobTitle(meta)}" finished ${ago}: exit=${exit.code ?? 'unknown'}. Read its output with job_output.`);
  }
  return out;
}

function runQuiet(file, args, env) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { env, stdio: 'ignore', windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch { /* gone */ }
    }, 5000);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

/** Address of a D-Bus session bus that exists (the given one, else the user's default), or null. */
function sessionBus(env) {
  const addr = env.DBUS_SESSION_BUS_ADDRESS;
  if (addr) {
    const m = /^unix:path=([^,;]+)/.exec(addr);
    return !m || fs.existsSync(m[1]) ? addr : null;
  }
  try {
    const p = `/run/user/${os.userInfo().uid}/bus`;
    return fs.existsSync(p) ? `unix:path=${p}` : null;
  } catch {
    return null;
  }
}

/**
 * Show a desktop notification to the person at this machine, 5 s limit. Windows: the verified
 * desktop helper's `notify`. macOS: `osascript`. Linux: `notify-send` when it is installed and
 * a session bus exists. Never throws.
 * BUNSHIN_JOB_NOTIFY_CMD replaces all of that (tests): `off` shows nothing, any other value is
 * a program run with <title> <message>.
 * @param {string} title
 * @param {string} message
 * @param {{env?:object, platform?:string}} [opts]
 * @returns {Promise<boolean>} true when it was shown
 */
export async function desktopNotify(title, message, { env = process.env, platform = process.platform } = {}) {
  try {
    const override = env.BUNSHIN_JOB_NOTIFY_CMD;
    if (override) return override === 'off' ? false : await runQuiet(override, [title, message], env);
    if (desktopSupported()) {
      const d = await getDesktop();
      if (!d) return false;
      const r = await d.call('notify', { title, message }, { timeoutMs: 5000 });
      return r?.shown === true;
    }
    if (platform === 'darwin') {
      // The texts are passed as arguments, so nothing in them is read as AppleScript.
      return await runQuiet('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, message], env);
    }
    if (platform === 'linux') {
      const exe = findExecutable('notify-send', env);
      const bus = exe && sessionBus(env);
      if (!bus) return false;
      return await runQuiet(exe, ['--app-name=bunshin', '--', title, message], { ...env, DBUS_SESSION_BUS_ADDRESS: bus });
    }
  } catch { /* not shown */ }
  return false;
}

function durationText(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/**
 * What the finish hook does for the job in `dir` (job-finish.js calls it after it applied
 * meta.env): complete exit.json (the wrapper's code is kept; `code` is used when the file has
 * none) and, unless features.notify is off, show a desktop notification. Never throws.
 * @param {string} dir GATE/jobs/<id>
 * @param {string|number} [code] exit code passed by the wrapper
 * @param {{now?:number, notify?:Function}} [opts]
 * @returns {Promise<object|null>} exit.json as written, null when `dir` is not a job directory
 */
export async function finishJob(dir, code, { now = Date.now(), notify = desktopNotify } = {}) {
  try {
    const id = path.basename(String(dir || ''));
    if (!JOB_ID_RE.test(id) || !fs.statSync(dir).isDirectory()) return null;
    const file = path.join(dir, 'exit.json');
    let prev = null;
    try {
      prev = readJson(file, null);
    } catch { /* unreadable: rewrite it */ }
    const rec = prev && typeof prev === 'object' ? { ...prev } : {};
    const again = rec.notified !== undefined; // the hook already ran for this job
    if (!rec.stopped && !Number.isFinite(rec.code)) rec.code = /^-?\d+$/.test(String(code ?? '').trim()) ? Number(code) : null;
    if (rec.code === undefined) rec.code = null;
    if (typeof rec.ended !== 'number') {
      const parsed = Date.parse(String(rec.ended ?? ''));
      rec.ended = Number.isFinite(parsed) ? parsed : now;
    }
    rec.notified = rec.notified === 'desktop' ? 'desktop' : 'none';
    writeJsonAtomic(file, rec);
    if (again || rec.stopped) return rec;
    let meta = null;
    try {
      meta = readJson(path.join(dir, 'meta.json'), null);
    } catch { /* no notification without it */ }
    const gate = loadGate({ optional: true });
    if (!meta || meta.id !== id || !gate || gate.features.notify === false) return rec;
    const took = durationText(rec.ended - (Date.parse(meta.started) || rec.ended));
    const text = `Job "${jobTitle(meta)}" on ${gate.name || gate.machineId} finished: exit=${rec.code ?? 'unknown'} after ${took}`
      + (meta.peer ? ` (started by ${meta.peer})` : '');
    if (await notify('bunshin', text)) {
      rec.notified = 'desktop';
      writeJsonAtomic(file, rec);
    }
    return rec;
  } catch {
    return null;
  }
}
