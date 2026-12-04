// `bunshin mcp register|unregister`: Codex config.toml block, Claude Code via a fake `claude`,
// instruction blocks in CLAUDE.md / AGENTS.md. Every path is redirected into a temp dir.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setupGatewayEnv, BIN } from './fixtures/gw-env.mjs';
import {
  setManagedBlock, codexBlockBody, gatewayCommand, CODEX_BEGIN, CODEX_END, MD_BEGIN, MD_END, INSTRUCTIONS_ZH,
  codexConfigPath, claudeMdPath, agentsMdPath, claudeJsonPath, claudeAddCommand, printableConfig, realFile,
} from '../src/cli/mcp.js';
import { testPath } from './fixtures/ops-helpers.mjs';
import { launcherPath } from '../src/core/platform.js';

const env = setupGatewayEnv('bt-gwmcp-');
after(() => env.cleanup());
const cfg = process.env.BUNSHIN_CODEX_CONFIG;
const claudeMd = process.env.BUNSHIN_CLAUDE_MD;
const agentsMd = process.env.BUNSHIN_AGENTS_MD;
const claudeJson = process.env.BUNSHIN_CLAUDE_JSON;
const claudeLog = process.env.FAKE_CLAUDE_LOG;
const run = (...args) => spawnSync(process.execPath, [BIN, 'mcp', ...args], { env: { ...process.env }, encoding: 'utf8', timeout: 30000 });

test('paths are redirected by the env overrides (tests never touch real files)', () => {
  assert.equal(codexConfigPath(), cfg);
  assert.equal(claudeMdPath(), claudeMd);
  assert.equal(agentsMdPath(), agentsMd);
  assert.equal(claudeJsonPath(), claudeJson);
  for (const p of [cfg, claudeMd, agentsMd, claudeJson]) assert.ok(p.startsWith(env.root), p);
});

test('setManagedBlock: append, replace in place, remove, keep CRLF and other lines', () => {
  const a = setManagedBlock('', 'B', 'E', 'x');
  assert.equal(a, 'B\nx\nE\n');
  const b = setManagedBlock('top\n', 'B', 'E', 'x');
  assert.equal(b, 'top\n\nB\nx\nE\n');
  assert.equal(setManagedBlock(b, 'B', 'E', 'x'), b);
  const c = setManagedBlock('top\nB\nold\nE\nbottom\n', 'B', 'E', 'new\nlines');
  assert.equal(c, 'top\nB\nnew\nlines\nE\nbottom\n');
  assert.equal(setManagedBlock(b, 'B', 'E', null), 'top\n');
  assert.equal(setManagedBlock('top\r\nB\r\nold\r\nE\r\n', 'B', 'E', 'n'), 'top\r\nB\r\nn\r\nE\r\n');
  assert.equal(setManagedBlock('\uFEFFB\nold\nE\n', 'B', 'E', 'n'), 'B\nn\nE\n');
  // two stale blocks collapse into one
  assert.equal(setManagedBlock('B\n1\nE\nmid\nB\n2\nE\n', 'B', 'E', 'n'), 'B\nn\nE\nmid\n');
});

test('codex block content', () => {
  const body = codexBlockBody({ command: '/opt/x y/bunshin', args: ['gateway'], env: {} });
  assert.equal(body, '[mcp_servers.bunshin]\ncommand = "/opt/x y/bunshin"\nargs = ["gateway"]\nstartup_timeout_sec = 30\ntool_timeout_sec = 900');
  const win = codexBlockBody({ command: 'C:\\node\\node.exe', args: ['C:\\b\\bunshin.mjs', 'gateway'], env: { BUNSHIN_ROOT: 'C:\\ProgramData\\bunshin' } });
  assert.match(win, /command = "C:\\\\node\\\\node.exe"/);
  assert.match(win, /args = \["C:\\\\b\\\\bunshin.mjs", "gateway"\]/);
  assert.match(win, /env = \{ BUNSHIN_ROOT = "C:\\\\ProgramData\\\\bunshin" \}/);
  if (process.platform !== 'win32') assert.deepEqual(gatewayCommand(), { command: launcherPath(), args: ['gateway'], env: {} });
});

test('register writes the codex block idempotently, registers claude, writes instructions', () => {
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  const userToml = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "other"\n';
  fs.writeFileSync(cfg, userToml);
  fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
  fs.writeFileSync(claudeMd, '# My rules\n\n- be brief\n');

  const r = run('register', '--claude', '--codex', '--instructions');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Claude Code：已注册 bunshin/);
  assert.match(r.stdout, /Codex：已写入/);

  const toml = fs.readFileSync(cfg, 'utf8');
  assert.ok(toml.startsWith(userToml), 'user content kept');
  assert.ok(toml.includes(`${CODEX_BEGIN}\n${codexBlockBody()}\n${CODEX_END}\n`));
  assert.equal(toml.match(/\[mcp_servers\.bunshin\]/g).length, 1);

  const md = fs.readFileSync(claudeMd, 'utf8');
  assert.ok(md.startsWith('# My rules\n\n- be brief\n'));
  assert.ok(md.includes(`${MD_BEGIN}\n${INSTRUCTIONS_ZH}\n${MD_END}\n`));
  const agents = fs.readFileSync(agentsMd, 'utf8');
  assert.equal(agents, `${MD_BEGIN}\n${INSTRUCTIONS_ZH}\n${MD_END}\n`);
  assert.match(INSTRUCTIONS_ZH, /优先使用 MCP 服务 `bunshin`/);
  assert.match(INSTRUCTIONS_ZH, /连续 3 次连接失败/);
  assert.match(INSTRUCTIONS_ZH, /desktop-commander-remote/);

  const calls = fs.readFileSync(claudeLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls[0], ['mcp', 'remove', '--scope', 'user', 'bunshin']);
  const cmd = gatewayCommand();
  assert.deepEqual(calls[1].slice(0, 5), ['mcp', 'add', '--scope', 'user', 'bunshin']);
  assert.deepEqual(calls[1].slice(calls[1].indexOf('--') + 1), [cmd.command, ...cmd.args]);
  const cj = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
  assert.equal(cj.mcpServers.bunshin.command, cmd.command);

  // second run: byte-identical files
  const before = [cfg, claudeMd, agentsMd].map((f) => fs.readFileSync(f, 'utf8'));
  const r2 = run('register', '--claude', '--codex', '--instructions');
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /Codex：已是最新/);
  assert.deepEqual([cfg, claudeMd, agentsMd].map((f) => fs.readFileSync(f, 'utf8')), before);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers).length, 1);
});

test('unregister removes exactly what register added', () => {
  const r = run('unregister', '--claude', '--codex');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(fs.readFileSync(cfg, 'utf8'), 'model = "o3"\n\n[mcp_servers.other]\ncommand = "other"\n');
  assert.equal(fs.readFileSync(claudeMd, 'utf8'), '# My rules\n\n- be brief\n');
  assert.equal(fs.readFileSync(agentsMd, 'utf8'), '');
  assert.deepEqual(JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers, {});
  const again = run('unregister', '--codex');
  assert.equal(again.status, 0);
  assert.match(again.stdout, /没有找到 bunshin 的配置/);
});

test('a foreign [mcp_servers.bunshin] table is not duplicated', () => {
  const text = '[mcp_servers.bunshin]\ncommand = "mine"\n';
  fs.writeFileSync(cfg, text);
  const r = run('register', '--codex');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /outside the bunshin block/);
  assert.equal(fs.readFileSync(cfg, 'utf8'), text);
});

test('a failing claude CLI is reported with exit code 1; codex still registered', () => {
  fs.writeFileSync(cfg, '');
  const r = spawnSync(process.execPath, [BIN, 'mcp', 'register', '--claude', '--codex'], {
    env: { ...process.env, BUNSHIN_CLAUDE_JSON: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Claude Code：注册失败/);
  assert.match(fs.readFileSync(cfg, 'utf8'), /\[mcp_servers\.bunshin\]/);
});

test('usage and unknown subcommand', () => {
  const u = run();
  assert.equal(u.status, 2);
  assert.match(u.stdout, /bunshin mcp register/);
  const x = run('frobnicate');
  assert.equal(x.status, 2);
});

/** The CLI with no claude command anywhere: not as an override, not on PATH, not in the home. */
const runNoClaude = (...args) => spawnSync(process.execPath, [BIN, 'mcp', ...args], {
  env: { ...process.env, BUNSHIN_CLAUDE_BIN: '', PATH: testPath() }, encoding: 'utf8', timeout: 30000,
});
const BLOCK = `${MD_BEGIN}\n${INSTRUCTIONS_ZH}\n${MD_END}\n`;

test('a symlinked CLAUDE.md / AGENTS.md / config.toml stays a link and its target gets the change', { skip: process.platform === 'win32' }, () => {
  // The files live in a dotfiles directory; the client's paths are links to them.
  const dot = path.join(env.root, 'dotfiles');
  fs.mkdirSync(dot, { recursive: true });
  const real = { md: path.join(dot, 'CLAUDE.md'), agents: path.join(dot, 'AGENTS.md'), toml: path.join(dot, 'codex-config.toml') };
  fs.writeFileSync(real.md, '# Dotfiles rules\n', { mode: 0o640 });
  fs.writeFileSync(real.toml, 'model = "o3"\n', { mode: 0o600 });
  for (const f of [claudeMd, agentsMd, cfg]) {
    fs.rmSync(f, { force: true });
    fs.mkdirSync(path.dirname(f), { recursive: true });
  }
  fs.symlinkSync(real.md, claudeMd);
  // a relative link to a file that does not exist yet
  fs.symlinkSync(path.relative(path.dirname(agentsMd), real.agents), agentsMd);
  fs.symlinkSync(real.toml, cfg);
  assert.equal(realFile(claudeMd), fs.realpathSync(real.md));
  assert.equal(realFile(agentsMd), real.agents);
  assert.equal(realFile(path.join(dot, 'plain.md')), path.join(dot, 'plain.md'));
  const isLink = (f) => fs.lstatSync(f).isSymbolicLink();

  let r = run('register', '--claude', '--codex', '--instructions');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  for (const f of [claudeMd, agentsMd, cfg]) assert.ok(isLink(f), `${path.basename(f)} is still a link`);
  assert.equal(fs.readFileSync(real.md, 'utf8'), `# Dotfiles rules\n\n${BLOCK}`, 'the dotfiles copy has the block');
  assert.equal(fs.statSync(real.md).mode & 0o777, 0o640, 'the target keeps its mode');
  assert.equal(fs.readFileSync(real.agents, 'utf8'), BLOCK, 'the missing target was created where the link points');
  assert.match(fs.readFileSync(real.toml, 'utf8'), /^model = "o3"\n\n# >>> bunshin >>>\n\[mcp_servers\.bunshin\]/);
  assert.equal(fs.statSync(real.toml).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dot).sort(), ['AGENTS.md', 'CLAUDE.md', 'codex-config.toml'], 'no temp file left next to the targets');

  r = run('unregister', '--claude', '--codex');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  for (const f of [claudeMd, agentsMd, cfg]) assert.ok(isLink(f), `${path.basename(f)} is still a link after unregister`);
  assert.equal(fs.readFileSync(real.md, 'utf8'), '# Dotfiles rules\n');
  assert.equal(fs.readFileSync(real.agents, 'utf8'), '');
  assert.equal(fs.readFileSync(real.toml, 'utf8'), 'model = "o3"\n');
  for (const f of [claudeMd, agentsMd, cfg]) fs.rmSync(f, { force: true });
});

test('register --print shows what another MCP client needs and changes no file', () => {
  for (const f of [claudeMd, agentsMd, cfg, claudeJson, claudeLog]) fs.rmSync(f, { force: true });
  const cmd = gatewayCommand();
  const r = run('register', '--print');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`命令: ${cmd.command}`));
  assert.ok(r.stdout.includes(`参数: ${cmd.args.join(' ')}`));
  const j = JSON.parse(run('register', '--print', '--json').stdout);
  assert.deepEqual(j, { mcpServers: { bunshin: { command: cmd.command, args: cmd.args, ...(Object.keys(cmd.env).length ? { env: cmd.env } : {}) } } });
  // the JSON in the text form is the same object
  assert.deepEqual(JSON.parse(/\{[\s\S]*\}/.exec(r.stdout)[0]), j);
  for (const f of [claudeMd, agentsMd, cfg, claudeJson, claudeLog]) assert.ok(!fs.existsSync(f), `${path.basename(f)} was not written and claude was not called`);
  // --print with other flags still only prints
  assert.equal(run('register', '--print', '--claude', '--codex', '--instructions').status, 0);
  assert.ok(!fs.existsSync(cfg) && !fs.existsSync(claudeMd));
  assert.equal(run('unregister', '--print').status, 2);
  assert.equal(run('register', '--json').status, 2);

  // Windows: node.exe with the dispatcher script and BUNSHIN_ROOT, because a client that starts
  // its server without a shell cannot start bunshin.cmd
  const win = printableConfig({ command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\ProgramData\\bunshin\\app\\bin\\bunshin.mjs', 'gateway'], env: { BUNSHIN_ROOT: 'C:\\ProgramData\\bunshin' } });
  assert.deepEqual(win.json.mcpServers.bunshin, {
    command: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['C:\\ProgramData\\bunshin\\app\\bin\\bunshin.mjs', 'gateway'],
    env: { BUNSHIN_ROOT: 'C:\\ProgramData\\bunshin' },
  });
  assert.ok(win.text.includes('环境变量: BUNSHIN_ROOT=C:\\ProgramData\\bunshin'));
  assert.doesNotMatch(win.text, /bunshin\.cmd/);
  assert.ok(printableConfig({ command: '/opt/bunshin/bin/bunshin', args: ['gateway'], env: {} }).text.includes('环境变量: （不需要）'));
});

test('register --instructions works without the claude command and says how to register by hand', { skip: process.platform === 'win32' }, () => {
  for (const f of [claudeMd, agentsMd, cfg, claudeJson, claudeLog]) fs.rmSync(f, { force: true });
  // asked for by name: the block is written, the registration is reported as not done
  let r = runNoClaude('register', '--claude', '--instructions');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /Claude Code：没有找到 claude 命令/);
  assert.ok(r.stdout.includes(`手动注册：${claudeAddCommand()}`));
  assert.match(claudeAddCommand(), /^claude mcp add --scope user bunshin -- \S+.* gateway$/);
  assert.match(r.stdout, /Claude Code 说明：已写入/);
  assert.equal(fs.readFileSync(claudeMd, 'utf8'), BLOCK);
  assert.ok(!fs.existsSync(claudeLog), 'no claude was run');

  // found only by its config directory (no flags, as the installers call it): a hint, exit 0
  fs.rmSync(claudeMd, { force: true });
  assert.ok(process.env.HOME.startsWith(env.root), 'the home directory used below is the temp one');
  fs.mkdirSync(path.join(process.env.HOME, '.claude'), { recursive: true });
  r = runNoClaude('register', '--instructions');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Claude Code：没有找到 claude 命令.*手动注册：claude mcp add/);
  assert.equal(fs.readFileSync(claudeMd, 'utf8'), BLOCK);
  assert.match(r.stdout, /Codex：已写入/, 'the Codex config directory exists from the other tests');

  // the "local" install of Claude Code is found without PATH
  const localBin = path.join(process.env.HOME, '.claude', 'local', 'claude');
  fs.mkdirSync(path.dirname(localBin), { recursive: true });
  fs.writeFileSync(localBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const { claudeBin } = JSON.parse(spawnSync(process.execPath, ['--input-type=module', '-e', `import { claudeBin } from ${JSON.stringify(new URL('../src/cli/mcp.js', import.meta.url).href)}; process.stdout.write(JSON.stringify({ claudeBin: claudeBin() }));`], {
    env: { ...process.env, BUNSHIN_CLAUDE_BIN: '', PATH: testPath() }, encoding: 'utf8',
  }).stdout);
  assert.equal(claudeBin, localBin);
  fs.rmSync(path.join(process.env.HOME, '.claude'), { recursive: true, force: true });
});

test('unregister removes the instruction blocks also when no client command is found', { skip: process.platform === 'win32' }, () => {
  for (const f of [claudeMd, agentsMd, cfg, claudeJson, claudeLog]) fs.rmSync(f, { force: true });
  fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
  fs.mkdirSync(path.dirname(agentsMd), { recursive: true });
  fs.writeFileSync(claudeMd, `# Mine\n\n${BLOCK}`);
  fs.writeFileSync(agentsMd, BLOCK);
  assert.equal(run('register', '--codex').status, 0);
  // no flags, no claude command, Claude never registered: both blocks and the Codex block go
  let r = runNoClaude('unregister');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(claudeMd, 'utf8'), '# Mine\n');
  assert.equal(fs.readFileSync(agentsMd, 'utf8'), '');
  assert.doesNotMatch(fs.readFileSync(cfg, 'utf8'), /bunshin/);
  assert.match(r.stdout, /Claude Code 说明：已从 .* 移除/);
  // nothing left: says so, exit 0
  r = runNoClaude('unregister');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /什么都没改/);

  // registered in Claude Code but the command is gone: the block still goes, and the leftover
  // registration is reported with the command to remove it
  assert.equal(run('register', '--claude', '--instructions').status, 0);
  assert.ok(JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers.bunshin);
  r = runNoClaude('unregister', '--claude', '--codex');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /注册还在。手动移除：claude mcp remove --scope user bunshin/);
  assert.ok(!fs.readFileSync(claudeMd, 'utf8').includes(MD_BEGIN));
  assert.equal(run('unregister', '--claude').status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers, {});
});
