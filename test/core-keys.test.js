import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import {
  toOpenSshPublic, fingerprint, parsePublicLine, keyFromSeed, generateAdminKey, loadAdminKey,
  generateAiKey, encodeOpenSshPrivate, decodeOpenSshPrivate, publicKeyFromLine, isEd25519Line, readAiPublic,
} from '../src/core/keys.js';

const env = setupTempEnv('bt-keys-');
after(() => env.cleanup());

const hasKeygen = spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' }).error === undefined;
const keygen = (...args) => {
  const r = spawnSync('ssh-keygen', args, { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const body = (line) => line.split(/\s+/).slice(0, 2).join(' ');

test('toOpenSshPublic matches ssh-keygen -y for a Node-generated key', { skip: !hasKeygen }, () => {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const file = path.join(env.root, 'node_key');
  fs.writeFileSync(file, encodeOpenSshPrivate(privateKey, 'bunshin:test:ai'), { mode: 0o600 });
  const line = toOpenSshPublic(privateKey, 'bunshin:test:ai');
  assert.equal(keygen('-y', '-f', file), line);
  // public KeyObject works too
  assert.equal(toOpenSshPublic(crypto.createPublicKey(privateKey)), body(line));
});

test('generateAiKey via ssh-keygen; decode round trip; fingerprint matches ssh-keygen -lf', { skip: !hasKeygen }, () => {
  const file = path.join(env.bhome, 'keys', 'ai');
  const { publicLine } = generateAiKey(file, 'bunshin:box:ai');
  assert.match(publicLine, /^ssh-ed25519 \S+ bunshin:box:ai$/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  assert.equal(keygen('-y', '-f', file), publicLine);
  const dec = decodeOpenSshPrivate(fs.readFileSync(file, 'utf8'));
  assert.equal(dec.publicLine, publicLine);
  assert.equal(toOpenSshPublic(dec.privateKey, 'bunshin:box:ai'), publicLine);
  assert.equal(readAiPublic(), publicLine);
  const lf = keygen('-lf', file + '.pub');
  assert.equal(lf.split(/\s+/)[1], fingerprint(publicLine));
  assert.throws(() => generateAiKey(file, 'again'), /already exists/);
});

test('generateAiKey fallback writer produces a key ssh-keygen accepts', () => {
  const file = path.join(env.root, 'fallback', 'ai');
  const { publicLine } = generateAiKey(file, 'bunshin:fb:ai', { useSshKeygen: false });
  assert.ok(isEd25519Line(publicLine));
  assert.equal(decodeOpenSshPrivate(fs.readFileSync(file, 'utf8')).publicLine, publicLine);
  if (hasKeygen) assert.equal(keygen('-y', '-f', file), publicLine);
});

test('fingerprint of a fixed key', { skip: !hasKeygen }, () => {
  const { publicLine } = keyFromSeed(Buffer.alloc(32, 7), 'c');
  const f = path.join(env.root, 'fixed.pub');
  fs.writeFileSync(f, publicLine + '\n');
  assert.equal(keygen('-lf', f).split(/\s+/)[1], fingerprint(publicLine));
  assert.match(fingerprint(publicLine), /^SHA256:[A-Za-z0-9+/]{43}$/);
});

test('keyFromSeed is deterministic and signs verifiably', () => {
  const a = keyFromSeed(Buffer.alloc(32, 1));
  const b = keyFromSeed(Buffer.alloc(32, 1));
  assert.equal(a.publicLine, b.publicLine);
  assert.match(a.publicLine, /^ssh-ed25519 \S+ bunshin:pair$/);
  const sig = crypto.sign(null, Buffer.from('hi'), a.privateKey);
  assert.ok(crypto.verify(null, Buffer.from('hi'), publicKeyFromLine(a.publicLine), sig));
  assert.throws(() => keyFromSeed(Buffer.alloc(31)), /32 bytes/);
});

test('admin key: encrypted PEM, load, wrong passphrase', () => {
  const { pem, publicLine } = generateAdminKey('correct horse', 'bunshin:box:admin');
  assert.match(pem, /BEGIN ENCRYPTED PRIVATE KEY/);
  const { privateKey, publicLine: pl } = loadAdminKey(pem, 'correct horse', 'bunshin:box:admin');
  assert.equal(pl, publicLine);
  assert.equal(privateKey.asymmetricKeyType, 'ed25519');
  assert.throws(() => loadAdminKey(pem, 'wrong'), { message: 'wrong passphrase' });
  assert.throws(() => loadAdminKey(pem, ''), { message: 'wrong passphrase' });
  assert.throws(() => generateAdminKey('', 'x'), /passphrase/);
});

test('parsePublicLine', () => {
  const { publicLine } = keyFromSeed(Buffer.alloc(32, 3), 'alice@example laptop');
  const k = parsePublicLine(publicLine);
  assert.equal(k.type, 'ssh-ed25519');
  assert.equal(k.comment, 'alice@example laptop');
  // known_hosts style "host type b64"
  const kh = parsePublicLine(`bunshin-box ${body(publicLine)}`);
  assert.equal(kh.b64, k.b64);
  assert.equal(kh.comment, '');
  assert.throws(() => parsePublicLine('ssh-ed25519 notbase64!!'), /Invalid/);
  assert.throws(() => parsePublicLine(`ssh-rsa ${k.b64}`), /Invalid/); // type mismatch with blob
  assert.throws(() => parsePublicLine(''), /Invalid/);
  assert.equal(isEd25519Line(publicLine), true);
  assert.equal(isEd25519Line('ssh-ed25519 AAAA'), false);
});
