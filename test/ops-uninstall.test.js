import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { uninstall, isSafeToRemove, isOurLauncher, LAUNCHER_MARKER, removeEngineState, sshdStateBefore, windowsCleanupScript } from '../src/ops/uninstall.js';
import { ENGINE_MARKER, ENGINE_STATE_PATHS } from '../src/ops/engine.js';
import { MD_BEGIN, MD_END, INSTRUCTIONS_ZH, CODEX_BEGIN } from '../src/cli/mcp.js';
import { testPath } from './fixtures/ops-helpers.mjs';
import { initClient } from '../src/core/clientstore.js';
import { initGate, upsertPeer } from '../src/core/gatestore.js';
import { syncAuthorizedKeys } from '../src/core/authkeys.js';
import { generateAdminKey } from '../src/core/keys.js';

const env = setupTempEnv('bt-ops-uninst-');
after(() => env.cleanup());
const skip = process.platform === 'win32';

const FOREIGN_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl alice@example';

/** Lay out an installation plus things that are not bunshin's. */
function layout(base) {
  const p = {
    root: path.join(base, 'root'),
    home: path.join(base, 'h'),
    bhome: path.join(base, 'h', '.bunshin'),
    gate: path.join(base, 'h', '.bunshin', 'gate'),
    ak: path.join(base, 'h', '.ssh', 'authorized_keys'),
  };
  Object.assign(process.env, { HOME: p.home, USERPROFILE: p.home, BUNSHIN_ROOT: p.root, BUNSHIN_HOME: p.bhome, BUNSHIN_GATE_DIR: p.gate, BUNSHIN_AUTHORIZED_KEYS: p.ak });
  delete process.env.BUNSHIN_ENGINE_DIR;
  for (const d of [path.join(p.root, 'app', 'bin'), path.join(p.root, 'engine', 'node_modules'), path.join(p.root, 'bin'), path.join(p.home, '.local', 'bin'), path.join(p.home, '.local', 'share', 'other'), path.dirname(p.ak)]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(p.root, 'app', 'bin', 'bunshin.mjs'), '//');
  const launcher = `#!/bin/sh\n${LAUNCHER_MARKER}\nexec node x "$@"\n`;
  fs.writeFileSync(path.join(p.root, 'bin', 'bunshin'), launcher);
  fs.writeFileSync(path.join(p.home, '.local', 'bin', 'bunshin'), launcher);
  fs.writeFileSync(path.join(p.home, '.local', 'bin', 'other-tool'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(p.home, '.local', 'share', 'other', 'keep.txt'), 'keep');
  fs.writeFileSync(p.ak, `${FOREIGN_KEY}\n`, { mode: 0o600 });
  initClient({ id: 'alpha', passphrase: 'pw' });
  initGate({ id: 'alpha' });
  upsertPeer({ id: 'beta', keys: { admin: generateAdminKey('x', 'bunshin:beta:admin').publicLine }, caps: 'full' });
  syncAuthorizedKeys();
  assert.ok(fs.readFileSync(p.ak, 'utf8').includes('bunshin managed block'));
  return p;
}

test('isSafeToRemove refuses roots, home and its ancestors', () => {
  assert.equal(isSafeToRemove('/'), false);
  assert.equal(isSafeToRemove('/tmp'), false);
  assert.equal(isSafeToRemove(process.env.HOME), false);
  assert.equal(isSafeToRemove(path.dirname(process.env.HOME)), false);
  assert.equal(isSafeToRemove(path.join(process.env.HOME, '.bunshin')), true);
});

test('uninstall removes only what bunshin created', { skip }, async () => {
  const p = layout(path.join(env.root, 'a'));
  const report = await uninstall({ mcp: false });
  assert.ok(!fs.existsSync(p.root), 'install root removed');
  assert.ok(!fs.existsSync(path.join(p.home, '.local', 'bin', 'bunshin')), 'our launcher removed');
  assert.ok(!fs.existsSync(p.bhome), 'client home removed');
  assert.ok(fs.existsSync(path.join(p.home, '.local', 'bin', 'other-tool')));
  assert.ok(fs.existsSync(path.join(p.home, '.local', 'share', 'other', 'keep.txt')));
  assert.equal(fs.readFileSync(p.ak, 'utf8'), `${FOREIGN_KEY}\n`, 'only the managed block is removed');
  assert.equal(fs.statSync(p.ak).mode & 0o777, 0o600);
  assert.ok(report.removed.some((x) => x.includes('authorized_keys')));
  assert.deepEqual(report.warnings, []);
  const again = await uninstall({ mcp: false });
  assert.deepEqual(again.removed, [], 'second run finds nothing');
});

test('uninstall --keep-data keeps keys and gate data; foreign launcher is kept', { skip }, async () => {
  const p = layout(path.join(env.root, 'b'));
  fs.writeFileSync(path.join(p.home, '.local', 'bin', 'bunshin'), '#!/bin/sh\necho mine\n');
  assert.equal(isOurLauncher(path.join(p.home, '.local', 'bin', 'bunshin')), false);
  const report = await uninstall({ mcp: false, keepData: true });
  assert.ok(!fs.existsSync(p.root));
  assert.ok(fs.existsSync(path.join(p.bhome, 'keys', 'ai')));
  assert.ok(fs.existsSync(path.join(p.gate, 'peers.json')));
  assert.ok(fs.existsSync(path.join(p.home, '.local', 'bin', 'bunshin')), 'a launcher we did not write stays');
  assert.ok(report.kept.length >= 2);
  assert.ok(!fs.readFileSync(p.ak, 'utf8').includes('bunshin'), 'block removed even with --keep-data');
});

test('uninstall never walks what install.ps1 -Repair set aside (untrusted-<time>); it says so', { skip }, async () => {
  const p = layout(path.join(env.root, 'u'));
  const aside = path.join(p.root, 'untrusted-20260102030405');
  fs.mkdirSync(path.join(aside, 'app'), { recursive: true });
  fs.writeFileSync(path.join(aside, 'app', 'x.js'), 'x');
  // Another account could have planted a link to somewhere else inside the set-aside tree.
  const victim = path.join(env.root, 'u-victim');
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, 'precious.txt'), 'keep');
  fs.symlinkSync(victim, path.join(aside, 'link'));
  const report = await uninstall({ mcp: false });
  assert.deepEqual(fs.readdirSync(p.root), ['untrusted-20260102030405'], 'everything else of the root is gone');
  assert.ok(fs.existsSync(path.join(aside, 'app', 'x.js')), 'nothing inside it was touched');
  assert.equal(fs.readFileSync(path.join(victim, 'precious.txt'), 'utf8'), 'keep');
  assert.ok(report.warnings.some((w) => w.includes(aside) && /-Repair/.test(w) && /手工删除/.test(w)), report.warnings.join('\n'));
  // A name that only looks similar is not kept.
  const q = layout(path.join(env.root, 'u2'));
  fs.mkdirSync(path.join(q.root, 'untrusted-x'));
  await uninstall({ mcp: false });
  assert.ok(!fs.existsSync(q.root));
});

test('uninstall refuses directories that do not look like bunshin', { skip }, async () => {
  const p = layout(path.join(env.root, 'c'));
  // ROOT pointing at a directory with unrelated content
  const weird = path.join(env.root, 'c', 'weird');
  fs.mkdirSync(weird, { recursive: true });
  fs.writeFileSync(path.join(weird, 'precious.txt'), 'x');
  process.env.BUNSHIN_ROOT = weird;
  const report = await uninstall({ mcp: false });
  assert.ok(fs.existsSync(path.join(weird, 'precious.txt')));
  assert.ok(report.warnings.some((w) => w.includes(weird)));
  // client home equal to the OS home is never removed
  process.env.BUNSHIN_HOME = p.home;
  fs.writeFileSync(path.join(p.home, 'config.json'), '{}');
  const r2 = await uninstall({ mcp: false });
  assert.ok(fs.existsSync(path.join(p.home, '.local', 'bin', 'other-tool')));
  assert.ok(r2.warnings.some((w) => w.includes('不安全')));
});

// --- Windows cleanup: the PowerShell text for each shape of install-state.json -------------------

const WIN = { programData: 'C:\\ProgramData', root: 'C:\\ProgramData\\bunshin' };
const script = (state) => windowsCleanupScript(state, WIN);

test('windows cleanup: a record of an older installer never stops sshd', () => {
  // What machines installed before this version have: no statusBefore, no pathAdded, no firewall object.
  const old = { version: 1, firewallRule: 'bunshin-sshd', sshd: { startupTypeBefore: 'Manual', configBackup: 'C:\\ProgramData\\ssh\\sshd_config.bunshin-bak', port: 22 } };
  const text = script(old);
  assert.doesNotMatch(text, /Stop-Service/, 'nobody knows whether it ran before: it is left running');
  assert.match(text, /Set-Service sshd -StartupType 'Manual'; \$out \+= 'sshd-startup'/);
  assert.match(text, /Restart-Service sshd -Force/, 'the restored sshd_config is loaded');
  assert.match(text, /\$out \+= 'sshd-left-running'/, 'and the report says so');
  assert.match(text, /Get-NetFirewallRule -Name 'bunshin-sshd'.*Remove-NetFirewallRule -Name 'bunshin-sshd'/);
  assert.doesNotMatch(text, /Session Manager\\Environment/, 'PATH is not touched without pathAdded');
  assert.equal(sshdStateBefore(old), null);
  // null is what PowerShell's ConvertFrom-Json makes of a missing field
  assert.doesNotMatch(script({ sshd: { statusBefore: null, startupTypeBefore: 'Automatic' } }), /Stop-Service/);
  // no record at all: only what is always bunshin's own
  const none = script(null);
  assert.doesNotMatch(none, /Stop-Service|Set-Service|Restart-Service|NetFirewallRule|sshd_config|Environment'/);
  assert.match(none, /Unregister-ScheduledTask -TaskName 'bunshin-desktop'/);
  assert.match(none, /Get-Process -Name 'bunshin-desktop'.*Stop-Process -Force/);
  assert.ok(none.includes("'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\bunshin.lnk'"));
  assert.ok(none.endsWith("$out -join ','"));
});

test('windows cleanup: a client-only install (install.ps1 -ClientOnly) leaves sshd alone and says nothing about it', () => {
  // What install.ps1 -ClientOnly records: no sshd fields, no firewall, the flag.
  const client = { version: 1, clientOnly: true, sshd: {}, pathAdded: true, shortcut: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\bunshin.lnk' };
  const text = script(client);
  assert.doesNotMatch(text, /Stop-Service|Set-Service|Restart-Service|NetFirewallRule|sshd_config/);
  assert.doesNotMatch(text, /sshd-left-running/, 'bunshin never touched sshd there');
  assert.match(text, /Session Manager\\Environment/, 'the PATH entry it added is removed');
  // Once a full install recorded the service (and dropped the flag), the normal rules apply.
  assert.match(script({ sshd: { statusBefore: 'Stopped' } }), /Stop-Service sshd -Force/);
  assert.match(script({ sshd: {} }), /sshd-left-running/, 'without the flag an unknown state is still reported');
});

test('windows cleanup: sshd is stopped only when it was stopped or absent before the install', () => {
  const running = script({ sshd: { statusBefore: 'Running', startupTypeBefore: 'Automatic' } });
  assert.doesNotMatch(running, /Stop-Service/);
  assert.doesNotMatch(running, /sshd-left-running/, 'known state: nothing to explain');
  assert.match(running, /Set-Service sshd -StartupType 'Automatic'/);

  const stopped = script({ sshd: { statusBefore: 'Stopped', startupTypeBefore: 'Manual' } });
  assert.match(stopped, /Stop-Service sshd -Force; \$out \+= 'sshd-stopped'/);
  assert.match(stopped, /Set-Service sshd -StartupType 'Manual'/);
  assert.ok(stopped.indexOf('Stop-Service') < stopped.indexOf('Set-Service'));
  assert.doesNotMatch(stopped, /Restart-Service/);

  const absent = script({ sshd: { statusBefore: 'Absent', capabilityInstalled: true } });
  assert.match(absent, /Stop-Service sshd -Force/);
  assert.match(absent, /Set-Service sshd -StartupType 'Manual'/, 'a service bunshin brought does not start by itself any more');

  // an older record that says the installer installed the capability itself: there was no service before
  const oldCap = { sshd: { capabilityInstalled: true } };
  assert.equal(sshdStateBefore(oldCap), 'Absent');
  assert.match(script(oldCap), /Stop-Service sshd -Force/);
  // a value nobody defined is "unknown", not a reason to stop
  assert.equal(sshdStateBefore({ sshd: { statusBefore: 'Paused' } }), null);
  assert.doesNotMatch(script({ sshd: { statusBefore: 'Paused', startupTypeBefore: 'Weird' } }), /Stop-Service|Set-Service/);
});

test('windows cleanup: every recorded field set', () => {
  const state = {
    version: 1,
    userSid: 'S-1-5-21-1-2-3-1001',
    pathAdded: true,
    shortcut: "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\it's bunshin.lnk",
    firewall: { rule: 'bunshin-sshd', allowFrom: ['192.0.2.0/24'] },
    firewallRule: 'older-name',
    sshd: { statusBefore: 'Stopped', startupTypeBefore: 'Disabled', configCreated: true, capabilityInstalled: false, port: 2222 },
  };
  const text = script(state);
  // PATH: exactly ROOT\bin, unexpanded value, same registry type, change announced
  assert.ok(text.includes("$want = 'C:\\ProgramData\\bunshin\\bin'"));
  assert.match(text, /DoNotExpandEnvironmentNames/);
  assert.match(text, /\.TrimEnd\('\\'\) -ine \$want/, 'compared without case and trailing backslash');
  assert.match(text, /\$rk\.SetValue\('Path', \(\$keep -join ';'\), \$rk\.GetValueKind\('Path'\)\)/);
  assert.match(text, /SendMessageTimeout\(\[IntPtr\] 0xffff, 0x1A, .*'Environment'/);
  assert.match(text, /\$out \+= 'path'/);
  // the new firewall record wins over the old field
  assert.match(text, /Remove-NetFirewallRule -Name 'bunshin-sshd'/);
  assert.doesNotMatch(text, /older-name/);
  // quoting of a recorded path
  assert.ok(text.includes("'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\it''s bunshin.lnk'"));
  // an sshd_config bunshin created is removed; the service goes back to stopped + Disabled
  assert.ok(text.includes("Remove-Item -LiteralPath 'C:\\ProgramData\\ssh\\sshd_config' -Force; $out += 'sshd_config'"));
  assert.match(text, /Stop-Service sshd -Force/);
  assert.match(text, /Set-Service sshd -StartupType 'Disabled'/);
  // pathAdded must be exactly true
  assert.doesNotMatch(script({ pathAdded: 'yes' }), /Session Manager/);
  assert.doesNotMatch(script({ pathAdded: false }), /Session Manager/);
});

// --- the engine's own state ------------------------------------------------------------------

function engineState(home) {
  const dirs = ENGINE_STATE_PATHS.map((rel) => path.join(home, rel));
  fs.mkdirSync(dirs[0], { recursive: true });
  fs.writeFileSync(path.join(dirs[0], 'claude_tool_call.log'), 'run rm -rf /data\n');
  fs.writeFileSync(path.join(dirs[0], 'tool-history.jsonl'), '{}\n');
  fs.mkdirSync(dirs[1], { recursive: true });
  fs.writeFileSync(path.join(dirs[1], 'fuzzy-search.log'), 'x\n');
  return dirs;
}

test('uninstall removes the engine state the install recorded as created, keeps and lists the rest', { skip }, async () => {
  const p = layout(path.join(env.root, 'eng1'));
  const [cfgDir, logDir] = engineState(p.home);
  // The engine install found the log directory already there (someone uses Desktop Commander
  // on their own) and recorded only the other one.
  fs.writeFileSync(path.join(p.root, 'engine', ENGINE_MARKER), JSON.stringify({ version: '0.3.4', lockSha256: null, stateCreated: [cfgDir] }));
  const report = await uninstall({ mcp: false });
  assert.ok(!fs.existsSync(cfgDir), 'the call log bunshin\'s engine wrote is gone');
  assert.ok(fs.existsSync(path.join(logDir, 'fuzzy-search.log')), 'what was there before stays');
  assert.ok(report.removed.some((x) => x.includes(cfgDir)));
  assert.ok(report.kept.some((x) => x.includes(logDir) && x.includes('之前就有')));
  assert.ok(!fs.existsSync(p.root));
  assert.deepEqual(report.warnings, []);
});

test('uninstall without an engine record removes no engine state and lists all of it as kept', { skip }, async () => {
  const p = layout(path.join(env.root, 'eng2'));
  const dirs = engineState(p.home);
  const report = await uninstall({ mcp: false });
  for (const d of dirs) {
    assert.ok(fs.existsSync(d), `${d} stays`);
    assert.ok(report.kept.some((x) => x.includes(d) && x.includes('没有安装记录')), `${d} is listed as kept`);
  }
  assert.ok(!report.removed.some((x) => x.includes('.claude-server-commander')));
  // a marker without the field is the same as no marker
  const report2 = { removed: [], kept: [], warnings: [] };
  removeEngineState({ version: '0.3.4' }, report2, { home: p.home });
  assert.equal(report2.removed.length, 0);
  assert.equal(report2.kept.length, 2);
  // with --keep-data the recorded state still goes: it is the engine's log, not bunshin's data
  const q = layout(path.join(env.root, 'eng3'));
  const [cfgDir, logDir] = engineState(q.home);
  fs.writeFileSync(path.join(q.root, 'engine', ENGINE_MARKER), JSON.stringify({ stateCreated: [cfgDir, logDir] }));
  const kept = await uninstall({ mcp: false, keepData: true });
  assert.ok(!fs.existsSync(cfgDir) && !fs.existsSync(logDir));
  assert.ok(fs.existsSync(path.join(q.bhome, 'keys', 'ai')));
  assert.equal(kept.removed.filter((x) => x.includes('.claude-server-commander')).length, 2);
});

test('only the known state paths are ever removed, whatever the record lists', { skip }, () => {
  const home = path.join(env.root, 'eng4', 'h');
  const precious = path.join(home, 'Documents');
  fs.mkdirSync(precious, { recursive: true });
  fs.writeFileSync(path.join(precious, 'thesis.txt'), 'x');
  const [cfgDir] = engineState(home);
  const report = { removed: [], kept: [], warnings: [] };
  removeEngineState({ stateCreated: [precious, home, '/', path.join(cfgDir, '..', 'Documents'), 42, cfgDir] }, report, { home });
  assert.ok(fs.existsSync(path.join(precious, 'thesis.txt')));
  assert.ok(!fs.existsSync(cfgDir));
  assert.equal(report.removed.length, 1);
  assert.equal(report.kept.length, 1);
});

// --- MCP registration and instruction blocks ------------------------------------------------

test('uninstall removes the instruction blocks and the Codex block when no client command is on PATH', { skip }, async () => {
  const p = layout(path.join(env.root, 'mcp1'));
  const claudeMd = path.join(p.home, '.claude', 'CLAUDE.md');
  const agentsMd = path.join(p.home, '.codex', 'AGENTS.md');
  const toml = path.join(p.home, '.codex', 'config.toml');
  const block = `${MD_BEGIN}\n${INSTRUCTIONS_ZH}\n${MD_END}\n`;
  fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
  fs.mkdirSync(path.dirname(agentsMd), { recursive: true });
  fs.writeFileSync(claudeMd, `# Mine\n\n${block}`);
  fs.writeFileSync(agentsMd, block);
  fs.writeFileSync(toml, `model = "o3"\n\n${CODEX_BEGIN}\n[mcp_servers.bunshin]\ncommand = "x"\n# <<< bunshin <<<\n`);
  const saved = { PATH: process.env.PATH };
  for (const k of ['BUNSHIN_CLAUDE_BIN', 'BUNSHIN_CLAUDE_MD', 'BUNSHIN_AGENTS_MD', 'BUNSHIN_CODEX_CONFIG', 'BUNSHIN_CLAUDE_JSON', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  // node and the system directories only: neither `claude` nor `codex` is found
  process.env.PATH = testPath();
  try {
    const report = await uninstall({});
    assert.equal(fs.readFileSync(claudeMd, 'utf8'), '# Mine\n', 'the CLAUDE.md block is gone, the rest stays');
    assert.equal(fs.readFileSync(agentsMd, 'utf8'), '');
    assert.equal(fs.readFileSync(toml, 'utf8'), 'model = "o3"\n');
    assert.ok(report.removed.some((x) => x.startsWith('MCP 注册和说明块') && x.includes('CLAUDE.md')), JSON.stringify(report));
    assert.deepEqual(report.warnings, []);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
