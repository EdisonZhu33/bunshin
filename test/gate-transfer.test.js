import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { gateEnv, teardown, newKeyLine, oneLine, runToEnd, spawnGate, readAudit, waitFor } from './fixtures/gate-harness.mjs';
import { loadGate, saveGate, upsertPeer } from '../src/core/gatestore.js';
import { runTransfer, setLockTiming } from '../src/gate/transfer.js';

const env = gateEnv('bt-gxfer-');
after(async () => {
  await teardown(env.gate);
  env.cleanup();
});
upsertPeer({ id: 'alice', keys: { ai: newKeyLine('alice') }, caps: 'full' });
upsertPeer({ id: 'ro', keys: { ai: newKeyLine('ro') }, caps: 'readonly' });
upsertPeer({ id: 'notx', keys: { ai: newKeyLine('notx') }, caps: { read: 'auto', write: 'auto' } });

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const allBytes = Buffer.from(Array.from({ length: 256 * 40 }, (_, i) => i % 256));

function splitHeader(buf) {
  const nl = buf.indexOf(10);
  return { header: JSON.parse(buf.subarray(0, nl).toString('utf8')), body: buf.subarray(nl + 1) };
}

test('get: header then exact bytes; offset; errors', async () => {
  const f = path.join(env.work, 'bin.dat');
  fs.writeFileSync(f, allBytes);
  fs.utimesSync(f, new Date(), new Date('2026-01-02T03:04:05.678Z'));
  let r = await runToEnd(spawnGate({ peer: 'alice', mode: 'get', arg: { path: f } }));
  assert.equal(r.code, 0, r.stderr);
  let { header, body } = splitHeader(r.out);
  assert.deepEqual(header, { ok: true, size: allBytes.length, mtime: Date.parse('2026-01-02T03:04:05.678Z'), mode: fs.statSync(f).mode & 0o777 });
  assert.ok(body.equals(allBytes), 'binary clean');
  r = await runToEnd(spawnGate({ peer: 'alice', mode: 'get', arg: { path: f, offset: 1000 } }));
  ({ header, body } = splitHeader(r.out));
  assert.equal(header.size, allBytes.length);
  assert.ok(body.equals(allBytes.subarray(1000)));
  r = await runToEnd(spawnGate({ peer: 'alice', mode: 'get', arg: { path: f, offset: allBytes.length } }));
  assert.equal(splitHeader(r.out).body.length, 0);
  const cases = [
    [{ path: f, offset: allBytes.length + 1 }, 1, /beyond the end/],
    [{ path: env.work }, 1, /is a directory/],
    [{ path: path.join(env.work, 'nope') }, 1, /does not exist/],
    [{ path: path.join(env.home, '.ssh', 'authorized_keys') }, 3, /protected path/],
    [{ path: f, offset: -1 }, 2, /offset must be/],
    [{}, 2, /needs \{path\}/],
  ];
  for (const [arg, code, re] of cases) {
    const o = await oneLine({ peer: 'alice', mode: 'get', arg });
    assert.equal(o.code, code, JSON.stringify(arg) + o.text);
    assert.equal(o.reply.ok, false);
    assert.match(o.reply.error, re);
  }
  const denied = await oneLine({ peer: 'notx', mode: 'get', arg: { path: f } });
  assert.equal(denied.code, 3);
  assert.match(denied.reply.error, /transfer is not granted to notx/);
  const audit = readAudit(env.gate).filter((e) => e.mode === 'get' && e.ok);
  assert.ok(audit.some((e) => e.summary === f && e.cap === 'transfer+read' && e.bytes === allBytes.length));
});

test('put: new file with size and mtime, sha256, refusing overwrite, overwrite', async () => {
  const dest = path.join(env.work, 'up', 'deep', 'file.bin');
  const mtime = Date.parse('2025-05-06T07:08:09.000Z');
  let r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dest, size: allBytes.length, mtime } }, allBytes);
  assert.equal(r.code, 0, r.text + r.stderr);
  assert.deepEqual(r.reply, { ok: true, size: allBytes.length, sha256: sha(allBytes) });
  assert.ok(fs.readFileSync(dest).equals(allBytes));
  assert.equal(fs.statSync(dest).mtimeMs, mtime);
  assert.ok(!fs.existsSync(dest + '.bunshin-part'));
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dest } }, Buffer.from('other'));
  assert.equal(r.code, 1);
  assert.match(r.reply.error, /already exists.*overwrite:true/);
  assert.ok(fs.readFileSync(dest).equals(allBytes), 'not replaced');
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dest, overwrite: true } }, Buffer.from('other'));
  assert.equal(r.reply.ok, true);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'other');
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: path.join(env.work, 'nodir', 'x'), mkdirs: false } }, Buffer.from('x'));
  assert.match(r.reply.error, /does not exist \(mkdirs is false\)/);
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: path.join(env.work, 'small'), size: 2 } }, Buffer.from('xyz'));
  assert.match(r.reply.error, /more data than size 2/);
  assert.ok(!fs.existsSync(path.join(env.work, 'small.bunshin-part')));
  // permissions
  r = await oneLine({ peer: 'ro', mode: 'put', arg: { path: path.join(env.work, 'ro.txt') } }, Buffer.from('x'));
  assert.equal(r.code, 3);
  assert.match(r.reply.error, /write is not granted to ro/);
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: path.join(env.home, '.ssh', 'authorized_keys'), overwrite: true } }, Buffer.from('x'));
  assert.equal(r.code, 3);
  assert.match(r.reply.error, /belongs to bunshin itself|protected path/);
  assert.equal(r.reply.code, 'E_DENIED');
});

test('put resume: partial upload, stat shows the part, wrong offset refused, resume completes', async () => {
  const dest = path.join(env.work, 'resume.bin');
  const data = crypto.randomBytes(5000);
  const mtime = Date.parse('2024-02-03T04:05:06.000Z');
  let r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dest, size: data.length, mtime } }, data.subarray(0, 1234));
  assert.equal(r.code, 1);
  assert.equal(r.reply.ok, false);
  assert.equal(r.reply.partSize, 1234);
  assert.match(r.reply.error, /received 1234 of 5000 bytes; resume with offset 1234/);
  const st = await oneLine({ peer: 'alice', mode: 'stat', arg: { path: dest } });
  assert.deepEqual(st.reply, { ok: true, exists: false, isDir: false, size: 0, mtime: null, partSize: 1234, partMtime: mtime });
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dest, offset: 1000, size: data.length, mtime } }, data.subarray(1000));
  assert.match(r.reply.error, /does not match the partial file \(1234 bytes\)/);
  assert.equal(r.reply.partSize, 1234);
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dest, offset: 1234, size: data.length, mtime } }, data.subarray(1234));
  assert.deepEqual(r.reply, { ok: true, size: data.length, sha256: sha(data) });
  assert.ok(fs.readFileSync(dest).equals(data));
  // offset 0 restarts (truncates a stale part)
  fs.writeFileSync(dest + 'x.bunshin-part', 'stale stale stale');
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dest + 'x', offset: 0 } }, Buffer.from('fresh'));
  assert.equal(r.reply.ok, true);
  assert.equal(fs.readFileSync(dest + 'x', 'utf8'), 'fresh');
});

test('stat and hash', async () => {
  const f = path.join(env.work, 'h.txt');
  fs.writeFileSync(f, 'hash me');
  const st = await oneLine({ peer: 'ro', mode: 'stat', arg: { path: f } });
  assert.equal(st.reply.exists, true);
  assert.equal(st.reply.isDir, false);
  assert.equal(st.reply.size, 7);
  assert.equal(st.reply.mtime, Math.floor(fs.statSync(f).mtimeMs));
  assert.equal(st.reply.partSize, 0);
  const d = await oneLine({ peer: 'ro', mode: 'stat', arg: { path: env.work } });
  assert.equal(d.reply.isDir, true);
  const h = await oneLine({ peer: 'ro', mode: 'hash', arg: { path: f, algo: 'sha256' } });
  assert.deepEqual(h.reply, { ok: true, sha256: sha(Buffer.from('hash me')), size: 7 });
  const bad = await oneLine({ peer: 'ro', mode: 'hash', arg: { path: f, algo: 'md5' } });
  assert.equal(bad.code, 2);
  assert.match(bad.reply.error, /Unsupported hash/);
});

test('list: recursive entries, protected and symlinked dirs skipped, max, non-recursive', async () => {
  const root = path.join(env.work, 'tree');
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'top.txt'), '12345');
  fs.writeFileSync(path.join(root, 'a', 'b', 'deep.txt'), 'x');
  fs.symlinkSync(path.join(env.work), path.join(root, 'linkdir'));
  fs.mkdirSync(path.join(env.home, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(env.home, '.bunshin'), { recursive: true });
  fs.writeFileSync(path.join(env.home, '.ssh', 'id_test'), 'secret');
  fs.symlinkSync(path.join(env.home, '.ssh', 'id_test'), path.join(root, 'sneaky'));
  fs.symlinkSync(path.join(root, 'top.txt'), path.join(root, 'alias.txt'));
  const r = await oneLine({ peer: 'ro', mode: 'list', arg: { path: root } });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.reply.root, root);
  const rels = r.reply.entries.map((e) => e.rel).sort();
  assert.deepEqual(rels, ['a', 'a/b', 'a/b/deep.txt', 'alias.txt', 'top.txt']);
  assert.equal(r.reply.skipped, 2, 'symlinked dir and link into a protected path');
  const top = r.reply.entries.find((e) => e.rel === 'top.txt');
  assert.deepEqual(top, { rel: 'top.txt', isDir: false, size: 5, mtime: Math.floor(fs.statSync(path.join(root, 'top.txt')).mtimeMs) });
  assert.equal(r.reply.entries.find((e) => e.rel === 'a').isDir, true);
  // listing the home skips protected dirs silently
  const h = await oneLine({ peer: 'ro', mode: 'list', arg: { path: env.home, recursive: false } });
  const names = h.reply.entries.map((e) => e.rel);
  assert.ok(!names.includes('.ssh') && !names.includes('.bunshin'));
  assert.ok(h.reply.skipped >= 2);
  const nr = await oneLine({ peer: 'ro', mode: 'list', arg: { path: root, recursive: false } });
  assert.deepEqual(nr.reply.entries.map((e) => e.rel).sort(), ['a', 'alias.txt', 'top.txt']);
  const mx = await oneLine({ peer: 'ro', mode: 'list', arg: { path: root, max: 2 } });
  assert.equal(mx.reply.entries.length, 2);
  assert.equal(mx.reply.truncated, true);
  const file = await oneLine({ peer: 'ro', mode: 'list', arg: { path: path.join(root, 'top.txt') } });
  assert.match(file.reply.error, /not a directory/);
});

test('list: bunshin\'s own directories stay hidden when protection is switched off', async () => {
  // The switch releases the private-files list (.ssh and the like), never the gate's data, the
  // client home or the run directory: their file names and sizes are not for an accessor.
  const g = loadGate();
  saveGate({ ...g, features: { ...g.features, protect: false } });
  try {
    fs.mkdirSync(path.join(env.home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(env.home, '.ssh', 'listed-when-off'), 'x');
    fs.mkdirSync(env.bhome, { recursive: true });
    fs.writeFileSync(path.join(env.bhome, 'client-secret'), 'x');
    fs.mkdirSync(env.run, { recursive: true });
    fs.writeFileSync(path.join(env.run, 'helper-token'), 'x');
    const r = await oneLine({ peer: 'ro', mode: 'list', arg: { path: env.root } });
    assert.equal(r.code, 0, r.text);
    const rels = r.reply.entries.map((e) => e.rel);
    assert.ok(rels.includes('h/.ssh/listed-when-off'), 'the private list is released');
    const own = rels.filter((rel) => /^(gate|run|h\/\.bunshin)(\/|$)/.test(rel));
    assert.deepEqual(own, [], 'nothing of the gate, the client home or the run directory');
    assert.ok(r.reply.skipped >= 3);
    // ... and a link elsewhere that points into them is not followed either.
    const linked = path.join(env.work, 'link-out');
    fs.mkdirSync(linked, { recursive: true });
    fs.symlinkSync(path.join(env.gate, 'peers.json'), path.join(linked, 'peers'));
    const l = await oneLine({ peer: 'ro', mode: 'list', arg: { path: linked } });
    assert.deepEqual(l.reply.entries, []);
  } finally {
    saveGate(g);
  }
});

test('put {dir:true}: creates directories with the write rules, never reads stdin', async () => {
  const d = path.join(env.work, 'mk', 'a', 'b');
  let o = await oneLine({ peer: 'alice', mode: 'put', arg: { path: d, dir: true } });
  assert.equal(o.code, 0, o.text);
  assert.deepEqual(o.reply, { ok: true, created: true });
  assert.ok(fs.statSync(d).isDirectory());
  o = await oneLine({ peer: 'alice', mode: 'put', arg: { path: d, dir: true } });
  assert.deepEqual(o.reply, { ok: true, created: false });
  const f = path.join(env.work, 'mk', 'file.txt');
  fs.writeFileSync(f, 'x');
  o = await oneLine({ peer: 'alice', mode: 'put', arg: { path: f, dir: true } });
  assert.equal(o.code, 1);
  assert.match(o.reply.error, /not a directory/);
  o = await oneLine({ peer: 'alice', mode: 'put', arg: { path: path.join(env.home, '.ssh', 'newdir'), dir: true } });
  assert.equal(o.code, 3);
  assert.match(o.reply.error, /protected path/);
  o = await oneLine({ peer: 'ro', mode: 'put', arg: { path: path.join(env.work, 'mk', 'ro'), dir: true } });
  assert.equal(o.code, 3);
  assert.ok(!fs.existsSync(path.join(env.work, 'mk', 'ro')));
});

// --- protocol points of this pass (CONTRACTS M.2, M.3, M.5) -----------------------------------

test('get / hash honor length: exactly the bytes the caller saw, even when the file grew since', async () => {
  const f = path.join(env.work, 'growing.log');
  const first = crypto.randomBytes(70000);
  fs.writeFileSync(f, first);
  const seen = fs.statSync(f).size;
  fs.appendFileSync(f, crypto.randomBytes(30000)); // written after the caller's stat
  let r = await runToEnd(spawnGate({ peer: 'alice', mode: 'get', arg: { path: f, length: seen } }));
  assert.equal(r.code, 0, r.stderr);
  let { header, body } = splitHeader(r.out);
  assert.equal(header.size, 100000, 'size stays the size of the file');
  assert.equal(header.length, seen, 'length says how many bytes follow');
  assert.ok(body.equals(first));
  r = await runToEnd(spawnGate({ peer: 'alice', mode: 'get', arg: { path: f, offset: 1000, length: 500 } }));
  ({ header, body } = splitHeader(r.out));
  assert.ok(body.equals(first.subarray(1000, 1500)));
  // More than there is: what exists is sent and the header says so.
  r = await runToEnd(spawnGate({ peer: 'alice', mode: 'get', arg: { path: f, offset: 99990, length: 500 } }));
  ({ header, body } = splitHeader(r.out));
  assert.equal(header.length, 10);
  assert.equal(body.length, 10);
  r = await runToEnd(spawnGate({ peer: 'alice', mode: 'get', arg: { path: f, length: 0 } }));
  assert.equal(splitHeader(r.out).body.length, 0);
  // Without length nothing changes in the header.
  r = await runToEnd(spawnGate({ peer: 'alice', mode: 'get', arg: { path: f } }));
  assert.equal(splitHeader(r.out).header.length, undefined);
  assert.equal(splitHeader(r.out).body.length, 100000);
  const bad = await oneLine({ peer: 'alice', mode: 'get', arg: { path: f, length: -1 } });
  assert.equal(bad.code, 2);
  assert.match(bad.reply.error, /length must be/);
  assert.equal(bad.reply.code, 'E_PARAMS');

  let h = await oneLine({ peer: 'ro', mode: 'hash', arg: { path: f, length: seen } });
  assert.deepEqual(h.reply, { ok: true, sha256: sha(first), size: seen });
  h = await oneLine({ peer: 'ro', mode: 'hash', arg: { path: f, offset: 1000, length: 500 } });
  assert.deepEqual(h.reply, { ok: true, sha256: sha(first.subarray(1000, 1500)), size: 500 });
  h = await oneLine({ peer: 'ro', mode: 'hash', arg: { path: f, offset: 99990, length: 500 } });
  assert.equal(h.reply.size, 10);
  h = await oneLine({ peer: 'ro', mode: 'hash', arg: { path: f, offset: 100001 } });
  assert.match(h.reply.error, /beyond the end/);
  h = await oneLine({ peer: 'ro', mode: 'hash', arg: { path: f, length: 'x' } });
  assert.equal(h.code, 2);
});

test('put: a numeric mtime is milliseconds, also for files dated before 1973', async () => {
  const cases = [
    ['old.bin', Date.parse('1971-06-01T00:00:00.000Z')],
    ['epoch1.bin', 1000],
    ['recent.bin', Date.parse('2025-05-06T07:08:09.000Z')],
  ];
  for (const [name, mtime] of cases) {
    const dest = path.join(env.work, 'mt', name);
    const r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dest, mtime } }, Buffer.from('x'));
    assert.equal(r.reply.ok, true, r.text);
    assert.equal(fs.statSync(dest).mtimeMs, mtime, name);
    const st = await oneLine({ peer: 'alice', mode: 'stat', arg: { path: dest } });
    assert.equal(st.reply.mtime, mtime, 'stat reports the same value back');
  }
  // An ISO string works as before; an unusable value leaves the time alone.
  const iso = path.join(env.work, 'mt', 'iso.bin');
  await oneLine({ peer: 'alice', mode: 'put', arg: { path: iso, mtime: '2024-02-03T04:05:06.000Z' } }, Buffer.from('x'));
  assert.equal(fs.statSync(iso).mtimeMs, Date.parse('2024-02-03T04:05:06.000Z'));
  const none = path.join(env.work, 'mt', 'none.bin');
  const r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: none, mtime: -5 } }, Buffer.from('x'));
  assert.equal(r.reply.ok, true);
  assert.ok(Date.now() - fs.statSync(none).mtimeMs < 60000);
});

test('put: one writer per destination (E_BUSY), abandoned locks are taken over, locks are not listed', async () => {
  const dir = path.join(env.work, 'lock');
  const dest = path.join(dir, 'big.bin');
  const lock = `${dest}.bunshin-part.lock`;
  const data = crypto.randomBytes(200000);
  // The first upload has sent half of its data and is still running.
  const first = spawnGate({ peer: 'alice', mode: 'put', arg: { path: dest, size: data.length } });
  const out = [];
  first.stdout.on('data', (d) => out.push(d));
  first.stdin.write(data.subarray(0, 100000));
  await waitFor(() => fs.existsSync(lock) && fs.existsSync(`${dest}.bunshin-part`) && fs.statSync(`${dest}.bunshin-part`).size === 100000, 5000, 'the first upload to be under way');
  assert.match(fs.readFileSync(lock, 'utf8'), new RegExp(`^${first.pid} `));
  // A second upload to the same destination is refused and does not touch the part file.
  const second = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dest, size: 5 } }, Buffer.from('other'));
  assert.equal(second.code, 1);
  assert.equal(second.reply.ok, false);
  assert.equal(second.reply.code, 'E_BUSY');
  assert.match(second.reply.error, new RegExp(`Another upload to .*big\\.bin is in progress on box \\(pid ${first.pid}\\)`));
  assert.equal(fs.statSync(`${dest}.bunshin-part`).size, 100000);
  // The lock is not content: listings leave it out (the part file is listed as before).
  const ls = await oneLine({ peer: 'alice', mode: 'list', arg: { path: dir } });
  assert.deepEqual(ls.reply.entries.map((e) => e.rel), ['big.bin.bunshin-part']);
  assert.equal(ls.reply.skipped, 0);
  // The first upload completes; the file is intact and the lock is gone.
  first.stdin.end(data.subarray(100000));
  assert.equal((await first.exited).code, 0);
  assert.deepEqual(JSON.parse(Buffer.concat(out).toString()), { ok: true, size: data.length, sha256: sha(data) });
  assert.ok(fs.readFileSync(dest).equals(data));
  assert.ok(!fs.existsSync(lock));

  // A lock left by a process that no longer exists is taken over.
  const dead = path.join(dir, 'dead.bin');
  fs.writeFileSync(`${dead}.bunshin-part.lock`, `${2 ** 22 + 4321} 0123456789abcdef\n`);
  let r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: dead } }, Buffer.from('fresh'));
  assert.equal(r.reply.ok, true, r.text);
  assert.equal(fs.readFileSync(dead, 'utf8'), 'fresh');
  assert.ok(!fs.existsSync(`${dead}.bunshin-part.lock`));
  // So is one that its holder stopped touching (the pid may belong to something else by now).
  const idle = path.join(dir, 'idle.bin');
  fs.writeFileSync(`${idle}.bunshin-part.lock`, `${process.pid} 0123456789abcdef\n`);
  fs.utimesSync(`${idle}.bunshin-part.lock`, new Date(Date.now() - 300000), new Date(Date.now() - 300000));
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: idle } }, Buffer.from('fresh'));
  assert.equal(r.reply.ok, true, r.text);
  // A fresh lock of a live process is respected, and left alone.
  const held = path.join(dir, 'held.bin');
  fs.writeFileSync(`${held}.bunshin-part.lock`, `${process.pid} 0123456789abcdef\n`);
  r = await oneLine({ peer: 'alice', mode: 'put', arg: { path: held } }, Buffer.from('x'));
  assert.equal(r.reply.code, 'E_BUSY');
  assert.ok(!fs.existsSync(held));
  assert.equal(fs.readFileSync(`${held}.bunshin-part.lock`, 'utf8'), `${process.pid} 0123456789abcdef\n`);
  // The lock path follows the write rules like the part file does.
  upsertPeer({ id: 'onefile', keys: { ai: newKeyLine('onefile') }, caps: 'full', paths: { write: [path.join(dir, 'only.bin')] } });
  r = await oneLine({ peer: 'onefile', mode: 'put', arg: { path: path.join(dir, 'only.bin') } }, Buffer.from('x'));
  assert.equal(r.code, 3);
  assert.match(r.reply.error, /outside the write paths/);
});

test('C2: a put in progress stops when access is withdrawn, keeps its part file and exits 3', async () => {
  upsertPeer({ id: 'tmpx', keys: { ai: newKeyLine('tmpx') }, caps: 'full' });
  const dest = path.join(env.work, 'revoke', 'slow.bin');
  const data = crypto.randomBytes(50000);
  const mtime = Date.parse('2024-02-03T04:05:06.000Z');
  const child = spawnGate({ peer: 'tmpx', mode: 'put', arg: { path: dest, size: data.length, mtime }, env: { BUNSHIN_WATCH_MS: '100' } });
  const out = [];
  child.stdout.on('data', (d) => out.push(d));
  child.stdin.write(data.subarray(0, 20000));
  await waitFor(() => fs.existsSync(`${dest}.bunshin-part`) && fs.statSync(`${dest}.bunshin-part`).size === 20000, 5000, 'the upload to be under way');
  upsertPeer({ id: 'tmpx', suspended: true });
  let timer;
  const done = await Promise.race([child.exited, new Promise((r) => {
    timer = setTimeout(() => r(null), 5000);
  })]);
  clearTimeout(timer);
  assert.ok(done, 'the gate ended by itself although stdin is still open');
  assert.equal(done.code, 3);
  const reply = JSON.parse(Buffer.concat(out).toString());
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'E_DENIED');
  assert.equal(reply.fatal, true);
  assert.match(reply.error, /suspended/);
  assert.equal(reply.partSize, 20000);
  assert.ok(fs.readFileSync(`${dest}.bunshin-part`).equals(data.subarray(0, 20000)), 'the part file is kept');
  assert.equal(fs.statSync(`${dest}.bunshin-part`).mtimeMs, mtime, 'stamped for a later resume');
  assert.ok(!fs.existsSync(`${dest}.bunshin-part.lock`));
  assert.ok(!fs.existsSync(dest));
  assert.ok(readAudit(env.gate).some((e) => e.mode === 'put' && e.peer === 'tmpx' && e.ok === false && /suspended/.test(e.error) && e.bytes === 20000));
  // A new request while suspended is refused as a whole operation (`fatal`), not as one path.
  const refused = await oneLine({ peer: 'tmpx', mode: 'stat', arg: { path: dest } });
  assert.equal(refused.code, 3);
  assert.equal(refused.reply.code, 'E_DENIED');
  assert.equal(refused.reply.fatal, true);
  assert.match(refused.reply.error, /suspended/);
  // After access is given back the upload resumes where it stopped.
  upsertPeer({ id: 'tmpx', suspended: false });
  const r = await oneLine({ peer: 'tmpx', mode: 'put', arg: { path: dest, offset: 20000, size: data.length, mtime } }, data.subarray(20000));
  assert.deepEqual(r.reply, { ok: true, size: data.length, sha256: sha(data) });
});

// --- runTransfer with a spy context ----------------------------------------------------------

/** A gate context that records what runTransfer asks of it. */
function spyCtx(auth = (req) => ({ ok: true, decision: 'auto', paths: req.paths.map((p) => p.path) })) {
  const ctx = {
    machineId: 'box',
    peerId: 'alice',
    os: process.platform === 'darwin' ? 'macos' : 'linux',
    features: {},
    policyFeatures: {},
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    asked: [],
    audits: [],
    activity: [],
    out: [],
    readFilter: () => () => true,
    async authorize(req) {
      ctx.asked.push(req);
      return auth(req);
    },
    audit: (e) => ctx.audits.push(e),
    activityWhile(text) {
      ctx.activity.push(text);
      return () => ctx.activity.push('stopped');
    },
  };
  ctx.stdout.on('data', (d) => ctx.out.push(d));
  ctx.reply = () => JSON.parse(Buffer.concat(ctx.out).toString().split('\n')[0]);
  return ctx;
}

test('C7: op / opRoot / opCaps reach authorize as given; denials carry E_DENIED; the tray shows get and put', { skip: process.platform === 'win32' }, async () => {
  const dir = path.join(env.work, 'spy');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'a.txt');
  fs.writeFileSync(f, 'content');
  const op = { op: 'op-0123456789abcdef', opRoot: dir, opCaps: ['transfer', 'read', 'write'] };

  let ctx = spyCtx();
  assert.equal(await runTransfer(ctx, 'stat', { path: f, ...op }), 0);
  assert.deepEqual(ctx.asked, [{ tool: 'stat', caps: ['transfer', 'read'], paths: [{ kind: 'read', path: f }], summary: f, ...op, oneShot: true, opAncestorOk: true }]);
  assert.deepEqual(ctx.activity, [], 'a stat is over at once: nothing in the tray');

  ctx = spyCtx();
  assert.equal(await runTransfer(ctx, 'get', { path: f, ...op }), 0);
  assert.equal(ctx.asked[0].op, op.op);
  assert.equal(ctx.asked[0].oneShot, true);
  assert.equal(ctx.asked[0].opAncestorOk, false, 'a get reads content: an approval of a root below it does not cover it');
  assert.deepEqual(ctx.activity, ['transfer get a.txt', 'stopped']);

  ctx = spyCtx();
  const dest = path.join(dir, 'b.txt');
  ctx.stdin.end('uploaded');
  assert.equal(await runTransfer(ctx, 'put', { path: dest, ...op }), 0);
  assert.deepEqual(ctx.asked[0].paths, [
    { kind: 'write', path: dest }, { kind: 'write', path: `${dest}.bunshin-part` }, { kind: 'write', path: `${dest}.bunshin-part.lock` },
  ]);
  assert.deepEqual(ctx.asked[0].opCaps, op.opCaps);
  assert.equal(ctx.asked[0].opAncestorOk, false, 'a file upload is not "creating a parent directory"');
  assert.deepEqual(ctx.activity, ['transfer put b.txt', 'stopped']);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'uploaded');

  // Creating a directory says so itself (not left to the number of checked paths).
  ctx = spyCtx();
  assert.equal(await runTransfer(ctx, 'put', { path: path.join(dir, 'sub'), dir: true, ...op }), 0);
  assert.equal(ctx.asked[0].opAncestorOk, true);
  assert.deepEqual(ctx.asked[0].paths, [{ kind: 'write', path: path.join(dir, 'sub') }]);

  // Values of the wrong type are handed on unchanged too: the context is the one that checks them.
  ctx = spyCtx();
  await runTransfer(ctx, 'hash', { path: f, op: 7, opRoot: ['x'], opCaps: 'all' });
  assert.equal(ctx.asked[0].op, 7);
  assert.deepEqual(ctx.asked[0].opRoot, ['x']);
  assert.equal(ctx.asked[0].opCaps, 'all');
  assert.deepEqual(ctx.activity, ['transfer hash a.txt', 'stopped']);

  // A request without them (older gateway) passes undefined, not made-up values.
  ctx = spyCtx();
  await runTransfer(ctx, 'list', { path: dir });
  assert.equal(ctx.asked[0].op, undefined);
  assert.equal(ctx.asked[0].opRoot, undefined);

  // Denied: reply with the code, exit 3, nothing started.
  for (const mode of ['get', 'put', 'stat', 'list', 'hash']) {
    ctx = spyCtx(() => ({ ok: false, decision: 'deny', error: 'The user at box denied this transfer request.', code: 'E_DENIED' }));
    assert.equal(await runTransfer(ctx, mode, { path: f, ...op }), 3, mode);
    assert.deepEqual(ctx.reply(), { ok: false, error: 'The user at box denied this transfer request.', code: 'E_DENIED' });
    assert.deepEqual(ctx.activity, []);
    assert.equal(ctx.audits[0].decision, 'deny');
  }
  // Why it was refused is passed on: the capability, or how the dialog ended. A refused path
  // has neither, which is how the gateway tells "this file" from "this whole transfer".
  ctx = spyCtx(() => ({ ok: false, decision: 'deny', error: 'transfer is not granted to alice on box.', code: 'E_DENIED', cap: 'transfer' }));
  assert.equal(await runTransfer(ctx, 'stat', { path: f, ...op }), 3);
  assert.deepEqual(ctx.reply(), { ok: false, error: 'transfer is not granted to alice on box.', code: 'E_DENIED', cap: 'transfer' });
  ctx = spyCtx(() => ({ ok: false, decision: 'deny', error: 'Nobody answered.', code: 'E_DENIED', confirm: 'timeout' }));
  assert.equal(await runTransfer(ctx, 'get', { path: f, ...op }), 3);
  assert.deepEqual(ctx.reply(), { ok: false, error: 'Nobody answered.', code: 'E_DENIED', confirm: 'timeout' });
  // A peer that lost access altogether (suspended, removed, expired): `fatal`.
  ctx = spyCtx(() => ({ ok: false, decision: 'deny', error: 'Access to box for alice is suspended.', code: 'E_DENIED', fatal: true }));
  assert.equal(await runTransfer(ctx, 'put', { path: f, ...op }), 3);
  assert.deepEqual(ctx.reply(), { ok: false, error: 'Access to box for alice is suspended.', code: 'E_DENIED', fatal: true });
  // A context without activityWhile (older gate context) still works.
  ctx = spyCtx();
  delete ctx.activityWhile;
  assert.equal(await runTransfer(ctx, 'get', { path: f }), 0);
});

test('C2: get and hash stop when access is lost; the watch covers transfer and the path kind and is stopped', { skip: process.platform === 'win32' }, async () => {
  const f = path.join(env.work, 'spy-big.bin');
  fs.writeFileSync(f, crypto.randomBytes(4 * 1024 * 1024));
  const watches = [];
  const watch = (ctx, opts) => {
    const w = { opts, stopped: false, stop: () => { w.stopped = true; } };
    watches.push(w);
    return w;
  };
  const errSink = () => {
    const s = new PassThrough();
    s.text = '';
    s.on('data', (d) => {
      s.text += d;
    });
    return s;
  };
  // Normal run: watched for both capabilities, stopped at the end; short modes are not watched.
  let ctx = spyCtx();
  assert.equal(await runTransfer(ctx, 'get', { path: f }, { watch }), 0);
  assert.deepEqual(watches[0].opts.caps, ['transfer', 'read']);
  assert.equal(watches[0].stopped, true);
  ctx = spyCtx();
  await runTransfer(ctx, 'stat', { path: f }, { watch });
  assert.equal(watches.length, 1);

  // get: the reader is slow (stdout not consumed), access is lost mid-stream.
  ctx = spyCtx();
  ctx.stdout.removeAllListeners('data');
  ctx.stdout.pause();
  let stderr = errSink();
  let running = runTransfer(ctx, 'get', { path: f }, { watch, stderr });
  await waitFor(() => watches.length === 2 && ctx.stdout.readableLength > 0, 3000, 'the header');
  watches[1].opts.onLost('Access to box for alice is suspended.');
  ctx.stdout.resume();
  assert.equal(await running, 3);
  // The header was out already, so the reason goes to stderr.
  // fatal: every later file of the same transfer would be refused too (the gateway stops).
  assert.deepEqual(JSON.parse(stderr.text), { ok: false, error: 'Access to box for alice is suspended.', code: 'E_DENIED', fatal: true });
  assert.equal(ctx.audits.at(-1).ok, false);
  assert.ok(ctx.audits.at(-1).bytes < 4 * 1024 * 1024, 'the stream was cut');
  assert.equal(watches[1].stopped, true);

  // put: waiting for data when access is lost.
  ctx = spyCtx();
  const dest = path.join(env.work, 'spy-put.bin');
  running = runTransfer(ctx, 'put', { path: dest, size: 100 }, { watch });
  ctx.stdin.write('0123456789');
  await waitFor(() => watches.length === 3 && fs.existsSync(`${dest}.bunshin-part`) && fs.statSync(`${dest}.bunshin-part`).size === 10, 3000, 'the first bytes');
  assert.deepEqual(watches[2].opts.caps, ['transfer', 'write']);
  watches[2].opts.onLost('gone');
  assert.equal(await running, 3);
  assert.deepEqual(ctx.reply(), { partSize: 10, ok: false, error: 'gone', code: 'E_DENIED', fatal: true });
  assert.equal(fs.readFileSync(`${dest}.bunshin-part`, 'utf8'), '0123456789');
  assert.ok(!fs.existsSync(`${dest}.bunshin-part.lock`));

  // hash: the reply is the error, in the usual framing.
  ctx = spyCtx();
  running = runTransfer(ctx, 'hash', { path: f }, { watch: (c, opts) => {
    setImmediate(() => opts.onLost('gone'));
    return { stop() {} };
  } });
  assert.equal(await running, 3);
  assert.deepEqual(ctx.reply(), { ok: false, error: 'gone', code: 'E_DENIED', fatal: true });
});

// --- one writer per destination: the lock follows progress, a lost lock stops the writer -----

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const partSizeOf = (f) => (fs.existsSync(f) ? fs.statSync(f).size : -1);

test('put lock: a holder that gets no data loses its lock to a resume; a holder that gets data keeps it', { skip: process.platform === 'win32' }, async (t) => {
  setLockTiming({ beatMs: 50, staleMs: 800 });
  t.after(() => setLockTiming());
  const watch = () => ({ stop() {} });
  const dir = path.join(env.work, 'lock-idle');
  fs.mkdirSync(dir, { recursive: true });
  const data = crypto.randomBytes(300000);

  // A: its client sent 100 kB and then went silent without closing the connection.
  const dest = path.join(dir, 'vanished.bin');
  const part = `${dest}.bunshin-part`;
  const ctxA = spyCtx();
  const runA = runTransfer(ctxA, 'put', { path: dest, size: data.length }, { watch });
  ctxA.stdin.write(data.subarray(0, 100000));
  await waitFor(() => partSizeOf(part) === 100000, 3000, 'the first 100 kB');
  // Still inside the limit: a retry is refused, the holder is alive and only paused.
  let ctxB = spyCtx();
  ctxB.stdin.end(data.subarray(100000));
  assert.equal(await runTransfer(ctxB, 'put', { path: dest, offset: 100000, size: data.length }, { watch }), 1);
  assert.equal(ctxB.reply().code, 'E_BUSY');
  // Past the limit without data: the retry takes the lock over and resumes from the part.
  await sleep(1100);
  ctxB = spyCtx();
  ctxB.stdin.end(data.subarray(100000));
  assert.equal(await runTransfer(ctxB, 'put', { path: dest, offset: 100000, size: data.length }, { watch }), 0);
  assert.deepEqual(ctxB.reply(), { ok: true, size: data.length, sha256: sha(data) });
  assert.ok(fs.readFileSync(dest).equals(data));
  // A wakes up: it ends with the takeover error and does not touch the file.
  ctxA.stdin.end(Buffer.alloc(50000, 0x41));
  assert.equal(await runA, 1);
  assert.equal(ctxA.reply().ok, false);
  assert.equal(ctxA.reply().code, 'E_BUSY');
  assert.match(ctxA.reply().error, /took over/);
  assert.ok(fs.readFileSync(dest).equals(data), 'the finished file is untouched');
  assert.ok(!fs.existsSync(part));
  assert.ok(!fs.existsSync(`${part}.lock`), 'the lock of the new holder was released, the old one left it alone');

  // A holder that keeps receiving data keeps its lock, however long the upload takes.
  const busy = path.join(dir, 'busy.bin');
  const ctxC = spyCtx();
  const runC = runTransfer(ctxC, 'put', { path: busy, size: 12 * 1000 }, { watch });
  for (let i = 0; i < 11; i++) {
    ctxC.stdin.write(data.subarray(i * 1000, (i + 1) * 1000));
    await sleep(100);
  }
  assert.ok(Date.now() - fs.statSync(`${busy}.bunshin-part.lock`).mtimeMs < 800);
  const ctxD = spyCtx();
  ctxD.stdin.end(Buffer.from('x'));
  assert.equal(await runTransfer(ctxD, 'put', { path: busy, offset: 11000 }, { watch }), 1);
  assert.equal(ctxD.reply().code, 'E_BUSY');
  ctxC.stdin.end(data.subarray(11000, 12000));
  assert.equal(await runC, 0);
  assert.ok(fs.readFileSync(busy).equals(data.subarray(0, 12000)));
});

test('put lock: a writer that lost its lock never truncates, renames or removes; the new holder cuts stray bytes', { skip: process.platform === 'win32' }, async (t) => {
  setLockTiming({ beatMs: 50, staleMs: 800 });
  t.after(() => setLockTiming());
  const watch = () => ({ stop() {} });
  const dir = path.join(env.work, 'lock-final');
  fs.mkdirSync(dir, { recursive: true });
  const first = crypto.randomBytes(100000);
  const data = crypto.randomBytes(250000);
  data.set(first, 0);
  const dest = path.join(dir, 'f.bin');
  const part = `${dest}.bunshin-part`;

  // A (no size): 100 kB, then silence past the limit.
  const ctxA = spyCtx();
  const runA = runTransfer(ctxA, 'put', { path: dest }, { watch });
  ctxA.stdin.write(first);
  await waitFor(() => partSizeOf(part) === 100000, 3000, 'A under way');
  await sleep(1100);
  // B takes over and is in the middle of writing.
  const ctxB = spyCtx();
  const runB = runTransfer(ctxB, 'put', { path: dest, offset: 100000 }, { watch });
  ctxB.stdin.write(data.subarray(100000, 200000));
  await waitFor(() => partSizeOf(part) === 200000, 3000, 'B under way');
  // A gets the end of its input now. Before, it renamed B's half-written part onto the
  // destination and replied ok with the hash of its own 100 kB.
  ctxA.stdin.end();
  assert.equal(await runA, 1);
  assert.equal(ctxA.reply().code, 'E_BUSY');
  assert.ok(!fs.existsSync(dest), 'A did not rename the part');
  assert.equal(partSizeOf(part), 200000, 'A did not truncate the part');
  // A late write of the old holder beyond B's end (it lost the lock between check and write)
  // does not end up in the file: B truncates the part to what it wrote.
  fs.appendFileSync(part, Buffer.alloc(60000, 0x5a));
  ctxB.stdin.end(data.subarray(200000));
  assert.equal(await runB, 0);
  assert.deepEqual(ctxB.reply(), { ok: true, size: data.length, sha256: sha(data) });
  assert.ok(fs.readFileSync(dest).equals(data));

  // A writer whose lock is gone when it is about to give up its part (incomplete upload)
  // does not stamp or remove the part either.
  const dest2 = path.join(dir, 'g.bin');
  const part2 = `${dest2}.bunshin-part`;
  const ctxE = spyCtx();
  const runE = runTransfer(ctxE, 'put', { path: dest2, size: 1000, mtime: Date.parse('2020-01-01T00:00:00Z') }, { watch });
  ctxE.stdin.write(Buffer.alloc(10, 1));
  await waitFor(() => partSizeOf(part2) === 10, 3000, 'E under way');
  fs.writeFileSync(`${part2}.lock`, `${process.pid} feedfacefeedface\n`); // someone else's now
  const before = fs.statSync(part2).mtimeMs;
  ctxE.stdin.end(Buffer.alloc(5, 2));
  assert.equal(await runE, 1);
  assert.equal(ctxE.reply().code, 'E_BUSY');
  assert.equal(partSizeOf(part2), 10, 'the chunk after the takeover was not written');
  assert.equal(fs.statSync(part2).mtimeMs, before, 'not stamped');
  assert.equal(fs.readFileSync(`${part2}.lock`, 'utf8'), `${process.pid} feedfacefeedface\n`, 'the other lock is left alone');
});

test('the tray notice of a transfer starts with the data; a helper nobody verified recently is probed beside the data, never blocking it', { skip: process.platform === 'win32' }, async (t) => {
  // NEW-oneshot-helper-probe-delay + NEW-one-shot-tray-window-halved.
  const net = await import('node:net');
  const dc = await import('../src/gate/desktop-client.js');
  const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  dc.useCachedHelperOnly(false);
  dc.resetDesktopCache();
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  let syncProbes = 0;
  let asyncProbes = 0;
  let restarts = 0;
  let answered = false;
  dc.setHelperProbe(() => {
    syncProbes++;
    return null;
  }, {
    portOwner: () => process.pid,
    probeAsync: (i) => {
      asyncProbes++;
      return new Promise((r) => setTimeout(() => {
        answered = true;
        r({ owner: i.pid, image: path.win32.join(path.resolve(env.broot), 'app', 'desktop', 'bunshin-desktop.exe'), ownerSid: SID, sessionId: 1, created: '2026-12-03T09:00:00.0000000Z', consoleSessionId: 1 });
      }, 800));
    },
  });
  dc.setHelperRestart(() => {
    restarts++;
  }, { waitMs: 100 });
  const notices = [];
  const helper = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (msg.method === 'activity') notices.push(msg.params.text);
        s.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
      }
    });
    s.on('error', () => {});
  });
  await new Promise((r) => helper.listen(0, '127.0.0.1', r));
  fs.mkdirSync(env.run, { recursive: true });
  const rec = path.join(env.run, 'desktop-9.json');
  fs.writeFileSync(rec, JSON.stringify({ port: helper.address().port, token: 'ab'.repeat(32), pid: process.pid, sessionId: 1 }));
  fs.writeFileSync(path.join(env.gate, 'install-state.json'), JSON.stringify({ userSid: SID }));
  for (const f of ['desktop-verified.json', 'desktop-probe.stamp']) fs.rmSync(path.join(env.gate, f), { force: true });
  t.after(() => {
    helper.close();
    delete process.env.BUNSHIN_DESKTOP_ANY_OS;
    dc.setHelperProbe();
    dc.setHelperRestart();
    dc.useCachedHelperOnly(false);
    dc.resetDesktopCache();
    for (const f of [rec, ...['install-state.json', 'desktop-verified.json', 'desktop-probe.stamp'].map((n) => path.join(env.gate, n))]) fs.rmSync(f, { force: true });
  });
  const dest = path.join(env.work, 'tray', 'up.bin');
  const part = `${dest}.bunshin-part`;
  const ctx = spyCtx();
  const lookups = [];
  ctx.activityWhile = (text) => {
    // What the gate context does for a notice (index.js activity): look the helper up, then send.
    lookups.push([text, fs.existsSync(part) ? fs.statSync(part).size : -1]);
    dc.getDesktop().then((d) => {
      lookups.push(Boolean(d));
      d?.send('activity', { peer: 'alice', text });
    });
    return () => {};
  };
  const running = runTransfer(ctx, 'put', { path: dest });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(lookups, [], 'nothing shown while no data came');
  ctx.stdin.write('data');
  await waitFor(() => asyncProbes === 1, 2000, 'the background probe');
  // The data keeps being written while the probe runs.
  ctx.stdin.write('more');
  await waitFor(() => fs.existsSync(part) && fs.statSync(part).size === 8, 2000, 'the second chunk during the probe');
  assert.equal(answered, false, 'written before the probe answered');
  await waitFor(() => notices.length === 1, 3000, 'the notice once the probe answered');
  ctx.stdin.end();
  assert.equal(await running, 0);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'datamore');
  assert.deepEqual(lookups, [['transfer put up.bin', 0], true], 'shown with the first chunk (before it was written)');
  assert.deepEqual(notices, ['transfer put up.bin']);
  assert.deepEqual([syncProbes, asyncProbes, restarts], [0, 1, 0]);
});

test('a transfer in confirm mode asks the helper after a full, verified lookup; the tray notice reuses that client', { skip: process.platform === 'win32' }, async (t) => {
  // NEW-confirm-unavailable-in-tcp-transfer: the cache-only lookup of the tray notice must not
  // be in force yet when the request is authorized, or a confirmation finds no helper unless
  // another gate process verified it a moment ago.
  const net = await import('node:net');
  const dc = await import('../src/gate/desktop-client.js');
  const { runGate } = await import('../src/gate/index.js');
  const { encodeArg } = await import('../src/core/b64arg.js');
  const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  // Earlier in-process transfers of this file switched this process to cache-only lookups.
  dc.useCachedHelperOnly(false);
  dc.resetDesktopCache();
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  const calls = [];
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        calls.push(msg.method);
        s.write(JSON.stringify({ id: msg.id, result: msg.method === 'confirm' ? { decision: 'allow' } : { user: 'alice' } }) + '\n');
      }
    });
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  fs.mkdirSync(env.run, { recursive: true });
  const rec = path.join(env.run, 'desktop-1.json');
  fs.writeFileSync(rec, JSON.stringify({ port, token: 'cd'.repeat(32), pid: process.pid, sessionId: 1, started: new Date().toISOString() }));
  fs.writeFileSync(path.join(env.gate, 'install-state.json'), JSON.stringify({ userSid: SID }));
  fs.rmSync(path.join(env.gate, 'desktop-verified.json'), { force: true });
  let probes = 0;
  let restarts = 0;
  dc.setHelperProbe((i) => {
    probes++;
    return { owner: i.pid, image: path.win32.join(path.resolve(env.broot), 'app', 'desktop', 'bunshin-desktop.exe'), ownerSid: SID, sessionId: 1, created: '2026-12-03T09:00:00.0000000Z', consoleSessionId: 1 };
  }, { portOwner: () => process.pid });
  dc.setHelperRestart(() => {
    restarts++;
  }, { waitMs: 100 });
  t.after(() => {
    delete process.env.BUNSHIN_DESKTOP_ANY_OS;
    dc.setHelperProbe();
    dc.setHelperRestart();
    dc.useCachedHelperOnly(false);
    dc.resetDesktopCache();
    server.close();
    for (const f of [rec, path.join(env.gate, 'install-state.json'), path.join(env.gate, 'desktop-verified.json')]) fs.rmSync(f, { force: true });
  });
  upsertPeer({ id: 'askme', keys: { ai: newKeyLine('askme') }, caps: { transfer: 'confirm', read: 'auto', write: 'auto' } });
  const file = path.join(env.work, 'confirm-me.txt');
  fs.writeFileSync(file, 'hello');

  const stdout = new PassThrough();
  const out = [];
  stdout.on('data', (d) => out.push(d));
  const stdin = new PassThrough();
  stdin.end();
  const code = await runGate({ peer: 'askme', key: 'ai', stdin, stdout, stderr: new PassThrough(), env: { SSH_ORIGINAL_COMMAND: `bunshin get ${encodeArg({ path: file })}` } });
  const text = Buffer.concat(out).toString();
  assert.equal(code, 0, text);
  const header = JSON.parse(text.split('\n')[0]);
  assert.equal(header.ok, true, text);
  assert.ok(text.endsWith('hello'));
  assert.equal(probes, 1, 'one verification for the confirmation, none for the tray');
  assert.equal(restarts, 0);
  // The notice of the long `get` goes to the helper the confirmation found (fire-and-forget).
  await waitFor(() => calls.includes('activity'), 2000, 'the tray notice');
  assert.deepEqual(calls.slice(0, 2), ['confirm', 'activity']);
  assert.equal(probes, 1);
});
