import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { parseArgs, parseDuration, parseCaps, formatTable, displayWidth, fail, promptPassphrase } from '../src/cli/util.js';
import { presetCaps } from '../src/core/policy.js';
import { VERSION, ENGINE } from '../src/core/version.js';
import { NODE_MIN, nodeTooOld, nodeWarning, shouldWarnNode } from '../src/cli/node-check.js';
import { HELP, SECTIONS, helpText } from '../src/cli/help.js';

const env = setupTempEnv('bt-cli-');
after(() => env.cleanup());
const bin = fileURLToPath(new URL('../bin/bunshin.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ...env.env }, encoding: 'utf8', timeout: 20000 });

test('parseArgs: options, positionals, rest after --', () => {
  const r = parseArgs(['add', 'gpu1', '--caps', 'full', '-n', 'x', '--', 'ls', '-la'], { caps: { type: 'string' }, name: { type: 'string', short: 'n' } });
  assert.deepEqual(r.values, { caps: 'full', name: 'x' });
  assert.deepEqual(r.positionals, ['add', 'gpu1', 'ls', '-la']);
  assert.deepEqual(r.rest, ['ls', '-la']);
  const w = parseArgs(['--grant', 'a:full', '--grant', 'b:readonly'], { options: { grant: { type: 'string', multiple: true } } });
  assert.deepEqual(w.values.grant, ['a:full', 'b:readonly']);
  assert.throws(() => parseArgs(['--nope'], {}), (e) => e.exitCode === 2 && /nope/.test(e.message));
});

test('parseDuration', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  assert.equal(parseDuration('30m', { now }).toISOString(), '2026-12-03T12:30:00.000Z');
  assert.equal(parseDuration('2h', { now }).toISOString(), '2026-12-03T14:00:00.000Z');
  assert.equal(parseDuration('7d', { now }).toISOString(), '2026-12-10T12:00:00.000Z');
  assert.equal(parseDuration('1d12h', { now }).toISOString(), '2026-12-05T00:00:00.000Z');
  assert.equal(parseDuration('90s', { now }).toISOString(), '2026-12-03T12:01:30.000Z');
  assert.equal(parseDuration('2026-12-31T18:00:00Z', { now }).toISOString(), '2026-12-31T18:00:00.000Z');
  assert.throws(() => parseDuration('soon'), /Invalid duration/);
  assert.throws(() => parseDuration(''), /Empty/);
});

test('parseDuration: digits need a unit, a date alone is local midnight, the past is refused', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  // "30" used to be parsed as a date in some year; it is neither a duration nor a time
  for (const bare of ['30', '7', '600', '1.5', '-5', '+3']) {
    assert.throws(() => parseDuration(bare, { now }), (e) => /has no unit/.test(e.message) && e.exitCode === 1, bare);
  }
  assert.match((() => { try { parseDuration('30', { now }); } catch (e) { return e.message; } return ''; })(), /30m, 30h or 30d/);
  // date only: midnight where the person is, not UTC midnight
  assert.equal(parseDuration('2026-12-31', { now }).getTime(), new Date(2026, 11, 31, 0, 0, 0).getTime());
  assert.equal(parseDuration('2027-01-01', { now }).getTime(), new Date(2027, 0, 1).getTime());
  assert.throws(() => parseDuration('2026-02-30', { now }), /Invalid duration or time/);
  assert.throws(() => parseDuration('2026-13-01', { now }), /Invalid duration or time/);
  // date and time without a zone is local time, with a zone it is that instant
  assert.equal(parseDuration('2026-12-31T18:00', { now }).getTime(), new Date(2026, 11, 31, 18, 0).getTime());
  assert.equal(parseDuration('2026-12-31T18:00:00+08:00', { now }).toISOString(), '2026-12-31T10:00:00.000Z');
  // an expiry in the past would lock the peer out at once
  assert.throws(() => parseDuration('2026-12-03T11:59:59Z', { now }), /is in the past/);
  assert.throws(() => parseDuration('2020-01-01', { now }), /is in the past/);
  assert.equal(parseDuration('2020-01-01', { now, allowPast: true }).getTime(), new Date(2020, 0, 1).getTime());
  assert.equal(parseDuration('2026-12-03T11:59:59Z', { now, allowPast: true }).toISOString(), '2026-12-03T11:59:59.000Z');
  // relative forms are never "past", also from the epoch (callers that want a length)
  assert.equal(parseDuration('10m', { now: 0 }).getTime(), 600000);
  assert.equal(parseDuration('1w', { now }).toISOString(), '2026-12-10T12:00:00.000Z');
});

test('peer set refuses a bare number and a past time for --expires / --until', () => {
  assert.equal(run('gate', 'init', '--id', 'tgate').status, 0);
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl alice@example';
  assert.equal(run('peer', 'add', 'alice', '--ai-key', key, '--caps', 'full').status, 0);
  let r = run('peer', 'set', 'alice', '--expires', '30');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /"30" has no unit/);
  r = run('peer', 'set', 'alice', '--until', 'write=2');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /"2" has no unit/);
  r = run('peer', 'set', 'alice', '--expires', '2020-01-01');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is in the past/);
  const peers = JSON.parse(fs.readFileSync(path.join(env.gate, 'peers.json'), 'utf8')).peers;
  assert.equal(peers[0].expires ?? null, null, 'nothing was changed');
  assert.equal(run('peer', 'set', 'alice', '--expires', '30m').status, 0);
});

test('parseCaps', () => {
  assert.deepEqual(parseCaps('full'), presetCaps('full'));
  assert.deepEqual(parseCaps('read=auto, run=confirm'), { read: 'auto', run: 'confirm' });
  assert.deepEqual(parseCaps('readonly,run=auto'), { ...presetCaps('readonly'), run: 'auto' });
  assert.throws(() => parseCaps('fly=auto'), /Unknown capability/);
  assert.throws(() => parseCaps('read=maybe'), /Invalid mode/);
  assert.throws(() => parseCaps('read=auto,full'), /must come first/);
  assert.throws(() => parseCaps('superuser'), /Unknown preset/);
});

test('formatTable aligns CJK text', () => {
  assert.equal(displayWidth('ab'), 2);
  assert.equal(displayWidth('实验室'), 6);
  const t = formatTable([{ id: 'gpu1', name: '实验室 GPU' }, { id: 'win', name: 'Windows' }], [{ key: 'id', title: 'ID' }, { key: 'name', title: '名称' }]);
  const lines = t.split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0], 'ID    名称');
  assert.equal(lines[1], 'gpu1  实验室 GPU');
  assert.equal(lines[2], 'win   Windows');
  assert.equal(formatTable([{ a: 1, b: null }]), 'a  b\n1');
});

test('fail carries an exit code', () => {
  assert.throws(() => fail('nope', 3), (e) => e.message === 'nope' && e.exitCode === 3);
  assert.throws(() => fail('x'), (e) => e.exitCode === 1);
});

test('promptPassphrase from env', async () => {
  process.env.BUNSHIN_PASSPHRASE = 'from-env';
  assert.equal(await promptPassphrase(), 'from-env');
  process.env.MY_PW = 'custom';
  assert.equal(await promptPassphrase({ envVar: 'MY_PW' }), 'custom');
  await assert.rejects(promptPassphrase({ envVar: 'MISSING_PW_VAR' }), /MISSING_PW_VAR is not set/);
  delete process.env.BUNSHIN_PASSPHRASE;
  if (!process.stdin.isTTY) await assert.rejects(promptPassphrase(), /No passphrase/);
});

test('dispatcher: version, unknown command, no args', () => {
  const v = run('version');
  assert.equal(v.status, 0);
  assert.equal(v.stdout.split('\n')[0], `bunshin ${VERSION}`);
  assert.ok(v.stdout.includes(`${ENGINE.pkg}@${ENGINE.version}`));
  const j = JSON.parse(run('version', '--json').stdout);
  assert.equal(j.version, VERSION);
  assert.equal(run('--version').status, 0);
  const u = run('frobnicate');
  assert.equal(u.status, 1);
  assert.equal(u.stdout, '');
  assert.match(u.stderr, /unknown command "frobnicate"/);
  assert.match(u.stderr, /用法/);
  const n = run();
  assert.equal(n.status, 1);
  assert.equal(n.stdout, '');
  const bad = run('version', '--bogus');
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^bunshin: .*bogus/);
});

test('dispatcher: a non-zero exit waits for piped stdout to drain; errors carry exitCode', async () => {
  // The dispatcher next to fake command modules (same bin/ + src/cli/ layout as the repo).
  const dir = path.join(env.root, 'disp');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'cli'), { recursive: true });
  fs.copyFileSync(bin, path.join(dir, 'bin', 'bunshin.mjs'));
  // `run`: 4 MB of output, a handle that keeps the loop alive, remote command failed (exit 3)
  fs.writeFileSync(path.join(dir, 'src', 'cli', 'run.js'), `export async function main() {
  const line = 'x'.repeat(1023) + '\\n';
  for (let i = 0; i < 4096; i++) process.stdout.write(line);
  setInterval(() => {}, 1000);
  return 3;
}
`);
  fs.writeFileSync(path.join(dir, 'src', 'cli', 'init.js'), `export async function main() { const e = new Error('cannot init'); e.exitCode = 4; throw e; }\n`);
  const child = spawn(process.execPath, [path.join(dir, 'bin', 'bunshin.mjs'), 'run'], { env: { ...process.env, ...env.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((r) => setTimeout(r, 500)); // a slow reader: the pipe stays full meanwhile
  let n = 0;
  child.stdout.on('data', (d) => { n += d.length; });
  const code = await new Promise((r) => child.once('close', r));
  assert.equal(code, 3);
  assert.equal(n, 4096 * 1024);
  const e = spawnSync(process.execPath, [path.join(dir, 'bin', 'bunshin.mjs'), 'init'], { env: { ...process.env, ...env.env }, encoding: 'utf8', timeout: 20000 });
  assert.equal(e.status, 4);
  assert.equal(e.stdout, '');
  assert.equal(e.stderr, 'bunshin: cannot init\n');
});

test('Node check: older than 22.12.0 is old; it only ever warns a person at a terminal', () => {
  assert.equal(NODE_MIN, '22.12.0');
  assert.equal(nodeTooOld('20.11.0'), true);
  assert.equal(nodeTooOld('22.11.0'), true);
  assert.equal(nodeTooOld('v22.11.9'), true);
  assert.equal(nodeTooOld('22.12.0'), false);
  assert.equal(nodeTooOld('v22.12.0'), false);
  assert.equal(nodeTooOld('24.1.0'), false);
  assert.equal(nodeTooOld('26.13.0'), false);
  assert.equal(nodeTooOld('not a version'), false, 'no guess: unknown counts as fine');
  assert.equal(nodeWarning('20.11.0'), 'bunshin: Node 20.11.0 is older than 22.12; the tool engine needs 22.12 or newer. Re-run the installer to get it.');
  assert.equal(shouldWarnNode('doctor', { isTTY: true, version: '20.11.0' }), true);
  assert.equal(shouldWarnNode('doctor', { isTTY: false, version: '20.11.0' }), false, 'a script reading stderr gets nothing new');
  assert.equal(shouldWarnNode('doctor', { isTTY: true, version: '22.12.0' }), false);
  // stdout is a protocol and stderr is shown as the failure reason: never for these
  for (const cmd of ['gate', 'gateway', 'relay-pipe']) assert.equal(shouldWarnNode(cmd, { isTTY: true, version: '20.11.0' }), false, cmd);
});

test('an old Node never stops or adds output to gate, gateway and relay-pipe (nor to any command off a terminal)', async () => {
  const old = { BUNSHIN_FAKE_NODE_VERSION: '20.11.0' };
  const runWith = (extra, args, opts = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ...env.env, ...extra }, encoding: 'utf8', timeout: 20000, ...opts });
  const same = (args, opts) => {
    const a = runWith({}, args, opts);
    const b = runWith(old, args, opts);
    assert.equal(b.status, a.status, args.join(' '));
    assert.equal(b.stdout, a.stdout, `stdout of ${args.join(' ')}`);
    assert.equal(b.stderr, a.stderr, `stderr of ${args.join(' ')}`);
    return b;
  };
  // the forced command of an ssh connection: an unknown peer is refused by the gate as usual
  const g = same(['gate', '--peer', 'nobody', '--key', 'ai'], { env: { ...process.env, ...env.env, ...old, SSH_ORIGINAL_COMMAND: 'bunshin hello' } });
  assert.doesNotMatch(g.stdout + g.stderr, /older than 22\.12/);
  assert.notEqual(g.status, null);
  // relay-pipe: its own refusal, nothing else
  const r = same(['relay-pipe', 'nosuch', '192.0.2.10', '22']);
  assert.equal(r.status, 255);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, 'bunshin relay: relay machine "nosuch" is not in machines.json\n');
  // gateway: answers initialize and ends with its stdin; only protocol on stdout
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n';
  const gw = runWith(old, ['gateway'], { input: init });
  assert.equal(gw.status, 0, gw.stderr);
  const lines = gw.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).id, 1);
  assert.doesNotMatch(gw.stderr, /older than 22\.12/);
  // any other command keeps working too; off a terminal it prints nothing extra
  const v = same(['version']);
  assert.equal(v.status, 0);
  assert.equal(v.stderr, '');
});

test('the dispatcher gives every command of one invocation the same operation id, but not the gate', () => {
  const dir = path.join(env.root, 'opid');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'cli'), { recursive: true });
  fs.copyFileSync(bin, path.join(dir, 'bin', 'bunshin.mjs'));
  const show = `export async function main() { process.stdout.write(String(process.env.BUNSHIN_OP ?? '')); return 0; }\n`;
  for (const name of ['cp', 'gate', 'relay-pipe']) fs.writeFileSync(path.join(dir, 'src', 'cli', `${name}.js`), show);
  const call = (cmd, extra = {}) => {
    const e = { ...process.env, ...env.env, ...extra };
    if (!('BUNSHIN_OP' in extra)) delete e.BUNSHIN_OP;
    return spawnSync(process.execPath, [path.join(dir, 'bin', 'bunshin.mjs'), cmd], { env: e, encoding: 'utf8', timeout: 20000 }).stdout;
  };
  const a = call('cp');
  assert.match(a, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(call('cp'), a, 'a new id per invocation');
  assert.equal(call('cp', { BUNSHIN_OP: 'AAAAAAAAAAAAAAAAAAAAAA' }), 'AAAAAAAAAAAAAAAAAAAAAA', 'an id from the parent (the gateway) is kept');
  assert.match(call('relay-pipe'), /^[A-Za-z0-9_-]{22}$/);
  // commands a gate runs for a peer inherit its environment: each is an operation of its own
  assert.equal(call('gate'), '');
});

test('help: every option a command accepts is in its help text', async () => {
  const mods = {};
  for (const name of ['version', 'init', 'gate', 'peer', 'machine', 'hello', 'status', 'doctor', 'logs', 'run', 'cp', 'forward', 'push', 'pair', 'manage', 'mcp', 'engine', 'update', 'backup', 'restore', 'uninstall']) {
    mods[name] = await import(`../src/cli/${name}.js`);
  }
  let checked = 0;
  for (const [name, mod] of Object.entries(mods)) {
    assert.ok(mod.OPTIONS && typeof mod.OPTIONS === 'object', `${name}.js exports its option table`);
    const text = SECTIONS[name];
    assert.ok(text, `help has a section for ${name}`);
    // gate.js keeps one table per subcommand
    const tables = name === 'gate' ? Object.values(mod.OPTIONS) : [mod.OPTIONS];
    for (const table of tables) {
      for (const [opt, def] of Object.entries(table)) {
        const long = new RegExp(`(^|[^A-Za-z0-9-])--${opt}(?![A-Za-z0-9-])`);
        assert.match(text, long, `${name}: --${opt} is missing from the help text`);
        if (def.short) assert.match(text, new RegExp(`(^|[^A-Za-z0-9-])-${def.short}(?![A-Za-z0-9-])`), `${name}: -${def.short} is missing from the help text`);
        checked++;
      }
    }
  }
  assert.ok(checked > 80, `${checked} options checked`);
  // the flags the README reference used to leave out
  for (const flag of ['--timeout', '--session', '--shell', '--cwd']) assert.ok(SECTIONS.run.includes(flag));
  for (const flag of ['--sync', '--no-resume', '--overwrite', '--no-verify', '-q']) assert.ok(SECTIONS.cp.includes(flag));
  for (const flag of ['--bundle', '--machine', '--rollback', '--no-engine', '--auto']) assert.ok(SECTIONS.update.includes(flag));
  assert.ok(HELP.includes(SECTIONS.run) && HELP.includes(SECTIONS.logs));
  assert.equal(helpText('nosuch'), HELP);
});

test('help command: whole reference, one command, unknown command', () => {
  const all = run('--help');
  assert.equal(all.status, 0);
  assert.equal(all.stdout, HELP);
  assert.equal(all.stderr, '');
  assert.equal(run('help').stdout, HELP);
  const one = run('help', 'cp');
  assert.equal(one.status, 0);
  assert.ok(one.stdout.includes(SECTIONS.cp));
  assert.ok(!one.stdout.includes(SECTIONS.run));
  const bad = run('help', 'frobnicate');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /frobnicate/);
  // `<command> --help` is that command's section (nothing is run)
  for (const flag of ['--help', '-h']) {
    const h = run('update', flag);
    assert.equal(h.status, 0, h.stderr);
    assert.equal(h.stdout, one.stdout.replace(SECTIONS.cp, SECTIONS.update));
    assert.equal(h.stderr, '');
  }
  assert.ok(run('run', '--help').stdout.includes('--session'));
  assert.match(run('machine', '--help').stdout, /bunshin machine admin-key/, 'commands with their own usage keep it');
  // the reference names every command a person can run
  const src = fs.readFileSync(bin, 'utf8');
  const commands = /const COMMANDS = \[([^\]]+)\]/.exec(src)[1].match(/'([a-z-]+)'/g).map((x) => x.slice(1, -1));
  assert.ok(commands.includes('logs'));
  for (const c of commands) {
    if (c === 'relay-pipe') continue;
    assert.ok(SECTIONS[c], `help section for ${c}`);
  }
});
