import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { jsonLine, lineReader, readFirstLine } from '../src/core/jsonl.js';

test('jsonLine is ASCII-only and round-trips', () => {
  const obj = { a: '你好', e: '😀', ls: '  ', del: '\u007f', tab: '\t', n: 1, nested: [{ x: 'é' }] };
  const line = jsonLine(obj);
  assert.ok(line.endsWith('\n'));
  assert.equal(line.indexOf('\n'), line.length - 1);
  assert.ok(/^[\x20-\x7e]*\n$/.test(line), line);
  assert.deepEqual(JSON.parse(line), obj);
  assert.ok(line.includes('\\u4f60\\u597d'));
  assert.ok(line.includes('\\ud83d\\ude00'));
});

test('lineReader handles partial chunks, CRLF, split UTF-8 and a final unterminated line', async () => {
  const s = new PassThrough();
  const lines = [];
  const ended = new Promise((resolve) => lineReader(s, (l) => lines.push(l), { onEnd: resolve }));
  const raw = Buffer.from('{"a":1}\r\n\n{"b":"你好"}\npartial', 'utf8');
  // feed byte by byte so multi-byte chars are split across chunks
  for (const b of raw) s.write(Buffer.from([b]));
  s.end();
  await ended;
  assert.deepEqual(lines, ['{"a":1}', '{"b":"你好"}', 'partial']);
});

test('lineReader drops over-long lines and continues', async () => {
  const s = new PassThrough();
  const lines = [];
  const errors = [];
  const ended = new Promise((resolve) => lineReader(s, (l) => lines.push(l), { maxLine: 10, onError: (e) => errors.push(e), onEnd: resolve }));
  s.write('short\n');
  s.write('x'.repeat(8));
  s.write('y'.repeat(8));
  s.write('zzz\nok\n');
  s.write('aaaaaaaaaaaaaaaaaaaaaaaa\nfine\n');
  s.end();
  await ended;
  assert.deepEqual(lines, ['short', 'ok', 'fine']);
  assert.equal(errors.length, 2);
});

test('lineReader close() detaches', async () => {
  const s = new PassThrough();
  const lines = [];
  const r = lineReader(s, (l) => lines.push(l));
  s.write('one\n');
  await new Promise((res) => setImmediate(res));
  r.close();
  s.write('two\n');
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(lines, ['one']);
});

test('readFirstLine leaves the rest of the stream unread', async () => {
  const s = new PassThrough();
  s.write('{"ok":true,"size":5}\nhel');
  s.write('lo');
  s.end();
  const line = await readFirstLine(s);
  assert.equal(line, '{"ok":true,"size":5}');
  const chunks = [];
  for await (const c of s) chunks.push(c);
  assert.equal(Buffer.concat(chunks).toString(), 'hello');
  const empty = new PassThrough();
  empty.end();
  assert.equal(await readFirstLine(empty), null);
});

test('readFirstLine on an ended, destroyed or closed-early stream does not hang', async () => {
  const ended = new PassThrough();
  ended.end('x\n');
  for await (const _ of ended) { /* consume until end */ }
  assert.equal(await readFirstLine(ended), null);
  const destroyed = new PassThrough();
  destroyed.destroy();
  assert.equal(await readFirstLine(destroyed), null);
  const cut = new PassThrough();
  cut.write('partial');
  setTimeout(() => cut.destroy(), 20);
  assert.equal(await readFirstLine(cut), 'partial');
});
