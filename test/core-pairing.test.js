import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPairSecret, encodeCode, decodeCode, CODE_PREFIX } from '../src/core/pairing.js';
import { keyFromSeed } from '../src/core/keys.js';

function payload(over = {}) {
  const sec = createPairSecret();
  return {
    v: 1,
    t: sec.token,
    s: sec.seedB64,
    e: Math.floor(Date.now() / 1000) + 600,
    m: {
      id: 'master',
      name: '主控',
      os: 'linux',
      routes: [{ host: '192.0.2.10', port: 22, user: 'alice' }, { host: '100.64.0.10', port: 22, user: 'alice' }],
      hostKey: keyFromSeed(Buffer.alloc(32, 1)).publicLine,
      keys: { ai: keyFromSeed(Buffer.alloc(32, 2)).publicLine, admin: keyFromSeed(Buffer.alloc(32, 3)).publicLine },
    },
    ...over,
  };
}

test('createPairSecret', () => {
  const s = createPairSecret();
  assert.match(s.token, /^[0-9a-f]{32}$/);
  assert.equal(s.seed.length, 32);
  assert.equal(Buffer.from(s.seedB64, 'base64').toString('hex'), s.seed.toString('hex'));
  assert.equal(keyFromSeed(s.seed).publicLine, s.publicLine);
  assert.notEqual(createPairSecret().token, s.token);
});

test('encode / decode round trip (whitespace tolerant)', () => {
  const p = payload();
  const code = encodeCode(p);
  assert.ok(code.startsWith(CODE_PREFIX));
  assert.match(code.slice(CODE_PREFIX.length), /^[A-Za-z0-9_-]+$/);
  const d = decodeCode(code);
  assert.equal(d.t, p.t);
  assert.equal(d.m.name, '主控');
  assert.equal(d.seed.toString('base64'), p.s);
  const wrapped = `  ${code.slice(0, 30)}\n${code.slice(30, 77)}\r\n${code.slice(77)}  `;
  assert.equal(decodeCode(wrapped).t, p.t);
});

test('decode rejects expired codes', () => {
  const p = payload({ e: Math.floor(Date.now() / 1000) - 1 });
  assert.throws(() => decodeCode(encodeCode(p)), /expired/);
  const later = payload();
  assert.throws(() => decodeCode(encodeCode(later), { now: (later.e + 1) * 1000 }), /expired/);
  assert.equal(decodeCode(encodeCode(later), { now: (later.e - 1) * 1000 }).t, later.t);
});

test('decode rejects malformed codes with clear errors', () => {
  assert.throws(() => decodeCode('hello'), /must start with "bunshin1\."/);
  assert.throws(() => decodeCode('bunshin1.%%%'), /unexpected characters/);
  assert.throws(() => decodeCode('bunshin1.' + Buffer.from('{bad').toString('base64url')), /cannot be decoded/);
  assert.throws(() => decodeCode(encodeCode(payload({ v: 2 }))), /unsupported version/);
  assert.throws(() => decodeCode(encodeCode(payload({ t: 'xyz' }))), /bad token/);
  assert.throws(() => decodeCode(encodeCode(payload({ s: 'AAAA' }))), /bad key seed/);
  const p = payload();
  p.m.routes = [];
  assert.throws(() => decodeCode(encodeCode(p)), /no master address/);
  const q = payload();
  q.m.routes = [{ host: '-oProxyCommand=evil', port: 22 }];
  assert.throws(() => decodeCode(encodeCode(q)), /bad master address/);
  const r = payload();
  r.m.keys = { ai: 'ssh-ed25519 AAAA' };
  assert.throws(() => decodeCode(encodeCode(r)), /bad master ai key/);
  const s = payload();
  s.m.id = 'Bad Id';
  assert.throws(() => decodeCode(encodeCode(s)), /bad master id/);
});

test('decode rejects a code with a stray trailing character', () => {
  // grow the payload until its base64url body length is a multiple of 4: then Node's lenient
  // decoder would silently ignore one extra character
  const p = payload();
  while (encodeCode(p).slice(CODE_PREFIX.length).length % 4 !== 0) p.m.name += 'x';
  const code = encodeCode(p);
  assert.equal(decodeCode(code).t, p.t);
  assert.throws(() => decodeCode(code + 'A'), /cannot be decoded/);
});

function accessorPayload(over = {}) {
  const sec = createPairSecret();
  return {
    v: 1,
    k: 'a',
    t: sec.token,
    s: sec.seedB64,
    e: Math.floor(Date.now() / 1000) + 600,
    m: {
      id: 'gpu1',
      name: '实验室 GPU',
      os: 'linux',
      user: 'alice',
      routes: [{ host: '192.0.2.20', port: 22, user: 'alice' }, { host: '100.64.0.20', port: 2222, user: 'alice' }],
      hostKey: keyFromSeed(Buffer.alloc(32, 4)).publicLine,
    },
    ...over,
  };
}

test('join codes: kind is "join" and keys stay required', () => {
  const d = decodeCode(encodeCode(payload()));
  assert.equal(d.kind, 'join');
  assert.equal(d.k, undefined);
  const p = payload();
  delete p.m.keys;
  assert.throws(() => decodeCode(encodeCode(p)), /missing master keys/);
  const q = payload();
  q.m.keys = {};
  assert.throws(() => decodeCode(encodeCode(q)), /missing master keys/);
});

test('accessor codes (k: "a") round trip without keys', () => {
  const p = accessorPayload();
  const code = encodeCode(p);
  assert.ok(code.startsWith(CODE_PREFIX));
  const d = decodeCode(code);
  assert.equal(d.kind, 'accessor');
  assert.equal(d.k, 'a');
  assert.equal(d.t, p.t);
  assert.equal(d.seed.toString('base64'), p.s);
  assert.deepEqual(d.m, p.m);
  assert.equal(d.m.keys, undefined);
  // `user` on the machine is optional (the routes carry it)
  const noUser = accessorPayload();
  delete noUser.m.user;
  assert.equal(decodeCode(encodeCode(noUser)).kind, 'accessor');
  // a bunshin from before accessor codes reads the same payload as a join code and stops at
  // the missing keys, instead of registering anything: that check is the one a join code hits
  const asOldReader = { ...p };
  delete asOldReader.k;
  assert.throws(() => decodeCode(encodeCode(asOldReader)), /missing master keys/);
});

test('accessor codes are validated: host key, routes, no keys, known kind', () => {
  const noKey = accessorPayload();
  delete noKey.m.hostKey;
  assert.throws(() => decodeCode(encodeCode(noKey)), /missing machine host key/);
  const badKey = accessorPayload();
  badKey.m.hostKey = 'ssh-ed25519 AAAA';
  assert.throws(() => decodeCode(encodeCode(badKey)), /bad machine host key/);
  const noRoutes = accessorPayload();
  delete noRoutes.m.routes;
  assert.throws(() => decodeCode(encodeCode(noRoutes)), /no machine address/);
  const emptyRoutes = accessorPayload();
  emptyRoutes.m.routes = [];
  assert.throws(() => decodeCode(encodeCode(emptyRoutes)), /no machine address/);
  const badRoute = accessorPayload();
  badRoute.m.routes = [{ host: '-oProxyCommand=evil' }];
  assert.throws(() => decodeCode(encodeCode(badRoute)), /bad machine address/);
  const badId = accessorPayload();
  badId.m.id = 'Bad Id';
  assert.throws(() => decodeCode(encodeCode(badId)), /bad machine id/);
  const badUser = accessorPayload();
  badUser.m.user = '-oProxyCommand=evil';
  assert.throws(() => decodeCode(encodeCode(badUser)), /bad machine user/);
  // keys never travel in an accessor code: an older `pair join` would take it for a join code
  const withKeys = accessorPayload();
  withKeys.m.keys = { ai: keyFromSeed(Buffer.alloc(32, 5)).publicLine };
  assert.throws(() => encodeCode(withKeys), /must not carry keys/);
  const raw = CODE_PREFIX + Buffer.from(JSON.stringify(withKeys), 'utf8').toString('base64url');
  assert.throws(() => decodeCode(raw), /accessor code carries no keys/);
  // an unknown kind is refused on both ends, not read as a join code
  assert.throws(() => encodeCode(payload({ k: 'x' })), /Unknown pairing code kind/);
  const future = CODE_PREFIX + Buffer.from(JSON.stringify(payload({ k: 'x' })), 'utf8').toString('base64url');
  assert.throws(() => decodeCode(future), /unsupported kind "x"; update bunshin/);
  // expiry: the message points at the machine that made the code
  const old = accessorPayload({ e: Math.floor(Date.now() / 1000) - 1 });
  assert.throws(() => decodeCode(encodeCode(old)), /expired at .*create a new one on that machine/);
});
