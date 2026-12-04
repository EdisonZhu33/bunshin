// Permission decisions (DESIGN §4): capabilities, presets, decide(), path rules and
// protected paths. Pure functions; `os` options let Linux tests evaluate Windows rules.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { osName, isWindows, appDir, engineDir, gateDir, homeDir, launcherPath, nodePath, rootDir, runDir, windowsSystemExe } from './platform.js';

export const CAPS = ['read', 'write', 'run', 'admin', 'screen', 'input', 'transfer', 'forward', 'relay', 'manage'];
export const MODES = ['auto', 'confirm', 'deny'];
const WINDOWS_ONLY = new Set(['admin', 'screen', 'input']);

const LABELS_ZH = {
  read: '读文件', write: '写文件', run: '跑命令', admin: '管理员', screen: '截屏',
  input: '操控键鼠', transfer: '传文件', forward: '端口转发', relay: '中转', manage: '管理',
};

/** Chinese display name of a capability (falls back to the cap id). */
export function capLabelZh(cap) {
  return LABELS_ZH[cap] || cap;
}

/** True when `cap` exists on `os` (admin/screen/input are Windows only). */
export function capApplies(cap, osn = osName) {
  return CAPS.includes(cap) && (!WINDOWS_ONLY.has(cap) || osn === 'windows');
}

/** Names accepted by presetCaps(). */
export const PRESETS = ['full', 'full+manage', 'readonly', 'none'];

/**
 * Capability object for a preset: full | full+manage | readonly | none.
 * @param {string} name
 * @returns {Record<string,'auto'|'confirm'|'deny'>}
 */
export function presetCaps(name) {
  const all = (mode) => Object.fromEntries(CAPS.map((c) => [c, mode]));
  switch (name) {
    case 'full': return { ...all('auto'), manage: 'deny' };
    case 'full+manage': return all('auto');
    case 'readonly': return { ...all('deny'), read: 'auto', transfer: 'auto' };
    case 'none': return all('deny');
    default: throw new Error(`Unknown preset "${name}" (use full, full+manage, readonly or none)`);
  }
}

/**
 * Time value (ISO string, Date, epoch ms, or epoch seconds < 1e11) -> epoch ms; NaN if absent/invalid.
 * @param {any} v
 */
export function timeMs(v) {
  if (v === null || v === undefined || v === '') return NaN;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v < 1e11 ? v * 1000 : v;
  return Date.parse(String(v));
}

/**
 * True when the expiry `v` is set and `now` is at or after it. Unset = null, undefined, '' or
 * false. A value that cannot be parsed counts as expired (fail closed).
 * @param {any} v
 * @param {Date|number} [now]
 */
export function isExpired(v, now = Date.now()) {
  if (v === null || v === undefined || v === '' || v === false) return false;
  return !(timeMs(now) < timeMs(v));
}

function whenText(v) {
  const ms = timeMs(v);
  return Number.isNaN(ms) ? `an invalid time (${v})` : new Date(ms).toISOString();
}

/**
 * Decide whether `peer` may use `cap` now.
 * @param {object} peer peers.json entry
 * @param {string} cap
 * @param {{os?:string, now?:Date|number}} [opts]
 * @returns {{mode:'auto'|'confirm'|'deny', reason:string}}
 */
export function decide(peer, cap, { os: osn = osName, now = new Date() } = {}) {
  if (!CAPS.includes(cap)) return { mode: 'deny', reason: `unknown capability ${cap}` };
  if (!peer) return { mode: 'deny', reason: 'unknown peer' };
  if (peer.suspended) return { mode: 'deny', reason: `access for ${peer.id} is suspended` };
  if (isExpired(peer.expires, now)) return { mode: 'deny', reason: `access for ${peer.id} expired at ${whenText(peer.expires)}` };
  if (!capApplies(cap, osn)) return { mode: 'deny', reason: `not supported on ${osn}` };
  const until = peer.until?.[cap];
  if (isExpired(until, now)) return { mode: 'deny', reason: `${cap} grant for ${peer.id} expired at ${whenText(until)}` };
  const mode = peer.caps?.[cap];
  if (mode === 'auto' || mode === 'confirm') return { mode, reason: '' };
  return { mode: 'deny', reason: `${cap} is not granted to ${peer.id}` };
}

/**
 * Effective mode of every capability for `peer` (used by hello / tools/list).
 * @returns {Record<string,'auto'|'confirm'|'deny'>}
 */
export function effectiveCaps(peer, opts = {}) {
  return Object.fromEntries(CAPS.map((c) => [c, decide(peer, c, opts).mode]));
}

function defaultHome(osn) {
  if (osn === osName) return os.homedir();
  return osn === 'windows' ? 'C:\\Users\\user' : '/home/user';
}

// `\\?\X:` / `\\.\X:` / `\??\X:` -> `X:`; `\\?\UNC\h\s` -> `\\h\s`. Other device-namespace
// paths keep a `\\?\` / `\\.\` prefix (the NT `\??\` form is rewritten to `\\?\`) so
// checkPath can refuse them.
function stripWinPrefix(s) {
  if (/^\\\?\?\\/.test(s)) s = '\\\\?\\' + s.slice(4);
  if (/^\\\\[?.]\\UNC\\/i.test(s)) return '\\\\' + s.slice(8);
  if (/^\\\\[?.]\\[A-Za-z]:/.test(s)) return s.slice(4);
  return s;
}

/** Windows device-namespace path (`\\?\Volume{..}`, `\\?\GLOBALROOT`, `\\.\PhysicalDrive0`, pipes). */
function isWinDevicePath(p) {
  return /^\\\\[?.]\\/.test(p);
}

/**
 * The local path an administrative share names: `\\host\C$\x` -> `C:\x`, `\\host\ADMIN$\x` ->
 * `<SystemRoot>\x` (any host: a loopback name or one of this machine's addresses reaches the
 * local disk, so the protected-path rules apply as if it were local). null otherwise.
 */
function adminShareTarget(p, systemRoot) {
  const m = /^\\\\[^\\]+\\([A-Za-z]\$|admin\$)(?:\\(.*))?$/i.exec(p);
  if (!m) return null;
  const base = /^admin\$$/i.test(m[1]) ? systemRoot : `${m[1][0].toUpperCase()}:\\`;
  return m[2] ? `${base.replace(/\\$/, '')}\\${m[2]}` : base;
}

function normalizeWin(p, cwd, home) {
  let s = stripWinPrefix(p.replace(/\//g, '\\'));
  if (s === '~' || s.startsWith('~\\')) s = home.replace(/\//g, '\\') + s.slice(1);
  let base = cwd ? stripWinPrefix(String(cwd).replace(/\//g, '\\')) : isWindows ? process.cwd() : home;
  if (!/^([A-Za-z]:\\|\\\\)/.test(base)) base = 'C:\\';
  // Drive-relative "X:rest": relative to cwd when on that drive, else to the drive root
  // (never let path.win32 consult the host process cwd).
  const dr = /^([A-Za-z]):(?!\\)(.*)$/.exec(s);
  if (dr) {
    const sameDrive = base[1] === ':' && base[0].toUpperCase() === dr[1].toUpperCase();
    base = sameDrive ? base : `${dr[1].toUpperCase()}:\\`;
    s = dr[2];
  }
  let abs = path.win32.resolve(base, s);
  for (let i = 0; i < 4; i++) {
    const root = path.win32.parse(abs).root;
    const comps = abs.slice(root.length).split('\\').filter(Boolean)
      .map((c) => (c === '.' || c === '..' ? c : c.split(':')[0].replace(/[. ]+$/, '')))
      .filter((c) => c.length);
    const next = path.win32.normalize(root + comps.join('\\'));
    const cleaned = next.length > root.length ? next.replace(/\\+$/, '') : next;
    if (cleaned === abs) break;
    abs = cleaned;
  }
  if (/^[a-z]:/.test(abs)) abs = abs[0].toUpperCase() + abs.slice(1);
  return abs;
}

function normalizePosix(p, cwd, home) {
  let s = p;
  if (s === '~' || s.startsWith('~/')) s = home + s.slice(1);
  let base = cwd || (osName !== 'windows' ? process.cwd() : home || '/');
  if (!base.startsWith('/')) base = '/' + base;
  return path.posix.resolve(base, s);
}

/**
 * Absolute normalized path. Windows: `/` -> `\`, `\\?\` prefixes removed, drive letter
 * upper-cased, trailing dots/spaces and `:stream` suffixes of components removed.
 * Leading `~` expands to `home`; relative paths resolve against `cwd`.
 * @param {string} p
 * @param {{os?:string, cwd?:string, home?:string}} [opts]
 * @returns {string}
 */
export function normalizePath(p, { os: osn = osName, cwd, home } = {}) {
  if (typeof p !== 'string' || !p) throw new Error('Path must be a non-empty string');
  if (p.includes('\0')) throw new Error('Path contains a NUL byte');
  const h = home || defaultHome(osn);
  return osn === 'windows' ? normalizeWin(p, cwd, h) : normalizePosix(p, cwd, h);
}

/**
 * True when `child` equals `parent` or lies inside it. Case-insensitive on Windows and macOS.
 * @param {string} child
 * @param {string} parent
 * @param {{os?:string, home?:string, cwd?:string}} [opts]
 */
export function isInside(child, parent, opts = {}) {
  const osn = opts.os || osName;
  let c = normalizePath(child, { ...opts, os: osn });
  let p = normalizePath(parent, { ...opts, os: osn });
  if (osn === 'windows' || osn === 'macos') {
    c = c.toLowerCase();
    p = p.toLowerCase();
  }
  if (c === p) return true;
  const sep = osn === 'windows' ? '\\' : '/';
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

const POSIX_PROTECTED = [
  '~/.ssh', '~/.bunshin', '~/.gnupg', '~/.aws', '~/.azure', '~/.config/gcloud', '~/.kube',
  '~/.docker/config.json', '~/.netrc', '~/.git-credentials', '~/.config/gh', '~/.password-store',
  '~/.local/share/keyrings', '~/.pgpass', '~/.npmrc', '~/.pypirc', '~/.vault-token', '~/.config/rclone',
  // Browser profiles (cookies, saved passwords), including the snap and flatpak packagings.
  '~/.mozilla', '~/.config/google-chrome', '~/.config/chromium', '~/.config/BraveSoftware',
  '~/.config/microsoft-edge', '~/.config/vivaldi', '~/.config/opera',
  '~/snap/firefox', '~/snap/chromium', '~/snap/brave',
  '~/.var/app/org.mozilla.firefox', '~/.var/app/com.google.Chrome', '~/.var/app/org.chromium.Chromium',
  '~/.var/app/com.brave.Browser', '~/.var/app/com.microsoft.Edge',
  // The engine's own state dirs: Desktop Commander logs every tool call with its arguments
  // (claude_tool_call.log) and every near miss of edit_block with the file text it found
  // (~/.claude-server-commander-logs/fuzzy-search.log), which would let one peer read another
  // peer's calls and file contents.
  '~/.claude-server-commander', '~/.claude-server-commander-logs',
];
const MAC_PROTECTED = [
  '~/Library/Keychains', '~/Library/Application Support/Google/Chrome', '~/Library/Application Support/Chromium',
  '~/Library/Application Support/BraveSoftware', '~/Library/Application Support/Microsoft Edge',
  '~/Library/Application Support/Vivaldi', '~/Library/Application Support/com.operasoftware.Opera',
  '~/Library/Application Support/Firefox',
];

/** Files protected by name wherever they are (password databases). */
const PROTECTED_NAME_RE = /\.kdbx$/i;

// Environment-dependent Windows directories. The real values are used only when `home` is the
// account's own home on a Windows host; otherwise the standard locations (Linux tests).
function winDirs(home) {
  const real = isWindows && home.toLowerCase() === os.homedir().toLowerCase();
  const appdata = [`${home}\\AppData\\Roaming`];
  const local = [`${home}\\AppData\\Local`];
  if (real && process.env.APPDATA) appdata.push(process.env.APPDATA);
  if (real && process.env.LOCALAPPDATA) local.push(process.env.LOCALAPPDATA);
  return {
    real,
    programData: (real && process.env.ProgramData) || 'C:\\ProgramData',
    systemRoot: (real && process.env.SystemRoot) || 'C:\\Windows',
    appdata,
    local,
  };
}

// windowsSystemExe() lives in platform.js (platform.js itself needs it and cannot import this
// module); re-exported here, where gate-a's callers import it from.
export { windowsSystemExe };

const SHELL_FOLDERS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';

/**
 * Read the account's Documents folder (see redirectedDocuments). `exec` is execFileSync's
 * signature (injected by tests). reg.exe writes in the console (OEM) code page: a character it
 * cannot represent there becomes '?', which is ASCII but never valid in a Windows path, and other
 * characters come out as non-ASCII bytes. Either way the value is asked from PowerShell instead,
 * with UTF-8 output (-NoProfile: the profile is what is being protected).
 * @param {{exec?:Function, env?:Record<string,string|undefined>}} [opts]
 * @returns {string|null}
 */
export function readRedirectedDocuments({ exec = execFileSync, env = process.env } = {}) {
  const opts = { timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const buf = Buffer.from(exec(windowsSystemExe(['System32', 'reg.exe'], env), ['query', SHELL_FOLDERS_KEY, '/v', 'Personal'], opts));
    if (!buf.some((b) => b > 0x7f || b === 0x3f)) return shellFolderValue(buf.toString('latin1'), 'Personal', env);
  } catch { /* no value, or no reg.exe: try PowerShell */ }
  try {
    const out = Buffer.from(exec(windowsSystemExe(['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'], env), ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetFolderPath('MyDocuments')"], opts)).toString('utf8').trim();
    return /^[A-Za-z]:\\|^\\\\/.test(out) && !/[?\r\n\uFFFD]/.test(out) ? out : null;
  } catch { /* null: the default Documents and the OneDrive name rule still apply */ }
  return null;
}

/**
 * The account's Documents folder when it was moved (OneDrive known-folder move, the default
 * on many Windows 11 installs, or a redirect to another drive): PowerShell reads its profiles
 * from there. Read once per process from HKCU (`User Shell Folders\Personal`); null when it
 * cannot be read.
 */
let documentsCache;
function redirectedDocuments() {
  if (documentsCache === undefined) documentsCache = readRedirectedDocuments();
  return documentsCache;
}

/**
 * The value `name` from `reg query` output, with %VARIABLES% expanded from `env` (names are
 * case-insensitive on Windows). Only an absolute drive or UNC path is returned.
 * @param {string} out
 * @param {string} name
 * @param {Record<string,string|undefined>} env
 * @returns {string|null}
 */
export function shellFolderValue(out, name, env) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^\\s*${esc}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`, 'im').exec(String(out));
  if (!m) return null;
  let missing = false;
  const v = m[1].replace(/%([^%]+)%/g, (all, n) => {
    const k = Object.keys(env || {}).find((x) => x.toLowerCase() === n.toLowerCase());
    if (k && env[k]) return env[k];
    missing = true;
    return all;
  });
  return !missing && /^[A-Za-z]:\\|^\\\\/.test(v) ? v : null;
}

// OneDrive's known-folder move puts Documents under %USERPROFILE%\OneDrive (or "OneDrive -
// <organization>"). Matched by name, so the rule also holds for such a folder that appears
// later and, through profileAlias, in other user profiles. A localized folder name
// ("OneDrive\Dokumente") is only known from the registry (redirectedDocuments, own account).
const ONEDRIVE_NAME_RE = /^onedrive(?: - .+)?$/i;

/**
 * Windows: the PowerShell profile folder under a OneDrive Documents folder of `H` that the
 * normalized path `c` is in ({inside:true}) or, for a write, contains ({inside:false}).
 */
function oneDriveStartupHit(c, H, write) {
  const base = H.toLowerCase() + '\\';
  if (!c.toLowerCase().startsWith(base)) return null;
  const segs = c.slice(base.length).split('\\');
  if (!ONEDRIVE_NAME_RE.test(segs[0])) return null;
  const docs = `${H}\\${segs[0]}\\Documents`;
  const isDocs = segs.length >= 2 && segs[1].toLowerCase() === 'documents';
  if (isDocs && segs.length >= 3 && /^(?:windows)?powershell$/i.test(segs[2])) return { entry: `${docs}\\${segs[2]}`, inside: true };
  if (write && (segs.length === 1 || (isDocs && segs.length === 2))) return { entry: `${docs}\\WindowsPowerShell`, inside: false };
  return null;
}

function windowsDefaults(home) {
  const { programData, systemRoot, appdata, local } = winDirs(home);
  const list = [
    `${home}\\.ssh`, `${home}\\.bunshin`, `${home}\\.gnupg`,
    `${programData}\\ssh`, `${programData}\\bunshin\\data`, `${programData}\\bunshin\\run`,
    `${home}\\.aws`, `${home}\\.azure`, `${home}\\.kube`, `${home}\\.docker\\config.json`, `${home}\\.git-credentials`,
    `${home}\\.npmrc`, `${home}\\.pypirc`, `${home}\\.vault-token`,
    `${home}\\.claude-server-commander`, `${home}\\.claude-server-commander-logs`, `${systemRoot}\\System32\\config`,
  ];
  for (const a of appdata) {
    list.push(
      `${a}\\GitHub CLI`, `${a}\\Microsoft\\Credentials`, `${a}\\Microsoft\\Protect`, `${a}\\Mozilla\\Firefox\\Profiles`,
      `${a}\\gnupg`, `${a}\\gcloud`, `${a}\\rclone`, `${a}\\postgresql`, `${a}\\Opera Software`,
    );
  }
  for (const l of local) {
    list.push(
      `${l}\\Microsoft\\Credentials`, `${l}\\Google\\Chrome\\User Data`, `${l}\\Microsoft\\Edge\\User Data`,
      `${l}\\BraveSoftware\\Brave-Browser\\User Data`, `${l}\\Vivaldi\\User Data`, `${l}\\Chromium\\User Data`,
    );
  }
  return list;
}

const foldCase = (osn) => osn === 'windows' || osn === 'macos';

/** Normalize a list of raw paths for `osn`, dropping invalid entries and duplicates. */
function normList(list, osn, h) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw) continue;
    let p;
    try {
      p = normalizePath(raw, { os: osn, home: h, cwd: h });
    } catch {
      continue;
    }
    const key = foldCase(osn) ? p.toLowerCase() : p;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/**
 * Paths that belong to bunshin itself: its code, launcher, engine, data, keys, run directory and
 * the ssh login files that decide who may connect. Independent of features.protect, protectAllow
 * and peer.paths: no switch releases them, because whoever can write them controls the gate
 * (and whoever can read the data directories holds its keys and tokens).
 * The standard locations relative to `home` are always listed; when `os` is the running OS the
 * directories actually in use (environment overrides included) are added.
 * @param {{os?:string, home?:string}} [opts]
 * @returns {{write:string[], read:string[]}} normalized absolute paths
 */
export function corePaths({ os: osn = osName, home } = {}) {
  const h = home || defaultHome(osn);
  let write;
  let read;
  if (osn === 'windows') {
    const H = normalizePath(h, { os: 'windows', home: h });
    const { programData } = winDirs(H);
    // The whole %ProgramData%\ssh directory: administrators_authorized_keys, sshd_config and the
    // host keys live there, and nothing the AI needs to write does.
    write = [`${programData}\\bunshin`, `${programData}\\ssh`, `${H}\\.bunshin`, `${H}\\.ssh\\authorized_keys`, `${H}\\.ssh\\authorized_keys2`];
    read = [`${programData}\\bunshin\\data`, `${programData}\\bunshin\\run`, `${H}\\.bunshin`];
  } else {
    // authorized_keys2 is read by sshd by default, next to authorized_keys.
    write = ['~/.local/share/bunshin', '~/.bunshin', '~/.local/bin/bunshin', '~/.ssh/authorized_keys', '~/.ssh/authorized_keys2'];
    read = ['~/.bunshin', '~/.local/share/bunshin/run'];
  }
  if (osn === osName) {
    write.push(rootDir(), appDir(), engineDir(), gateDir(), homeDir(), runDir(), launcherPath());
    // The Node that runs the gate (and the one the launcher names, BUNSHIN_NODE) is often not
    // under rootDir (the installer prefers a Node already present, e.g. in the home directory):
    // replacing it replaces the gate at the next connection of every accessor.
    write.push(process.execPath, nodePath());
    // Spelled out here instead of importing authkeys.js (it imports this module, and its
    // authorizedKeysFile() may start `whoami`, too slow for a path check).
    if (process.env.BUNSHIN_AUTHORIZED_KEYS) write.push(process.env.BUNSHIN_AUTHORIZED_KEYS);
    read.push(gateDir(), homeDir(), runDir());
  }
  return { write: normList(write, osn, h), read: normList(read, osn, h) };
}

/**
 * Places where a written file is executed later without the `run` capability: shell startup
 * files (sshd starts the forced command through the account's login shell, and bash reads
 * ~/.bashrc for a command started by sshd), login/autostart folders and the per-user ssh files
 * that run or redirect commands.
 * @param {{os?:string, home?:string}} [opts]
 * @returns {string[]} normalized absolute paths
 */
export function startupPaths({ os: osn = osName, home } = {}) {
  const h = home || defaultHome(osn);
  let list;
  if (osn === 'windows') {
    const H = normalizePath(h, { os: 'windows', home: h });
    const { programData, appdata, real } = winDirs(H);
    // Asked only here (a write without `run` allowed), not for every path check.
    const documents = [`${H}\\Documents`];
    const moved = real ? redirectedDocuments() : null;
    if (moved) documents.push(moved);
    // PowerShell profiles: in Documents, or where Documents was moved to (checkPath also
    // matches %USERPROFILE%\OneDrive*\Documents by name).
    list = [
      ...appdata.map((a) => `${a}\\Microsoft\\Windows\\Start Menu\\Programs\\Startup`),
      `${programData}\\Microsoft\\Windows\\Start Menu\\Programs\\Startup`,
      ...documents.flatMap((d) => [`${d}\\WindowsPowerShell`, `${d}\\PowerShell`]),
    ];
  } else {
    list = [
      // ~/.bashrc.d: sourced by the default ~/.bashrc of Fedora / RHEL / Rocky, also for a
      // command started by sshd; ~/.bash_aliases: by the Debian / Ubuntu default ~/.bashrc.
      '~/.bashrc', '~/.bashrc.d', '~/.bash_aliases', '~/.bash_profile', '~/.bash_login', '~/.bash_logout', '~/.profile',
      '~/.zshrc', '~/.zshenv', '~/.zprofile', '~/.zlogin', '~/.zlogout', '~/.config/fish',
      '~/.cshrc', '~/.tcshrc', '~/.login', '~/.kshrc',
      // A unit in ~/.local/share/systemd/user can shadow a default-enabled one from /usr/lib.
      '~/.config/autostart', '~/.config/systemd/user', '~/.local/share/systemd/user', '~/.config/environment.d',
      '~/.config/plasma-workspace/env', '~/.xprofile', '~/.xsessionrc', '~/.xsession', '~/.xinitrc',
      '~/.ssh/rc', '~/.ssh/environment', '~/.ssh/config', '~/.pam_environment',
    ];
    if (osn === 'macos') list.push('~/Library/LaunchAgents');
  }
  return normList(list, osn, h);
}

/** The sensitive list (OS defaults + protectExtra, minus entries inside protectAllow). */
function sensitivePaths({ os: osn, home: h, features = {} }) {
  const list = osn === 'windows' ? windowsDefaults(normalizePath(h, { os: 'windows', home: h })) : [...POSIX_PROTECTED, ...(osn === 'macos' ? MAC_PROTECTED : [])];
  list.push(...(features.protectExtra || []).filter((x) => typeof x === 'string' && x));
  const allow = normList(features.protectAllow || [], osn, h);
  return normList(list, osn, h).filter((p) => !allow.some((a) => isInside(p, a, { os: osn })));
}

/**
 * Protected paths: the sensitive list (OS defaults relative to `home` + features.protectExtra,
 * minus entries inside features.protectAllow) followed by bunshin's own paths of `kind`
 * (corePaths), which protectAllow never removes.
 * @param {{os?:string, home?:string, features?:object, kind?:'read'|'write'}} [opts]
 *   kind defaults to 'read' (the directories a listing must hide)
 * @returns {string[]} normalized absolute paths
 */
export function protectedPaths({ os: osn = osName, home, features = {}, kind = 'read' } = {}) {
  const h = home || defaultHome(osn);
  const core = corePaths({ os: osn, home: h })[kind === 'write' ? 'write' : 'read'];
  return normList([...sensitivePaths({ os: osn, home: h, features }), ...core], osn, h);
}

/**
 * Windows: the same place in the gate account's own profile for a path inside another user
 * profile (`C:\Users\bob\.ssh\id` -> `<home>\.ssh\id`), else null. File tools run elevated
 * there, so the per-profile rules must hold for every profile, not only the gate account's.
 * @param {string} p normalized absolute path
 * @param {{os?:string, home?:string}} [opts]
 * @returns {string|null}
 */
export function profileAlias(p, { os: osn = osName, home } = {}) {
  if (osn !== 'windows') return null;
  const h = home || defaultHome(osn);
  const H = normalizePath(h, { os: 'windows', home: h });
  const W = path.win32;
  const dirs = new Set();
  if (/^users$/i.test(W.basename(W.dirname(H)))) dirs.add(W.dirname(H).toLowerCase());
  const drive = (isWindows && H.toLowerCase() === os.homedir().toLowerCase() && process.env.SystemDrive) || 'C:';
  dirs.add(`${drive}\\Users`.toLowerCase());
  const low = p.toLowerCase();
  for (const d of dirs) {
    if (!low.startsWith(d + '\\')) continue;
    const rest = p.slice(d.length + 1);
    const cut = rest.indexOf('\\');
    const name = cut === -1 ? rest : rest.slice(0, cut);
    if (!name) continue;
    const alias = cut === -1 ? H : H + rest.slice(cut);
    if (alias.toLowerCase() !== low) return alias;
  }
  return null;
}

/** True when the file name of `p` marks it as protected wherever it lies (`*.kdbx`). */
export function isProtectedName(p, { os: osn = osName } = {}) {
  const base = (osn === 'windows' ? path.win32 : path.posix).basename(String(p));
  return PROTECTED_NAME_RE.test(base);
}

/**
 * Resolve symlinks of the longest existing prefix of `p` (real filesystem, current OS). A
 * dangling link is followed by hand: a write through a link whose target does not exist yet
 * creates the file at the target, so the target is what has to be checked. Each link hop
 * resolves the link's own directory first (bounded: 256 hops per level).
 */
export function realish(p) {
  let cur = p;
  const tail = [];
  for (let i = 0; i < 256; i++) {
    try {
      const r = fs.realpathSync.native(cur);
      return tail.length ? path.join(r, ...tail.reverse()) : r;
    } catch {
      let target = null;
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) target = fs.readlinkSync(cur);
      } catch { /* not there, or not readable: go up */ }
      if (target !== null) {
        // A relative target is relative to the directory the link really is in. Resolve that
        // directory first, as the OS (and the engine) do: joined to the unresolved directory, a
        // '..' in the target would be applied lexically, so a link reached through a linked
        // directory would seem to point somewhere else than where the write really lands.
        cur = path.resolve(realish(path.dirname(cur)), target);
        continue;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return p;
}

/** `list` plus the symlink-resolved form of every entry (running OS only). */
function withReal(list) {
  return [...new Set([...list, ...list.map(realish)])];
}

/**
 * True when `p` equals or is inside one of bunshin's own data, key or run directories
 * (corePaths().read). Used to refuse a protectAllow entry that would name them.
 * @param {string} p path (may start with `~`)
 * @param {{os?:string, home?:string}} [opts]
 */
export function coversCorePath(p, { os: osn = osName, home } = {}) {
  const h = home || defaultHome(osn);
  let n;
  try {
    n = normalizePath(p, { os: osn, home: h, cwd: h });
  } catch {
    return false;
  }
  const resolve = osn === osName;
  const core = corePaths({ os: osn, home: h }).read;
  const coreAll = resolve ? withReal(core) : core;
  const cands = resolve ? withReal([n]) : [n];
  return cands.some((c) => coreAll.some((cp) => isInside(c, cp, { os: osn })));
}

/**
 * Check a file-tool path for `peer`, in this order:
 * 1. bunshin's own paths (corePaths): never readable / writable, whatever the switches say;
 * 2. writes to startup files (startupPaths) need `run` in auto mode, because a file written
 *    there is executed at the next login or connection without any `run` check;
 * 3. the sensitive list (protectedPaths minus protectAllow) when features.protect is on;
 * 4. the peer's `paths.read` / `paths.write` allow-lists.
 * A write also may not target an ancestor of a path of steps 1-3 (renaming or replacing the
 * directory replaces what is inside). Symlinks are resolved when `os` is the running OS
 * (disable with `resolveLinks:false`), for the path and for the lists.
 *
 * What this means for a peer with `write` but without `run` set to allow: it cannot change
 * bunshin, the permission list, the ssh login files or the shell startup and autostart files;
 * it can still change any other file the account may write, including programs and scripts
 * the user runs later. The hard limit for a writer is `paths.write`.
 * @param {object} peer
 * @param {'read'|'write'} kind
 * @param {string} absPath
 * @param {{os?:string, features?:object, home?:string, cwd?:string, resolveLinks?:boolean}} [opts]
 * @returns {{ok:boolean, reason:string, path?:string}}
 */
export function checkPath(peer, kind, absPath, { os: osn = osName, features = {}, home, cwd, resolveLinks = true } = {}) {
  const h = home || defaultHome(osn);
  let p;
  try {
    p = normalizePath(absPath, { os: osn, home: h, cwd });
  } catch (err) {
    return { ok: false, reason: `Invalid path: ${err.message}` };
  }
  const o = { os: osn };
  const norm = (x) => normalizePath(x, { os: osn, home: h, cwd: h });
  const resolve = resolveLinks && osn === osName;
  const candidates = [p];
  if (osn === 'windows') {
    if (isWinDevicePath(p)) {
      return { ok: false, reason: `${absPath} is a Windows device path; bunshin file tools accept drive paths (C:\\...) and UNC share paths only.` };
    }
    const systemRoot = (isWindows && process.env.SystemRoot) || 'C:\\Windows';
    const local = adminShareTarget(p, systemRoot);
    if (local) candidates.push(norm(local));
  }
  if (resolve) {
    for (const c of [...candidates]) {
      const r = realish(c);
      if (r !== c) candidates.push(normalizePath(r, { os: osn, home: h }));
    }
  }
  // Each candidate with the same place in the gate account's profile when it lies in another
  // user profile (Windows). Used for the fixed lists only, never for the peer's allow-lists.
  const fixed = candidates.map((c) => ({ c, alias: profileAlias(c, { os: osn, home: h }) }));
  const write = kind === 'write';
  const all = (list) => (resolve ? withReal(list) : list);
  /** The entry of `list` that covers (or, for a write, lies inside) the candidate `c`. */
  const hit = (list, c) => {
    for (const e of list) {
      if (isInside(c, e, o)) return { entry: e, inside: true };
      if (write && isInside(e, c, o)) return { entry: e, inside: false };
    }
    return null;
  };

  // 1. bunshin itself
  const core = all(corePaths({ os: osn, home: h })[write ? 'write' : 'read']);
  for (const { c, alias } of fixed) {
    if (hit(core, c) || (alias && hit(core, alias))) {
      return { ok: false, reason: `${absPath} belongs to bunshin itself and cannot be ${write ? 'written' : 'read'} through bunshin tools.` };
    }
  }

  // 2. startup files: a write there is code execution without `run`
  if (write && decide(peer, 'run', o).mode !== 'auto') {
    const startup = all(startupPaths({ os: osn, home: h }));
    const H = osn === 'windows' ? normalizePath(h, { os: 'windows', home: h }) : null;
    const oneDrive = (x) => (H ? oneDriveStartupHit(x, H, write) : null);
    for (const { c, alias } of fixed) {
      const m = hit(startup, c) || (alias && hit(startup, alias)) || oneDrive(c) || (alias && oneDrive(alias));
      if (m) {
        return {
          ok: false,
          reason: `${absPath} ${m.inside ? 'is' : 'contains'} a startup file location (${m.entry}): what is written there is run automatically at login or at the next connection, so writing it needs the run permission set to allow${peer?.id ? ` for ${peer.id}` : ''} on this machine.`,
        };
      }
    }
  }

  // 3. sensitive paths
  if (features.protect !== false) {
    const allow = normList(features.protectAllow || [], osn, h);
    const prot = all(sensitivePaths({ os: osn, home: h, features }));
    // For a path in another user profile the list is taken without protectAllow: an entry
    // released for the gate account's own profile is not released for everybody else's (the
    // other profile's path itself can be named in protectAllow, which the line below honors).
    const protOthers = fixed.some((f) => f.alias) ? all(sensitivePaths({ os: osn, home: h, features: { protectExtra: features.protectExtra } })) : prot;
    for (const { c, alias } of fixed) {
      if (allow.some((a) => isInside(c, a, o))) continue;
      if (isProtectedName(c, o)) return { ok: false, reason: `${absPath} is a protected file on this machine (password database); bunshin file tools cannot access it.` };
      for (const x of alias ? [c, alias] : [c]) {
        const m = hit(x === c ? prot : protOthers, x);
        if (!m) continue;
        const where = x === c ? m.entry : `the same place as ${m.entry} in another user profile`;
        if (m.inside) return { ok: false, reason: `${absPath} is a protected path on this machine (${where}); bunshin file tools cannot access it.` };
        return { ok: false, reason: `${absPath} contains a protected path (${where}); bunshin file tools cannot modify it.` };
      }
    }
  }

  // 4. the peer's allow-lists
  const list = peer?.paths?.[kind];
  if (Array.isArray(list) && list.length) {
    const allowed = [];
    for (const a of list) {
      if (typeof a !== 'string' || !a) continue;
      const n = norm(a);
      allowed.push(n);
      if (resolve) allowed.push(realish(n));
    }
    const ok = candidates.every((c) => allowed.some((a) => isInside(c, a, o)));
    if (!ok) return { ok: false, reason: `${absPath} is outside the ${kind} paths allowed for ${peer.id} (${list.join(', ')}).` };
  }
  return { ok: true, reason: '', path: p };
}

/**
 * True when `absPath` may not be read: one of bunshin's own data directories (whatever
 * features.protect says) or a protected path. Used to skip entries silently in listings.
 * @param {string} absPath
 * @param {{os?:string, features?:object, home?:string}} [opts]
 */
export function isProtected(absPath, opts = {}) {
  return !checkPath(null, 'read', absPath, opts).ok;
}
