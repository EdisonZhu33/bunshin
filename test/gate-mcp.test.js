import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { gateEnv, teardown, newKeyLine, oneLine, McpClient, spawnGate, alive, waitFor, readAudit, sleep } from './fixtures/gate-harness.mjs';
import { loadGate, saveGate, upsertPeer, writeNotes } from '../src/core/gatestore.js';
import { launcherPath } from '../src/core/platform.js';
import { jsonLine, lineReader } from '../src/core/jsonl.js';

const env = gateEnv('bt-gmcp-');
after(async () => {
  await teardown(env.gate);
  env.cleanup();
});

const peer = (id, caps, extra = {}) => upsertPeer({ id, keys: { ai: newKeyLine(id) }, caps, ...extra });
peer('alice', 'full');
peer('ro', 'readonly');
peer('nocaps', 'none');

test('hello: identity, effective caps and notes; a missing command means hello', async () => {
  for (const opts of [{ peer: 'alice' }, { peer: 'alice', mode: 'hello' }]) {
    const r = await oneLine(opts);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.reply.ok, true);
    assert.equal(r.reply.machineId, 'box');
    assert.equal(r.reply.name, 'Box');
    assert.equal(r.reply.peer, 'alice');
    assert.equal(r.reply.engineVersion, '0.3.4');
    assert.equal(r.reply.caps.run, 'auto');
    assert.equal(r.reply.caps.manage, 'deny');
    assert.equal(r.reply.caps.screen, process.platform === 'win32' ? 'auto' : 'deny');
    assert.match(r.reply.notes, /run/);
    assert.deepEqual(r.reply.features, { protect: true, auditLog: true, confirmTimeoutSec: 60, notify: true, autoUpdate: false });
    assert.equal(r.reply.desktop.available, false);
    // additions for the gateway: the gate's own elevation (Windows only), its Node and what it can do
    assert.deepEqual(r.reply.service, { elevated: process.platform === 'win32' ? r.reply.service.elevated : null });
    assert.equal(r.reply.node, process.version);
    for (const s of ['keepalive', 'op', 'confirm-signal', 'fp', 'notes-init', 'accessor', 'xfer-length']) assert.ok(r.reply.supports.includes(s), s);
    assert.equal(r.reply.supports.includes('autoupdate'), process.platform !== 'win32');
  }
  const audit = readAudit(env.gate);
  assert.ok(audit.some((e) => e.peer === 'alice' && e.tool === 'hello' && e.decision === 'auto'));
});

test('hello: desktop.hint says why no helper is usable, only where a helper can exist (gate-c round 4)', async () => {
  // Off Windows (no test hook): no hint key at all.
  const plain = await oneLine({ peer: 'alice' });
  assert.equal(plain.code, 0, plain.stderr);
  if (process.platform !== 'win32') assert.ok(!('hint' in plain.reply.desktop), JSON.stringify(plain.reply.desktop));
  // A machine that can have a helper (the hook stands in for Windows) and has no helper record:
  // the text a desktop tool fails with, naming this machine.
  const r = await oneLine({ peer: 'alice', env: { BUNSHIN_DESKTOP_ANY_OS: '1' } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.reply.desktop.available, false);
  assert.equal(r.reply.desktop.hint, 'The desktop helper is not running on box (is a user logged in?)');
});

test('entry: unknown/suspended/expired peers, key kinds, bad commands', async () => {
  peer('sus', 'full', { suspended: true });
  peer('old', 'full', { expires: '2020-01-01T00:00:00Z' });
  upsertPeer({ id: 'boss', keys: { ai: newKeyLine('boss-ai'), admin: newKeyLine('boss-admin') }, caps: 'full+manage' });
  const cases = [
    [{ peer: 'nobody' }, 3, /not allowed/],
    [{ peer: 'sus' }, 3, /suspended/],
    [{ peer: 'old' }, 3, /expired/],
    [{ peer: 'alice', key: 'admin' }, 3, /admin key of alice is not registered/],
    [{ peer: 'alice', raw: 'ls -la' }, 2, /Unknown command/],
    [{ peer: 'alice', raw: 'bunshin fly' }, 2, /Unknown mode "fly"/],
    [{ peer: 'alice', raw: 'bunshin get !!notb64' }, 2, /Invalid argument encoding/],
    [{ peer: 'alice', mode: 'manage' }, 3, /manage needs the admin key/],
    [{ peer: 'boss', key: 'admin', mode: 'mcp' }, 3, /only for manage and hello/],
  ];
  for (const [opts, code, re] of cases) {
    const r = await oneLine(opts);
    assert.equal(r.code, code, `${JSON.stringify(opts)} -> ${r.text} ${r.stderr}`);
    assert.equal(r.reply?.ok, false);
    assert.match(r.reply.error, re);
  }
  const ok = await oneLine({ peer: 'boss', key: 'admin', mode: 'hello' });
  assert.equal(ok.code, 0);
  assert.equal(ok.reply.caps.manage, 'auto');
  assert.ok(readAudit(env.gate).some((e) => e.peer === 'sus' && e.decision === 'deny' && /suspended/.test(e.error)));
});

test('tools/list follows the peer\'s capabilities', async () => {
  const names = async (id) => {
    const c = await McpClient.open({ peer: id });
    const init = await c.rpc.request('ping', {});
    assert.deepEqual(init, {});
    const list = (await c.tools()).map((t) => t.name);
    await c.close();
    return list;
  };
  const full = await names('alice');
  for (const n of ['read_file', 'write_file', 'start_process', 'run', 'job_start', 'run_output', 'notes_set', 'status']) assert.ok(full.includes(n), n);
  assert.ok(!full.includes('give_feedback_to_desktop_commander'));
  if (process.platform !== 'win32') for (const n of ['screenshot', 'input', 'clipboard', 'notify', 'desktop_windows']) assert.ok(!full.includes(n), n);
  const ro = await names('ro');
  for (const n of ['read_file', 'read_multiple_files', 'list_directory', 'start_search', 'get_file_info', 'notes_get', 'status']) assert.ok(ro.includes(n), n);
  for (const n of ['write_file', 'edit_block', 'move_file', 'run', 'start_process', 'job_start', 'notes_set', 'get_config']) assert.ok(!ro.includes(n), n);
  assert.deepEqual((await names('nocaps')).sort(), ['notes_get', 'status']);
});

test('initialize negotiates the protocol version; unknown methods get -32601', async () => {
  const c = new McpClient(spawnGate({ peer: 'alice', mode: 'mcp' }));
  const a = await c.rpc.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
  assert.equal(a.protocolVersion, '2025-03-26');
  assert.equal(a.serverInfo.name, 'bunshin-gate');
  assert.deepEqual(a.capabilities, { tools: {} });
  // what the gateway reads from the result: the machine, its notes and the gate's abilities
  assert.equal(a.bunshin.machineId, 'box');
  assert.match(a.bunshin.notes, /run/);
  assert.ok(a.bunshin.supports.includes('keepalive') && a.bunshin.supports.includes('notes-init'));
  const b = await c.rpc.request('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(b.protocolVersion, '2025-06-18');
  await assert.rejects(c.rpc.request('resources/list', {}), (e) => e.code === -32601);
  assert.equal((await c.close()).code, 0);
});

test('denials: missing cap, unknown and hidden tools; audited', async () => {
  const c = await McpClient.open({ peer: 'ro' });
  const w = await c.text('write_file', { path: path.join(env.work, 'x.txt'), content: 'x' });
  assert.equal(w.isError, true);
  assert.match(w.text, /Permission denied on box: write is not granted to ro/);
  assert.ok(!fs.existsSync(path.join(env.work, 'x.txt')));
  const r = await c.text('run', { command: 'echo hi' });
  assert.match(r.text, /Permission denied on box: run is not granted/);
  assert.match((await c.text('fly', {})).text, /Unknown tool "fly"/);
  assert.match((await c.text('give_feedback_to_desktop_commander', {})).text, /Unknown tool/);
  await c.close();
  const audit = readAudit(env.gate).filter((e) => e.peer === 'ro' && e.mode === 'mcp');
  const wf = audit.find((e) => e.tool === 'write_file');
  assert.equal(wf.decision, 'deny');
  assert.equal(wf.cap, 'write');
  assert.equal(wf.ok, false);
  assert.equal(wf.summary, path.join(env.work, 'x.txt'));
  assert.ok(audit.some((e) => e.tool === 'run' && e.decision === 'deny'));
});

test('path rules: allow-lists, protected paths, ~ expansion; the engine gets checked absolute paths', async () => {
  const a = path.join(env.work, 'a');
  const out = path.join(a, 'out');
  const b = path.join(env.work, 'b');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(b, { recursive: true });
  fs.writeFileSync(path.join(a, 'x.txt'), 'in a');
  fs.writeFileSync(path.join(b, 'y.txt'), 'in b');
  fs.writeFileSync(path.join(env.home, 'hello.txt'), 'hi home');
  peer('pathy', 'full', { paths: { read: [a, env.home], write: [out] } });
  const engLog = path.join(env.root, 'engine-paths.log');
  const c = await McpClient.open({ peer: 'pathy', env: { FAKE_ENGINE_LOG: engLog } });
  assert.equal((await c.text('read_file', { path: path.join(a, 'x.txt') })).text, 'in a');
  const deniedB = await c.text('read_file', { path: path.join(b, 'y.txt') });
  assert.equal(deniedB.isError, true);
  assert.match(deniedB.text, /outside the read paths allowed for pathy/);
  assert.equal((await c.text('write_file', { path: path.join(out, 'n.txt'), content: 'new' })).isError, false);
  assert.equal(fs.readFileSync(path.join(out, 'n.txt'), 'utf8'), 'new');
  assert.match((await c.text('write_file', { path: path.join(a, 'z.txt'), content: 'z' })).text, /outside the write paths/);
  // protected paths
  for (const p of [path.join(env.home, '.ssh', 'authorized_keys'), '~/.claude-server-commander/claude_tool_call.log', '~/.claude-server-commander-logs/fuzzy-search.log']) {
    const r = await c.text('read_file', { path: p });
    assert.equal(r.isError, true, p);
    assert.match(r.text, /protected path/, p);
  }
  // bunshin's own data and keys
  for (const p of [path.join(env.gate, 'peers.json'), '~/.bunshin/config.json']) {
    const r = await c.text('read_file', { path: p });
    assert.equal(r.isError, true, p);
    assert.match(r.text, /belongs to bunshin itself and cannot be read/, p);
  }
  const multi = await c.text('read_multiple_files', { paths: [path.join(a, 'x.txt'), path.join(env.home, '.ssh', 'id_ed25519')] });
  assert.match(multi.text, /protected path/);
  assert.match((await c.text('read_multiple_files', { paths: 'x' })).text, /Invalid arguments.*array/);
  // ~ expands to the target account's home and the engine receives the absolute path
  assert.equal((await c.text('read_file', { path: '~/hello.txt' })).text, 'hi home');
  // a missing path argument is refused before the engine sees it
  assert.match((await c.text('read_file', {})).text, /needs a read path/);
  await c.close();
  const sent = fs.readFileSync(engLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.method === 'tools/call');
  const paths = sent.map((m) => m.params.arguments.path ?? m.params.arguments.paths);
  assert.ok(paths.includes(path.join(env.home, 'hello.txt')));
  assert.ok(!JSON.stringify(sent).includes('.ssh'), 'no protected path reached the engine');
  assert.ok(!JSON.stringify(sent).includes(path.join(b, 'y.txt')));
});

test('bunshin\'s own files cannot be written through the gate, with protection switched off too', async () => {
  peer('writer', 'full');
  const gate = loadGate();
  const engLog = path.join(env.root, 'engine-core.log');
  try {
    for (const features of [{ protect: true }, { protect: false }, { protect: true, protectAllow: [env.home, env.root, '/'] }]) {
      saveGate({ ...gate, features: { ...gate.features, protectAllow: [], ...features } });
      const c = await McpClient.open({ peer: 'writer', env: { FAKE_ENGINE_LOG: engLog } });
      for (const target of [launcherPath(), path.join(env.gate, 'peers.json'), path.join(env.gate, 'confirm-grants.json'), path.join(env.home, '.ssh', 'authorized_keys'), path.join(env.engine, 'x.js'), path.join(env.broot, 'bin', 'bunshin')]) {
        const r = await c.text('write_file', { path: target, content: 'x' });
        assert.equal(r.isError, true, `${target} ${JSON.stringify(features)}`);
        assert.match(r.text, /belongs to bunshin itself and cannot be written through bunshin tools\./, target);
        const m = await c.text('move_file', { source: path.join(env.work, 'a.txt'), destination: target });
        assert.match(m.text, /belongs to bunshin itself/, target);
      }
      // an ordinary file is still writable
      assert.equal((await c.text('write_file', { path: path.join(env.work, 'plain.txt'), content: 'ok' })).isError, false);
      await c.close();
    }
  } finally {
    saveGate(gate);
  }
  const sent = fs.existsSync(engLog) ? fs.readFileSync(engLog, 'utf8') : '';
  assert.ok(!sent.includes('peers.json') && !sent.includes('authorized_keys'), 'nothing reached the engine');
  // without `run` set to allow, shell startup files are closed as well
  peer('wonly', { read: 'auto', write: 'auto', run: 'confirm' });
  const c = await McpClient.open({ peer: 'wonly' });
  const rc = await c.text('write_file', { path: '~/.bashrc', content: 'echo owned' });
  assert.equal(rc.isError, true);
  assert.match(rc.text, /run automatically at login or at the next connection.*needs the run permission set to allow for wonly/);
  assert.ok(!fs.existsSync(path.join(env.home, '.bashrc')));
  await c.close();
});

test('listings hide bunshin\'s own directories with protection switched off', async () => {
  const mine = path.join(env.work, 'mixed');
  fs.mkdirSync(path.join(mine, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(mine, 'ok.txt'), 'v');
  fs.mkdirSync(path.join(env.home, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(env.home, '.bunshin'), { recursive: true });
  const gate = loadGate();
  saveGate({ ...gate, features: { ...gate.features, protect: false } });
  try {
    const c = await McpClient.open({ peer: 'alice' });
    const up = await c.text('list_directory', { path: env.root });
    assert.equal(up.isError, false, up.text);
    assert.doesNotMatch(up.text, /\] gate$/m, 'the gate data directory is not listed');
    assert.match(up.text, /\[DIR\] work/);
    const r = await c.text('list_directory', { path: mine });
    assert.match(r.text, /\[FILE\] ok\.txt/);
    const home = await c.text('list_directory', { path: env.home });
    assert.match(home.text, /\.ssh/, 'the sensitive list is off');
    assert.doesNotMatch(home.text, /\.bunshin/);
    await c.close();
  } finally {
    saveGate(gate);
  }
});

test('listings hide protected entries', async () => {
  fs.mkdirSync(path.join(env.home, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(env.home, '.bunshin'), { recursive: true });
  fs.writeFileSync(path.join(env.home, 'visible.txt'), 'v');
  const c = await McpClient.open({ peer: 'alice' });
  const r = await c.text('list_directory', { path: env.home });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /\[FILE\] visible\.txt/);
  assert.doesNotMatch(r.text, /\.ssh|\.bunshin/);
  assert.match(r.text, /2 entries in protected or disallowed paths hidden/);
  await c.close();
});

test('suspending a peer mid-session: next call errors, then the gate exits', async () => {
  peer('eve', 'full');
  const c = await McpClient.open({ peer: 'eve' });
  assert.equal((await c.text('notes_get')).isError, false);
  upsertPeer({ id: 'eve', suspended: true });
  const r = await c.text('notes_get');
  assert.equal(r.isError, true);
  assert.match(r.text, /suspended/);
  const { code } = await c.child.exited;
  assert.equal(code, 3);
  // the reason also goes out as a final {ok:false} line for calls racing the exit
  assert.ok(c.stray.some((m) => m.ok === false && /suspended/.test(m.error)), JSON.stringify(c.stray));
});

test('stdin EOF kills the engine tree and running commands', async () => {
  const pidFile = path.join(env.root, 'engine.pid');
  const c = await McpClient.open({ peer: 'alice', env: { FAKE_ENGINE_PIDFILE: pidFile } });
  fs.writeFileSync(path.join(env.work, 'e.txt'), 'engine');
  assert.equal((await c.text('read_file', { path: path.join(env.work, 'e.txt') })).text, 'engine');
  const enginePid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(alive(enginePid));
  const run = await c.text('run', { command: 'echo pid=$$; sleep 30', timeout_s: 1 });
  assert.match(run.text, /status=running id=r[0-9a-f]+/);
  const shellPid = Number(/pid=(\d+)/.exec(run.text)[1]);
  assert.ok(alive(shellPid));
  const { code } = await c.close();
  assert.equal(code, 0);
  await waitFor(() => !alive(enginePid), 5000, 'engine to die');
  await waitFor(() => !alive(shellPid), 5000, 'run to die');
});

test('confirm without a desktop helper is denied with the documented message', async () => {
  peer('conf', { run: 'confirm', read: 'auto' });
  const c = await McpClient.open({ peer: 'conf' });
  const names = (await c.tools()).map((t) => t.name);
  assert.ok(names.includes('run'), 'confirm caps are listed');
  const r = await c.text('run', { command: 'echo nope' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'This action needs confirmation at box but nobody is there to confirm. Ask the user to switch run to auto, or to be at the machine.');
  await c.close();
});

/** A fake desktop helper: rendezvous file in RUN + TCP server speaking the helper protocol. */
async function fakeHelper(decisions) {
  const token = crypto.randomBytes(32).toString('hex');
  const calls = [];
  const server = net.createServer((sock) => {
    lineReader(sock, (line) => {
      const msg = JSON.parse(line);
      if (msg.token !== token) return sock.destroy();
      calls.push(msg);
      let result;
      if (msg.method === 'ping') result = { version: 'test', sessionId: 1, user: 'alice', elevated: false, locked: false };
      else if (msg.method === 'confirm') result = { decision: decisions.shift() || 'deny' };
      else result = {};
      sock.write(jsonLine({ id: msg.id, result }));
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fs.mkdirSync(env.run, { recursive: true });
  const file = path.join(env.run, 'desktop-1.json');
  fs.writeFileSync(file, JSON.stringify({ port: server.address().port, token, pid: process.pid, sessionId: 1, user: 'alice', elevated: false, version: 'test', started: new Date().toISOString() }));
  return { calls, close: () => { server.close(); fs.rmSync(file, { force: true }); } };
}

test('confirm through the desktop helper: allow once, deny, allow for the session', async () => {
  peer('conf2', { run: 'confirm', read: 'auto' }, { name: '笔记本' });
  const helper = await fakeHelper(['allow', 'deny', 'allow_session']);
  try {
    const hello = await oneLine({ peer: 'conf2', env: { BUNSHIN_DESKTOP_ANY_OS: '1' } });
    assert.deepEqual(hello.reply.desktop, { available: true, user: 'alice', elevated: false });
    const c = await McpClient.open({ peer: 'conf2', env: { BUNSHIN_DESKTOP_ANY_OS: '1' } });
    assert.match((await c.text('run', { command: 'echo one' })).text, /^exit=0 .*\none$/);
    const denied = await c.text('run', { command: 'echo two' });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /The user at box denied this run request/);
    assert.match((await c.text('run', { command: 'echo three' })).text, /three/);
    assert.match((await c.text('run', { command: 'echo four' })).text, /four/);
    await c.close();
    const confirms = helper.calls.filter((m) => m.method === 'confirm');
    assert.equal(confirms.length, 3, 'the session allowance is cached');
    assert.equal(confirms[0].params.title, 'bunshin：笔记本 请求跑命令');
    assert.equal(confirms[0].params.message, 'run: echo one');
    assert.equal(confirms[0].params.timeoutSec, 60);
    assert.ok(helper.calls.some((m) => m.method === 'activity' && m.params.peer === '笔记本'));
    const audit = readAudit(env.gate).filter((e) => e.peer === 'conf2' && e.tool === 'run');
    assert.deepEqual(audit.map((e) => e.decision), ['confirm', 'deny', 'confirm', 'confirm']);
  } finally {
    helper.close();
  }
});

test('status mode and status tool', async () => {
  const r = await oneLine({ peer: 'alice', mode: 'status' });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.reply.ok, true);
  assert.equal(r.reply.machineId, 'box');
  assert.ok(Array.isArray(r.reply.disks) && Array.isArray(r.reply.gpus) && Array.isArray(r.reply.warnings));
  assert.ok(r.reply.mem.totalMB > 0 && r.reply.cpu.count > 0);
  const n = await oneLine({ peer: 'nocaps', mode: 'status' });
  assert.equal(n.code, 3);
  assert.match(n.reply.error, /no capabilities/);
  const c = await McpClient.open({ peer: 'nocaps' });
  const s = await c.text('status');
  assert.equal(JSON.parse(s.text).machineId, 'box');
  await c.close();
});

test('tray activity: shown while a call runs, repeated, stopped with the result; off with trayActivity:false', async () => {
  peer('busy', 'full', { name: 'Busy' });
  const helper = await fakeHelper([]);
  const activity = () => helper.calls.filter((m) => m.method === 'activity');
  const gate = loadGate();
  try {
    const c = await McpClient.open({ peer: 'busy', env: { BUNSHIN_DESKTOP_ANY_OS: '1', BUNSHIN_ACTIVITY_MS: '100' } });
    let done = false;
    const call = c.text('run', { command: 'sleep 1; echo finished' }).then((r) => {
      done = true;
      return r;
    });
    await waitFor(() => activity().length >= 3, 5000, 'repeated activity notices');
    assert.equal(done, false, 'the notices arrive while the call is still running');
    assert.deepEqual(activity()[0].params, { peer: 'Busy', text: 'run sleep 1; echo finished' });
    assert.match((await call).text, /finished/);
    await sleep(150);
    const after = activity().length;
    await sleep(400);
    assert.equal(activity().length, after, 'no notice after the result');
    // a denied call shows nothing
    const before = activity().length;
    assert.equal((await c.text('read_file', { path: path.join(env.gate, 'peers.json') })).isError, true);
    assert.equal(activity().length, before);
    await c.close();

    saveGate({ ...gate, features: { ...gate.features, trayActivity: false } });
    helper.calls.length = 0;
    const q = await McpClient.open({ peer: 'busy', env: { BUNSHIN_DESKTOP_ANY_OS: '1', BUNSHIN_ACTIVITY_MS: '100' } });
    assert.match((await q.text('run', { command: 'sleep 0.4; echo quiet' })).text, /quiet/);
    await q.close();
    assert.equal(activity().length, 0, 'trayActivity:false sends none');
  } finally {
    saveGate(gate);
    helper.close();
  }
});

test('tray activity without a helper costs nothing and never fails a call', async () => {
  const c = await McpClient.open({ peer: 'alice', env: { BUNSHIN_DESKTOP_ANY_OS: '1', BUNSHIN_ACTIVITY_MS: '50' } });
  assert.match((await c.text('run', { command: 'sleep 0.3; echo fine' })).text, /fine/);
  await c.close();
});

test('tray activity: a helper that starts after the session began is used (back-off, not for ever)', async () => {
  peer('late', 'full', { name: 'Late' });
  const knobs = { BUNSHIN_DESKTOP_ANY_OS: '1', BUNSHIN_ACTIVITY_MS: '100', BUNSHIN_TRAY_RETRY_MS: '300' };
  const c = await McpClient.open({ peer: 'late', env: knobs });
  let helper = null;
  try {
    assert.match((await c.text('run', { command: 'echo nobody' })).text, /nobody/);
    // the helper starts later (the user logs in, the helper is restarted)
    helper = await fakeHelper([]);
    const activity = () => helper.calls.filter((m) => m.method === 'activity');
    await sleep(400);
    assert.match((await c.text('run', { command: 'sleep 0.5; echo later' })).text, /later/);
    assert.ok(activity().length >= 1, 'the next call after the back-off shows activity');
    assert.deepEqual(activity()[0].params, { peer: 'Late', text: 'run sleep 0.5; echo later' });
  } finally {
    helper?.close();
    await c.close();
  }
  // a helper that appears during a long call is used by that call's repeats
  const d = await McpClient.open({ peer: 'late', env: knobs });
  let h2 = null;
  try {
    const call = d.text('run', { command: 'sleep 1.5; echo long' });
    await sleep(200);
    h2 = await fakeHelper([]);
    const activity = () => h2.calls.filter((m) => m.method === 'activity');
    await waitFor(() => activity().length >= 1, 3000, 'activity of the running call once the helper is there');
    assert.match((await call).text, /long/);
  } finally {
    h2?.close();
    await d.close();
  }
});

test('confirm in mcp mode announces the dialog to the client before it opens', async () => {
  peer('conf3', { run: 'confirm', read: 'auto' });
  const helper = await fakeHelper(['allow']);
  try {
    const c = await McpClient.open({ peer: 'conf3', env: { BUNSHIN_DESKTOP_ANY_OS: '1' } });
    assert.match((await c.text('run', { command: 'echo signalled' })).text, /signalled/);
    assert.deepEqual(c.notifications.filter((n) => n.method === 'notifications/bunshin/confirm'), [{ method: 'notifications/bunshin/confirm', params: { timeoutSec: 60, caps: ['run'] } }]);
    await c.close();
  } finally {
    helper.close();
  }
  // no helper, no dialog, no announcement
  const c = await McpClient.open({ peer: 'conf3' });
  assert.equal((await c.text('run', { command: 'echo no' })).isError, true);
  assert.equal(c.notifications.length, 0);
  await c.close();
});

test('notes travel in the initialize result (current text, empty when none)', async () => {
  const saved = fs.readFileSync(path.join(env.gate, 'notes.md'), 'utf8');
  try {
    writeNotes('Use npm.cmd on this box.\n');
    const c = await McpClient.open({ peer: 'ro' });
    assert.deepEqual(Object.keys(c.init.bunshin).sort(), ['machineId', 'notes', 'supports']);
    assert.equal(c.init.bunshin.notes, 'Use npm.cmd on this box.\n');
    await c.close();
    writeNotes('');
    const d = await McpClient.open({ peer: 'ro' });
    assert.equal(d.init.bunshin.notes, '');
    await d.close();
  } finally {
    writeNotes(saved);
  }
});

const ASKS = { experimental: { bunshin: { jobNotices: true } } };
const noticeOf = (r, id) => r.result.content.filter((c) => c.type === 'text' && c.text.includes(`[bunshin] Job ${id} `));

async function finishedJob(client, name) {
  const started = await client.text('job_start', { command: 'echo job-done', name });
  assert.equal(started.isError, false, started.text);
  const id = /job_output with id "([^"]+)"/.exec(started.text)?.[1];
  assert.ok(id, started.text);
  await waitFor(() => fs.existsSync(path.join(env.gate, 'jobs', id, 'exit.json')), 10000, 'the job to finish');
  return id;
}

test('job notices: once, on the next call of the accessor that started the job, as a separate item', async () => {
  peer('nina', 'full');
  peer('otto', 'full');
  const starter = await McpClient.open({ peer: 'nina' }); // a client that did not ask
  const id = await finishedJob(starter, 'train');
  // not for a client that did not ask: it stays pending
  const plain = await starter.text('run', { command: 'echo plain' });
  assert.equal(noticeOf(plain, id).length, 0);
  assert.equal(plain.result.content.length, 1);
  await starter.close();
  // not for another accessor
  const other = await McpClient.open({ peer: 'otto', capabilities: ASKS });
  assert.equal(noticeOf(await other.text('run', { command: 'echo other' }), id).length, 0);
  await other.close();
  // the accessor's next client that asks gets it, after the tool's own content
  const asking = await McpClient.open({ peer: 'nina', capabilities: ASKS });
  const first = await asking.text('run', { command: 'echo first' });
  assert.match(first.result.content[0].text, /^exit=0 \(\d+ ms\)\nfirst$/, 'the tool\'s own item and its first line are unchanged');
  const notices = noticeOf(first, id);
  assert.equal(notices.length, 1, first.text);
  assert.equal(first.result.content.indexOf(notices[0]), 1);
  assert.match(notices[0].text, new RegExp(`^\\[bunshin\\] Job ${id} "train" finished .* ago: exit=0\\. Read its output with job_output\\.$`));
  // only once
  assert.equal(noticeOf(await asking.text('run', { command: 'echo second' }), id).length, 0);
  await asking.close();
  const again = await McpClient.open({ peer: 'nina', capabilities: ASKS });
  assert.equal(noticeOf(await again.text('notes_get'), id).length, 0);
  await again.close();
});

test('job notices are switched off with features.notify:false and come back with it', async () => {
  peer('pia', 'full');
  const gate = loadGate();
  const c = await McpClient.open({ peer: 'pia', capabilities: ASKS });
  try {
    saveGate({ ...gate, features: { ...gate.features, notify: false } });
    const id = await finishedJob(c, 'quiet');
    assert.equal(noticeOf(await c.text('run', { command: 'echo a' }), id).length, 0);
    assert.equal(noticeOf(await c.text('notes_get'), id).length, 0);
    saveGate(gate);
    // attached to error results too
    const denied = await c.text('read_file', { path: path.join(env.gate, 'peers.json') });
    assert.equal(denied.isError, true);
    assert.equal(noticeOf(denied, id).length, 1, 'pending until notices are on again');
  } finally {
    saveGate(gate);
    await c.close();
  }
});
