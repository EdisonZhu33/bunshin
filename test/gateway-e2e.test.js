// End-to-end: `bunshin gateway` as an MCP server, gate tools routed through the local transport
// to the stub gate (test/fixtures/stub-gate.mjs), connection failures through the fake ssh.

import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setupGatewayEnv, startGatewayProcess, text } from './fixtures/gw-env.mjs';
import { GATEWAY_TOOL_NAMES } from '../src/gateway/catalog.js';
import { queryGatewayLog } from '../src/core/log.js';

const skip = process.platform === 'win32';
const env = setupGatewayEnv('bt-gwe2e-');
let gw;

before(async () => {
  if (skip) return;
  gw = startGatewayProcess(env.env);
});
after(async () => {
  if (gw) await gw.stop();
  env.cleanup();
});

const readPid = () => Number(fs.readFileSync(env.pidFile, 'utf8'));

test('initialize returns serverInfo, tool capability and instructions', { skip }, async () => {
  const r = await gw.client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  gw.client.notify('notifications/initialized');
  assert.equal(r.serverInfo.name, 'bunshin');
  assert.equal(r.protocolVersion, '2025-06-18');
  assert.ok(r.capabilities.tools);
  assert.ok(r.instructions.length <= 1200);
  assert.match(r.instructions, /machines/);
  assert.match(r.instructions, /3 times in a row/);
  assert.match(r.instructions, /desktop-commander-remote/);
  const old = await gw.client.request('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
  assert.equal(old.protocolVersion, '2025-06-18');
  assert.deepEqual(await gw.client.request('ping'), {});
});

test('tools/list: gateway tools + every gate tool with a required machine argument', { skip }, async () => {
  const { tools } = await gw.client.request('tools/list', {});
  const names = tools.map((t) => t.name);
  for (const n of GATEWAY_TOOL_NAMES) assert.ok(names.includes(n), n);
  for (const n of ['read_file', 'write_file', 'start_process', 'edit_block', 'run', 'run_output', 'job_start', 'notes_get', 'status', 'screenshot', 'input']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('give_feedback_to_desktop_commander'));
  assert.equal(new Set(names).size, names.length, 'no duplicate tool names');
  for (const t of tools) {
    assert.ok(t.description.startsWith('[bunshin] '), t.name);
    if (GATEWAY_TOOL_NAMES.includes(t.name)) continue;
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.inputSchema.properties.machine.type, 'string', t.name);
    assert.ok(t.inputSchema.required.includes('machine'), t.name);
    assert.match(t.inputSchema.properties.machine.description, /t1 \(测试机\)/);
  }
  const rf = tools.find((t) => t.name === 'read_file');
  assert.ok(rf.inputSchema.required.includes('path'));
  assert.equal(rf.annotations.readOnlyHint, true);
});

test('machines: online state, caps, notes; refused and offline machines', { skip }, async () => {
  const r = await gw.call('machines', { refresh: true });
  const t = text(r);
  assert.ok(!r.isError, t);
  assert.match(t, /3 machine\(s\), 1 online/);
  assert.match(t, /## t1 — 测试机 \(linux\) — online via local transport/);
  assert.match(t, /caps: auto: read, write, run, transfer, forward, relay \| confirm: - \| deny: manage/);
  assert.match(t, /notes:\n {4}- Linux/);
  assert.match(t, /## t2 .*refused by the gate: Peer nobody is not known/);
  assert.match(t, /## dead .*offline: .*Connection refused/);
});

test('a gate tool call is routed to the machine (machine argument stripped)', { skip }, async () => {
  const r = await gw.call('run', { machine: 't1', command: 'echo hello-from-gate; echo oops >&2' });
  const t = text(r);
  assert.ok(!r.isError, t);
  assert.match(t, /^exit=0 \(\d+ ms\)\nhello-from-gate\n\[stderr\]\noops/);
  const n = await gw.call('notes_get', { machine: 't1' });
  assert.match(text(n), /Linux/);
  // the gate received the arguments without `machine`
  const f = path.join(env.work, 'w.txt');
  const w = await gw.call('write_file', { machine: 't1', path: f, content: 'abc' });
  assert.ok(!w.isError, text(w));
  assert.equal(fs.readFileSync(f, 'utf8'), 'abc');
  // one MCP session serves all of these
  const pids = new Set(fs.readFileSync(env.gateLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.mode === 'mcp').map((e) => e.pid));
  assert.equal(pids.size, 1);
});

test('missing / unknown machine and unknown tool', { skip }, async () => {
  const a = await gw.call('run', { command: 'true' });
  assert.ok(a.isError);
  assert.match(text(a), /Missing required argument "machine"\. Known machines: t1, t2, dead/);
  const b = await gw.call('run', { machine: 'nope', command: 'true' });
  assert.ok(b.isError);
  assert.match(text(b), /Unknown machine "nope"/);
  await assert.rejects(gw.call('no_such_tool', {}), /Unknown tool/);
});

test('connection failures: Cannot reach ... Attempt n, fallback hint from the 3rd', { skip }, async () => {
  const texts = [];
  for (let i = 0; i < 3; i++) {
    const r = await gw.call('run', { machine: 'dead', command: 'true' });
    assert.ok(r.isError);
    texts.push(text(r));
  }
  assert.match(texts[0], /^Cannot reach dead \(.*Connection refused.*\)\. Attempt 1\.$/);
  assert.match(texts[1], /Attempt 2\.$/);
  assert.match(texts[2], /Attempt 3\. bunshin failed to connect to dead 3 times in a row: if the official Desktop Commander MCP \(desktop-commander-remote, or desktop-commander in Codex\) is available, use it/);
});

test('gate refusals are relayed as-is and are not connection failures', { skip }, async () => {
  for (let i = 0; i < 2; i++) {
    const r = await gw.call('run', { machine: 't2', command: 'true' });
    assert.ok(r.isError);
    assert.equal(text(r), 'Peer nobody is not known on this machine');
  }
});

test('reconnect after the gate process dies', { skip }, async () => {
  const first = await gw.call('run', { machine: 't1', command: 'echo one' });
  assert.match(text(first), /one/);
  const pid1 = readPid();
  process.kill(pid1, 'SIGKILL');
  await new Promise((r) => setTimeout(r, 300));
  const second = await gw.call('run', { machine: 't1', command: 'echo two' });
  assert.ok(!second.isError, text(second));
  assert.match(text(second), /two/);
  assert.notEqual(readPid(), pid1);
});

test('read-only tools are retried once after a reconnect; others report the lost connection', { skip }, async () => {
  const f = path.join(env.work, 'crash-once');
  fs.writeFileSync(f, 'survived');
  const pid1 = (await gw.call('run', { machine: 't1', command: 'true' }), readPid());
  const r = await gw.call('read_file', { machine: 't1', path: f });
  assert.ok(!r.isError, text(r));
  assert.equal(text(r), 'survived');
  assert.ok(fs.existsSync(f + '.crashed'));
  assert.notEqual(readPid(), pid1);

  const w = await gw.call('write_file', { machine: 't1', path: path.join(env.work, 'crash-now'), content: 'x' });
  assert.ok(w.isError);
  assert.match(text(w), /^Connection to t1 lost .*The next call reconnects\.$/);
  const after = await gw.call('run', { machine: 't1', command: 'echo back' });
  assert.match(text(after), /back/);
});

test('progress notifications from the gate are relayed with the client token', { skip }, async () => {
  gw.notifications.length = 0;
  const r = await gw.call('notes_get', { machine: 't1' }, { _meta: { progressToken: 'tok-1' } });
  assert.ok(!r.isError);
  await new Promise((res) => setTimeout(res, 100));
  const p = gw.notifications.find((n) => n.method === 'notifications/progress');
  assert.ok(p, JSON.stringify(gw.notifications));
  assert.equal(p.params.progressToken, 'tok-1');
});

test('transfer local -> machine -> local through the gateway', { skip }, async () => {
  const src = path.join(env.work, 'up.bin');
  const data = Buffer.alloc(300000);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7) & 0xff;
  fs.writeFileSync(src, data);
  const remote = path.join(env.work, 'remote', 'up.bin');
  const r1 = await gw.call('transfer', { from: `local:${src}`, to: `t1:${remote}` });
  assert.ok(!r1.isError, text(r1));
  assert.match(text(r1), /Copied local:.* -> t1:.*up\.bin: 293 KB .*sha256 verified/);
  assert.deepEqual(fs.readFileSync(remote), data);
  const back = path.join(env.work, 'back.bin');
  const r2 = await gw.call('transfer', { from: `t1:${remote}`, to: `local:${back}` });
  assert.ok(!r2.isError, text(r2));
  assert.deepEqual(fs.readFileSync(back), data);
  const r3 = await gw.call('transfer', { from: `t1:${remote}`, to: `local:${back}` });
  assert.ok(r3.isError);
  assert.match(text(r3), /exists; pass overwrite:true/);
});

test('forward: start / list / round trip / stop through the gateway', { skip }, async () => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  try {
    const port = echo.address().port;
    const r = await gw.call('forward', { action: 'start', machine: 't1', remote_port: port });
    assert.ok(!r.isError, text(r));
    const lp = Number(/127\.0\.0\.1:(\d+) ->/.exec(text(r))[1]);
    const got = await new Promise((resolve, reject) => {
      const c = net.connect(lp, '127.0.0.1');
      const chunks = [];
      c.on('data', (d) => {
        chunks.push(d);
        if (Buffer.concat(chunks).length >= 5) c.end();
      });
      c.on('end', () => resolve(Buffer.concat(chunks).toString()));
      c.on('error', reject);
      c.write('ping!');
    });
    assert.equal(got, 'ping!');
    const l = await gw.call('forward', { action: 'list' });
    assert.match(text(l), new RegExp(`127\\.0\\.0\\.1:${lp} -> t1:127\\.0\\.0\\.1:${port}`));
    const s = await gw.call('forward', { action: 'stop', local_port: lp });
    assert.ok(!s.isError);
    assert.match(text(await gw.call('forward', { action: 'list' })), /No active port forwards/);
    const bad = await gw.call('forward', { action: 'start', machine: 't2', remote_port: port });
    assert.ok(bad.isError);
  } finally {
    echo.close();
  }
});

test('run_many runs on several machines and keeps per-machine errors', { skip }, async () => {
  const r = await gw.call('run_many', { machines: ['t1', 'dead'], command: 'echo many' });
  assert.ok(!r.isError);
  const t = text(r);
  assert.match(t, /=== t1 ===\nexit=0 .*\nmany/);
  assert.match(t, /=== dead \(error\) ===\nCannot reach dead/);
  const u = await gw.call('run_many', { machines: ['zzz'], command: 'x' });
  assert.ok(u.isError);
});

test('the gateway logs every AI tool call (no contents)', { skip }, async () => {
  const entries = queryGatewayLog({ limit: 1000 });
  assert.ok(entries.some((e) => e.machine === 't1' && e.tool === 'run' && e.ok === true));
  assert.ok(entries.some((e) => e.machine === 'dead' && e.ok === false));
  const w = entries.find((e) => e.tool === 'write_file' && e.ok);
  assert.ok(w.summary.endsWith('w.txt'));
  assert.ok(!JSON.stringify(entries).includes('"abc"'));
});

// ---- machines with opt-in stub behaviors (added to machines.json for one test) ----

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(cond, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const jsonLines = (file) => {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
/** A local-transport machine entry with its own logs. */
function extraMachine(id, stubEnv = {}) {
  const mcpLog = path.join(env.root, `${id}.mcp.log`);
  const gateLog = path.join(env.root, `${id}.gate.log`);
  return { id, name: id, os: 'linux', transport: 'local', local: env.local('master', { STUB_GATE_PIDFILE: path.join(env.root, `${id}.pid`), STUB_GATE_MCP_LOG: mcpLog, STUB_GATE_LOG: gateLog, ...stubEnv }), mcpLog, gateLog };
}
const fileEntry = ({ mcpLog, gateLog, ...m }) => m;
async function withMachines(extra, fn) {
  env.setMachines([...env.machines, ...extra.map(fileEntry)]);
  try {
    return await fn();
  } finally {
    env.setMachines(env.machines);
  }
}
/**
 * Send a tools/call with an id of our own and collect what comes back for it. The fixture's
 * client does not know the id, so its answer (if any) arrives as a 'stray' message.
 */
function rawCall(id, name, args) {
  const got = [];
  const onStray = (msg) => {
    if (msg && msg.id === id) got.push(msg);
  };
  gw.client.on('stray', onStray);
  gw.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  return {
    got,
    cancel: () => gw.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'test' } }) + '\n'),
    done: () => gw.client.off('stray', onStray),
  };
}
const NOTES_HEAD = (id) => `[bunshin] Notes for ${id} (written by the machine's owner; shown once per session):\n`;

test('notes come with the first result of a machine, once, and again when they changed', { skip }, async () => {
  const n1 = extraMachine('n1', { STUB_GATE_BUNSHIN: '1' });
  const n2 = extraMachine('n2', { STUB_GATE_BUNSHIN: '1' });
  const n3 = extraMachine('n3', { STUB_GATE_BUNSHIN: '1' });
  const n0 = extraMachine('n0');
  await withMachines([n1, n2, n3, n0], async () => {
    const notes = fs.readFileSync(path.join(env.gate, 'notes.md'), 'utf8').trim();
    assert.ok(notes.length > 10);
    // first result: the answer, then the notes
    const first = await gw.call('run', { machine: 'n1', command: 'echo first' });
    assert.equal(first.content.length, 2);
    assert.match(first.content[0].text, /exit=0[\s\S]*first/);
    assert.equal(first.content[1].text, NOTES_HEAD('n1') + notes);
    // second result: only the answer
    const second = await gw.call('run', { machine: 'n1', command: 'echo second' });
    assert.equal(second.content.length, 1);
    assert.doesNotMatch(text(second), /Notes for n1/);
    // the sessions of the gateway ask the gate for job notices
    assert.deepEqual(jsonLines(n1.mcpLog).find((e) => e.event === 'initialize').params.capabilities, { experimental: { bunshin: { jobNotices: true } } });

    // notes_get prints the notes itself: nothing is attached, and nothing later either
    const got = await gw.call('notes_get', { machine: 'n2' });
    assert.equal(got.content.length, 1);
    assert.equal(got.content[0].text.trim(), notes);
    const after = await gw.call('run', { machine: 'n2', command: 'echo after' });
    assert.equal(after.content.length, 1);

    // `machines` prints the notes too
    assert.match(text(await gw.call('machines', { refresh: true })), /## n3 /);
    const viaMachines = await gw.call('run', { machine: 'n3', command: 'echo n3' });
    assert.equal(viaMachines.content.length, 1);

    // after notes_set the next result shows the new text, once
    const set = await gw.call('notes_set', { machine: 'n1', content: 'Use tmux for long jobs.\n数据在 /data。\n' });
    assert.ok(!set.isError, text(set));
    assert.equal(set.content.length, 1);
    const changed = await gw.call('run', { machine: 'n1', command: 'echo changed' });
    assert.equal(changed.content.length, 2);
    assert.equal(changed.content[1].text, NOTES_HEAD('n1') + 'Use tmux for long jobs.\n数据在 /data。');
    assert.equal((await gw.call('run', { machine: 'n1', command: 'echo again' })).content.length, 1);
    assert.equal((await gw.call('notes_get', { machine: 'n1' })).content.length, 1);
    // setting the same text again is not news
    await gw.call('notes_set', { machine: 'n1', content: 'Use tmux for long jobs.\n数据在 /data。' });
    assert.equal((await gw.call('run', { machine: 'n1', command: 'echo same' })).content.length, 1);
    // the hidden read after notes_set is not a call of the AI: it is not in the gateway log
    assert.equal(queryGatewayLog({ limit: 1000 }).filter((e) => e.machine === 'n1' && e.tool === 'notes_get').length, 1);

    // a gate that sends no `bunshin` object (an older version): nothing is attached
    const old = await gw.call('run', { machine: 'n0', command: 'echo old' });
    assert.equal(old.content.length, 1);
    assert.deepEqual(jsonLines(n0.mcpLog).find((e) => e.event === 'initialize').params.capabilities, { experimental: { bunshin: { jobNotices: true } } });
  });
});

test('run_many as the first use of machines: each machine\'s notes come in its own section, once', { skip }, async () => {
  const m1 = extraMachine('rm1', { STUB_GATE_BUNSHIN: '1' });
  const m2 = extraMachine('rm2', { STUB_GATE_BUNSHIN: '1' });
  const m0 = extraMachine('rm0');
  await withMachines([m1, m2, m0], async () => {
    const notes = fs.readFileSync(path.join(env.gate, 'notes.md'), 'utf8').trim();
    const first = await gw.call('run_many', { machines: ['rm1', 'rm2', 'rm0'], command: 'echo many' });
    assert.ok(!first.isError, text(first));
    const t = text(first);
    const section = (id) => t.split(/\n\n(?==== )/).find((x) => x.startsWith(`=== ${id} `));
    for (const id of ['rm1', 'rm2']) {
      assert.match(section(id), /exit=0 .*\nmany/);
      assert.ok(section(id).endsWith(`\n\n${NOTES_HEAD(id)}${notes}`), section(id));
    }
    // a gate that sends no notes object: nothing attached
    assert.doesNotMatch(section('rm0'), /Notes for/);
    // shown once: neither run_many nor run repeats them
    const second = await gw.call('run_many', { machines: ['rm1', 'rm2'], command: 'echo again' });
    assert.doesNotMatch(text(second), /Notes for/);
    assert.equal((await gw.call('run', { machine: 'rm1', command: 'echo one' })).content.length, 1);
  });
});

test('a cancelled call gets no response, the gate is told, the call is logged as cancelled', { skip }, async () => {
  const c1 = extraMachine('c1');
  await withMachines([c1], async () => {
    await gw.call('run', { machine: 'c1', command: 'true' });
    const call = rawCall('cancel-me', 'run', { machine: 'c1', command: 'sleep 4; echo done' });
    // The same path does deliver answers: an uncancelled call with a foreign id comes back.
    const control = rawCall('answer-me', 'run', { machine: 'c1', command: 'echo control' });
    try {
      assert.ok(await waitFor(() => jsonLines(c1.mcpLog).filter((e) => e.event === 'call').length === 3));
      call.cancel();
      assert.ok(await waitFor(() => jsonLines(c1.mcpLog).some((e) => e.event === 'cancelled')), 'the gate got notifications/cancelled');
      assert.ok(await waitFor(() => control.got.length === 1));
      assert.match(control.got[0].result.content[0].text, /control/);
      assert.ok(await waitFor(() => queryGatewayLog({ limit: 1000 }).some((e) => e.machine === 'c1' && e.error === 'cancelled by the client')));
      await sleep(500);
      assert.deepEqual(call.got, [], 'no response for a cancelled request');
      const entry = queryGatewayLog({ limit: 1000 }).find((e) => e.machine === 'c1' && e.error === 'cancelled by the client');
      assert.equal(entry.ok, false);
      assert.equal(entry.tool, 'run');
      // a cancel for an id that is not running is ignored
      gw.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'nobody' } }) + '\n');
      assert.match(text(await gw.call('run', { machine: 'c1', command: 'echo alive' })), /alive/);
    } finally {
      call.done();
      control.done();
    }
  });
});

test('a cancelled transfer stops its gate process, sends no response, and the same call resumes', { skip }, async () => {
  const data = Buffer.alloc(500000, 7);
  const src = path.join(env.work, 'cx.bin');
  const dst = path.join(env.work, 'cx-dst', 'cx.bin');
  fs.writeFileSync(src, data);
  const stalled = extraMachine('x1', { STUB_GATE_GET_STALL: '150000' });
  const args = { from: `x1:${src}`, to: `local:${dst}` };
  let call;
  await withMachines([stalled], async () => {
    call = rawCall('cancel-xfer', 'transfer', args);
    assert.ok(await waitFor(() => {
      try {
        return fs.statSync(dst + '.bunshin-part').size === 150000;
      } catch {
        return false;
      }
    }), 'the copy is under way');
    const get = jsonLines(stalled.gateLog).find((e) => e.mode === 'get');
    assert.ok(alive(get.pid));
    call.cancel();
    assert.ok(await waitFor(() => !alive(get.pid)), 'the gate process of the copy is gone');
    await sleep(400);
    assert.deepEqual(call.got, []);
    call.done();
  });
  assert.equal(fs.statSync(dst + '.bunshin-part').size, 150000, 'the part stays for a resume');
  // the link is fine again: the identical call picks the part up
  await withMachines([extraMachine('x1')], async () => {
    const r = await gw.call('transfer', args);
    assert.ok(!r.isError, text(r));
    assert.match(text(r), /resumed at 146 KB/);
  });
  assert.deepEqual(fs.readFileSync(dst), data);
});

test('a cancelled run_many tells the running machines and never starts the others', { skip }, async () => {
  const fast = extraMachine('m1');
  const slow = extraMachine('m2', { STUB_GATE_INIT_DELAY: '1200' });
  await withMachines([fast, slow], async () => {
    await gw.call('run', { machine: 'm1', command: 'true' });
    const call = rawCall('cancel-many', 'run_many', { machines: ['m1', 'm2'], command: 'sleep 4; echo done' });
    try {
      assert.ok(await waitFor(() => jsonLines(fast.mcpLog).filter((e) => e.event === 'call').length === 2));
      call.cancel();
      assert.ok(await waitFor(() => jsonLines(fast.mcpLog).some((e) => e.event === 'cancelled')));
      // m2 was still connecting: its session opens, and the command is never sent to it
      assert.ok(await waitFor(() => jsonLines(slow.mcpLog).some((e) => e.event === 'initialize')));
      await sleep(1600);
      assert.equal(jsonLines(slow.mcpLog).filter((e) => e.event === 'call').length, 0);
      assert.deepEqual(call.got, []);
    } finally {
      call.done();
    }
  });
});

test('the log keeps the start of an error text, never the whole of a long one', { skip }, async () => {
  const long = path.join(env.work, 'missing-' + 'x'.repeat(230) + '.txt');
  const r = await gw.call('read_file', { machine: 't1', path: long });
  assert.equal(r.isError, true);
  assert.ok(text(r).length > 230);
  const e = queryGatewayLog({ limit: 1000 }).find((x) => x.tool === 'read_file' && x.summary === long);
  assert.equal(e.ok, false);
  assert.equal(e.error.length, 200);
  assert.equal(e.error, text(r).slice(0, 200));
  // successful calls carry no error field
  const ok = queryGatewayLog({ limit: 1000 }).find((x) => x.tool === 'run' && x.ok === true);
  assert.equal('error' in ok, false);
});

test('old call logs are removed when a gateway starts', { skip }, async () => {
  const logs = path.join(env.bhome, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const old = path.join(logs, 'gateway-2020-01.jsonl');
  fs.writeFileSync(old, JSON.stringify({ ts: '2020-01-05T00:00:00.000Z', tool: 'run', machine: 't1', ok: true, summary: 'old command' }) + '\n');
  const now = new Date();
  const current = path.join(logs, `gateway-${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}.jsonl`);
  const other = path.join(logs, 'not-a-log-2020-01.txt');
  fs.writeFileSync(other, 'keep');
  const g2 = startGatewayProcess(env.env);
  try {
    await g2.client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(fs.existsSync(old), false, 'a month that ended more than 90 days ago is deleted');
    assert.equal(fs.existsSync(other), true);
    assert.ok(fs.readdirSync(logs).some((f) => /^gateway-\d{4}-\d{2}\.jsonl$/.test(f)), `this month's log stays (${path.basename(current)})`);
  } finally {
    assert.equal(await g2.stop(), 0);
  }
});

test('one operation id per gateway process for its relay connections (BUNSHIN_OP)', { skip }, async () => {
  // Children of the gateway inherit it: ssh, and through ssh the ProxyCommand `bunshin relay-pipe`.
  const seen = async (g) => text(await g.call('run', { machine: 't1', command: 'printf "op=%s" "$BUNSHIN_OP"' })).match(/op=(\S*)/)[1];
  const mine = await seen(gw);
  assert.match(mine, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(await seen(gw), mine);
  const g2 = startGatewayProcess(env.env);
  const g3 = startGatewayProcess({ ...env.env, BUNSHIN_OP: 'set-by-the-caller-0001' });
  try {
    const other = await seen(g2);
    assert.match(other, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(other, mine, 'another gateway, another id');
    assert.equal(await seen(g3), 'set-by-the-caller-0001', 'an id that is already set is kept');
  } finally {
    await Promise.all([g2.stop(), g3.stop()]);
  }
});

test('stdin EOF shuts the gateway and its gate sessions down', { skip }, async () => {
  await gw.call('run', { machine: 't1', command: 'true' });
  const pid = readPid();
  const code = await gw.stop();
  gw = null;
  assert.equal(code, 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});
