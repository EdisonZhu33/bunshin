// End to end over the local transport with the REAL engine (Desktop Commander), opt-in:
//   BUNSHIN_TEST_ENGINE_DIR=<npm prefix with @wonderwhy-er/desktop-commander@0.3.4> node --test test/e2e-local.test.js
// The AI side is `bin/bunshin.mjs gateway` (an MCP server on stdio) in a temp BUNSHIN_HOME; the
// target is the real gate (`bin/bunshin.mjs gate --peer master --key ai`) spawned by the local
// transport. Flow: machines -> engine file tools and search -> run -> transfer local -> machine
// -> local (sha256) -> jobs -> path rules and protected paths -> manage with the admin key
// (unlockAdmin + openManage) -> authorized_keys block -> suspend -> the AI is refused.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { startGatewayProcess, text, pubLine } from './fixtures/gw-env.mjs';
import { initClient, readClientKeys, saveMachines, getMachine } from '../src/core/clientstore.js';
import { initGate, upsertPeer, getPeer } from '../src/core/gatestore.js';
import { syncAuthorizedKeys, BEGIN_MARKER, END_MARKER } from '../src/core/authkeys.js';
import { openManage, unlockAdmin } from '../src/core/manage-client.js';
import { oneShot } from '../src/core/ssh.js';

const ENGINE_DIR = process.env.BUNSHIN_TEST_ENGINE_DIR;
const skip = !ENGINE_DIR ? 'set BUNSHIN_TEST_ENGINE_DIR to run the real-engine end-to-end test' : process.platform === 'win32';
const PASS = 'correct horse battery staple';

let env;
let gw;
let work;
let unlocked;

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const block = () => {
  const t = fs.readFileSync(env.authKeys, 'utf8');
  return t.slice(t.indexOf(BEGIN_MARKER), t.indexOf(END_MARKER));
};

/** Call a tool through the gateway; assert success unless `expectError`. */
async function call(name, args, { expectError = false } = {}) {
  const r = await gw.call(name, args);
  if (expectError) assert.equal(r.isError, true, `${name} should fail: ${text(r)}`);
  else assert.ok(!r.isError, `${name} failed: ${text(r)}`);
  return text(r);
}

before(() => {
  if (skip) return;
  env = setupTempEnv('bt-e2e-');
  work = path.join(env.root, 'work');
  fs.mkdirSync(work, { recursive: true });
  // This machine as the master (client home with ai + admin key) and as the target (gate).
  initClient({ id: 'master', name: '主控', passphrase: PASS });
  initGate({ id: 'target1', name: '目标机' });
  const keys = readClientKeys();
  upsertPeer({ id: 'master', name: '主控', keys: { ai: keys.ai, admin: keys.admin }, caps: 'full+manage' });
  syncAuthorizedKeys();
  saveMachines({
    version: 1,
    machines: [{
      id: 'target1', name: '目标机', os: 'linux', transport: 'local',
      local: { peer: 'master', gateDir: env.gate, engineDir: path.resolve(ENGINE_DIR), home: env.bhome },
    }],
  });
  // The gateway gets only the temp tree: HOME/USERPROFILE and every BUNSHIN_* path.
  const gwEnv = { PATH: process.env.PATH, LANG: 'C.UTF-8', ...env.env, BUNSHIN_ENGINE_DIR: path.resolve(ENGINE_DIR) };
  gw = startGatewayProcess(gwEnv);
});

after(async () => {
  if (skip) return;
  await unlocked?.close();
  if (gw) await gw.stop();
  env.cleanup();
});

test('tools/list: gateway tools and every gate tool with a machine argument', { skip }, async () => {
  const init = await gw.client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
  assert.equal(init.serverInfo.name, 'bunshin');
  gw.client.notify('notifications/initialized');
  const { tools } = await gw.client.request('tools/list', {});
  const names = tools.map((t) => t.name);
  for (const n of ['machines', 'transfer', 'run', 'job_start', 'read_file', 'start_search']) assert.ok(names.includes(n), n);
  const rf = tools.find((t) => t.name === 'read_file');
  assert.equal(rf.inputSchema.required[0], 'machine');
  assert.match(rf.inputSchema.properties.machine.description, /target1 \(目标机\)/);
  assert.doesNotMatch(JSON.stringify(tools), /🐳|Container: /, 'no host-specific engine guidance');
});

test('machines: online, caps and notes', { skip }, async () => {
  const t = await call('machines', { refresh: true });
  assert.match(t, /target1/);
  assert.match(t, /online via local transport/);
  assert.match(t, /Linux/, 'notes are shown');
});

test('engine tools: write_file, read_file, list_directory, start_search', { skip }, async () => {
  const f = path.join(work, 'hello.txt');
  await call('write_file', { machine: 'target1', path: f, content: 'line one\nneedle here\n' });
  assert.equal(fs.readFileSync(f, 'utf8'), 'line one\nneedle here\n');
  const read = await call('read_file', { machine: 'target1', path: f });
  assert.match(read, /needle here/);
  fs.mkdirSync(path.join(work, 'sub'));
  fs.writeFileSync(path.join(work, 'sub', 'deep.txt'), 'needle deep\n');
  const ls = await call('list_directory', { machine: 'target1', path: work });
  assert.match(ls, /\[FILE\] hello\.txt/);
  assert.match(ls, /\[DIR\] sub/);
  const s = await call('start_search', { machine: 'target1', path: work, pattern: 'needle', searchType: 'content' });
  let found = s;
  const sid = /session[^\n]*?([A-Za-z0-9_-]{6,})/i.exec(s)?.[1] || /search_[A-Za-z0-9_-]+/.exec(s)?.[0];
  for (let i = 0; i < 20 && !/deep\.txt/.test(found) && sid; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const more = await gw.call('get_more_search_results', { machine: 'target1', sessionId: sid });
    found += '\n' + text(more);
  }
  assert.match(found, /hello\.txt/, found);
  assert.match(found, /deep\.txt/, found);
});

test('run: output, exit code and stderr', { skip }, async () => {
  const t = await call('run', { machine: 'target1', command: 'echo out-$((6*7)); echo oops >&2; exit 3' });
  assert.match(t, /^exit=3 \(\d+ ms\)\nout-42/);
  assert.match(t, /\[stderr\][\s\S]*oops/);
});

test('transfer: local -> machine -> local keeps every byte', { skip }, async () => {
  const data = crypto.randomBytes(3 * 1024 * 1024 + 123);
  const src = path.join(env.root, 'src.bin');
  fs.writeFileSync(src, data);
  const remote = path.join(work, 'xfer', 'copy.bin');
  const up = await call('transfer', { from: `local:${src}`, to: `target1:${remote}` });
  assert.match(up, /sha256 verified/);
  assert.equal(sha(fs.readFileSync(remote)), sha(data));
  const back = path.join(env.root, 'back.bin');
  const down = await call('transfer', { from: `target1:${remote}`, to: `local:${back}` });
  assert.match(down, /sha256 verified/);
  assert.equal(sha(fs.readFileSync(back)), sha(data));
  // an existing destination is not overwritten without overwrite:true
  const again = await call('transfer', { from: `local:${src}`, to: `target1:${remote}` }, { expectError: true });
  assert.match(again, /exists/);
});

test('jobs: job_start survives the call, job_output shows output and exit', { skip }, async () => {
  const t = await call('job_start', { machine: 'target1', command: 'echo job-begin; sleep 0.3; echo job-end', name: 'e2e' });
  const id = /Started job (\S+)/.exec(t)?.[1];
  assert.ok(id, t);
  let out = '';
  for (let i = 0; i < 40; i++) {
    out = await call('job_output', { machine: 'target1', id });
    if (/job-end/.test(out) && /exit|finished/i.test(out)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.match(out, /job-begin\njob-end/);
  assert.match(out, /exit(ed)?[ =]0|finished/i);
  const list = await call('job_list', { machine: 'target1' });
  assert.match(list, new RegExp(id));
});

test('protected paths are refused for file tools, transfer and listings', { skip }, async () => {
  const ak = await call('read_file', { machine: 'target1', path: env.authKeys }, { expectError: true });
  assert.match(ak, /protected/i);
  // bunshin's own files have their own refusal, whatever the protection switches say
  const peers = await call('write_file', { machine: 'target1', path: path.join(env.gate, 'peers.json'), content: '{}' }, { expectError: true });
  assert.match(peers, /peers\.json belongs to bunshin itself and cannot be written through bunshin tools/);
  // the engine's own log of every call's arguments
  const dc = await call('read_file', { machine: 'target1', path: path.join(env.home, '.claude-server-commander', 'claude_tool_call.log') }, { expectError: true });
  assert.match(dc, /protected/i);
  const x = await call('transfer', { from: `target1:${path.join(env.bhome, 'keys', 'ai')}`, to: `local:${path.join(env.root, 'stolen')}` }, { expectError: true });
  assert.match(x, /belongs to bunshin itself and cannot be read through bunshin tools/);
  assert.ok(!fs.existsSync(path.join(env.root, 'stolen')));
  assert.ok(!fs.existsSync(path.join(env.root, 'stolen.bunshin-part')));
  const home = await call('list_directory', { machine: 'target1', path: env.home });
  assert.doesNotMatch(home, /\.bunshin|\.ssh/);
});

test('manage with the admin key: peers.upsert rewrites the authorized_keys block; path rules apply at once', { skip }, async () => {
  assert.ok(block().includes('--peer master --key ai'));
  assert.ok(!block().includes('--peer laptop'));
  unlocked = await unlockAdmin(PASS);
  await assert.rejects(unlockAdmin('wrong passphrase'));
  const m = await openManage(getMachine('target1'), { agentSock: unlocked.sock });
  try {
    const info = await m.call('info');
    assert.equal(info.machineId, 'target1');
    const laptop = await m.call('peers.upsert', { peer: { id: 'laptop', name: 'laptop', keys: { ai: pubLine('bunshin:laptop:ai') }, caps: 'readonly' } });
    assert.equal(laptop.caps.read, 'auto');
    assert.match(block(), /restrict,command="[^"]* gate --peer laptop --key ai(?: --fp \S+)?" ssh-ed25519 \S+ bunshin:laptop:ai/);
    const allowed = path.join(work, 'allowed');
    fs.mkdirSync(allowed);
    await m.call('peers.upsert', { peer: { id: 'master', paths: { write: [allowed] } } });
    // The AI's live gate session re-reads the permission list on its next call.
    const out = await call('write_file', { machine: 'target1', path: path.join(work, 'outside.txt'), content: 'x' }, { expectError: true });
    assert.match(out, /Permission denied|not (in|inside)|allowed/i);
    await call('write_file', { machine: 'target1', path: path.join(allowed, 'ok.txt'), content: 'ok' });
    // The denial is in the audit log, readable through manage.
    const logs = await m.call('logs.query', { peer: 'master', limit: 50 });
    assert.ok(logs.some((e) => e.tool === 'write_file' && e.ok === false));
    // The ai key (what the AI holds) cannot open a manage session at all.
    const refused = await oneShot(getMachine('target1'), 'manage', null, { key: 'ai' });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /manage needs the admin key/);
    // Losing the last manager needs force.
    await assert.rejects(m.call('peers.upsert', { peer: { id: 'master', suspended: true } }), /force/);
    const sus = await m.call('peers.upsert', { peer: { id: 'master', suspended: true }, force: true });
    assert.equal(sus.suspended, true);
  } finally {
    m.close();
  }
  assert.equal(getPeer('master').suspended, true);
  assert.ok(!block().includes('--peer master'), 'suspended peers get no authorized_keys line');
  assert.ok(block().includes('--peer laptop'));
});

test('after suspend the AI gets a permission message, not a connection error', { skip }, async () => {
  // the open session ends at its next call ...
  const first = await call('run', { machine: 'target1', command: 'echo hi' }, { expectError: true });
  assert.match(first, /suspended/);
  assert.doesNotMatch(first, /Cannot reach/);
  // ... and a new connection is refused at the door with the same reason.
  const second = await call('read_file', { machine: 'target1', path: path.join(work, 'hello.txt') }, { expectError: true });
  assert.match(second, /suspended/);
  assert.doesNotMatch(second, /Cannot reach|desktop-commander-remote/);
  const machines = await call('machines', { refresh: true });
  assert.match(machines, /suspended/);
});
