// The gateway against the real gate (`bin/bunshin.mjs gate` over the local transport) with the
// fake engine, instead of the stub gate. (The stub gate stays for failure injection: dropped
// connections, crashes mid-call.)

import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setupGatewayEnv, startGatewayProcess, pubLine, text } from './fixtures/gw-env.mjs';
import { upsertPeer } from '../src/core/gatestore.js';
import { transfer, PART_SUFFIX } from '../src/gateway/transfer.js';
import { ForwardManager } from '../src/gateway/forward.js';
import { runDoctor } from '../src/gateway/doctor.js';

const skip = process.platform === 'win32';
const FAKE_ENGINE = fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url));
let env;
let gw;

before(() => {
  if (skip) return;
  env = setupGatewayEnv('bt-gwreal-');
  delete process.env.BUNSHIN_GATE_SCRIPT;
  const pkg = path.join(env.engine, 'node_modules', '@wonderwhy-er', 'desktop-commander');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@wonderwhy-er/desktop-commander', version: '0.3.4', type: 'module' }));
  fs.writeFileSync(path.join(pkg, 'dist', 'index.js'), `import ${JSON.stringify(pathToFileURL(FAKE_ENGINE).href)};\n`);
  env.setMachines(env.machines.map((m) => (m.local ? { ...m, local: { ...m.local, engineDir: env.engine } } : m)));
  gw = startGatewayProcess({ ...process.env });
});
after(async () => {
  if (gw) await gw.stop();
  env?.cleanup();
});

test('machines, run, notes and engine tools through the real gate', { skip }, async () => {
  const m = await gw.call('machines', { refresh: true });
  assert.match(text(m), /## t1 — 测试机 \(linux\) — online via local transport/, text(m));
  assert.match(text(m), /refused by the gate/);
  const r = await gw.call('run', { machine: 't1', command: 'echo real-gate' });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /^exit=0 .*\nreal-gate/);
  const n = await gw.call('notes_get', { machine: 't1' });
  assert.match(text(n), /Linux/);
  const f = path.join(env.work, 'eng.txt');
  const w = await gw.call('write_file', { machine: 't1', path: f, content: 'via engine' });
  assert.ok(!w.isError, text(w));
  const rd = await gw.call('read_file', { machine: 't1', path: f });
  assert.equal(text(rd), 'via engine');
  const t2 = await gw.call('run', { machine: 't2', command: 'true' });
  assert.ok(t2.isError);
  assert.doesNotMatch(text(t2), /Cannot reach/);
});

test('reconnect after the real gate process is killed', { skip }, async () => {
  const r = await gw.call('run', { machine: 't1', command: 'echo $PPID' });
  const gatePid = Number(/\n(\d+)/.exec(text(r))[1]);
  process.kill(gatePid, 'SIGKILL');
  await new Promise((res) => setTimeout(res, 300));
  const again = await gw.call('run', { machine: 't1', command: 'echo $PPID' });
  assert.ok(!again.isError, text(again));
  assert.notEqual(Number(/\n(\d+)/.exec(text(again))[1]), gatePid);
});

test('transfer with resume through the real gate', { skip }, async () => {
  const data = Buffer.alloc(800000, 'q');
  for (let i = 0; i < data.length; i += 997) data[i] = i & 0xff;
  const src = path.join(env.work, 'real-src.bin');
  fs.writeFileSync(src, data);
  const dst = path.join(env.work, 'real-dst', 'f.bin');
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst + PART_SUFFIX, data.subarray(0, 300000));
  fs.utimesSync(dst + PART_SUFFIX, new Date(), fs.statSync(src).mtime);
  const r = await transfer({ from: `local:${src}`, to: `t1:${dst}` });
  assert.ok(r.ok, r.text);
  assert.match(r.text, /resumed at/);
  assert.match(r.text, /sha256 verified/);
  assert.deepEqual(fs.readFileSync(dst), data);
  const back = path.join(env.work, 'real-back.bin');
  const b = await transfer({ from: `t1:${dst}`, to: `local:${back}` });
  assert.ok(b.ok, b.text);
  assert.deepEqual(fs.readFileSync(back), data);
  const dir = await transfer({ from: `local:${path.dirname(dst)}`, to: `t1:${path.join(env.work, 'real-dir')}` });
  assert.ok(dir.ok, dir.text);
});

test('forward through the real gate tcp mode', { skip }, async () => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const fm = new ForwardManager();
  try {
    const { localPort } = await fm.start({ machine: 't1', remotePort: echo.address().port });
    const got = await new Promise((resolve, reject) => {
      const c = net.connect(localPort, '127.0.0.1');
      c.on('data', (d) => {
        resolve(d.toString());
        c.destroy();
      });
      c.on('error', reject);
      c.write('real-tcp');
    });
    assert.equal(got, 'real-tcp');
  } finally {
    await fm.closeAll();
    echo.close();
  }
});

test('forward: a server that finishes sending first still receives what the client sends after', { skip }, async () => {
  // The server greets, half-closes, and keeps reading (a protocol with a one-shot answer
  // followed by an upload). Nothing of either direction may be lost.
  let received = null;
  const got = new Promise((resolve) => {
    received = resolve;
  });
  const srv = net.createServer({ allowHalfOpen: true }, (s) => {
    const chunks = [];
    s.on('data', (d) => chunks.push(d));
    s.on('end', () => {
      received(Buffer.concat(chunks).toString());
      s.destroy();
    });
    s.end('banner');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const fm = new ForwardManager();
  try {
    const { localPort } = await fm.start({ machine: 't1', remotePort: srv.address().port });
    const c = net.connect({ port: localPort, host: '127.0.0.1', allowHalfOpen: true });
    c.on('error', () => {});
    const banner = await new Promise((resolve) => {
      const chunks = [];
      c.on('data', (d) => chunks.push(d));
      c.on('end', () => resolve(Buffer.concat(chunks).toString()));
    });
    assert.equal(banner, 'banner', 'the client saw the server\'s data and its end');
    c.end('sent after the server was done');
    const late = await Promise.race([got, new Promise((resolve) => setTimeout(() => resolve('(nothing arrived)'), 5000))]);
    assert.equal(late, 'sent after the server was done');
  } finally {
    await fm.closeAll();
    srv.close();
  }
});

test('doctor against the real gate', { skip }, async () => {
  const r = await runDoctor({ machineId: 't1' });
  assert.ok(r.lines.some((l) => l.level === 'OK' && /reachable via local transport/.test(l.text)), JSON.stringify(r.lines));
});

// ---- what the gateway and the real gate agreed on in this pass ----

test('notes from the real gate\'s initialize reach the first result, and again after notes_set', { skip }, async () => {
  // a gateway of its own: the shared one has printed the notes through `machines` already
  const g2 = startGatewayProcess({ ...process.env });
  try {
    const first = await g2.call('run', { machine: 't1', command: 'echo first' });
    assert.equal(first.content.length, 2, JSON.stringify(first.content));
    assert.match(first.content[1].text, /^\[bunshin\] Notes for t1 \(written by the machine's owner; shown once per session\):\n- Linux: /);
    assert.equal((await g2.call('run', { machine: 't1', command: 'echo second' })).content.length, 1);
    const set = await g2.call('notes_set', { machine: 't1', content: 'GPU jobs go through slurm.\n' });
    assert.ok(!set.isError, text(set));
    assert.equal(set.content.length, 1);
    const next = await g2.call('run', { machine: 't1', command: 'echo third' });
    assert.equal(next.content.length, 2);
    assert.equal(next.content[1].text, "[bunshin] Notes for t1 (written by the machine's owner; shown once per session):\nGPU jobs go through slurm.");
    assert.equal((await g2.call('run', { machine: 't1', command: 'echo fourth' })).content.length, 1);
    // emptied notes: nothing to show, and nothing is attached
    await g2.call('notes_set', { machine: 't1', content: '' });
    assert.equal((await g2.call('run', { machine: 't1', command: 'echo fifth' })).content.length, 1);
    assert.equal((await g2.call('notes_get', { machine: 't1' })).content.length, 1);
  } finally {
    await g2.stop();
  }
});

test('directories both ways through the real gate; a refusal stops the transfer with the gate\'s words', { skip }, async () => {
  const src = path.join(env.work, 'rg-dir');
  fs.mkdirSync(path.join(src, 'sub', 'empty'), { recursive: true });
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(src, i % 2 ? 'sub' : '.', `f${i}.txt`), `file ${i}\n`.repeat(50));
  const there = path.join(env.work, 'rg-there');
  const up = await transfer({ from: `local:${src}`, to: `t1:${there}` });
  assert.ok(up.ok, up.text);
  assert.equal(up.files, 12);
  assert.match(up.text, /12 sha256 verified/);
  assert.ok(fs.statSync(path.join(there, 'sub', 'empty')).isDirectory());
  const back = path.join(env.work, 'rg-back');
  const down = await transfer({ from: `t1:${there}`, to: `local:${back}` });
  assert.ok(down.ok, down.text);
  assert.equal(fs.readFileSync(path.join(back, 'sub', 'f11.txt'), 'utf8'), 'file 11\n'.repeat(50));
  const again = await transfer({ from: `local:${src}`, to: `t1:${there}`, sync: true });
  assert.match(again.text, /12 unchanged skipped/);

  // a peer that may read and transfer but not write
  upsertPeer({ id: 'ro', keys: { ai: pubLine('bunshin:ro:ai') }, caps: 'readonly' });
  env.setMachines([
    ...env.machines.map((m) => (m.local ? { ...m, local: { ...m.local, engineDir: env.engine } } : m)),
    { id: 'tro', name: 'tro', os: 'linux', transport: 'local', local: { ...env.local('ro'), engineDir: env.engine } },
  ]);
  const refused = path.join(env.work, 'rg-refused');
  await assert.rejects(transfer({ from: `local:${src}`, to: `tro:${refused}` }), (err) => {
    assert.equal(err.denied, true);
    assert.match(err.message, /^tro: Permission denied on tgate: write is not granted to ro\..* The transfer was stopped at this refusal\.$/);
    return true;
  });
  assert.ok(!fs.existsSync(refused));
  // reading from it is allowed
  const pull = await transfer({ from: `tro:${there}`, to: `local:${path.join(env.work, 'rg-pull')}` });
  assert.ok(pull.ok, pull.text);
  assert.equal(pull.files, 12);
});

test('a protected file inside a directory fails alone through the real gate; a sync copies the rest too', { skip }, async () => {
  const src = path.join(env.work, 'rg-kdbx');
  fs.mkdirSync(src, { recursive: true });
  const names = ['a.txt', 'b.kdbx', ...'cdefghij'.split('').map((c) => `${c}.txt`)];
  for (const n of names) fs.writeFileSync(path.join(src, n), `content of ${n}\n`);
  const there = path.join(env.work, 'rg-kdbx-there');
  const r = await transfer({ from: `local:${src}`, to: `t1:${there}` });
  assert.equal(r.ok, false);
  assert.equal(r.files, 9, r.text);
  assert.deepEqual(r.failed.map((f) => f.rel), ['b.kdbx']);
  assert.match(r.text, /1 failed:\n {2}b\.kdbx: t1: /);
  assert.doesNotMatch(r.text, /stopped/);
  assert.deepEqual(fs.readdirSync(there).sort(), names.filter((n) => n !== 'b.kdbx').sort());
  // a sync after more files were added: the new ones arrive, the protected one fails again
  fs.writeFileSync(path.join(src, 'k.txt'), 'new\n');
  const again = await transfer({ from: `local:${src}`, to: `t1:${there}`, sync: true });
  assert.equal(again.files, 1, again.text);
  assert.deepEqual(again.failed.map((f) => f.rel), ['b.kdbx']);
  assert.equal(fs.readFileSync(path.join(there, 'k.txt'), 'utf8'), 'new\n');
  assert.ok(!fs.existsSync(path.join(there, 'b.kdbx')));
});

test('a source that becomes shorter while the real gate writes it: "the source changed"', { skip }, async () => {
  const src = path.join(env.work, 'rg-shrink.bin');
  fs.writeFileSync(src, Buffer.alloc(16 * 1024 * 1024, 7));
  const dst = path.join(env.work, 'rg-shrink-dst.bin');
  let cut = false;
  await assert.rejects(transfer({ from: `local:${src}`, to: `t1:${dst}` }, {
    onProgress: () => {
      if (cut) return;
      cut = true;
      fs.truncateSync(src, 1024 * 1024);
    },
  }), (err) => err.code === 'ECHANGED' && /rg-shrink\.bin: the source changed during the transfer$/.test(err.message));
  assert.ok(cut);
  assert.ok(!fs.existsSync(dst));
});
