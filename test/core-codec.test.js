import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOutput, stripClixml } from '../src/core/codec.js';
import { encodeArg, decodeArg } from '../src/core/b64arg.js';

test('decodeOutput utf8 and BOM', () => {
  assert.equal(decodeOutput(Buffer.from('héllo 你好', 'utf8'), { os: 'linux' }), 'héllo 你好');
  assert.equal(decodeOutput(Buffer.from('\ufeffabc', 'utf8'), { os: 'windows' }), 'abc');
  assert.equal(decodeOutput(Buffer.alloc(0)), '');
  assert.equal(decodeOutput(new Uint8Array([0x61, 0x62])), 'ab');
});

test('decodeOutput gbk on Windows', () => {
  // "你好，世界" in GBK
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7]);
  assert.equal(decodeOutput(gbk, { os: 'windows' }), '你好，世界');
  // "文件不存在" (a typical cmd error) mixed with ASCII
  const mixed = Buffer.concat([Buffer.from('error: '), Buffer.from([0xce, 0xc4, 0xbc, 0xfe, 0xb2, 0xbb, 0xb4, 0xe6, 0xd4, 0xda])]);
  assert.equal(decodeOutput(mixed, { os: 'windows' }), 'error: 文件不存在');
  // elsewhere: latin1 fallback, never throws
  assert.equal(decodeOutput(Buffer.from([0xc4, 0xe3]), { os: 'linux' }), '\u00c4\u00e3');
});

test('decodeOutput utf16le', () => {
  assert.equal(decodeOutput(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Ubuntu\r\n', 'utf16le')]), { os: 'windows' }), 'Ubuntu\r\n');
  // wsl.exe style: UTF-16LE without BOM
  assert.equal(decodeOutput(Buffer.from('Ubuntu-24.04 Running', 'utf16le'), { os: 'windows' }), 'Ubuntu-24.04 Running');
});

test('stripClixml', () => {
  const err = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>Preparing modules for first use.</AV></PR></MS></Obj><S S="Error">Get-Item : Cannot find path &apos;C:\\nope&apos;_x000D__x000A_</S><S S="Error">    + CategoryInfo : ObjectNotFound_x000D__x000A_</S></Objs>';
  assert.equal(stripClixml(err), "Get-Item : Cannot find path 'C:\\nope'\r\n    + CategoryInfo : ObjectNotFound\r\n");
  const progressOnly = '#< CLIXML\n<Objs Version="1.1.0.1"><Obj S="progress" RefId="0"><MS></MS></Obj></Objs>';
  assert.equal(stripClixml(progressOnly), '');
  assert.equal(stripClixml('plain error'), 'plain error');
  // PowerShell 5.1 names the warning/verbose streams in lowercase.
  const warn = '#< CLIXML\r\n<Objs Version="1.1.0.1"><S S="warning">disk is slow_x000D__x000A_</S><S S="verbose">step 1_x000D__x000A_</S><S S="Error">boom_x000D__x000A_</S></Objs>';
  assert.equal(stripClixml(warn), 'WARNING: disk is slow\r\nVERBOSE: step 1\r\nboom\r\n');
});

test('b64arg round trip', () => {
  const obj = { path: 'C:\\Users\\alice\\文件.txt', offset: 12, list: [1, null, true], s: '+/=?' };
  const enc = encodeArg(obj);
  assert.match(enc, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeArg(enc), obj);
  assert.deepEqual(decodeArg(enc + '='), obj);
  assert.equal(decodeArg(''), undefined);
  assert.equal(decodeArg(undefined), undefined);
  assert.deepEqual(decodeArg(encodeArg(null)), null);
  assert.throws(() => decodeArg('abc$def'), /Invalid argument/);
  assert.throws(() => decodeArg(Buffer.from('not json').toString('base64url')), /not JSON/);
});

test('decodeOutput: NUL-separated UTF-8 is not mistaken for UTF-16 outside Windows', () => {
  const print0 = Buffer.from('a\0b\0c\0d\0', 'utf8'); // e.g. find -print0 with short names
  assert.equal(decodeOutput(print0, { os: 'linux' }), 'a\0b\0c\0d\0');
  assert.equal(decodeOutput(print0, { os: 'macos' }), 'a\0b\0c\0d\0');
  // a UTF-16LE BOM is honored everywhere
  assert.equal(decodeOutput(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi', 'utf16le')]), { os: 'linux' }), 'hi');
});

test('decodeArg rejects non-canonical base64url and invalid UTF-8', () => {
  // Node's decoder silently drops a stray 4n+1th character and ignores non-zero padding bits
  const enc = encodeArg({ abc: 1 });
  assert.equal(enc.length % 4, 0);
  assert.throws(() => decodeArg(enc + 'Q'), /malformed base64url/);
  assert.equal(encodeArg({ a: 1 }), 'eyJhIjoxfQ');
  assert.throws(() => decodeArg('eyJhIjoxfR'), /malformed base64url/);
  assert.throws(() => decodeArg(Buffer.from([0x22, 0xff, 0x22]).toString('base64url')), /not UTF-8/);
  assert.deepEqual(decodeArg(' e30 '), {});
  assert.throws(() => encodeArg(undefined), /not JSON-serializable/);
});
