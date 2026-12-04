// Platform detection and the single source of bunshin's directory layout (DESIGN §2.1).
// Every function reads the environment at call time so tests can override paths.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const isWindows = process.platform === 'win32';
export const isMac = process.platform === 'darwin';
export const isLinux = !isWindows && !isMac;
/** @type {'windows'|'linux'|'macos'} */
export const osName = isWindows ? 'windows' : isMac ? 'macos' : 'linux';

function env(name) {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : '';
}

/** The OS account's home directory (HOME / USERPROFILE). */
export function userHome() {
  return os.homedir();
}

/** Install root ROOT (BUNSHIN_ROOT overrides). */
export function rootDir() {
  if (env('BUNSHIN_ROOT')) return path.resolve(env('BUNSHIN_ROOT'));
  if (isWindows) return path.join(env('ProgramData') || 'C:\\ProgramData', 'bunshin');
  return path.join(os.homedir(), '.local', 'share', 'bunshin');
}

/** Directory holding this code (repo checkout or ROOT/app). */
export function appDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** Gate data directory GATE (BUNSHIN_GATE_DIR overrides). */
export function gateDir() {
  if (env('BUNSHIN_GATE_DIR')) return path.resolve(env('BUNSHIN_GATE_DIR'));
  if (isWindows) return path.join(rootDir(), 'data');
  return path.join(os.homedir(), '.bunshin', 'gate');
}

/** Client home HOME_B (BUNSHIN_HOME overrides). */
export function homeDir() {
  if (env('BUNSHIN_HOME')) return path.resolve(env('BUNSHIN_HOME'));
  return path.join(os.homedir(), '.bunshin');
}

/** Engine npm prefix (BUNSHIN_ENGINE_DIR overrides). */
export function engineDir() {
  if (env('BUNSHIN_ENGINE_DIR')) return path.resolve(env('BUNSHIN_ENGINE_DIR'));
  return path.join(rootDir(), 'engine');
}

/** Desktop helper rendezvous directory RUN (Windows; BUNSHIN_RUN_DIR overrides). */
export function runDir() {
  if (env('BUNSHIN_RUN_DIR')) return path.resolve(env('BUNSHIN_RUN_DIR'));
  return path.join(rootDir(), 'run');
}

/**
 * Absolute path of the launcher used in forced commands and MCP registrations.
 * Order: BUNSHIN_LAUNCHER, the installed ROOT/bin launcher, the checkout's dev launcher.
 */
export function launcherPath() {
  if (env('BUNSHIN_LAUNCHER')) return env('BUNSHIN_LAUNCHER');
  const name = isWindows ? 'bunshin.cmd' : 'bunshin';
  const installed = path.join(rootDir(), 'bin', name);
  if (fs.existsSync(installed)) return installed;
  const dev = path.join(appDir(), 'bin', name);
  if (fs.existsSync(dev)) return dev;
  return installed;
}

/** Node executable to use for child node processes (BUNSHIN_NODE if absolute, else this process). */
export function nodePath() {
  const n = env('BUNSHIN_NODE');
  if (n && path.isAbsolute(n) && fs.existsSync(n)) return n;
  return process.execPath;
}

/**
 * Quote a program path for the shell sshd runs forced commands with: POSIX `sh -c` (single
 * quotes, so `$`, backticks and `\` stay literal) or Windows `cmd /c` (double quotes).
 * Paths made only of safe characters are left as they are.
 * @param {string} p
 * @param {string} [osn]
 */
export function shellQuotePath(p, osn = osName) {
  const s = String(p);
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error('Launcher path contains control characters');
  if (osn === 'windows') return /^[A-Za-z0-9_.:\\/+-]+$/.test(s) ? s : `"${s}"`;
  return /^[A-Za-z0-9_.,:/+@=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Forced command string for authorized_keys: `<launcher> gate <args>` (launcher quoted for
 * the shell when needed, see shellQuotePath).
 * @param {string} [args]
 */
export function forcedCommand(args = '') {
  return `${shellQuotePath(launcherPath())} gate${args ? ' ' + args : ''}`;
}

/**
 * Absolute path of a Windows system program under %SystemRoot% (`rel` like ['System32',
 * 'reg.exe']). Never spawn one by bare name: Windows (libuv's search_path, like CreateProcess)
 * looks in the current directory before PATH, and the gate's current directory is the account's
 * profile folder, which a peer with write access can write to (a planted `reg.exe` there would run
 * as the gate account). %SystemRoot% is used only when it is an absolute drive path.
 * @param {string[]} rel
 * @param {Record<string,string|undefined>} [env]
 * @returns {string}
 */
export function windowsSystemExe(rel, env = process.env) {
  const root = [env?.SystemRoot, env?.SYSTEMROOT, env?.windir]
    .find((v) => typeof v === 'string' && /^[A-Za-z]:\\[^"<>|?*%;]*$/.test(v)) || 'C:\\Windows';
  return path.win32.join(root, ...rel);
}

/**
 * Windows: absolute path of `exe` found in an absolute PATH directory, or null. Used as the
 * fallback for programs that are not under %SystemRoot% (ssh.exe / ssh-keygen.exe installed
 * outside System32\OpenSSH): spawning the bare name would look in the current directory first.
 * @param {string} exe e.g. 'ssh.exe'
 * @param {Record<string,string|undefined>} [env]
 * @returns {string|null}
 */
export function windowsPathLookup(exe, env = process.env) {
  const list = String(env?.Path ?? env?.PATH ?? '').split(';');
  for (const raw of list) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!/^[A-Za-z]:\\/.test(dir) && !/^\\\\[^\\]/.test(dir)) continue; // absolute only: '.' or relative entries are the same hole
    const p = path.win32.join(dir, exe);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* next */ }
  }
  return null;
}

let groupsCache;
/** Output of `whoami /groups` ('' when it cannot be run). One call per process. */
function whoamiGroups() {
  if (groupsCache !== undefined) return groupsCache;
  try {
    groupsCache = execFileSync(windowsSystemExe(['System32', 'whoami.exe']), ['/groups'], { encoding: 'latin1', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 });
  } catch {
    groupsCache = '';
  }
  return groupsCache;
}

/**
 * Windows: true when the current account is a member of BUILTIN\Administrators
 * (`whoami /groups` lists S-1-5-32-544). Always false elsewhere. Cached.
 * Membership is not elevation: the SID is also listed, as "deny only", in the filtered token of
 * an administrator's normal terminal. Use isElevated() to learn what the process may do.
 */
export function isWindowsAdmin() {
  if (!isWindows) return false;
  return whoamiGroups().includes('S-1-5-32-544');
}

// Mandatory labels of an elevated token: high, system, protected process, secure process.
const ELEVATED_LABELS = new Set(['12288', '16384', '20480', '28672']);

/**
 * True when `whoami /groups` output shows an elevated token: the mandatory label is high
 * (S-1-16-12288), system (S-1-16-16384) or above. A filtered administrator token carries
 * medium (S-1-16-8192) and is not elevated. The SIDs are the same in every display language.
 * @param {string} text
 */
export function groupsShowElevated(text) {
  for (const m of String(text || '').matchAll(/S-1-16-(\d+)(?![\d-])/g)) {
    if (ELEVATED_LABELS.has(m[1])) return true;
  }
  return false;
}

/**
 * True when this process may change machine-wide state. Windows: the process token is elevated
 * (high or system integrity, read from `whoami /groups`; cached). POSIX: uid 0.
 */
export function isElevated() {
  if (!isWindows) return typeof process.getuid === 'function' && process.getuid() === 0;
  return groupsShowElevated(whoamiGroups());
}

/** Current OS user name. */
export function currentUser() {
  try {
    const u = os.userInfo().username;
    if (u) return u;
  } catch { /* fall through */ }
  return env('USER') || env('USERNAME') || 'unknown';
}

/** Host name of this machine. */
export function hostname() {
  return os.hostname();
}

const VIRTUAL_IF = /^(docker|br-|veth|virbr|lxc|lxd|cni|flannel|kube|vmnet|vboxnet|podman|tailscale)|vEthernet|VirtualBox|VMware|Hyper-V|Loopback|WSL/i;

function ipv4ToInt(a) {
  return a.split('.').reduce((n, x) => (n << 8) + Number(x), 0) >>> 0;
}

/** True for an address in Tailscale's ranges (100.64.0.0/10 or fd7a:115c:a1e0::/48). */
export function isTailscaleAddress(addr) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) return (ipv4ToInt(addr) & 0xffc00000) >>> 0 === ipv4ToInt('100.64.0.0');
  return /^fd7a:115c:a1e0:/i.test(addr);
}

/**
 * Addresses other machines may reach this one on.
 * @returns {{lan:string[], tailscale:string[]}} lan = non-virtual IPv4 (private ranges first); tailscale = 100.64/10 or fd7a:115c:a1e0::/48.
 */
export function localAddresses() {
  const lan = [];
  const tailscale = [];
  const ifs = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifs)) {
    for (const a of list || []) {
      if (a.internal) continue;
      const fam = typeof a.family === 'number' ? `IPv${a.family}` : a.family;
      if (isTailscaleAddress(a.address)) {
        if (!tailscale.includes(a.address)) tailscale.push(a.address);
        continue;
      }
      if (fam !== 'IPv4' || a.address.startsWith('169.254.') || VIRTUAL_IF.test(name)) continue;
      if (!lan.includes(a.address)) lan.push(a.address);
    }
  }
  const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  lan.sort((a, b) => Number(isPrivate(b)) - Number(isPrivate(a)));
  tailscale.sort((a, b) => Number(a.includes(':')) - Number(b.includes(':')));
  return { lan, tailscale };
}
