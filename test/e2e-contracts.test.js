// Both sides of the gateway <-> gate agreements at once: the gateway (as its own process, or
// its transfer / forward modules in this one) against the real gate (`bin/bunshin.mjs gate`
// over the local transport) with the fake engine. Each side has its own tests against a stub of
// the other; these fail when the two no longer mean the same thing:
// - keepalive: the gateway's pings keep a session, a gateway that goes silent loses it;
// - access withdrawn in the middle of a call ends the call with the gate's words;
// - a finished job is announced with the next result of that machine, once;
// - one confirmation for a whole transfer and for a tunnel, a denial stops the transfer;
// - a cancelled call gets no answer and leaves the session usable;
// - a permission withdrawn while a dialog is open wins over the person's "allow".

import { test, after, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setupGatewayEnv, startGatewayProcess, pubLine, text } from './fixtures/gw-env.mjs';
import { alive, readAudit, sleep, waitFor } from './fixtures/gate-harness.mjs';
import { gatePaths, upsertPeer } from '../src/core/gatestore.js';
import { jsonLine, lineReader } from '../src/core/jsonl.js';
import { getMachine } from '../src/core/clientstore.js';
import { Conn, newOp, oneShotGate } from '../src/gateway/conn.js';
import { transfer } from '../src/gateway/transfer.js';
import { ForwardManager } from '../src/gateway/forward.js';

const skip = process.platform === 'win32';
const FAKE_ENGINE = fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url));
// The gate re-checks access every 100 ms and gives up a session 1.5 s after the last message of
// a gateway that has pinged before; the gateway pings every 100 ms.
const GATE_ENV = { BUNSHIN_WATCH_MS: '100', BUNSHIN_GATE_IDLE_MS: '1500', BUNSHIN_GATE_IDLE_TICK_MS: '100', BUNSHIN_DESKTOP_ANY_OS: '1' };
const GATEWAY_ENV = { BUNSHIN_KEEPALIVE_MS: '100', BUNSHIN_KEEPALIVE_DEAD_MS: '4000' };
let env;
let gw;
const helpers = new Set();

before(() => {
  if (skip) return;
  env = setupGatewayEnv('bt-e2ec-');
  delete process.env.BUNSHIN_GATE_SCRIPT;
  const pkg = path.join(env.engine, 'node_modules', '@wonderwhy-er', 'desktop-commander');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@wonderwhy-er/desktop-commander', version: '0.3.4', type: 'module' }));
  fs.writeFileSync(path.join(pkg, 'dist', 'index.js'), `import ${JSON.stringify(pathToFileURL(FAKE_ENGINE).href)};\n`);
  // tc: an accessor whose file transfers and tunnels need a confirmation on the machine.
  upsertPeer({ id: 'conf', name: 'conf', keys: { ai: pubLine('bunshin:conf:ai') }, caps: { transfer: 'confirm', read: 'confirm', write: 'confirm', forward: 'confirm' } });
  const real = (peer) => ({ ...env.local(peer, GATE_ENV), engineDir: env.engine });
  env.setMachines([
    { id: 't1', name: '测试机', os: 'linux', transport: 'local', local: real('master') },
    { id: 'tc', name: 'tc', os: 'linux', transport: 'local', local: real('conf') },
  ]);
  gw = startGatewayProcess({ ...process.env, ...GATEWAY_ENV });
});
after(async () => {
  if (gw) {
    try {
      gw.child.kill('SIGCONT');
    } catch { /* gone */ }
    await gw.stop();
  }
  env?.cleanup();
});
afterEach(() => {
  for (const h of helpers) h.close();
});

/** The pid of the gate process that serves t1's session (the shell's parent). */
async function gatePid() {
  const r = await gw.call('run', { machine: 't1', command: 'echo $PPID' });
  assert.ok(!r.isError, text(r));
  return Number(/\n(\d+)/.exec(text(r))[1]);
}

/** A fake desktop helper that answers confirm dialogs; `answer(params, nth)` gives the decision. */
async function fakeHelper(answer = () => 'allow') {
  const token = crypto.randomBytes(32).toString('hex');
  const confirms = [];
  const socks = new Set();
  const server = net.createServer((sock) => {
    socks.add(sock);
    lineReader(sock, async (line) => {
      const msg = JSON.parse(line);
      if (msg.token !== token) return sock.destroy();
      let result = {};
      if (msg.method === 'ping') result = { version: 'test', sessionId: 1, user: 'alice', elevated: false, locked: false };
      else if (msg.method === 'confirm') {
        confirms.push(msg.params);
        result = { decision: await answer(msg.params, confirms.length) };
      }
      if (!sock.destroyed) sock.write(jsonLine({ id: msg.id, result }));
    });
    sock.on('error', () => {});
    sock.on('close', () => socks.delete(sock));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fs.mkdirSync(env.run, { recursive: true });
  const file = path.join(env.run, 'desktop-1.json');
  fs.writeFileSync(file, JSON.stringify({ port: server.address().port, token, pid: process.pid, sessionId: 1, user: 'alice', elevated: false, version: 'test', started: new Date().toISOString() }));
  const h = {
    confirms,
    close() {
      helpers.delete(h);
      for (const s of socks) s.destroy();
      server.close();
      fs.rmSync(file, { force: true });
    },
  };
  helpers.add(h);
  return h;
}

function tree(name, files = 6) {
  const dir = path.join(env.work, name);
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  for (let i = 0; i < files; i++) fs.writeFileSync(path.join(dir, i % 2 ? 'sub' : '.', `f${i}.txt`), `file ${i}\n`.repeat(40));
  return dir;
}

test('keepalive: pings keep an idle session; a gateway that goes silent loses it and reconnects later', { skip, timeout: 60000 }, async () => {
  const first = await gatePid();
  // Longer than the gate's idle limit plus its two checks: only the pings explain a survivor.
  await sleep(2500);
  assert.equal(await gatePid(), first, 'the session outlived the idle limit');
  assert.ok(!readAudit(env.gate).some((e) => e.tool === 'session' && e.result === 'idle'));

  // The gateway stops (a laptop that sleeps, a link that swallows everything): no message
  // reaches the gate any more, and it ends the session by itself.
  // (The audit entry is the sign: a stopped parent cannot reap the gate, so its pid stays.)
  const idleEntries = () => readAudit(env.gate).filter((e) => e.tool === 'session' && e.result === 'idle');
  gw.child.kill('SIGSTOP');
  try {
    await waitFor(() => idleEntries().length > 0, 15000, 'the gate to give up the silent session');
  } finally {
    gw.child.kill('SIGCONT');
  }
  const idle = idleEntries();
  assert.equal(idle.length, 1);
  assert.equal(idle[0].peer, 'master');
  assert.match(idle[0].summary, /no message from the gateway for \d+ s/);
  await waitFor(() => !alive(first), 10000, 'the gate process to end');
  // Back again: the next call gets a new session, not an error.
  const second = await gatePid();
  assert.notEqual(second, first);
});

test('access suspended in the middle of a call: the command stops and the AI reads why', { skip, timeout: 60000 }, async () => {
  const pid = await gatePid();
  const marker = path.join(env.work, 'suspend-marker');
  const t0 = Date.now();
  const running = gw.call('run', { machine: 't1', command: `echo $$ > ${marker}; sleep 30` });
  const shell = Number((await waitFor(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim(), 10000, 'the command to start')));
  upsertPeer({ id: 'master', suspended: true });
  try {
    const r = await running;
    assert.ok(Date.now() - t0 < 15000, 'the call ended with the access, not with the command');
    assert.ok(r.isError, text(r));
    assert.match(text(r), /suspended/, text(r));
    assert.doesNotMatch(text(r), /Cannot reach|Connection lost/, 'a permission message, not a connection error');
    await waitFor(() => !alive(pid) && !alive(shell), 10000, 'the gate and the command to end');
    const audit = readAudit(env.gate);
    assert.ok(audit.some((e) => e.peer === 'master' && e.tool === 'session' && e.result === 'revoked'), 'the gate recorded why the session ended');
    const again = await gw.call('run', { machine: 't1', command: 'true' });
    assert.ok(again.isError);
    assert.match(text(again), /suspended/);
  } finally {
    upsertPeer({ id: 'master', suspended: false });
  }
  const back = await gw.call('run', { machine: 't1', command: 'echo back' });
  assert.ok(!back.isError, text(back));
  assert.match(text(back), /^exit=0 .*\nback/);
});

test('a finished job is announced with the next result from that machine, exactly once', { skip, timeout: 60000 }, async () => {
  // The job waits for a file: one that ended before job_start returned would be announced with
  // that very result (seen on a busy machine), and this test is about the next one.
  const go = path.join(env.work, 'job-go');
  const started = await gw.call('job_start', { machine: 't1', command: `while [ ! -e '${go}' ]; do sleep 0.1; done; echo job-says-hi`, name: 'e2e-notice' });
  assert.ok(!started.isError, text(started));
  assert.doesNotMatch(text(started), /\[bunshin\] Job/);
  const id = /Started job (\S+) /.exec(text(started))[1];
  const before = await gw.call('run', { machine: 't1', command: 'echo before' });
  assert.doesNotMatch(text(before), /\[bunshin\] Job/, 'nothing is announced while the job runs');
  fs.writeFileSync(go, '');
  await waitFor(() => fs.existsSync(path.join(env.gate, 'jobs', id, 'exit.json')), 15000, 'the job to finish');
  // The notice needs the finish hook to have completed exit.json (it runs after the command).
  const notice = new RegExp(`\\[bunshin\\] Job ${id} "e2e-notice" finished .* ago: exit=0\\. Read its output with job_output\\.`);
  const next = await waitFor(async () => {
    const r = await gw.call('run', { machine: 't1', command: 'echo after' });
    return notice.test(text(r)) ? r : null;
  }, 10000, 'the notice');
  assert.match(text(next), /^exit=0 \(\d+ ms\)\nafter/, 'the result itself is unchanged and comes first');
  assert.equal(next.content.filter((c) => notice.test(c.text)).length, 1, 'its own content item');
  const later = await gw.call('run', { machine: 't1', command: 'echo later' });
  assert.doesNotMatch(text(later), /\[bunshin\] Job/);
  const out = await gw.call('job_output', { machine: 't1', id });
  assert.match(text(out), /job-says-hi/);
});

test('a cancelled call gets no answer; the session and the next call are not affected', { skip, timeout: 60000 }, async () => {
  const pid = await gatePid();
  let id;
  const call = gw.client.request('tools/call', { name: 'run', arguments: { machine: 't1', command: 'sleep 3; echo late' } }, { timeoutMs: 1500, onId: (n) => { id = n; } });
  await sleep(300);
  gw.client.notify('notifications/cancelled', { requestId: id, reason: 'test' });
  await assert.rejects(call, (err) => err.code === 'ETIMEDOUT', 'no response for a cancelled request');
  assert.equal(await gatePid(), pid, 'the gate took the forwarded notice without ending the session');
});

test('one confirmation covers a whole transfer; each transfer asks once; a denial stops it at once', { skip, timeout: 60000 }, async () => {
  const h = await fakeHelper((params, nth) => (nth <= 2 ? 'allow' : 'deny'));
  const src = tree('conf-src');
  const there = path.join(env.work, 'conf-there');
  // local -> machine: stat, mkdir, hash and put of every file are one question, and it names
  // everything the operation needs there (it reads before it writes).
  const up = await transfer({ from: `local:${src}`, to: `tc:${there}` });
  assert.ok(up.ok, up.text);
  assert.equal(up.files, 6);
  assert.equal(h.confirms.length, 1, `one dialog, got: ${h.confirms.map((c) => c.message).join(' | ')}`);
  assert.ok(h.confirms[0].message.includes(there), h.confirms[0].message);
  const grants = JSON.parse(fs.readFileSync(path.join(env.gate, 'confirm-grants.json'), 'utf8')).grants.filter((g) => g.peer === 'conf');
  assert.equal(grants.length, 1);
  assert.equal(grants[0].scope, 'op');
  assert.deepEqual([...grants[0].caps].sort(), ['read', 'transfer', 'write']);
  assert.equal(grants[0].target, there);
  // machine -> local is another operation: one more question.
  const back = path.join(env.work, 'conf-back');
  const down = await transfer({ from: `tc:${there}`, to: `local:${back}` });
  assert.ok(down.ok, down.text);
  assert.equal(h.confirms.length, 2);
  assert.equal(fs.readFileSync(path.join(back, 'sub', 'f5.txt'), 'utf8'), 'file 5\n'.repeat(40));
  // Denied: the transfer ends with the refusal and nobody is asked again for the other files.
  await assert.rejects(transfer({ from: `local:${src}`, to: `tc:${path.join(env.work, 'conf-denied')}` }), (err) => {
    assert.equal(err.denied, true, err.message);
    assert.match(err.message, /^tc: The user at tgate denied this /);
    return true;
  });
  assert.equal(h.confirms.length, 3, 'one question for the denied transfer');
  assert.ok(!fs.existsSync(path.join(env.work, 'conf-denied')));
});

test('a dialog the real gate announces keeps the gateway waiting past its own time limit', { skip, timeout: 60000 }, async () => {
  // The gate says "a dialog is open" in its own words (a stderr line for one-shot modes, a
  // notification in a session); the gateway must read exactly those.
  const h = await fakeHelper(async () => {
    await sleep(1500);
    return 'allow';
  });
  const f = path.join(env.work, 'ask-first.txt');
  fs.writeFileSync(f, 'x');
  const tc = getMachine('tc');
  let t0 = Date.now();
  const { reply } = await oneShotGate(tc, 'stat', { path: f, op: newOp() }, { timeoutMs: 500 });
  assert.equal(reply.ok, true);
  assert.equal(reply.exists, true);
  assert.ok(Date.now() - t0 >= 1400, 'the answer came after the dialog, later than the 500 ms limit');
  assert.equal(h.confirms.length, 1);
  // Without an operation id the gate announces nothing (an older gateway would show the line
  // to the AI as an error): the same wait ends at the caller's limit.
  await assert.rejects(oneShotGate(tc, 'stat', { path: f }, { timeoutMs: 500 }), (err) => err.code === 'ETIMEDOUT');
  await waitFor(() => h.confirms.length === 2, 5000, 'the second dialog');

  // A session: read_file needs `read`, which is in confirm mode for this accessor.
  const conn = new Conn(tc);
  try {
    t0 = Date.now();
    const r = await conn.call('read_file', { path: f }, { timeoutMs: 500 });
    assert.ok(!r.isError, text(r));
    assert.equal(text(r), 'x');
    assert.ok(Date.now() - t0 >= 1400);
  } finally {
    await conn.close(500);
  }
});

test('one confirmation covers every connection of a forward', { skip, timeout: 60000 }, async () => {
  const h = await fakeHelper();
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const fm = new ForwardManager();
  const once = (port, word) => new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1');
    c.on('data', (d) => {
      resolve(d.toString());
      c.destroy();
    });
    c.on('error', reject);
    c.on('close', () => reject(new Error('closed without an answer')));
    c.write(word);
  });
  try {
    const { localPort } = await fm.start({ machine: 'tc', remotePort: echo.address().port });
    assert.equal(await once(localPort, 'one'), 'one');
    assert.equal(await once(localPort, 'two'), 'two');
    assert.equal(await once(localPort, 'three'), 'three');
    assert.equal(h.confirms.length, 1, 'each connection is its own gate process; the answer is remembered for the tunnel');
    assert.ok(h.confirms[0].message.includes(`127.0.0.1:${echo.address().port}`), h.confirms[0].message);
  } finally {
    await fm.closeAll();
    echo.close();
  }
});

test('a capability withdrawn while the dialog is open: the tunnel is refused although the person allowed it', { skip, timeout: 60000 }, async () => {
  // gate-a decides everything again after the dialog (GateContext.authorize); gate-c's tcp mode
  // must not connect on the stale answer, and the gateway's forward must close the connection
  // without anything reaching the target. A tunnel is one gate process per connection with no
  // later step that would refuse it, so only the second decision can stop it.
  const peersFile = gatePaths().peersJson;
  const h = await fakeHelper(async () => {
    upsertPeer({ id: 'conf', caps: { forward: 'deny' } });
    // The gate notices changes by mtime: make sure this one is seen within the same millisecond.
    const t = new Date(Date.now() + 2000);
    fs.utimesSync(peersFile, t, t);
    return 'allow';
  });
  let reached = 0;
  const echo = net.createServer((sock) => {
    reached++;
    sock.pipe(sock);
  });
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const fm = new ForwardManager();
  try {
    const { localPort } = await fm.start({ machine: 'tc', remotePort: echo.address().port });
    const got = await new Promise((resolve) => {
      const c = net.connect(localPort, '127.0.0.1');
      let data = '';
      c.on('data', (d) => { data += d; });
      c.on('error', () => resolve({ data, closed: true }));
      c.on('close', () => resolve({ data, closed: true }));
      c.write('hello');
    });
    assert.equal(got.data, '', 'nothing came back through the tunnel');
    assert.equal(h.confirms.length, 1, 'the person was asked and said allow');
    assert.equal(reached, 0, 'the target was never connected');
    const refused = readAudit(gatePaths().dir).filter((e) => e.peer === 'conf' && e.mode === 'tcp' && e.ok === false);
    assert.ok(refused.length >= 1, 'the gate recorded the refusal');
  } finally {
    await fm.closeAll();
    echo.close();
    upsertPeer({ id: 'conf', caps: { forward: 'confirm' } });
  }
});

test('access suspended during a directory transfer stops it at the next file, not one refusal per file', { skip, timeout: 60000 }, async () => {
  // The gate marks a refusal that is about the peer (entry check, authorize, access withdrawn
  // mid-stream) `fatal`; the gateway stops the whole transfer at it. Without the marker every
  // remaining file would be tried and refused one by one, each with its own gate process.
  const src = tree('susp-src', 24);
  const dst = path.join(env.work, 'susp-dst');
  const deniedBefore = readAudit(env.gate).filter((e) => e.peer === 'master' && e.ok === false).length;
  let suspended = false;
  try {
    await assert.rejects(transfer({ from: `local:${src}`, to: `t1:${dst}` }, {
      onProgress: (p) => {
        if (!suspended && p.files >= 1) {
          suspended = true;
          upsertPeer({ id: 'master', suspended: true });
        }
      },
    }), (err) => {
      assert.equal(err.denied, true, err.message);
      assert.match(err.message, /suspended/);
      assert.match(err.message, /The transfer was stopped at this refusal/);
      return true;
    });
  } finally {
    upsertPeer({ id: 'master', suspended: false });
  }
  assert.ok(suspended, 'at least one file was copied before the suspension');
  const refusals = readAudit(env.gate).filter((e) => e.peer === 'master' && e.ok === false).length - deniedBefore;
  const copied = fs.existsSync(dst) ? fs.readdirSync(dst, { recursive: true }).filter((n) => n.endsWith('.txt')).length : 0;
  assert.ok(copied < 24, `the transfer stopped early (${copied} copied)`);
  // At most the files already in flight are refused; the rest are never tried.
  assert.ok(refusals <= 8, `${refusals} refusals recorded`);
});

test('write without run: startup files and bunshin\'s own files are refused through the gateway, the rest of a directory still arrives', { skip, timeout: 60000 }, async () => {
  // CONTRACTS §C: the gate refuses these paths whatever features.protect says; the gateway must
  // pass the refusal on with the gate's words, never leave a part file in such a place, and (a
  // refusal about one path, not about the peer) still copy the other files of a directory.
  upsertPeer({ id: 'wr', name: 'wr', keys: { ai: pubLine('bunshin:wr:ai') }, caps: { read: 'auto', write: 'auto', transfer: 'auto', run: 'deny' } });
  const machines = JSON.parse(fs.readFileSync(path.join(env.bhome, 'machines.json'), 'utf8')).machines.filter((m) => m.id !== 'tw');
  const t1 = machines.find((m) => m.id === 't1');
  machines.push({ ...t1, id: 'tw', name: 'tw', local: { ...t1.local, peer: 'wr' } });
  env.setMachines(machines);
  const home = process.env.HOME;
  const one = path.join(env.work, 'startup-src.txt');
  fs.writeFileSync(one, 'echo planted\n');

  // A shell startup file: refused, with the reason, and nothing (not even a part) is left there.
  await assert.rejects(transfer({ from: `local:${one}`, to: `tw:${path.join(home, '.bashrc')}` }), (err) => {
    assert.match(err.message, /startup file location/, err.message);
    assert.match(err.message, /run permission/, err.message);
    return true;
  });
  assert.ok(!fs.existsSync(path.join(home, '.bashrc')));
  assert.ok(!fs.existsSync(path.join(home, '.bashrc.bunshin-part')));
  // The same rule for the engine's write tool.
  const w = await gw.call('write_file', { machine: 'tw', path: path.join(home, '.profile'), content: 'echo planted\n' });
  assert.ok(w.isError, text(w));
  assert.match(text(w), /startup file location/);
  assert.ok(!fs.existsSync(path.join(home, '.profile')));
  // bunshin's own directories: refused for every peer, whatever its capabilities.
  await assert.rejects(transfer({ from: `local:${one}`, to: `tw:${path.join(env.gate, 'planted.json')}` }), /belongs to bunshin itself/);
  assert.ok(!fs.existsSync(path.join(env.gate, 'planted.json')));

  // A directory whose files include a startup file: that file fails alone.
  const src = path.join(env.work, 'startup-tree');
  fs.mkdirSync(path.join(src, '.config', 'autostart'), { recursive: true });
  fs.writeFileSync(path.join(src, 'notes.txt'), 'plain\n');
  fs.writeFileSync(path.join(src, '.config', 'autostart', 'x.desktop'), '[Desktop Entry]\n');
  const dst = path.join(home, 'from-tree');
  fs.mkdirSync(path.join(dst, '.config'), { recursive: true });
  const r = await transfer({ from: `local:${src}`, to: `tw:${dst}` }).catch((err) => err);
  // ~/from-tree/.config/autostart is not a startup location (only ~/.config/autostart is), so
  // everything arrives there; the real autostart directory is refused below.
  assert.ok(r.ok, r.message || r.text);
  assert.equal(fs.readFileSync(path.join(dst, 'notes.txt'), 'utf8'), 'plain\n');
  const r2 = await transfer({ from: `local:${src}`, to: `tw:${home}` }).catch((err) => err);
  const msg = r2.message || r2.text;
  assert.match(msg, /startup file location/, msg);
  assert.equal(fs.readFileSync(path.join(home, 'notes.txt'), 'utf8'), 'plain\n', 'the other file was copied');
  assert.ok(!fs.existsSync(path.join(home, '.config', 'autostart', 'x.desktop')));

  // A peer whose run is auto may write there (refusing would only be noise, §C.2 step 2).
  const ok = await transfer({ from: `local:${one}`, to: `t1:${path.join(home, '.config', 'autostart', 'e2e.desktop')}` });
  assert.ok(ok.ok, ok.text);
  fs.rmSync(path.join(home, '.config', 'autostart', 'e2e.desktop'));
});
