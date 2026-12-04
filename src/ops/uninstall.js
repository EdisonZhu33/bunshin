// Uninstall (DESIGN §13.3): remove what bunshin created and nothing else. Every removed item
// is reported. Directories are removed only when they look like bunshin's own. What the
// installer changed outside its directories is undone from its record (install-state.json,
// CONTRACTS §J.1, §J.2) and from the engine marker.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { appDir, engineDir, gateDir, homeDir, isWindows, rootDir, windowsSystemExe } from '../core/platform.js';
import { readJson, writeTextAtomic } from '../core/store.js';
import { gatePaths } from '../core/gatestore.js';
import { authorizedKeysFile, removeBlock, writeInPlace } from '../core/authkeys.js';
import { engineStateCandidates, readEngineMarker } from './engine.js';

const BLOCK_PREFIX = '# >>> bunshin managed block';

/** First line marker of launchers written by install.sh (only such files are removed). */
export const LAUNCHER_MARKER = '# bunshin launcher (written by install.sh)';

function isInsideDir(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Refuse to delete a directory that is a file-system root, the user's home or one of its
 * ancestors, or a very shallow path.
 * @param {string} dir
 */
export function isSafeToRemove(dir) {
  const abs = path.resolve(dir);
  const { root } = path.parse(abs);
  if (abs === root) return false;
  if (abs.slice(root.length).split(path.sep).filter(Boolean).length < 2) return false;
  if (isInsideDir(os.homedir(), abs)) return false;
  return true;
}

function looksLike(dir, markers) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  if (!names.length) return true;
  return markers.some((m) => fs.existsSync(path.join(dir, m)));
}

const ROOT_MARKERS = ['app/bin/bunshin.mjs', 'app.prev', 'bin/bunshin', 'bin/bunshin.cmd', 'engine', 'data/gate.json', 'incoming'];
const HOME_MARKERS = ['config.json', 'machines.json', 'keys', 'known_hosts', 'gate'];
const GATE_MARKERS = ['gate.json', 'peers.json', 'notes.md'];

/** Paths `uninstall` works on. */
export function uninstallTargets() {
  const home = os.homedir();
  return {
    root: rootDir(),
    home: homeDir(),
    gate: gateDir(),
    binLink: isWindows ? null : path.join(home, '.local', 'bin', 'bunshin'),
    authorizedKeys: authorizedKeysFile(),
    installState: gatePaths().installState,
  };
}

/** True when `file` is a launcher written by install.sh. */
export function isOurLauncher(file) {
  try {
    const head = fs.readFileSync(file, 'utf8').slice(0, 512);
    return head.split('\n').slice(0, 3).some((l) => l.startsWith(LAUNCHER_MARKER));
  } catch {
    return false;
  }
}

function runPowerShell(script, timeout = 120000) {
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  // By absolute path: a bare name is searched in the current directory before PATH.
  const r = spawnSync(windowsSystemExe(['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe']), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], {
    encoding: 'utf8', windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
}

const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

const STARTUP_TYPES = new Set(['Automatic', 'Manual', 'Disabled']);
const SSHD_STATES = new Set(['Running', 'Stopped', 'Absent']);

/**
 * What the sshd service was before the first install, as far as the record tells:
 * `sshd.statusBefore` (CONTRACTS §J.2), or 'Absent' for a record of an older installer that
 * says it installed the OpenSSH capability itself (then there was no service before). Anything
 * else is null = unknown.
 * @param {object|null} state install-state.json
 * @returns {'Running'|'Stopped'|'Absent'|null}
 */
export function sshdStateBefore(state) {
  const sshd = state?.sshd || {};
  if (SSHD_STATES.has(sshd.statusBefore)) return sshd.statusBefore;
  if (sshd.statusBefore === undefined || sshd.statusBefore === null) return sshd.capabilityInstalled === true ? 'Absent' : null;
  return null;
}

/** The firewall rule this installation owns (new record `firewall.rule`, older `firewallRule`). */
function firewallRuleOf(state) {
  const rule = state?.firewall?.rule ?? state?.firewallRule;
  return typeof rule === 'string' && rule ? rule : null;
}

function shortcutOf(state, programData) {
  return typeof state?.shortcut === 'string' && state.shortcut
    ? state.shortcut
    : path.win32.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'bunshin.lnk');
}

/**
 * The PowerShell text that undoes what install.ps1 recorded in install-state.json: scheduled
 * task, helper process, shortcut, firewall rule, the Machine PATH entry, sshd_config and the
 * sshd service. Pure (no I/O), so every shape of the record can be tested without Windows.
 * Its last output line is a comma list of what it did (`task`, `shortcut`, `firewall`, `path`,
 * `sshd_config`, `sshd-stopped`, `sshd-startup`, `sshd-left-running`).
 *
 * The service is stopped only when the record says it was not running before the install
 * (`statusBefore` 'Stopped' or 'Absent'). Without that record (every machine installed by an
 * older version, unless that installer installed the OpenSSH capability itself) nobody knows,
 * and a service that was running before must not be stopped: it is left as it is and the
 * script reports `sshd-left-running`.
 * @param {object|null} state install-state.json content (every field optional)
 * @param {{programData?:string, root?:string}} [opts]
 * @returns {string}
 */
export function windowsCleanupScript(state, { programData = process.env.ProgramData || 'C:\\ProgramData', root = rootDir() } = {}) {
  const lines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$out = @()',
    "if (Get-ScheduledTask -TaskName 'bunshin-desktop' -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName 'bunshin-desktop'; Unregister-ScheduledTask -TaskName 'bunshin-desktop' -Confirm:$false; $out += 'task' }",
    "Get-Process -Name 'bunshin-desktop' -ErrorAction SilentlyContinue | Stop-Process -Force",
  ];
  const shortcut = shortcutOf(state, programData);
  lines.push(`if (Test-Path -LiteralPath ${psq(shortcut)}) { Remove-Item -LiteralPath ${psq(shortcut)} -Force; $out += 'shortcut' }`);
  const rule = firewallRuleOf(state);
  if (rule) {
    lines.push(`if (Get-NetFirewallRule -Name ${psq(rule)} -ErrorAction SilentlyContinue) { Remove-NetFirewallRule -Name ${psq(rule)}; $out += 'firewall' }`);
  }
  if (state?.pathAdded === true) {
    // Exactly the entry the installer added (CONTRACTS §J.1), compared without case and
    // without a trailing backslash. The registry value is read unexpanded and written back
    // with its own type, so %SystemRoot% entries of other programs stay as they are.
    const binDir = path.win32.join(root, 'bin').replace(/\\+$/, '');
    lines.push(
      `$want = ${psq(binDir)}`,
      "$rk = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', $true)",
      'if ($rk) {',
      "  $cur = [string] $rk.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
      "  $parts = @($cur -split ';')",
      "  $keep = @($parts | Where-Object { [Environment]::ExpandEnvironmentVariables($_).Trim().TrimEnd('\\') -ine $want })",
      '  if ($cur -and $keep.Count -ne $parts.Count) {',
      "    $rk.SetValue('Path', ($keep -join ';'), $rk.GetValueKind('Path'))",
      "    $out += 'path'",
      '    try {',
      "      $sig = '[DllImport(\"user32.dll\", CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'",
      "      $api = Add-Type -MemberDefinition $sig -Name 'BunshinEnvBroadcast' -Namespace 'BunshinWin32' -PassThru",
      '      $res = [UIntPtr]::Zero',
      "      [void] $api::SendMessageTimeout([IntPtr] 0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref] $res)",
      '    } catch { }',
      '  }',
      '  $rk.Close()',
      '}',
    );
  }
  const sshd = state?.sshd || {};
  const cfg = path.win32.join(programData, 'ssh', 'sshd_config');
  let restart = false;
  if (typeof sshd.configBackup === 'string' && sshd.configBackup) {
    lines.push(`if (Test-Path -LiteralPath ${psq(sshd.configBackup)}) { Copy-Item -LiteralPath ${psq(sshd.configBackup)} -Destination ${psq(cfg)} -Force; Remove-Item -LiteralPath ${psq(sshd.configBackup)} -Force; $out += 'sshd_config' }`);
    restart = true;
  } else if (sshd.configCreated) {
    lines.push(`if (Test-Path -LiteralPath ${psq(cfg)}) { Remove-Item -LiteralPath ${psq(cfg)} -Force; $out += 'sshd_config' }`);
    restart = true;
  }
  const before = sshdStateBefore(state);
  // The startup type to put back: the recorded one, or Manual for a service the installer
  // brought itself.
  const startup = STARTUP_TYPES.has(sshd.startupTypeBefore) ? sshd.startupTypeBefore : before === 'Absent' ? 'Manual' : null;
  if (before === 'Stopped' || before === 'Absent') {
    lines.push("if (Get-Service sshd -ErrorAction SilentlyContinue) { Stop-Service sshd -Force; $out += 'sshd-stopped' }");
    if (startup) lines.push(`Set-Service sshd -StartupType ${psq(startup)}; $out += 'sshd-startup'`);
  } else {
    if (startup) lines.push(`Set-Service sshd -StartupType ${psq(startup)}; $out += 'sshd-startup'`);
    if (restart) lines.push("if ((Get-Service sshd).Status -eq 'Running') { Restart-Service sshd -Force }");
    // Unknown state: left as it is and said so, except after a client-only install
    // (install.ps1 -ClientOnly), which never touched sshd.
    if (before === null && state?.clientOnly !== true) lines.push("if ((Get-Service sshd -ErrorAction SilentlyContinue).Status -eq 'Running') { $out += 'sshd-left-running' }");
  }
  lines.push("$out -join ','");
  return lines.join('\n');
}

/** Windows: scheduled task, helper process, shortcut, firewall rule, PATH entry, sshd changes. */
function windowsCleanup(state, report) {
  const programData = process.env.ProgramData || 'C:\\ProgramData';
  const r = runPowerShell(windowsCleanupScript(state, { programData }));
  const done = new Set(r.out.split(/\r?\n/).pop().split(',').filter(Boolean));
  const sshd = state?.sshd || {};
  const before = sshdStateBefore(state);
  const startup = STARTUP_TYPES.has(sshd.startupTypeBefore) ? sshd.startupTypeBefore : 'Manual';
  const labels = {
    task: '计划任务 bunshin-desktop',
    shortcut: `开始菜单快捷方式 ${shortcutOf(state, programData)}`,
    firewall: `防火墙规则 ${firewallRuleOf(state)}`,
    path: `系统 PATH 里的 ${path.win32.join(rootDir(), 'bin')}`,
    sshd_config: 'sshd_config 已恢复为安装前的状态',
    'sshd-stopped': before === 'Absent'
      ? 'OpenSSH 服务器已停止（它由 bunshin 安装；如不再需要可在「可选功能」里卸载）'
      : 'OpenSSH 服务器已停止（安装 bunshin 之前它就是停着的）',
    'sshd-startup': `sshd 启动类型已恢复为 ${startup}`,
  };
  for (const [k, v] of Object.entries(labels)) if (done.has(k)) report.removed.push(v);
  if (done.has('sshd-left-running')) {
    report.kept.push('OpenSSH 服务器（sshd）仍在运行：安装记录里没有它在安装 bunshin 之前的状态，所以没有停。不再需要的话，在管理员 PowerShell 里运行 Stop-Service sshd');
  }
  if (!r.ok && r.err) report.warnings.push(`PowerShell: ${r.err.split(/\r?\n/)[0]}`);
}

/**
 * The engine's own state in the account's profile (configuration, the log of every tool call
 * with its arguments, its log directory). Only what the engine install recorded as created
 * since (`stateCreated` in the engine marker) is removed; anything else that is found was
 * there before, or nobody knows (no record), and is listed as kept: the person may run Desktop
 * Commander on their own with the same files.
 * @param {{stateCreated?:string[]}|null} marker the engine marker, read before the engine
 *   directory was removed
 * @param {{removed:string[], kept:string[], warnings:string[]}} report
 * @param {{home?:string}} [opts]
 */
export function removeEngineState(marker, report, { home = os.homedir() } = {}) {
  const recorded = Array.isArray(marker?.stateCreated) ? marker.stateCreated.filter((p) => typeof p === 'string').map((p) => path.resolve(p)) : null;
  // Only the known state paths of this account are ever removed, whatever the file lists.
  for (const p of engineStateCandidates(home)) {
    if (!fs.existsSync(p)) continue;
    if (recorded && recorded.includes(path.resolve(p))) {
      if (!isSafeToRemove(p)) {
        report.warnings.push(`跳过 ${p}：路径不安全`);
        continue;
      }
      try {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 2 });
        report.removed.push(`引擎自己的记录 ${p}（配置、工具调用日志）`);
      } catch (err) {
        report.warnings.push(`未能删除 ${p}：${err.message}`);
      }
    } else {
      report.kept.push(recorded
        ? `${p}（引擎 Desktop Commander 的配置和调用日志；安装 bunshin 之前就有，未动）`
        : `${p}（引擎 Desktop Commander 的配置和调用日志；没有安装记录，不能确定是不是 bunshin 带来的，未动。不再需要可以自己删除）`);
    }
  }
}

/** Remove the managed block from authorized_keys (other lines untouched). */
function removeAuthorizedKeysBlock(file, state, report) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  if (!text.includes(BLOCK_PREFIX)) return;
  const next = removeBlock(text);
  if (next === text) return;
  if (!next.trim() && state?.authorizedKeysCreated) {
    fs.rmSync(file, { force: true });
    report.removed.push(`${file}（由 bunshin 创建，已删除）`);
    return;
  }
  let real = file;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) real = fs.realpathSync(file);
  } catch { /* keep */ }
  if (isWindows || real !== file) writeInPlace(real, next);
  else writeTextAtomic(file, next, { mode: fs.statSync(file).mode & 0o777 });
  report.removed.push(`${file} 中的 bunshin 区块`);
}

/** Children of the install root that `install.ps1 -Repair` set aside (`untrusted-<digits>`). */
export function untrustedChildren(root) {
  try {
    return fs.readdirSync(root).filter((n) => /^untrusted-\d+$/i.test(n));
  } catch {
    return [];
  }
}

/** Remove a directory now, or (Windows, files in use) schedule its removal after exit. */
function removeDir(dir, label, report, { keep = [] } = {}) {
  if (!fs.existsSync(dir)) return;
  if (!isSafeToRemove(dir)) {
    report.warnings.push(`跳过 ${dir}：路径不安全`);
    return;
  }
  const leftovers = [];
  if (keep.length) {
    for (const name of fs.readdirSync(dir)) {
      if (keep.includes(name)) continue;
      const p = path.join(dir, name);
      try {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        leftovers.push(p);
      }
    }
  } else {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      leftovers.push(dir);
    }
  }
  if (leftovers.length && isWindows) {
    // node.exe / the desktop helper of this installation may still be running: retry later.
    const cmds = leftovers.map((p) => `rmdir /s /q "${p}" 2>nul & del /f /q "${p}" 2>nul`).join(' & ');
    // cmd.exe by absolute path, and ping too: cmd looks in its current directory before PATH.
    // windowsVerbatimArguments: Node would otherwise wrap the line in quotes and turn the quotes
    // around each path into \" , which cmd does not understand (rmdir then gets `\"C:\...\"`).
    const child = spawn(process.env.ComSpec || windowsSystemExe(['System32', 'cmd.exe']),
      ['/d', '/c', `${windowsSystemExe(['System32', 'PING.EXE'])} -n 4 127.0.0.1 >nul & ${cmds}`],
      { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
    child.unref();
    report.removed.push(`${label}（部分文件正被使用，将在本程序退出后删除）`);
    return;
  }
  if (leftovers.length) {
    report.warnings.push(`未能删除 ${leftovers.join(', ')}`);
    return;
  }
  report.removed.push(label);
}

/**
 * Uninstall bunshin from this machine.
 * @param {{keepData?:boolean, onProgress?:(msg:string)=>void, mcp?:boolean}} [opts]
 *   mcp:false skips `mcp unregister` (tests).
 * @returns {Promise<{removed:string[], kept:string[], warnings:string[]}>}
 */
export async function uninstall({ keepData = false, onProgress = () => {}, mcp = true } = {}) {
  const t = uninstallTargets();
  const report = { removed: [], kept: [], warnings: [] };
  let state = null;
  try {
    state = readJson(t.installState, null);
  } catch { /* corrupt: ignore */ }
  // Read now: the marker lives in the engine directory, which is removed with the root below.
  const engineMarker = readEngineMarker(engineDir());

  // 1. MCP registrations and instruction blocks (owned by `bunshin mcp`).
  if (mcp) {
    onProgress('移除 MCP 注册 …');
    const r = spawnSync(process.execPath, [path.join(appDir(), 'bin', 'bunshin.mjs'), 'mcp', 'unregister', '--claude', '--codex'], {
      encoding: 'utf8', timeout: 120000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = String(r.stdout || '').trim();
    const said = out ? out.split(/\r?\n/).join('；').slice(0, 400) : '';
    if (r.status === 0) {
      report.removed.push(`MCP 注册和说明块${said ? `（${said}）` : ''}`);
    } else {
      // Part of it may have been done (the blocks are files; a registration needs the client's
      // own command): what the command said is the useful part, e.g. how to finish by hand.
      report.warnings.push(`mcp unregister 没有全部完成：${said || String(r.stderr || r.error?.message || '').trim().split(/\r?\n/).pop() || 'exit ' + r.status}`);
    }
  }

  // 2. authorized_keys block.
  onProgress('移除 authorized_keys 中的 bunshin 区块 …');
  try {
    removeAuthorizedKeysBlock(t.authorizedKeys, state, report);
  } catch (err) {
    report.warnings.push(`authorized_keys：${err.message}`);
  }

  // 3. Windows: scheduled task, shortcut, firewall rule, sshd changes.
  if (isWindows) {
    onProgress('移除计划任务、快捷方式、防火墙规则、PATH 条目，恢复 sshd 设置 …');
    windowsCleanup(state, report);
  }

  // 4. ~/.local/bin/bunshin (only our own launcher).
  if (t.binLink && fs.existsSync(t.binLink)) {
    if (isOurLauncher(t.binLink)) {
      fs.rmSync(t.binLink, { force: true });
      report.removed.push(t.binLink);
    } else {
      report.kept.push(`${t.binLink}（不是 install.sh 写的，未动）`);
    }
  }

  // 5. Install root (Windows --keep-data keeps ROOT\data, the gate data).
  onProgress(`删除安装目录 ${t.root} …`);
  if (fs.existsSync(t.root)) {
    if (!looksLike(t.root, ROOT_MARKERS)) report.warnings.push(`跳过 ${t.root}：看起来不是 bunshin 的安装目录`);
    else {
      const keep = [];
      if (keepData && isInsideDir(t.gate, t.root)) keep.push(path.relative(t.root, t.gate).split(path.sep)[0]);
      if (keepData && isInsideDir(t.home, t.root)) keep.push(path.relative(t.root, t.home).split(path.sep)[0]);
      // `install.ps1 -Repair` moves what another account created or can still change into
      // ROOT\untrusted-<time> with one rename. That account still owns the trees inside and can
      // swap a directory for a junction while a recursive delete walks them, which would turn
      // this (elevated) delete against any directory. Never walk them; an administrator
      // removes them by hand.
      const untrusted = untrustedChildren(t.root);
      for (const name of untrusted) report.warnings.push(`保留了 ${path.join(t.root, name)}：-Repair 移到一边的来历不明的文件（只有管理员能打开），确认不需要后手工删除`);
      removeDir(t.root, `安装目录 ${t.root}${keep.length ? `（保留 ${keep.join(', ')}）` : ''}`, report, { keep: [...keep, ...untrusted] });
      if (keep.length && fs.existsSync(t.installState)) fs.rmSync(t.installState, { force: true });
    }
  }

  // 5b. The engine's own state in the profile (its call log holds every command it ran).
  try {
    removeEngineState(engineMarker, report);
  } catch (err) {
    report.warnings.push(`引擎记录：${err.message}`);
  }

  // 6. Data: gate data and client home, unless --keep-data.
  if (keepData) {
    if (fs.existsSync(t.home)) report.kept.push(`客户端目录 ${t.home}`);
    if (fs.existsSync(t.gate)) report.kept.push(`守门数据 ${t.gate}`);
    if (fs.existsSync(t.installState)) fs.rmSync(t.installState, { force: true });
  } else {
    if (fs.existsSync(t.gate) && !isInsideDir(t.gate, t.home)) {
      if (looksLike(t.gate, GATE_MARKERS)) removeDir(t.gate, `守门数据 ${t.gate}`, report);
      else report.warnings.push(`跳过 ${t.gate}：看起来不是 bunshin 的守门数据`);
    }
    if (fs.existsSync(t.home)) {
      if (looksLike(t.home, HOME_MARKERS)) removeDir(t.home, `客户端目录 ${t.home}（含密钥、机器列表）`, report);
      else report.warnings.push(`跳过 ${t.home}：看起来不是 bunshin 的客户端目录`);
    }
  }
  return report;
}
