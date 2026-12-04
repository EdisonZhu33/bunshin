// Helpers shared by the commands that run something on another machine through its gate's `run`
// tool (`bunshin run`, `update --machine`, `machine admin-key`): the first line of a run result,
// the launcher expression for a remote shell, and shell quoting.

import os from 'node:os';
import { replyTimeoutMs } from '../core/ssh.js';

/** Single-quote for POSIX sh. */
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** Single-quote for PowerShell. */
export const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * Parse a `run` / `run_output` result (CONTRACTS §0.2). The first line is one of
 * `exit=<code> (<ms> ms)`, `exit=signal <name> (...)`, `exit=timeout (...)`, `exit=unknown (...)`
 * or `status=running id=<id> (...)`; anything else is `kind: 'none'` with the whole text as body.
 * Only the first line is looked at: `exit=3` somewhere in the command's own output is output.
 * @param {string} text
 * @returns {{kind:'exit'|'signal'|'timeout'|'unknown'|'running'|'none', code?:number, signal?:string, id?:string, line:string, body:string}}
 */
export function parseRunStatus(text) {
  const t = String(text ?? '');
  const nl = t.indexOf('\n');
  const line = (nl >= 0 ? t.slice(0, nl) : t).replace(/\r$/, '');
  let body = nl >= 0 ? t.slice(nl + 1) : '';
  let m;
  if ((m = /^exit=(-?\d+)(?=\s|$)/.exec(line))) return { kind: 'exit', code: Number(m[1]), line, body };
  if ((m = /^exit=signal\s+([A-Za-z0-9]+)/.exec(line))) return { kind: 'signal', signal: m[1], line, body };
  if (/^exit=timeout(?=\s|$)/.test(line)) return { kind: 'timeout', line, body };
  if (/^exit=/.test(line)) return { kind: 'unknown', line, body };
  if ((m = /^status=running\s+id=(\S+)/.exec(line))) {
    // The hint for AIs ("[Still running. Call run_output ...]") is not command output.
    body = body.replace(/(^|\n)\[Still running\. Call run_output[^\n]*\]\s*$/, '');
    return { kind: 'running', id: m[1], line, body };
  }
  return { kind: 'none', line: '', body: t };
}

/**
 * Process exit code for a parsed run status, shell style: the command's own code (0-255), 124
 * for a timeout, 128 + n for a signal, 1 when the gate could not tell.
 * @param {ReturnType<typeof parseRunStatus>} st
 * @returns {number}
 */
export function runExitCode(st) {
  if (st.kind === 'exit') return st.code >= 0 && st.code <= 255 ? st.code : 1;
  if (st.kind === 'signal') {
    const n = os.constants.signals[st.signal];
    return 128 + (Number.isInteger(n) ? n : 0);
  }
  if (st.kind === 'timeout' || st.kind === 'running') return 124;
  return 1;
}

/**
 * PowerShell expression for the install root of a Windows target: the root of the gate that
 * runs the command (the installed launcher sets BUNSHIN_ROOT, and `run` commands inherit the
 * gate's environment; install.ps1 accepts a custom root through it), else the default
 * `%ProgramData%\bunshin`.
 */
export const WIN_ROOT_EXPR = "$(if ($env:BUNSHIN_ROOT) { $env:BUNSHIN_ROOT } else { Join-Path $env:ProgramData 'bunshin' })";

/**
 * The bunshin launcher as a remote shell expression followed by `args` (already quoted for that
 * shell). A command started by sshd often has no `bunshin` on its PATH (Windows: never before
 * the installer added it), so the installed launcher is addressed by path:
 * POSIX `${BUNSHIN_ROOT:-$HOME/.local/share/bunshin}/bin/bunshin` (PATH only as a fallback),
 * Windows `<root>\bin\bunshin.cmd` with the root from WIN_ROOT_EXPR, or the literal `root` when
 * the caller asked the target for it beforehand (a process that does not inherit the gate's
 * environment, such as a Windows job, needs that).
 * @param {boolean} windows
 * @param {string} args
 * @param {{root?:string|null}} [opts] root: Windows only, the target's install root as it reported it
 * @returns {string} POSIX: `b=...; [ -f "$b" ] || b=$(command -v bunshin); sh "$b" <args>`;
 *   PowerShell: `& (Join-Path <root> 'bin\bunshin.cmd') <args>`
 */
export function remoteLauncher(windows, args, { root = null } = {}) {
  if (windows) return `& (Join-Path ${root ? psq(root) : WIN_ROOT_EXPR} 'bin\\bunshin.cmd') ${args}`;
  return `b="\${BUNSHIN_ROOT:-$HOME/.local/share/bunshin}/bin/bunshin"; [ -f "$b" ] || b=$(command -v bunshin); sh "$b" ${args}`;
}

/**
 * The `run` command that asks a target for its home directory and, on Windows, its install root
 * (one per line; see parseHomeRoot).
 * @param {boolean} windows
 */
export function remoteHomeRootCommand(windows) {
  return windows ? `[Environment]::GetFolderPath("UserProfile"); ${WIN_ROOT_EXPR}` : 'printf "%s\\n" "$HOME"';
}

/**
 * Parse the output of remoteHomeRootCommand: `{home, root}` (root null on POSIX, or when the
 * target printed none).
 * @param {string} body
 * @returns {{home:string|null, root:string|null}}
 */
export function parseHomeRoot(body) {
  const lines = String(body || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return { home: lines[0] || null, root: lines[1] || null };
}

/**
 * Time to wait for a reply from `machine` (CONTRACTS §K): `baseMs`, more when a route goes
 * through a jump host or a relay.
 * @param {object} machine
 * @param {number} baseMs
 */
export function replyTimeout(machine, baseMs) {
  return replyTimeoutMs(machine, baseMs);
}
