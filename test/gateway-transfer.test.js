// transfer() (DESIGN §8.5) in-process against the stub gate over the local transport:
// local <-> machine files, resume of interrupted copies, stale partial files, directories, sync.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setupGatewayEnv } from './fixtures/gw-env.mjs';
import { transfer, parseEndpoint, PART_SUFFIX, formatBytes } from '../src/gateway/transfer.js';

const skip = process.platform === 'win32';
const env = setupGatewayEnv('bt-gwxfer-');
after(() => env.cleanup());

const W = (...p) => path.join(env.work, ...p);
function bytes(n, seed = 1) {
  const b = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
}
function gateLog() {
  try {
    return fs.readFileSync(env.gateLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
function clearLog() {
  fs.rmSync(env.gateLog, { force: true });
}
function setT1Env(extra) {
  env.setMachines(env.machines.map((m) => (m.id === 't1' ? { ...m, local: env.local('master', extra) } : m)));
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('formatBytes and parseEndpoint', () => {
  assert.equal(formatBytes(10), '10 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(parseEndpoint('local:/x/y').kind, 'local');
  assert.equal(parseEndpoint('t1:/x').kind, 'remote');
  assert.equal(parseEndpoint('t1:C:\\x').path, 'C:\\x');
  assert.throws(() => parseEndpoint('/no/machine'), /Invalid endpoint/);
  assert.throws(() => parseEndpoint('zz:/x'), /Unknown machine "zz"/);
  assert.throws(() => parseEndpoint('BAD:/x'), /Invalid machine id/);
  assert.throws(() => parseEndpoint('t1:'), /Missing path/);
});

test('file local -> machine -> local keeps bytes and mtime, refuses to overwrite', { skip }, async () => {
  const data = bytes(700000);
  const src = W('a', 'src.bin');
  fs.mkdirSync(path.dirname(src), { recursive: true });
  fs.writeFileSync(src, data);
  const mt = new Date('2026-01-02T03:04:05Z');
  fs.utimesSync(src, mt, mt);
  const progress = [];
  const r = await transfer({ from: `local:${src}`, to: `t1:${W('b', 'dst.bin')}` }, { onProgress: (p) => progress.push(p.bytes) });
  assert.ok(r.ok);
  assert.match(r.text, /sha256 verified/);
  assert.deepEqual(fs.readFileSync(W('b', 'dst.bin')), data);
  assert.equal(Math.round(fs.statSync(W('b', 'dst.bin')).mtimeMs), mt.getTime());
  assert.equal(progress[progress.length - 1], data.length);

  const r2 = await transfer({ from: `t1:${W('b', 'dst.bin')}`, to: `local:${W('c', 'back.bin')}` });
  assert.ok(r2.ok);
  assert.deepEqual(fs.readFileSync(W('c', 'back.bin')), data);
  assert.equal(Math.round(fs.statSync(W('c', 'back.bin')).mtimeMs), mt.getTime());
  assert.ok(!fs.existsSync(W('c', 'back.bin') + PART_SUFFIX));

  await assert.rejects(transfer({ from: `local:${src}`, to: `t1:${W('b', 'dst.bin')}` }), /exists; pass overwrite:true/);
  await assert.rejects(transfer({ from: `t1:${W('b', 'dst.bin')}`, to: `local:${W('c', 'back.bin')}` }), /exists; pass overwrite:true/);
  const r3 = await transfer({ from: `local:${src}`, to: `t1:${W('b', 'dst.bin')}`, overwrite: true });
  assert.ok(r3.ok);
  await assert.rejects(transfer({ from: `local:${W('nope')}`, to: `t1:${W('x')}` }), /does not exist/);
});

test('a file copied onto a directory (or a path ending in /) goes inside it', { skip }, async () => {
  const src = W('into.txt');
  fs.writeFileSync(src, 'into');
  fs.mkdirSync(W('intodir'), { recursive: true });
  const r = await transfer({ from: `local:${src}`, to: `t1:${W('intodir')}` });
  assert.ok(r.ok, r.text);
  assert.equal(fs.readFileSync(W('intodir', 'into.txt'), 'utf8'), 'into');
  const r2 = await transfer({ from: `t1:${W('intodir', 'into.txt')}`, to: `local:${W('newdir')}/` });
  assert.ok(r2.ok, r2.text);
  assert.equal(fs.readFileSync(W('newdir', 'into.txt'), 'utf8'), 'into');
});

test('resume local -> machine from an existing partial file on the target', { skip }, async () => {
  const data = bytes(400000, 7);
  const src = W('r1.bin');
  fs.writeFileSync(src, data);
  const dst = W('r1-dst', 'r1.bin');
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst + PART_SUFFIX, data.subarray(0, 150000));
  clearLog();
  const r = await transfer({ from: `local:${src}`, to: `t1:${dst}` });
  assert.ok(r.ok, r.text);
  assert.match(r.text, /resumed at 146 KB/);
  assert.match(r.text, /sha256 verified/);
  assert.equal(r.bytes, 400000 - 150000);
  const put = gateLog().find((e) => e.mode === 'put');
  assert.equal(put.arg.offset, 150000);
  assert.equal(put.arg.size, 400000);
  assert.deepEqual(fs.readFileSync(dst), data);
  assert.ok(!fs.existsSync(dst + PART_SUFFIX));
});

test('resume machine -> local after a dropped connection', { skip }, async () => {
  const data = bytes(500000, 9);
  const src = W('r2.bin');
  fs.writeFileSync(src, data);
  const dst = W('r2-local', 'r2.bin');
  setT1Env({ STUB_GATE_GET_LIMIT: '123456' });
  try {
    await assert.rejects(transfer({ from: `t1:${src}`, to: `local:${dst}` }), /incomplete|exited/);
  } finally {
    setT1Env({});
  }
  assert.ok(!fs.existsSync(dst));
  const part = fs.statSync(dst + PART_SUFFIX);
  assert.equal(part.size, 123456);
  assert.ok(Math.abs(part.mtimeMs - fs.statSync(src).mtimeMs) < 2000, 'part carries the source mtime');
  clearLog();
  const r = await transfer({ from: `t1:${src}`, to: `local:${dst}` });
  assert.ok(r.ok, r.text);
  assert.match(r.text, /resumed at/);
  assert.equal(gateLog().find((e) => e.mode === 'get').arg.offset, 123456);
  assert.deepEqual(fs.readFileSync(dst), data);
  assert.ok(!fs.existsSync(dst + PART_SUFFIX));
});

test('machine -> local: the bytes of a gate process that has already exited wait for the destination', { skip }, async () => {
  // Node empties the output of a child that exits while nobody reads it. A reader that hands
  // out the child's stdout after the header therefore loses the file whenever the destination
  // takes longer to open than the gate takes to send ("incomplete: received 0 of n bytes", and
  // the resume test above found a part of 0 bytes: the old flake). The reader must hold the
  // bytes itself from the moment the header was read.
  const data = bytes(50000, 21);
  const src = W('gap.bin');
  fs.writeFileSync(src, data);
  clearLog();
  const reader = await parseEndpoint(`t1:${src}`).openRead(src, 0, { size: data.length });
  assert.equal(reader.header.size, data.length);
  // Wait until the gate process is gone and its exit was handled here.
  const pid = gateLog().find((e) => e.mode === 'get').pid;
  for (let i = 0; i < 500; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  const got = [];
  for await (const c of reader.stream) got.push(c);
  assert.equal(Buffer.concat(got).length, data.length);
  assert.deepEqual(Buffer.concat(got), data);
  assert.deepEqual(await reader.done, { ok: true });
});

test('a stale partial file is detected by sha256 and the copy redone from the start', { skip }, async () => {
  const data = bytes(300000, 11);
  const src = W('s1.bin');
  fs.writeFileSync(src, data);
  // remote destination: the part has the right size but different bytes
  const dst = W('s1-dst.bin');
  fs.writeFileSync(dst + PART_SUFFIX, bytes(100000, 99));
  clearLog();
  const r = await transfer({ from: `local:${src}`, to: `t1:${dst}` });
  assert.ok(r.ok, r.text);
  assert.match(r.text, /stale/);
  assert.deepEqual(fs.readFileSync(dst), data);
  const puts = gateLog().filter((e) => e.mode === 'put').map((e) => e.arg.offset);
  assert.deepEqual(puts, [100000, 0]);
  // local destination with a part whose mtime does not match the source: not resumed at all
  const ldst = W('s1-local.bin');
  fs.writeFileSync(ldst + PART_SUFFIX, bytes(100000, 98));
  fs.utimesSync(ldst + PART_SUFFIX, new Date(), new Date('2000-01-01T00:00:00Z'));
  clearLog();
  const r2 = await transfer({ from: `t1:${src}`, to: `local:${ldst}` });
  assert.ok(r2.ok, r2.text);
  assert.doesNotMatch(r2.text, /resumed/);
  assert.equal(gateLog().find((e) => e.mode === 'get').arg.offset, 0);
  assert.deepEqual(fs.readFileSync(ldst), data);
  // resume:false ignores a valid part
  fs.writeFileSync(W('s2.bin') + PART_SUFFIX, data.subarray(0, 1000));
  clearLog();
  const r3 = await transfer({ from: `local:${src}`, to: `t1:${W('s2.bin')}`, resume: false });
  assert.ok(r3.ok);
  assert.equal(gateLog().find((e) => e.mode === 'put').arg.offset, 0);
  assert.deepEqual(fs.readFileSync(W('s2.bin')), data);
});

test('directories: copy, empty dirs, sync skips unchanged, existing files kept without overwrite', { skip }, async () => {
  const root = W('tree');
  fs.mkdirSync(path.join(root, 'sub', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(root, 'empty', 'inner'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'A');
  fs.writeFileSync(path.join(root, 'sub', 'b.bin'), bytes(70000, 3));
  fs.writeFileSync(path.join(root, 'sub', 'deep', 'c.txt'), '中文内容');
  fs.writeFileSync(path.join(root, 'junk' + PART_SUFFIX), 'in-progress elsewhere');
  fs.writeFileSync(path.join(root, 'sub', 'zero.txt'), '');
  const dst = W('tree-copy');
  const r = await transfer({ from: `local:${root}`, to: `t1:${dst}` });
  assert.ok(r.ok, r.text);
  assert.equal(r.files, 4);
  assert.match(r.text, /4 file\(s\)/);
  assert.match(r.text, /4 sha256 verified/);
  assert.equal(fs.statSync(path.join(dst, 'sub', 'zero.txt')).size, 0);
  assert.match(r.text, /1 empty dir\(s\) created/);
  assert.equal(fs.readFileSync(path.join(dst, 'sub', 'deep', 'c.txt'), 'utf8'), '中文内容');
  assert.deepEqual(fs.readFileSync(path.join(dst, 'sub', 'b.bin')), bytes(70000, 3));
  assert.ok(fs.statSync(path.join(dst, 'empty', 'inner')).isDirectory());
  assert.ok(!fs.existsSync(path.join(dst, 'junk' + PART_SUFFIX)));

  // sync: nothing changed -> everything skipped
  const s = await transfer({ from: `local:${root}`, to: `t1:${dst}`, sync: true });
  assert.ok(s.ok, s.text);
  assert.equal(s.files, 0);
  assert.match(s.text, /4 unchanged skipped/);
  // one file changes -> only it is copied
  fs.writeFileSync(path.join(root, 'a.txt'), 'AA');
  const s2 = await transfer({ from: `local:${root}`, to: `t1:${dst}`, sync: true });
  assert.equal(s2.files, 1);
  assert.equal(fs.readFileSync(path.join(dst, 'a.txt'), 'utf8'), 'AA');
  // plain copy onto existing files without overwrite: kept and reported
  fs.writeFileSync(path.join(root, 'a.txt'), 'AAA');
  const k = await transfer({ from: `local:${root}`, to: `t1:${dst}` });
  assert.ok(k.ok);
  assert.match(k.text, /4 existing skipped/);
  assert.equal(fs.readFileSync(path.join(dst, 'a.txt'), 'utf8'), 'AA');
  const o = await transfer({ from: `local:${root}`, to: `t1:${dst}`, overwrite: true });
  assert.equal(o.files, 4);
  assert.equal(fs.readFileSync(path.join(dst, 'a.txt'), 'utf8'), 'AAA');

  // machine -> local
  const back = W('tree-back');
  const b = await transfer({ from: `t1:${dst}`, to: `local:${back}` });
  assert.ok(b.ok, b.text);
  assert.equal(fs.readFileSync(path.join(back, 'sub', 'deep', 'c.txt'), 'utf8'), '中文内容');
  assert.ok(fs.statSync(path.join(back, 'empty', 'inner')).isDirectory());
  assert.equal(sha(fs.readFileSync(path.join(back, 'sub', 'b.bin'))), sha(bytes(70000, 3)));

  // a directory onto a file is refused
  await assert.rejects(transfer({ from: `local:${root}`, to: `t1:${path.join(dst, 'a.txt')}` }), /is a file/);
});

test('machine -> machine: bytes flow through the gateway between two gate sessions', { skip }, async () => {
  const data = bytes(600000, 21);
  const a = W('m2m', 'a.bin');
  fs.mkdirSync(path.dirname(a), { recursive: true });
  fs.writeFileSync(a, data);
  clearLog();
  const r = await transfer({ from: `t1:${a}`, to: `t1:${W('m2m', 'b', 'b.bin')}` });
  assert.ok(r.ok, r.text);
  assert.match(r.text, /sha256 verified/);
  assert.deepEqual(fs.readFileSync(W('m2m', 'b', 'b.bin')), data);
  const modes = gateLog().map((e) => e.mode);
  assert.ok(modes.includes('get') && modes.includes('put'));
  assert.ok(!modes.includes('hash'), 'fresh copies verify with the in-transit and put hashes');
});

test('distinct machines start both transfer stats before either answers and cancel both together', { skip }, async () => {
  const delay = { STUB_GATE_DELAY: 'stat:30000' };
  const src = W('parallel-src');
  const dst = W('parallel-dst');
  fs.writeFileSync(src, 'copy');
  const stop = new AbortController();
  await withMachines((list) => [
    ...t1With(delay)(list),
    { ...list[0], id: 'other', local: env.local('master', delay) },
  ], async () => {
    clearLog();
    const copying = transfer({ from: `t1:${src}`, to: `other:${dst}` }, { signal: stop.signal });
    copying.catch(() => {});
    try {
      assert.ok(await waitFor(() => gateLog().length === 2), 'both stats started');
      const checks = gateLog();
      assert.deepEqual(checks.map((e) => e.mode), ['stat', 'stat']);
      assert.ok(checks.every((e) => alive(e.pid)));
      assert.deepEqual(new Set(checks.map((e) => e.arg.path)), new Set([src, dst]));
      stop.abort();
      await assert.rejects(copying, { code: 'EABORT' });
      assert.ok(await waitFor(() => checks.every((e) => !alive(e.pid))), 'both stats stopped');
    } finally {
      stop.abort();
      await copying.catch(() => {});
    }
  });
});

test('remote errors: unreachable machine and refusing gate', { skip }, async () => {
  await assert.rejects(transfer({ from: `local:${W('into.txt')}`, to: 'dead:/tmp/x' }), /Cannot reach dead \(.*\)\. Attempt \d+\./);
  await assert.rejects(transfer({ from: 't2:/etc/hostname', to: `local:${W('t2.txt')}` }), /t2: Peer nobody is not known/);
});

// ---- listings are not trusted (CONTRACTS §M.1) ----

/** Run `fn` with extra / changed machines in machines.json, then restore the default list. */
async function withMachines(change, fn) {
  env.setMachines(change(env.machines.map((m) => ({ ...m }))));
  try {
    return await fn();
  } finally {
    env.setMachines(env.machines);
  }
}
const t1With = (extra) => (list) => list.map((m) => (m.id === 't1' ? { ...m, local: env.local('master', extra) } : m));
function tree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  }
}
function snapshot(root) {
  const out = {};
  const walk = (dir, rel) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(path.join(dir, d.name), r);
      else out[r] = `${fs.statSync(path.join(dir, d.name)).mtimeMs}:${sha(fs.readFileSync(path.join(dir, d.name)))}`;
    }
  };
  walk(root, '');
  return out;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(cond, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}

test('a truncated remote listing fails the transfer: nothing copied, a sync changes nothing', { skip }, async () => {
  const src = W('trunc-src');
  tree(src, { 'a.txt': 'A', 'b.txt': 'B', 'sub/c.txt': 'C' });
  // as the source
  const dst = W('trunc-dst');
  await withMachines(t1With({ STUB_GATE_LIST_TRUNCATED: '1' }), async () => {
    clearLog();
    await assert.rejects(transfer({ from: `t1:${src}`, to: `local:${dst}` }), /t1:.*trunc-src has more than 4 entries; transfer it in parts \(sub-directories\)\./);
    assert.ok(!fs.existsSync(dst), 'nothing was created');
    assert.ok(!gateLog().some((e) => e.mode === 'get' || e.mode === 'put'));
  });
  // as the destination of a sync: a partial listing would make existing files look missing
  const there = W('trunc-there');
  tree(there, { 'a.txt': 'old A', 'only-there.txt': 'keep me', 'sub/c.txt': 'old C' });
  const before = snapshot(there);
  await withMachines(t1With({ STUB_GATE_LIST_TRUNCATED: '1' }), async () => {
    clearLog();
    await assert.rejects(transfer({ from: `local:${src}`, to: `t1:${there}`, sync: true }), /has more than \d+ entries; transfer it in parts/);
    assert.ok(!gateLog().some((e) => e.mode === 'put'));
  });
  assert.deepEqual(snapshot(there), before, 'the destination is untouched');
});

test('listing entries that would leave the directory fail the transfer before anything is written', { skip }, async () => {
  const src = W('unsafe-src');
  tree(src, { 'ok.txt': 'ok' });
  const outside = W('evil');
  const cases = ['../../evil', '../evil', '/abs', 'a//b', 'a/./b', 'a/../../evil', 'a/', '', 'nul\u0000name', '.', '..'];
  for (const rel of cases) {
    const dst = W('unsafe-dst', 'deep', 'root');
    await withMachines(t1With({ STUB_GATE_LIST_EXTRA: JSON.stringify([rel]) }), async () => {
      clearLog();
      await assert.rejects(transfer({ from: `t1:${src}`, to: `local:${dst}` }), (err) => {
        assert.equal(err.code, 'EUNSAFE', `${JSON.stringify(rel)}: ${err.message}`);
        assert.match(err.message, /unsafe entry .* in a directory listing \(.*\); nothing was copied/);
        return true;
      });
      assert.ok(!gateLog().some((e) => e.mode === 'get'), `${JSON.stringify(rel)}: no file was requested`);
    });
    assert.ok(!fs.existsSync(dst), `${JSON.stringify(rel)}: destination not created`);
    assert.ok(!fs.existsSync(outside) && !fs.existsSync(W('unsafe-dst', 'evil')) && !fs.existsSync(W('unsafe-dst', 'deep', 'evil')));
  }
  // a non-string rel
  await withMachines(t1With({ STUB_GATE_LIST_EXTRA: JSON.stringify([{ rel: 7, isDir: false, size: 1 }]) }), async () => {
    await assert.rejects(transfer({ from: `t1:${src}`, to: `local:${W('unsafe-dst2')}` }), /unsafe entry/);
  });
  // the destination's own listing is checked the same way
  const there = W('unsafe-there');
  tree(there, { 'x.txt': 'x' });
  await withMachines(t1With({ STUB_GATE_LIST_EXTRA: JSON.stringify(['../up']), STUB_GATE_LIST_ROOT: there }), async () => {
    clearLog();
    await assert.rejects(transfer({ from: `local:${src}`, to: `t1:${there}` }), /unsafe entry "\.\.\/up"/);
    assert.ok(!gateLog().some((e) => e.mode === 'put'));
  });
});

test('names with a backslash: one file between POSIX machines, refused for a Windows destination', { skip }, async () => {
  const src = W('bs-src');
  tree(src, { 'a\\b': 'one file', 'sub/c\\..\\d': 'also one' });
  const dst = W('bs-dst');
  const r = await transfer({ from: `local:${src}`, to: `t1:${dst}` });
  assert.ok(r.ok, r.text);
  assert.equal(r.files, 2);
  assert.equal(fs.readFileSync(path.join(dst, 'a\\b'), 'utf8'), 'one file');
  assert.equal(fs.readFileSync(path.join(dst, 'sub', 'c\\..\\d'), 'utf8'), 'also one');
  assert.deepEqual(fs.readdirSync(dst).sort(), ['a\\b', 'sub']);
  const back = W('bs-back');
  const b = await transfer({ from: `t1:${dst}`, to: `local:${back}` });
  assert.ok(b.ok, b.text);
  assert.equal(fs.readFileSync(path.join(back, 'a\\b'), 'utf8'), 'one file');

  // A Windows destination would read the same names as paths (or drop a trailing dot).
  const win = (list) => [...list, { id: 'twin', name: 'twin', os: 'windows', transport: 'local', local: env.local('master') }];
  for (const name of ['C:\\x', 'a\\..\\b', 'a:stream', 'ends-with-dot.', 'ends-with-space ']) {
    const one = W('win-src-' + Buffer.from(name).toString('hex'));
    tree(one, { 'fine.txt': 'fine', [name]: 'x' });
    await withMachines(win, async () => {
      clearLog();
      await assert.rejects(transfer({ from: `local:${one}`, to: 'twin:C:\\dest' }), (err) => {
        assert.equal(err.code, 'EUNSAFE', `${name}: ${err.message}`);
        assert.match(err.message, /Windows destination/);
        return true;
      });
      assert.ok(!gateLog().some((e) => e.mode === 'put'), `${name}: nothing was sent`);
    });
  }
});

// ---- one operation per transfer, denials stop it (CONTRACTS §E.2, §E.4) ----

test('every gate request of a transfer carries its operation id, root and capabilities', { skip }, async () => {
  const a = W('op-a');
  const b = W('op-b');
  tree(a, { '1.txt': 'one', 'd/2.txt': 'two', 'd/e/3.bin': bytes(50000, 4) });
  fs.mkdirSync(path.join(a, 'hollow'));
  clearLog();
  const r = await transfer({ from: `t1:${a}`, to: `t1:${b}` });
  assert.ok(r.ok, r.text);
  const first = gateLog();
  assert.ok(first.length >= 8);
  const ops = new Set(first.map((e) => e.arg.op));
  assert.equal(ops.size, 1, 'one id for the whole transfer');
  const op = [...ops][0];
  assert.match(op, /^[A-Za-z0-9_-]{22}$/);
  for (const e of first) {
    if (e.arg.opRoot === a) {
      assert.ok(['stat', 'list', 'get', 'hash'].includes(e.mode), e.mode);
      assert.deepEqual(e.arg.opCaps, ['transfer', 'read']);
    } else {
      assert.equal(e.arg.opRoot, b, `${e.mode} ${e.arg.path}`);
      assert.ok(['stat', 'list', 'put', 'hash'].includes(e.mode), e.mode);
      assert.deepEqual(e.arg.opCaps, ['transfer', 'read', 'write']);
    }
  }
  assert.ok(first.some((e) => e.mode === 'put' && e.arg.dir === true), 'the empty directory too');
  // a single file: the root is the path that was asked for
  clearLog();
  const r2 = await transfer({ from: `local:${path.join(a, '1.txt')}`, to: `t1:${path.join(b, 'single.txt')}` });
  assert.ok(r2.ok, r2.text);
  const second = gateLog();
  assert.ok(second.every((e) => e.arg.opRoot === path.join(b, 'single.txt')));
  assert.equal(new Set(second.map((e) => e.arg.op)).size, 1);
  assert.notEqual(second[0].arg.op, op, 'another transfer, another id');
});

// An older gate tells a denial only by exit 3: its hello (write in confirm mode) says the
// refusal was about the operation, not about one path.
const OLD_GATE_CONFIRM = { STUB_GATE_DENY_NOCODE: '1', STUB_GATE_HELLO_EXTRA: JSON.stringify({ caps: { transfer: 'auto', read: 'auto', write: 'confirm' } }) };
for (const [title, extra] of [['with the code E_DENIED', {}], ['from an older gate (exit 3 only)', OLD_GATE_CONFIRM]]) {
  test(`the first denial ends a 20-file transfer, ${title}`, { skip }, async () => {
    const src = W('deny-src-' + Object.keys(extra).length);
    const files = {};
    for (let i = 0; i < 20; i++) files[`f${String(i).padStart(2, '0')}.txt`] = `file ${i}`;
    tree(src, files);
    const dst = W('deny-dst-' + Object.keys(extra).length);
    await withMachines(t1With({ STUB_GATE_DENY: 'put', ...extra }), async () => {
      clearLog();
      await assert.rejects(transfer({ from: `local:${src}`, to: `t1:${dst}` }), (err) => {
        assert.equal(err.denied, true);
        assert.match(err.message, /^t1: Permission denied on tgate: the user declined The transfer was stopped at this refusal\.$/);
        return true;
      });
      const puts = gateLog().filter((e) => e.mode === 'put').length;
      assert.ok(puts >= 1 && puts <= 4, `${puts} put request(s): only those already running when the first was refused`);
      await sleep(300);
      assert.equal(gateLog().filter((e) => e.mode === 'put').length, puts, 'no gate process was started after the refusal');
    });
    assert.ok(!fs.existsSync(dst));
  });
}

test('a denied stat or listing is one refusal, and E_BUSY fails the file without another try', { skip }, async () => {
  const src = W('deny2.txt');
  fs.writeFileSync(src, 'x');
  await withMachines(t1With({ STUB_GATE_DENY: 'stat' }), async () => {
    clearLog();
    await assert.rejects(transfer({ from: `local:${src}`, to: `t1:${W('deny2-dst.txt')}` }), (err) => err.denied === true && /Permission denied on tgate/.test(err.message));
    assert.equal(gateLog().length, 1);
  });
  await withMachines(t1With({ STUB_GATE_PUT_BUSY: '1' }), async () => {
    clearLog();
    await assert.rejects(transfer({ from: `local:${src}`, to: `t1:${W('busy-dst.txt')}` }), (err) => {
      assert.equal(err.code, 'E_BUSY');
      assert.match(err.message, /Another upload to .*busy-dst\.txt is in progress/);
      assert.notEqual(err.denied, true);
      return true;
    });
    assert.equal(gateLog().filter((e) => e.mode === 'put').length, 1);
  });
  // in a directory the busy file fails alone
  const dir = W('busy-src');
  tree(dir, { 'a.txt': 'a', 'b.txt': 'b' });
  await withMachines(t1With({ STUB_GATE_PUT_BUSY: '1' }), async () => {
    clearLog();
    const r = await transfer({ from: `local:${dir}`, to: `t1:${W('busy-dir')}` });
    assert.equal(r.ok, false);
    assert.match(r.text, /2 failed:/);
    assert.equal(gateLog().filter((e) => e.mode === 'put').length, 2);
  });
});

// ---- sources that change, cancelled transfers (CONTRACTS §M.2, §M.4) ----

test('a local file that grows during the copy arrives with the size it had at the start', { skip }, async () => {
  const data = bytes(3 * 1024 * 1024, 31);
  const src = W('grow.bin');
  fs.writeFileSync(src, data);
  const dst = W('grow-dst.bin');
  let appended = false;
  const r = await transfer({ from: `local:${src}`, to: `t1:${dst}` }, {
    onProgress: () => {
      if (appended) return;
      appended = true;
      fs.appendFileSync(src, bytes(200000, 32));
    },
  });
  assert.ok(appended);
  assert.ok(r.ok, r.text);
  assert.match(r.text, /sha256 verified/);
  assert.equal(fs.statSync(src).size, data.length + 200000);
  assert.deepEqual(fs.readFileSync(dst), data);
  // resumed copy of a file that has grown since: only the bytes up to the first size are
  // hashed for the check
  const dst2 = W('grow-dst2.bin');
  fs.writeFileSync(dst2 + PART_SUFFIX, data.subarray(0, 1000000));
  fs.utimesSync(dst2 + PART_SUFFIX, new Date(), fs.statSync(src).mtime);
  let again = false;
  const r2 = await transfer({ from: `local:${src}`, to: `t1:${dst2}` }, {
    onProgress: () => {
      if (again) return;
      again = true;
      fs.appendFileSync(src, 'more');
    },
  });
  assert.ok(r2.ok, r2.text);
  assert.match(r2.text, /resumed at/);
  assert.match(r2.text, /sha256 verified/);
  assert.equal(fs.statSync(dst2).size, data.length + 200000);
  // a file that became shorter is an error, not a short copy
  const end = parseEndpoint(`local:${src}`);
  await assert.rejects(end.openRead(src, 0, { size: data.length * 2 }), /the source changed during the transfer/);
});

test('a remote file is cut at the size the transfer started with', { skip }, async () => {
  const data = bytes(300000, 41);
  const src = W('rgrow.bin');
  fs.writeFileSync(src, data);
  // the current gate: asked for exactly the bytes, says how many follow
  await withMachines(t1With({ STUB_GATE_LENGTH: '1' }), async () => {
    clearLog();
    const r = await transfer({ from: `t1:${src}`, to: `local:${W('rgrow-a.bin')}` });
    assert.ok(r.ok, r.text);
    assert.equal(gateLog().find((e) => e.mode === 'get').arg.length, data.length);
  });
  assert.deepEqual(fs.readFileSync(W('rgrow-a.bin')), data);
  // an older gate ignores `length` and sends what the file has by then
  await withMachines(t1With({ STUB_GATE_GET_EXTRA: '70000' }), async () => {
    const r = await transfer({ from: `t1:${src}`, to: `local:${W('rgrow-b.bin')}` });
    assert.ok(r.ok, r.text);
    assert.match(r.text, /sha256 verified/);
  });
  assert.deepEqual(fs.readFileSync(W('rgrow-b.bin')), data);
  // a resumed download checks the prefix that was copied
  const dst = W('rgrow-c.bin');
  fs.writeFileSync(dst + PART_SUFFIX, data.subarray(0, 100000));
  fs.utimesSync(dst + PART_SUFFIX, new Date(), fs.statSync(src).mtime);
  await withMachines(t1With({ STUB_GATE_LENGTH: '1' }), async () => {
    clearLog();
    const r = await transfer({ from: `t1:${src}`, to: `local:${dst}` });
    assert.ok(r.ok, r.text);
    assert.match(r.text, /resumed at/);
    assert.match(r.text, /sha256 verified/);
    const log = gateLog();
    assert.equal(log.find((e) => e.mode === 'get').arg.length, 200000);
    assert.equal(log.find((e) => e.mode === 'hash').arg.length, data.length);
  });
  assert.deepEqual(fs.readFileSync(dst), data);
});

test('a cancelled transfer leaves no gate process, keeps the part, and the next call resumes', { skip }, async () => {
  const data = bytes(500000, 51);
  const src = W('cancel.bin');
  fs.writeFileSync(src, data);
  const dst = W('cancel-dst', 'cancel.bin');
  const stop = new AbortController();
  await withMachines(t1With({ STUB_GATE_GET_STALL: '150000' }), async () => {
    clearLog();
    const p = transfer({ from: `t1:${src}`, to: `local:${dst}` }, { signal: stop.signal });
    p.catch(() => {});
    assert.ok(await waitFor(() => {
      try {
        return fs.statSync(dst + PART_SUFFIX).size === 150000;
      } catch {
        return false;
      }
    }), 'the copy is under way');
    const get = gateLog().find((e) => e.mode === 'get');
    assert.ok(alive(get.pid));
    stop.abort();
    await assert.rejects(p, (err) => err.code === 'EABORT' && /cancelled/.test(err.message));
    assert.ok(await waitFor(() => !alive(get.pid)), 'the gate process of the copy is gone');
  });
  assert.ok(!fs.existsSync(dst));
  assert.equal(fs.statSync(dst + PART_SUFFIX).size, 150000);
  clearLog();
  const r = await transfer({ from: `t1:${src}`, to: `local:${dst}` });
  assert.ok(r.ok, r.text);
  assert.match(r.text, /resumed at/);
  assert.equal(gateLog().find((e) => e.mode === 'get').arg.offset, 150000);
  assert.deepEqual(fs.readFileSync(dst), data);
  // a signal that is already aborted starts nothing
  const gone = new AbortController();
  gone.abort();
  clearLog();
  await assert.rejects(transfer({ from: `t1:${src}`, to: `local:${W('never.bin')}` }, { signal: gone.signal }), { code: 'EABORT' });
  assert.equal(gateLog().length, 0);
});

test('a download whose process is killed resumes: the part\'s note names the source version all along', { skip }, async () => {
  const data = bytes(600000, 61);
  const src = W('killed.bin');
  fs.writeFileSync(src, data);
  const mt = new Date('2026-02-03T04:05:06Z');
  fs.utimesSync(src, mt, mt);
  const dst = W('killed-dst', 'killed.bin');
  const { spawn } = await import('node:child_process');
  let child;
  let getPid;
  await withMachines(t1With({ STUB_GATE_GET_STALL: '200000' }), async () => {
    clearLog();
    const mod = new URL('../src/gateway/transfer.js', import.meta.url).href;
    child = spawn(process.execPath, ['--input-type=module', '-e',
      `import { transfer } from ${JSON.stringify(mod)}; await transfer({ from: ${JSON.stringify(`t1:${src}`)}, to: ${JSON.stringify(`local:${dst}`)} });`,
    ], { env: { ...process.env }, stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      assert.ok(await waitFor(() => {
        try {
          return fs.statSync(dst + PART_SUFFIX).size === 200000;
        } catch {
          return false;
        }
      }, 10000), 'the copy is under way');
      getPid = gateLog().find((e) => e.mode === 'get').pid;
    } finally {
      child.kill('SIGKILL');
      await exited;
      if (getPid) {
        try {
          process.kill(getPid, 'SIGKILL');
        } catch { /* already gone */ }
      }
    }
  });
  assert.equal(fs.statSync(dst + PART_SUFFIX).size, 200000);
  // Whatever the part's own mtime is now, its note says which source it holds.
  assert.deepEqual(JSON.parse(fs.readFileSync(dst + PART_SUFFIX + '.meta', 'utf8')), { size: data.length, mtime: mt.getTime() });
  clearLog();
  const r = await transfer({ from: `t1:${src}`, to: `local:${dst}` });
  assert.ok(r.ok, r.text);
  assert.match(r.text, /resumed at 195 KB/);
  assert.equal(gateLog().find((e) => e.mode === 'get').arg.offset, 200000);
  assert.deepEqual(fs.readFileSync(dst), data);
  assert.ok(!fs.existsSync(dst + PART_SUFFIX + '.meta'), 'the note goes with the part');
});

// The process dies while bytes are flowing (no stall): a write may be in the middle of the
// part when it dies, so the part's mtime may say "now". The resume must not depend on that.
for (const kind of ['file', 'directory']) {
  test(`a ${kind} download killed while bytes are flowing resumes where the part ends`, { skip }, async () => {
    const data = bytes(24 * 1024 * 1024, 62 + kind.length);
    const srcDir = W(`flow-${kind}-src`);
    const src = path.join(srcDir, 'big.bin');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(src, data);
    const mt = new Date('2026-03-04T05:06:07Z');
    fs.utimesSync(src, mt, mt);
    const dstDir = W(`flow-${kind}-dst`);
    const dst = path.join(dstDir, 'big.bin');
    const from = kind === 'file' ? `t1:${src}` : `t1:${srcDir}`;
    const to = kind === 'file' ? `local:${dst}` : `local:${dstDir}`;
    const { spawn } = await import('node:child_process');
    const mod = new URL('../src/gateway/transfer.js', import.meta.url).href;
    clearLog();
    // The child kills itself from its progress callback: bytes are on their way to the part.
    const child = spawn(process.execPath, ['--input-type=module', '-e',
      `import { transfer } from ${JSON.stringify(mod)};
       await transfer({ from: ${JSON.stringify(from)}, to: ${JSON.stringify(to)} }, {
         onProgress: (p) => { if (p.bytes >= 6 * 1024 * 1024) process.kill(process.pid, 'SIGKILL'); },
       });`,
    ], { env: { ...process.env }, stdio: 'ignore' });
    const status = await new Promise((resolve) => child.once('exit', (code, sig) => resolve(sig || code)));
    assert.equal(status, 'SIGKILL', 'the copy died on its way');
    for (const e of gateLog().filter((g) => g.mode === 'get')) {
      try {
        process.kill(e.pid, 'SIGKILL');
      } catch { /* already gone */ }
    }
    assert.ok(!fs.existsSync(dst));
    const partSize = fs.statSync(dst + PART_SUFFIX).size;
    assert.ok(partSize > 0 && partSize < data.length, `part of ${partSize} bytes`);
    clearLog();
    const r = await transfer({ from, to });
    assert.ok(r.ok, r.text);
    assert.equal(gateLog().find((e) => e.mode === 'get').arg.offset, partSize, 'resumed where the part ends');
    if (kind === 'file') assert.match(r.text, /resumed at .*sha256 verified/);
    assert.ok(fs.readFileSync(dst).equals(data));
    assert.ok(!fs.existsSync(dst + PART_SUFFIX) && !fs.existsSync(dst + PART_SUFFIX + '.meta'));
  });
}

test('a part whose note names another source version is copied again from the start', { skip }, async () => {
  const data = bytes(300000, 64);
  const src = W('note-src.bin');
  fs.writeFileSync(src, data);
  const mt = new Date('2026-04-05T06:07:08Z');
  fs.utimesSync(src, mt, mt);
  const dst = W('note-dst', 'note.bin');
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  for (const note of [{ size: data.length, mtime: mt.getTime() - 3600000 }, { size: data.length + 1, mtime: mt.getTime() }]) {
    // The part's own mtime matches the source: only the note tells that it is another version.
    fs.writeFileSync(dst + PART_SUFFIX, Buffer.alloc(100000, 0x41));
    fs.utimesSync(dst + PART_SUFFIX, mt, mt);
    fs.writeFileSync(dst + PART_SUFFIX + '.meta', JSON.stringify(note));
    clearLog();
    const r = await transfer({ from: `t1:${src}`, to: `local:${dst}`, overwrite: true });
    assert.ok(r.ok, r.text);
    assert.doesNotMatch(r.text, /resumed/);
    assert.equal(gateLog().find((e) => e.mode === 'get').arg.offset ?? 0, 0);
    assert.deepEqual(fs.readFileSync(dst), data);
  }
  // A local source directory that holds such notes does not copy them.
  const tree1 = W('note-tree');
  tree(tree1, { 'a.txt': 'A', 'b.bin.bunshin-part': 'p', 'b.bin.bunshin-part.meta': '{}' });
  const r = await transfer({ from: `local:${tree1}`, to: `t1:${W('note-tree-dst')}` });
  assert.ok(r.ok, r.text);
  assert.deepEqual(fs.readdirSync(W('note-tree-dst')), ['a.txt']);
});

test('two transfers cannot write one local file at the same time', { skip }, async () => {
  const data = bytes(400000, 71);
  const src = W('twice.bin');
  fs.writeFileSync(src, data);
  const dst = W('twice-dst.bin');
  const stop = new AbortController();
  await withMachines(t1With({ STUB_GATE_GET_STALL: '100000' }), async () => {
    const first = transfer({ from: `t1:${src}`, to: `local:${dst}` }, { signal: stop.signal });
    first.catch(() => {});
    assert.ok(await waitFor(() => fs.existsSync(dst + PART_SUFFIX)));
    await assert.rejects(transfer({ from: `t1:${src}`, to: `local:${dst}` }), (err) => err.code === 'E_BUSY' && /is being written by another transfer/.test(err.message));
    stop.abort();
    await assert.rejects(first, { code: 'EABORT' });
  });
  const r = await transfer({ from: `t1:${src}`, to: `local:${dst}` });
  assert.ok(r.ok, r.text);
  assert.deepEqual(fs.readFileSync(dst), data);
});

// ---- progress (CONTRACTS §M.6) ----

test('progress notifications only ever increase and end at the total', { skip }, async () => {
  const { transferTool } = await import('../src/gateway/tools.js');
  const data = bytes(4 * 1024 * 1024, 81);
  const src = W('prog.bin');
  fs.writeFileSync(src, data);
  const seen = [];
  const r = await transferTool({ from: `local:${src}`, to: `t1:${W('prog-dst.bin')}` }, { notifyProgress: (v, total) => seen.push([v, total]), progressEveryMs: 1 });
  assert.notEqual(r.isError, true, r.content[0].text);
  assert.ok(seen.length >= 1);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i][0] > seen[i - 1][0], `strictly increasing: ${seen.map((s) => s[0]).join(',')}`);
  assert.deepEqual(seen[seen.length - 1], [data.length, data.length]);
  // A stale part makes the copy start over: the bytes are counted twice, the value is not.
  const small = bytes(300000, 82);
  const src2 = W('prog2.bin');
  fs.writeFileSync(src2, small);
  const dst2 = W('prog2-dst.bin');
  fs.writeFileSync(dst2 + PART_SUFFIX, bytes(100000, 83));
  const seen2 = [];
  const r2 = await transferTool({ from: `local:${src2}`, to: `t1:${dst2}` }, { notifyProgress: (v, total) => seen2.push([v, total]), progressEveryMs: 1 });
  assert.match(r2.content[0].text, /stale/);
  for (let i = 1; i < seen2.length; i++) assert.ok(seen2[i][0] > seen2[i - 1][0]);
  assert.ok(seen2.every(([v, total]) => v <= total));
  assert.deepEqual(seen2[seen2.length - 1], [200000, 200000]);
  // No token, no notifications; and a failed transfer sends no final value.
  const seen3 = [];
  const r3 = await transferTool({ from: `local:${W('missing.bin')}`, to: `t1:${W('x.bin')}` }, { notifyProgress: (v) => seen3.push(v), progressEveryMs: 1 });
  assert.equal(r3.isError, true);
  assert.deepEqual(seen3, []);
});

test('a refused path fails only its file: the rest of the directory is copied, also by a sync', { skip }, async () => {
  for (const [title, extra] of [['with the code E_DENIED', {}], ['from an older gate (exit 3 only)', { STUB_GATE_DENY_NOCODE: '1' }]]) {
    const src = W('pathdeny-src-' + Object.keys(extra).length);
    const files = {};
    for (const n of 'abcdefghij') files[`${n}.txt`] = `file ${n}`;
    delete files['b.txt'];
    files['b.kdbx'] = 'secret';
    tree(src, files);
    const dst = W('pathdeny-dst-' + Object.keys(extra).length);
    await withMachines(t1With({ STUB_GATE_DENY_PATH: 'b.kdbx', ...extra }), async () => {
      const r = await transfer({ from: `local:${src}`, to: `t1:${dst}` });
      assert.equal(r.ok, false, title);
      assert.equal(r.files, 9, `${title}: ${r.text}`);
      assert.deepEqual(r.failed.map((f) => f.rel), ['b.kdbx']);
      assert.match(r.text, /1 failed:\n {2}b\.kdbx: t1: .*b\.kdbx is a protected file on tgate/);
      assert.doesNotMatch(r.text, /stopped/);
      assert.deepEqual(fs.readdirSync(dst).sort(), Object.keys(files).filter((n) => n !== 'b.kdbx').sort());
      // a sync of the same tree copies nothing again and fails on the same file only
      fs.writeFileSync(path.join(src, 'j.txt'), 'changed j');
      const again = await transfer({ from: `local:${src}`, to: `t1:${dst}`, sync: true });
      assert.equal(again.files, 1, again.text);
      assert.deepEqual(again.failed.map((f) => f.rel), ['b.kdbx']);
      assert.equal(fs.readFileSync(path.join(dst, 'j.txt'), 'utf8'), 'changed j');
    });
  }
});

test('the destination\'s naming rules follow its real OS, not the look of its path', { skip }, async () => {
  const src = W('os-src');
  tree(src, { 'fine.txt': 'fine', 'a\\..\\..\\evil.txt': 'x' });
  const unk = (helloExtra) => (list) => [...list, {
    id: 'tunk', name: 'tunk', os: 'unknown', transport: 'local',
    local: env.local('master', helloExtra ? { STUB_GATE_HELLO_EXTRA: JSON.stringify(helloExtra) } : {}),
  }];
  // os "unknown" in machines.json, the gate says windows: refused whatever the path looks like
  for (const to of ['~/dst', '/Users/alice/dst', 'dst', 'C:/Users/alice/dst']) {
    await withMachines(unk({ os: 'windows' }), async () => {
      clearLog();
      await assert.rejects(transfer({ from: `local:${src}`, to: `tunk:${to}` }), (err) => {
        assert.equal(err.code, 'EUNSAFE', `${to}: ${err.message}`);
        assert.match(err.message, /cannot be created on a Windows destination/);
        return true;
      });
      const log = gateLog();
      // (asked once; later transfers use the hello cached for 60 s)
      if (to === '~/dst') assert.ok(log.some((e) => e.mode === 'hello'), `${to}: the machine was asked for its OS`);
      assert.ok(!log.some((e) => e.mode === 'put'), `${to}: nothing was sent`);
    });
  }
  // a gate whose hello names no OS: the Windows rules apply
  for (const name of ['a:b', 'dot.', 'space ']) {
    const one = W('os-src-' + Buffer.from(name).toString('hex'));
    tree(one, { 'fine.txt': 'fine', [name]: 'x' });
    await withMachines(unk({ os: 'beos' }), async () => {
      clearLog();
      await assert.rejects(transfer({ from: `local:${one}`, to: 'tunk:~/dst' }), (err) => {
        assert.equal(err.code, 'EUNSAFE', `${name}: ${err.message}`);
        assert.match(err.message, /refused for a destination whose OS is not known \(it may be Windows\)/);
        return true;
      });
      assert.ok(!gateLog().some((e) => e.mode === 'put'));
    });
  }
  // the gate says linux: the name is one ordinary file there
  const dst = W('os-dst');
  await withMachines(unk(null), async () => {
    const r = await transfer({ from: `local:${src}`, to: `tunk:${dst}` });
    assert.ok(r.ok, r.text);
    assert.equal(fs.readFileSync(path.join(dst, 'a\\..\\..\\evil.txt'), 'utf8'), 'x');
  });
});

test('a hand-typed os in machines.json cannot relax the naming rules the gate\'s hello calls for', { skip }, async () => {
  const src = W('osfirst-src');
  tree(src, { 'fine.txt': 'fine', 'a\\..\\..\\evil.txt': 'x' });
  // A new id for every case: a hello is remembered per machine for a while.
  const mach = (os, helloOs) => (list) => [...list, {
    id: `tlie-${os}-${helloOs || 'real'}`, name: 'tlie', os, transport: 'local',
    local: env.local('master', helloOs ? { STUB_GATE_HELLO_EXTRA: JSON.stringify({ os: helloOs }) } : {}),
  }];
  // machines.json says linux (or macos), the gate says windows: the gate is right.
  for (const os of ['linux', 'macos']) {
    await withMachines(mach(os, 'windows'), async () => {
      clearLog();
      await assert.rejects(transfer({ from: `local:${src}`, to: `tlie-${os}-windows:${W('osfirst-dst')}` }), (err) => {
        assert.equal(err.code, 'EUNSAFE', `${os}: ${err.message}`);
        assert.match(err.message, /cannot be created on a Windows destination/);
        return true;
      });
      const log = gateLog();
      assert.ok(log.some((e) => e.mode === 'hello'), `${os}: the gate was asked for its OS`);
      assert.ok(!log.some((e) => e.mode === 'put'), `${os}: nothing was sent`);
      assert.ok(!fs.existsSync(W('osfirst-dst')));
    });
  }
  // machines.json and the gate disagree in another way: the stricter rules apply.
  for (const [os, said] of [['windows', 'linux'], ['macos', 'linux']]) {
    await withMachines(mach(os, said), async () => {
      clearLog();
      await assert.rejects(transfer({ from: `local:${src}`, to: `tlie-${os}-${said}:${W('osfirst-dst')}` }), { code: 'EUNSAFE' });
      assert.ok(!gateLog().some((e) => e.mode === 'put'), `${os}/${said}: nothing was sent`);
    });
  }
  // both say linux: one ordinary file
  await withMachines(mach('linux', null), async () => {
    const r = await transfer({ from: `local:${src}`, to: `tlie-linux-real:${W('osfirst-dst')}` });
    assert.ok(r.ok, r.text);
    assert.equal(fs.readFileSync(path.join(W('osfirst-dst'), 'a\\..\\..\\evil.txt'), 'utf8'), 'x');
  });
});

test('without an answer to the hello, a hand-typed os in machines.json does not relax the naming rules', { skip }, async () => {
  const { helloMachine } = await import('../src/gateway/conn.js');
  const src = W('osnohello-src');
  tree(src, { 'fine.txt': 'fine', 'a\\..\\..\\evil.txt': 'x' });
  // machines.json says linux; the gate is really windows but its hello is not obtained.
  const mach = (id, extra) => (list) => [...list, {
    id, name: id, os: 'linux', transport: 'local',
    local: env.local('master', { STUB_GATE_HELLO_EXTRA: JSON.stringify({ os: 'windows' }), ...extra }),
  }];
  const refused = (err) => {
    assert.equal(err.code, 'EUNSAFE', err.message);
    assert.match(err.message, /refused for a destination whose OS is not known \(it may be Windows\)/);
    return true;
  };
  // 1. the hello is refused by the gate
  await withMachines(mach('tnoh-deny', { STUB_GATE_DENY: 'hello' }), async () => {
    clearLog();
    await assert.rejects(transfer({ from: `local:${src}`, to: `tnoh-deny:${W('osnohello-dst')}` }), refused);
    const log = gateLog();
    assert.ok(log.some((e) => e.mode === 'hello'), 'the gate was asked for its OS');
    assert.ok(!log.some((e) => e.mode === 'put'), 'nothing was sent');
    assert.ok(!fs.existsSync(W('osnohello-dst')));
  });
  // 2. the hello timed out a moment ago (a failure is remembered for 10 s): the transfer uses
  //    that failure without waiting again, and still refuses
  await withMachines(mach('tnoh-slow', { STUB_GATE_HELLO_DELAY: '3000' }), async () => {
    const m = parseEndpoint(`tnoh-slow:${W('osnohello-dst')}`).machine;
    const h = await helloMachine(m, { timeoutMs: 300 });
    assert.equal(h.ok, false, 'the hello timed out');
    clearLog();
    const t0 = Date.now();
    await assert.rejects(transfer({ from: `local:${src}`, to: `tnoh-slow:${W('osnohello-dst')}` }), refused);
    assert.ok(Date.now() - t0 < 2500, 'the remembered failure was used, no new wait');
    const log = gateLog();
    assert.ok(!log.some((e) => e.mode === 'put'), 'nothing was sent');
    assert.ok(!fs.existsSync(W('osnohello-dst')));
  });
  // 3. plain names still copy when the hello is not obtained
  const plain = W('osnohello-plain');
  tree(plain, { 'fine.txt': 'fine', 'sub/b.txt': 'b' });
  await withMachines(mach('tnoh-deny2', { STUB_GATE_DENY: 'hello' }), async () => {
    const r = await transfer({ from: `local:${plain}`, to: `tnoh-deny2:${W('osnohello-pdst')}` });
    assert.ok(r.ok, r.text);
    assert.equal(fs.readFileSync(W('osnohello-pdst', 'sub', 'b.txt'), 'utf8'), 'b');
  });
});

for (const [title, to] of [['a machine', (p) => `t1:${p}`], ['this machine', (p) => `local:${p}`]]) {
  test(`a source that becomes shorter during the copy to ${title}: "the source changed"`, { skip }, async () => {
    const data = bytes(16 * 1024 * 1024, 51);
    const src = W(`shrink-${title.length}.bin`);
    fs.writeFileSync(src, data);
    const dst = W(`shrink-${title.length}-dst.bin`);
    let cut = false;
    await assert.rejects(transfer({ from: `local:${src}`, to: to(dst) }, {
      onProgress: () => {
        if (cut) return;
        cut = true;
        fs.truncateSync(src, 1024 * 1024);
      },
    }), (err) => {
      assert.match(err.message, /^local:.*shrink-\d+\.bin: the source changed during the transfer$/);
      assert.equal(err.code, 'ECHANGED');
      return true;
    });
    assert.ok(cut);
    assert.ok(!fs.existsSync(dst));
  });
}

test('a remote source that becomes shorter during the copy: "the source changed"', { skip }, async () => {
  const data = bytes(16 * 1024 * 1024, 52);
  const src = W('rshrink.bin');
  fs.writeFileSync(src, data);
  let cut = false;
  await withMachines(t1With({ STUB_GATE_LENGTH: '1' }), async () => {
    await assert.rejects(transfer({ from: `t1:${src}`, to: `local:${W('rshrink-dst.bin')}` }, {
      onProgress: () => {
        if (cut) return;
        cut = true;
        fs.truncateSync(src, 1024 * 1024);
      },
    }), /^Error: t1:.*rshrink\.bin: the source changed during the transfer$/);
  });
  assert.ok(cut);
});

test('safeRel: what a listing entry may be', async () => {
  const { safeRel } = await import('../src/gateway/transfer.js');
  assert.deepEqual(safeRel('a/b c/d.txt'), ['a', 'b c', 'd.txt']);
  assert.deepEqual(safeRel('a\\b'), ['a\\b']);
  assert.deepEqual(safeRel('...'), ['...']);
  assert.deepEqual(safeRel('dot./x'), ['dot.', 'x']);
  for (const bad of ['', '.', '..', '/a', 'a/', 'a//b', 'a/./b', 'a/../b', '../a', 'a\u0000b', null, undefined, 5, ['a']]) {
    assert.throws(() => safeRel(bad), { code: 'EUNSAFE' }, JSON.stringify(bad));
  }
  for (const bad of ['a\\b', 'C:\\x', 'C:', 'a:b', 'a\\..\\b', 'x.', 'x ', 'sub/x./y']) {
    assert.throws(() => safeRel(bad, { windowsDest: true }), { code: 'EUNSAFE' }, bad);
  }
  assert.deepEqual(safeRel('a.b/c d', { windowsDest: true }), ['a.b', 'c d']);
});
