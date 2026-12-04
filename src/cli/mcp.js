// `bunshin mcp register|unregister` (DESIGN §11): register the gateway with Claude Code and
// Codex, and (--instructions) keep a managed priority/fallback block in ~/.claude/CLAUDE.md and
// ~/.codex/AGENTS.md. `register --print` only shows what another MCP client needs. Every target can be redirected with env variables so tests never touch
// the real files: BUNSHIN_CLAUDE_BIN, BUNSHIN_CLAUDE_JSON, BUNSHIN_CLAUDE_MD, BUNSHIN_CODEX_CONFIG,
// BUNSHIN_AGENTS_MD.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appDir, isWindows, launcherPath, nodePath, rootDir } from '../core/platform.js';
import { writeTextAtomic } from '../core/store.js';
import { fail, parseArgs } from './util.js';

export const CODEX_BEGIN = '# >>> bunshin >>>';
export const CODEX_END = '# <<< bunshin <<<';
export const MD_BEGIN = '<!-- >>> bunshin >>> -->';
export const MD_END = '<!-- <<< bunshin <<< -->';
const SERVER_NAME = 'bunshin';

/** Chinese priority / fallback rule for CLAUDE.md and AGENTS.md (same rule as the gateway instructions). */
export const INSTRUCTIONS_ZH = [
  '## bunshin（影分身）：操作用户的其他机器',
  '',
  '- 需要在用户的其他机器上跑命令、读写文件、传文件、截屏或操作键鼠时，优先使用 MCP 服务 `bunshin` 的工具。先调用 `machines` 查看有哪些机器、是否在线、你在每台机器上的权限和每台机器的说明书；之后每次调用都要带上 `machine` 参数。',
  '- 跑命令优先用 `run`（一次调用直接返回输出）；在机器之间传文件用 `transfer`（`local:<路径>` 表示本机）。',
  '- 权限由用户在目标机器上设置。操作被拒绝时告诉用户，不要设法绕过。',
  '- 第一次连某台机器可能要 10–20 秒（经中转或网络慢），这不算失败；之后会复用连接。',
  '- 如果 bunshin 的工具连续 3 次连接失败（指连接错误，不包括权限被拒绝或命令本身出错），改用官方 Desktop Commander（Claude Code 里叫 `desktop-commander-remote`，Codex 里叫 `desktop-commander`）操作那台机器（如果可用），并告诉用户 bunshin 连不上。',
].join('\n');

function envPath(name) {
  const v = process.env[name];
  return v && v.trim() ? path.resolve(v.trim()) : '';
}

function codexHome() {
  return envPath('CODEX_HOME') || path.join(os.homedir(), '.codex');
}

function claudeConfigDir() {
  return envPath('CLAUDE_CONFIG_DIR') || path.join(os.homedir(), '.claude');
}

/** ~/.claude/CLAUDE.md (BUNSHIN_CLAUDE_MD overrides). */
export function claudeMdPath() {
  return envPath('BUNSHIN_CLAUDE_MD') || path.join(claudeConfigDir(), 'CLAUDE.md');
}

/** ~/.codex/AGENTS.md (BUNSHIN_AGENTS_MD overrides; honors CODEX_HOME). */
export function agentsMdPath() {
  return envPath('BUNSHIN_AGENTS_MD') || path.join(codexHome(), 'AGENTS.md');
}

/** ~/.codex/config.toml (BUNSHIN_CODEX_CONFIG overrides; honors CODEX_HOME). */
export function codexConfigPath() {
  return envPath('BUNSHIN_CODEX_CONFIG') || path.join(codexHome(), 'config.toml');
}

/** Claude Code's user config ~/.claude.json, read only to check the registration (BUNSHIN_CLAUDE_JSON overrides). */
export function claudeJsonPath() {
  if (envPath('BUNSHIN_CLAUDE_JSON')) return envPath('BUNSHIN_CLAUDE_JSON');
  if (envPath('CLAUDE_CONFIG_DIR')) return path.join(envPath('CLAUDE_CONFIG_DIR'), '.claude.json');
  return path.join(os.homedir(), '.claude.json');
}

/** Find an executable on PATH (Windows: .exe / .cmd / .bat). */
export function whichSync(name) {
  const exts = isWindows ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.join(dir, name + ext);
      try {
        const st = fs.statSync(f);
        if (st.isFile() && (isWindows || (st.mode & 0o111))) return f;
      } catch { /* next */ }
    }
  }
  return null;
}

/**
 * Where the claude CLI lives when it is not on PATH: the "local" install keeps it under the
 * config directory and offers a shell alias, the native installer puts it into ~/.local/bin
 * (not on the PATH of a non-login shell or of a command started by sshd).
 */
function claudeInstallPaths() {
  const names = isWindows ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const dirs = [path.join(claudeConfigDir(), 'local'), path.join(os.homedir(), '.local', 'bin')];
  return dirs.flatMap((d) => names.map((n) => path.join(d, n)));
}

function isExecutableFile(f) {
  try {
    const st = fs.statSync(f);
    return st.isFile() && (isWindows || Boolean(st.mode & 0o111));
  } catch {
    return false;
  }
}

/**
 * The claude CLI to use: BUNSHIN_CLAUDE_BIN (a .js/.mjs file there runs with node), then PATH,
 * then the usual install locations.
 */
export function claudeBin() {
  return envPath('BUNSHIN_CLAUDE_BIN') || whichSync('claude') || claudeInstallPaths().find(isExecutableFile) || null;
}

/** True when Claude Code looks installed (its CLI was found, or its config directory exists). */
export function claudePresent() {
  return Boolean(claudeBin()) || fs.existsSync(claudeConfigDir());
}

/** True when Codex looks installed (config dir exists or `codex` on PATH, or a config override is set). */
export function codexPresent() {
  if (envPath('BUNSHIN_CODEX_CONFIG')) return true;
  return fs.existsSync(path.dirname(codexConfigPath())) || Boolean(whichSync('codex'));
}

/**
 * Command line MCP clients run for the gateway. POSIX: the launcher. Windows: node + the
 * dispatcher script (MCP clients cannot spawn a .cmd directly), with BUNSHIN_ROOT as the
 * launcher would set it.
 * @returns {{command:string, args:string[], env:Record<string,string>}}
 */
export function gatewayCommand() {
  if (isWindows) return { command: nodePath(), args: [path.join(appDir(), 'bin', 'bunshin.mjs'), 'gateway'], env: { BUNSHIN_ROOT: rootDir() } };
  return { command: launcherPath(), args: ['gateway'], env: {} };
}

function shWord(a) {
  return /^[A-Za-z0-9_.:\\/=+@%-]+$/.test(a) ? a : `"${String(a).replace(/(["\\$`])/g, '\\$1')}"`;
}

/** `claude mcp add ...` as text, for registering by hand. */
export function claudeAddCommand(cmd = gatewayCommand()) {
  const envArgs = Object.entries(cmd.env || {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  return ['claude', 'mcp', 'add', '--scope', 'user', SERVER_NAME, ...envArgs, '--', cmd.command, ...cmd.args].map(isWindows ? winQuote : shWord).join(' ');
}

/**
 * What another MCP client needs to start the gateway (`mcp register --print`): the command,
 * its arguments and environment, and the same as the JSON most clients take. On Windows this is
 * node.exe with the dispatcher script, because a client that starts its server without a shell
 * cannot start bunshin.cmd.
 * @param {{command:string, args:string[], env:Record<string,string>}} [cmd]
 * @returns {{command:string, args:string[], env:Record<string,string>, json:object, text:string}}
 */
export function printableConfig(cmd = gatewayCommand()) {
  const env = cmd.env || {};
  const json = { mcpServers: { [SERVER_NAME]: { command: cmd.command, args: cmd.args, ...(Object.keys(env).length ? { env } : {}) } } };
  const text = [
    '其他 MCP 客户端（stdio）这样启动 bunshin：',
    `  命令: ${cmd.command}`,
    `  参数: ${cmd.args.join(' ')}`,
    `  环境变量: ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ') || '（不需要）'}`,
    '',
    '多数客户端的配置文件写成：',
    JSON.stringify(json, null, 2),
    '',
    '工具调用最长要等 600 秒以上（run 一次最多等 600 秒），客户端的工具超时请设到 900 秒左右。',
  ].join('\n');
  return { command: cmd.command, args: cmd.args, env, json, text };
}

function eolOf(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * Replace (or append) the block between `begin` and `end` marker lines. A null `body` removes
 * the block. Other lines are kept byte for byte.
 * @param {string} text
 * @param {string} begin
 * @param {string} end
 * @param {string|null} body block content without markers ('\n'-separated)
 * @returns {string}
 */
export function setManagedBlock(text, begin, end, body) {
  const src = text || '';
  const nl = eolOf(src);
  const lines = src.length ? src.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const bare = (l) => l.replace(/^﻿/, '').trim();
  const out = [];
  let inserted = false;
  for (let i = 0; i < lines.length; i++) {
    if (bare(lines[i]) !== begin) {
      out.push(lines[i]);
      continue;
    }
    let j = i + 1;
    while (j < lines.length && bare(lines[j]) !== end) j++;
    if (j >= lines.length) {
      // Unterminated block: keep the rest of the file, drop only the begin marker.
      continue;
    }
    if (body !== null && !inserted) {
      out.push(begin, ...body.split('\n'), end);
      inserted = true;
    } else if (out.length && out[out.length - 1].trim() === '' && (j + 1 >= lines.length || lines[j + 1].trim() === '')) {
      out.pop();
    }
    i = j;
  }
  if (!inserted && body !== null) {
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    out.push(begin, ...body.split('\n'), end);
  }
  return out.length ? out.join(nl) + nl : '';
}

/** True when `text` contains the managed block. */
export function hasManagedBlock(text, begin) {
  return String(text || '').split(/\r?\n/).some((l) => l.replace(/^﻿/, '').trim() === begin);
}

function tomlString(s) {
  return JSON.stringify(String(s));
}

/** The Codex config.toml block body (between the markers). */
export function codexBlockBody(cmd = gatewayCommand()) {
  const lines = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlString(cmd.command)}`,
    `args = [${cmd.args.map(tomlString).join(', ')}]`,
    'startup_timeout_sec = 30',
    // `run` waits up to 600 s plus the connection; Codex's default tool timeout is 60 s.
    'tool_timeout_sec = 900',
  ];
  const env = Object.entries(cmd.env || {});
  if (env.length) lines.push(`env = { ${env.map(([k, v]) => `${k} = ${tomlString(v)}`).join(', ')} }`);
  return lines.join('\n');
}

function readMaybe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * The file a path really names: a symbolic link (a CLAUDE.md or config.toml kept in a dotfiles
 * repository) is followed, also when its target does not exist yet. Writing goes to that file,
 * in its own directory: an atomic write on the link's path would replace the link with a plain
 * file, and the copy in the repository would never get the change.
 * @param {string} file
 * @returns {string}
 */
export function realFile(file) {
  let cur = file;
  for (let i = 0; i < 16; i++) {
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return cur;
    }
    if (!st.isSymbolicLink()) {
      try {
        return fs.realpathSync(cur);
      } catch {
        return cur;
      }
    }
    cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
  }
  throw new Error(`${file}: too many levels of symbolic links`);
}

function writeKeepingMode(file, text, defaultMode = 0o644) {
  const target = realFile(file);
  let mode = defaultMode;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch { /* new file */ }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeTextAtomic(target, text, { mode });
}

/** A `[mcp_servers.bunshin]` table outside our block would make the TOML invalid with ours. */
function foreignCodexTable(text) {
  const stripped = setManagedBlock(text, CODEX_BEGIN, CODEX_END, null);
  return /^\s*\[\s*mcp_servers\s*\.\s*"?bunshin"?\s*\]/m.test(stripped);
}

/**
 * Write (or refresh) the managed block in Codex's config.toml. Idempotent.
 * @param {{file?:string}} [opts]
 * @returns {{file:string, changed:boolean}}
 */
export function registerCodex({ file = codexConfigPath() } = {}) {
  const old = readMaybe(file) ?? '';
  if (foreignCodexTable(old)) throw new Error(`${file} already has an [mcp_servers.bunshin] table outside the bunshin block; remove it and run again`);
  const next = setManagedBlock(old, CODEX_BEGIN, CODEX_END, codexBlockBody());
  if (next === old) return { file, changed: false };
  writeKeepingMode(file, next, 0o600);
  return { file, changed: true };
}

/** Remove the managed block from Codex's config.toml. */
export function unregisterCodex({ file = codexConfigPath() } = {}) {
  const old = readMaybe(file);
  if (old === null || !hasManagedBlock(old, CODEX_BEGIN)) return { file, changed: false };
  writeKeepingMode(file, setManagedBlock(old, CODEX_BEGIN, CODEX_END, null));
  return { file, changed: true };
}

/** True when Codex's config.toml has the bunshin block. */
export function codexRegistered({ file = codexConfigPath() } = {}) {
  return hasManagedBlock(readMaybe(file) ?? '', CODEX_BEGIN);
}

/**
 * Write (or refresh) the instruction block in a Markdown file (created if missing).
 * @param {string} file
 */
export function writeInstructions(file) {
  const old = readMaybe(file) ?? '';
  const next = setManagedBlock(old, MD_BEGIN, MD_END, INSTRUCTIONS_ZH);
  if (next === old) return { file, changed: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeKeepingMode(file, next);
  return { file, changed: true };
}

/** Remove the instruction block from a Markdown file. */
export function removeInstructions(file) {
  const old = readMaybe(file);
  if (old === null || !hasManagedBlock(old, MD_BEGIN)) return { file, changed: false };
  writeKeepingMode(file, setManagedBlock(old, MD_BEGIN, MD_END, null));
  return { file, changed: true };
}

function winQuote(a) {
  return /^[A-Za-z0-9_.:\\/=+-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '""')}"`;
}

/** Run the claude CLI with `args`; returns {status, stdout, stderr}. */
export function runClaude(args, bin = claudeBin()) {
  if (!bin) throw new Error('claude CLI not found');
  const opts = { encoding: 'utf8', timeout: 60000, windowsHide: true };
  let r;
  if (/\.(mjs|cjs|js)$/i.test(bin)) r = spawnSync(process.execPath, [bin, ...args], opts);
  else if (isWindows && /\.(cmd|bat)$/i.test(bin)) r = spawnSync([bin, ...args].map(winQuote).join(' '), { ...opts, shell: true });
  else r = spawnSync(bin, args, opts);
  if (r.error) throw new Error(`claude failed to start: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** Register the gateway in Claude Code (user scope): remove, then add. */
export function registerClaude(bin = claudeBin()) {
  runClaude(['mcp', 'remove', '--scope', 'user', SERVER_NAME], bin);
  const cmd = gatewayCommand();
  const envArgs = Object.entries(cmd.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const r = runClaude(['mcp', 'add', '--scope', 'user', SERVER_NAME, ...envArgs, '--', cmd.command, ...cmd.args], bin);
  if (r.status !== 0) throw new Error(`claude mcp add failed: ${(r.stderr || r.stdout).trim().split('\n').pop() || `exit ${r.status}`}`);
  return { command: [cmd.command, ...cmd.args].join(' ') };
}

/** Remove the gateway from Claude Code (user scope). Returns true when claude reported success. */
export function unregisterClaude(bin = claudeBin()) {
  return runClaude(['mcp', 'remove', '--scope', 'user', SERVER_NAME], bin).status === 0;
}

/** True when Claude Code's user config lists the bunshin MCP server. */
export function claudeRegistered({ file = claudeJsonPath() } = {}) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Boolean(j?.mcpServers?.[SERVER_NAME]);
  } catch {
    return false;
  }
}

const USAGE = `用法:
  bunshin mcp register [--claude] [--codex] [--instructions]
  bunshin mcp register --print [--json]      只显示其他 MCP 客户端需要的命令和环境变量，不改任何文件
  bunshin mcp unregister [--claude] [--codex]
register 不指定 --claude / --codex 时，处理本机找到的客户端；unregister 不指定时两个都清理。
--instructions 在 ~/.claude/CLAUDE.md 和 ~/.codex/AGENTS.md 里写入使用规则。`;

/** Option table (also read by the help test). */
export const OPTIONS = {
  claude: { type: 'boolean' },
  codex: { type: 'boolean' },
  instructions: { type: 'boolean' },
  print: { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const sub = positionals[0];
  if (values.help || !sub) {
    process.stdout.write(USAGE + '\n');
    return sub || values.help ? 0 : 2;
  }
  if (sub !== 'register' && sub !== 'unregister') fail(`未知的子命令 "${sub}"\n${USAGE}`, 2);
  if (values.print) {
    if (sub !== 'register') fail(`--print 只用于 register\n${USAGE}`, 2);
    const c = printableConfig();
    process.stdout.write((values.json ? JSON.stringify(c.json, null, 2) : c.text) + '\n');
    return 0;
  }
  if (values.json) fail(`--json 只和 --print 一起用\n${USAGE}`, 2);
  const explicit = values.claude || values.codex;
  const bin = claudeBin();
  const out = [];
  let failed = false;

  if (sub === 'register') {
    const doClaude = explicit ? Boolean(values.claude) : claudePresent();
    const doCodex = explicit ? Boolean(values.codex) : codexPresent();
    if (!doClaude && !doCodex) {
      process.stdout.write('没有找到 Claude Code 或 Codex，什么都没改。可以用 --claude / --codex 指定。\n');
      return 0;
    }
    if (doClaude) {
      if (!bin) {
        // The instruction block does not need the CLI; the registration does. Asked for by
        // name (--claude) it counts as not done; found only by its config directory it is a
        // hint, so an installer run does not fail on a machine without the claude command.
        out.push(`Claude Code：没有找到 claude 命令（PATH、~/.claude/local、~/.local/bin 都没有），没有注册。手动注册：${claudeAddCommand()}`);
        if (values.claude) failed = true;
      } else {
        try {
          const r = registerClaude(bin);
          out.push(`Claude Code：已注册 bunshin（${r.command}）。`);
        } catch (err) {
          out.push(`Claude Code：注册失败：${err.message}`);
          failed = true;
        }
      }
      if (values.instructions) {
        const r = writeInstructions(claudeMdPath());
        out.push(`Claude Code 说明：${r.changed ? '已写入' : '已是最新'} ${r.file}`);
      }
    }
    if (doCodex) {
      try {
        const r = registerCodex();
        out.push(`Codex：${r.changed ? '已写入' : '已是最新'} ${r.file}`);
      } catch (err) {
        out.push(`Codex：注册失败：${err.message}`);
        failed = true;
      }
      if (values.instructions) {
        const r = writeInstructions(agentsMdPath());
        out.push(`Codex 说明：${r.changed ? '已写入' : '已是最新'} ${r.file}`);
      }
    }
  } else {
    // Without flags both clients are cleaned, found or not: what register wrote are files, and
    // they must go also when the client's command has been removed or is not on this PATH.
    if (!explicit || values.claude) {
      if (bin) {
        try {
          const removed = unregisterClaude(bin);
          if (removed || values.claude) out.push(removed ? 'Claude Code：已移除 bunshin。' : 'Claude Code：没有找到 bunshin 的注册。');
        } catch (err) {
          out.push(`Claude Code：移除失败：${err.message}`);
          failed = true;
        }
      } else if (claudeRegistered()) {
        out.push('Claude Code：没有找到 claude 命令，注册还在。手动移除：claude mcp remove --scope user bunshin');
        failed = true;
      } else if (values.claude) {
        out.push('Claude Code：没有找到 bunshin 的注册。');
      }
      const r = removeInstructions(claudeMdPath());
      if (r.changed) out.push(`Claude Code 说明：已从 ${r.file} 移除`);
    }
    if (!explicit || values.codex) {
      const r = unregisterCodex();
      if (r.changed) out.push(`Codex：已从 ${r.file} 移除`);
      else if (values.codex) out.push('Codex：没有找到 bunshin 的配置。');
      const i = removeInstructions(agentsMdPath());
      if (i.changed) out.push(`Codex 说明：已从 ${i.file} 移除`);
    }
    if (!out.length) out.push('没有找到 bunshin 的注册或使用规则，什么都没改。');
  }
  process.stdout.write(out.join('\n') + '\n');
  return failed ? 1 : 0;
}
