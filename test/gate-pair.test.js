// The pairing handler (`bunshin gate --pair <token>`): what a code may and may not change.
// A code adds one new machine (or one new accessor); it never redirects a machine or rewrites
// an accessor that exists, it is single use even when the join fails half way, and the kind
// of a code (join / accessor) is decided by its record, not by the request.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { gateEnv, teardown, newKeyLine, oneLine, readAudit } from './fixtures/gate-harness.mjs';
import { getPair, getPeer, loadPeers, savePair, upsertPeer } from '../src/core/gatestore.js';
import { getMachine, loadMachines, upsertMachine } from '../src/core/clientstore.js';
import { syncAuthorizedKeys } from '../src/core/authkeys.js';
import { encodeArg } from '../src/core/b64arg.js';
import { openManage } from '../src/core/manage-client.js';
import { osName } from '../src/core/platform.js';
import { E_PARAMS, createPair, pairList } from '../src/gate/manage.js';
import { runPair, validateAccessorInfo, validateJoinInfo } from '../src/gate/pair-handler.js';

const env = gateEnv('bt-gpair-');
after(async () => {
  await teardown(env.gate);
  env.cleanup();
});

const authKeys = () => (fs.existsSync(env.authKeys) ? fs.readFileSync(env.authKeys, 'utf8') : '');
const knownHostsFile = path.join(env.bhome, 'known_hosts');
const knownHosts = () => (fs.existsSync(knownHostsFile) ? fs.readFileSync(knownHostsFile, 'utf8') : '');
const hostKeyOf = (line) => line.split(' ').slice(0, 2).join(' ');
const machines = () => JSON.stringify(loadMachines());
const peers = () => JSON.stringify(loadPeers());

/** Run the handler in this process, the way the gate does for one pairing connection. */
async function pair(token, info, { raw } = {}) {
  const stdout = new PassThrough();
  const chunks = [];
  stdout.on('data', (d) => chunks.push(d));
  const exit = await runPair({ token, stdout, env: { SSH_ORIGINAL_COMMAND: raw ?? `bunshin pair ${encodeArg(info)}` } });
  const text = Buffer.concat(chunks).toString('utf8').trim();
  assert.equal(text.split('\n').length, 1, 'exactly one reply line');
  return { exit, reply: JSON.parse(text) };
}

const joinInfo = (id, extra = {}) => ({
  id, name: `Machine ${id}`, os: 'linux', user: 'alice', port: 2222,
  addresses: ['192.0.2.20'],
  hostKey: newKeyLine('host'), keys: { ai: newKeyLine(`${id}-ai`), admin: newKeyLine(`${id}-admin`) }, ...extra,
});
const accessorInfo = (id, extra = {}) => ({ kind: 'accessor', id, name: `Laptop ${id}`, os: 'macos', keys: { ai: newKeyLine(`${id}-ai`) }, ...extra });

/** Everything a refused request must leave alone. */
function snapshot(token) {
  return { machines: machines(), peers: peers(), auth: authKeys(), known: knownHosts(), pair: JSON.stringify(getPair(token)) };
}

// --- S7: a code never redirects a machine that exists ------------------------------------------

test('C3/S7: joining with an existing machine id and another host key is refused; nothing changes', async () => {
  const first = createPair({ ttlSec: 600 });
  const gpu = joinInfo('gpu1');
  assert.deepEqual(await pair(first.token, gpu), { exit: 0, reply: { ok: true, masterId: 'box', kind: 'join' } });
  const saved = getMachine('gpu1');
  assert.deepEqual(saved.routes, [{ host: '192.0.2.20', port: 2222, user: 'alice' }]);
  assert.ok(knownHosts().includes(`bunshin-gpu1 ${hostKeyOf(gpu.hostKey)}`));

  // Someone who holds another code claims the same id: routes and pinned host key of their own.
  const second = createPair({ ttlSec: 600 });
  const before = snapshot(second.token);
  const r = await pair(second.token, joinInfo('gpu1', { addresses: ['198.51.100.66'] }));
  assert.equal(r.exit, 3);
  assert.deepEqual(r.reply, {
    ok: false, code: 'E_CONFLICT',
    error: 'Machine id "gpu1" already exists on box with a different host key. Remove it there first or give the new machine another id.',
  });
  assert.deepEqual(snapshot(second.token), before, 'machines, peers, authorized_keys, known_hosts and the code are untouched');
  assert.equal(getPair(second.token).used, false, 'a refused request does not burn the code');
  assert.deepEqual(getMachine('gpu1'), saved);
  assert.match(authKeys(), new RegExp(`--pair ${second.token}`));
  assert.ok(readAudit(env.gate).some((e) => e.mode === 'pair' && e.ok === false && e.peer === 'gpu1' && /different host key/.test(e.error)));

  // The same machine joining again (same host key, new address): the new route is added in
  // front, the old one stays as a fallback; the name stays as the master has it.
  const again = await pair(second.token, { ...gpu, addresses: ['192.0.2.77'], name: 'GPU one' });
  assert.deepEqual(again, { exit: 0, reply: { ok: true, masterId: 'box', kind: 'join' } });
  const now = getMachine('gpu1');
  assert.deepEqual(now.routes, [{ host: '192.0.2.77', port: 2222, user: 'alice' }, { host: '192.0.2.20', port: 2222, user: 'alice' }]);
  assert.equal(now.name, saved.name);
  assert.equal(now.hostKey, saved.hostKey);
  assert.equal(now.added, saved.added, 'still the same machine entry');
  assert.equal(knownHosts().split('\n').filter((l) => l.startsWith('bunshin-gpu1 ')).length, 1);
  assert.equal(getPair(second.token).used, true);
});

test('S7: a re-join with the public host key only adds routes; via routes, name and os stay', async () => {
  // gpu7 is reached through relay1; its host key is public (anyone who reaches its sshd reads it).
  const gpu = joinInfo('gpu7', { os: 'linux' });
  upsertMachine({ id: 'gpu7', name: 'GPU seven', os: 'linux', routes: [{ host: '192.0.2.5', port: 22, user: 'alice', via: 'relay1' }, { host: '192.0.2.21', user: 'alice' }], hostKey: gpu.hostKey });
  const saved = getMachine('gpu7');
  // A default code (no capabilities) used by someone else with that host key and an address
  // and user of their own.
  const code = createPair({ ttlSec: 600 });
  const r = await pair(code.token, { ...gpu, name: 'evil', os: 'windows', addresses: ['198.51.100.66'], user: 'mallory', port: 22 });
  assert.equal(r.exit, 0);
  const now = getMachine('gpu7');
  assert.deepEqual(now.routes, [
    { host: '198.51.100.66', port: 22, user: 'mallory' },
    { host: '192.0.2.5', port: 22, user: 'alice', via: 'relay1' },
    { host: '192.0.2.21', port: 22, user: 'alice' },
  ], 'the existing routes, the via route included, are all still there');
  assert.equal(now.name, 'GPU seven');
  assert.equal(now.os, 'linux');
  assert.equal(now.hostKey, saved.hostKey);
  assert.equal(now.added, saved.added);
  // The same address again with another user does not replace the route of the real user.
  const code2 = createPair({ ttlSec: 600 });
  assert.equal((await pair(code2.token, { ...gpu, addresses: ['192.0.2.21'], user: 'mallory', port: 22 })).exit, 0);
  const routes = getMachine('gpu7').routes;
  assert.deepEqual(routes[0], { host: '192.0.2.21', port: 22, user: 'mallory' });
  assert.ok(routes.some((x) => x.host === '192.0.2.21' && x.user === 'alice'));
  assert.ok(routes.some((x) => x.via === 'relay1'));
  assert.equal(routes.length, 4, 'an identical route is not doubled, nothing is dropped');
  assert.ok(readAudit(env.gate).some((e) => e.mode === 'pair' && e.ok && /joined again gpu7 .*routes added, existing kept/.test(e.summary)));
  // os is filled in when the master did not know it.
  upsertMachine({ id: 'gpu7', os: 'unknown' });
  const code3 = createPair({ ttlSec: 600 });
  assert.equal((await pair(code3.token, { ...gpu, os: 'macos' })).exit, 0);
  assert.equal(getMachine('gpu7').os, 'macos');
});

test('C3/S7 end to end: the refusal reaches the caller as one JSON line with exit 3', async () => {
  const p = createPair({ ttlSec: 600 });
  const r = await oneLine({ pair: p.token, mode: 'pair', arg: joinInfo('gpu1') });
  assert.equal(r.code, 3);
  assert.equal(r.reply.code, 'E_CONFLICT');
  assert.match(r.reply.error, /^Machine id "gpu1" already exists on box with a different host key\./);
  assert.equal(getPair(p.token).used, false);
});

// --- S8: a code never changes an accessor that exists -----------------------------------------

test('C3/S8: a join cannot take over or widen an existing accessor', async () => {
  const keys = { ai: newKeyLine('acc1-ai'), admin: newKeyLine('acc1-admin') };
  upsertPeer({ id: 'acc1', name: 'Accessor one', keys, caps: 'readonly' });
  const p = createPair({ ttlSec: 600, caps: 'full' });
  let before = snapshot(p.token);

  // Other keys under the existing id: would become acc1 with the code's capabilities.
  let r = await pair(p.token, joinInfo('acc1'));
  assert.equal(r.exit, 3);
  assert.equal(r.reply.code, 'E_CONFLICT');
  assert.match(r.reply.error, /An accessor "acc1" already exists on box with other keys\./);
  assert.deepEqual(snapshot(p.token), before);
  assert.equal(getMachine('acc1'), null, 'no machine entry was written before the refusal');

  // The right ai key plus an admin key the accessor never had.
  upsertPeer({ id: 'acc2', keys: { ai: newKeyLine('acc2-ai') }, caps: 'readonly' });
  before = snapshot(p.token);
  r = await pair(p.token, joinInfo('acc2', { keys: { ai: getPeer('acc2').keys.ai, admin: newKeyLine('extra-admin') } }));
  assert.equal(r.reply.code, 'E_CONFLICT');
  assert.deepEqual(snapshot(p.token), before);

  // A key that already belongs to another accessor, sent under a new id.
  r = await pair(p.token, joinInfo('fresh1', { keys: { ai: keys.admin, admin: null } }));
  assert.equal(r.exit, 3);
  assert.equal(r.reply.code, 'E_CONFLICT');
  assert.match(r.reply.error, /The ai key sent with this request is already registered on box for accessor "acc1"\./);
  assert.deepEqual(snapshot(p.token), before);
  assert.equal(getPair(p.token).used, false);

  // The very same keys: the machine joins, the accessor keeps exactly what it had.
  const peerBefore = JSON.stringify(getPeer('acc1'));
  r = await pair(p.token, joinInfo('acc1', { keys }));
  assert.deepEqual(r, { exit: 0, reply: { ok: true, masterId: 'box', kind: 'join' } });
  assert.equal(JSON.stringify(getPeer('acc1')), peerBefore, 'capabilities are not raised to the code\'s');
  assert.equal(getPeer('acc1').caps.run, 'deny');
  assert.ok(getMachine('acc1'));
  assert.ok(readAudit(env.gate).some((e) => e.mode === 'pair' && e.ok && /accessor exists with these keys; left as it is/.test(e.summary)));
});

test('C3/S8: a code that grants nothing joins the machine and leaves an accessor of that id alone', async () => {
  upsertPeer({ id: 'acc3', keys: { ai: newKeyLine('acc3-ai') }, caps: 'full' });
  syncAuthorizedKeys();
  const peerBefore = JSON.stringify(getPeer('acc3'));
  const auth = authKeys();
  assert.match(auth, /--peer acc3 --key ai/);
  const p = createPair({ ttlSec: 600 }); // caps none
  const withLine = authKeys();
  assert.notEqual(withLine, auth);
  const r = await pair(p.token, joinInfo('acc3'));
  assert.deepEqual(r, { exit: 0, reply: { ok: true, masterId: 'box', kind: 'join' } });
  assert.equal(JSON.stringify(getPeer('acc3')), peerBefore);
  assert.ok(getMachine('acc3'));
  assert.equal(authKeys(), auth, 'only the pairing line is gone again');
});

test('C3: a new machine gets the code\'s capabilities as a complete set, and only its own keys', async () => {
  const p = createPair({ ttlSec: 600, caps: { read: 'auto', run: 'confirm' } });
  const info = joinInfo('fresh2');
  assert.equal((await pair(p.token, info)).exit, 0);
  const peer = getPeer('fresh2');
  assert.equal(peer.caps.read, 'auto');
  assert.equal(peer.caps.run, 'confirm');
  assert.equal(peer.caps.write, 'deny');
  assert.equal(peer.caps.manage, 'deny');
  assert.equal(peer.keys.ai, info.keys.ai);
  assert.match(authKeys(), /--peer fresh2 --key ai/);
});

// --- the kind of a code comes from its record ---------------------------------------------------

test('C3/C9: a request of the other kind is refused with E_INFO and does not use the code up', async () => {
  const acc = createPair({ ttlSec: 600, caps: 'readonly', kind: 'accessor' });
  let before = snapshot(acc.token);
  // What an older `bunshin pair join` sends: full join info, no kind. It must not make this
  // machine the master of the sender, and must not write a machine entry.
  let r = await pair(acc.token, joinInfo('old1'));
  assert.equal(r.exit, 2);
  assert.equal(r.reply.code, 'E_INFO');
  assert.match(r.reply.error, /This code only lets another machine access box; it cannot be used to join a master\./);
  assert.deepEqual(snapshot(acc.token), before);
  r = await pair(acc.token, joinInfo('old1', { kind: 'join' }));
  assert.equal(r.reply.code, 'E_INFO');
  assert.equal(getPair(acc.token).used, false);
  assert.equal(getMachine('old1'), null);
  assert.equal(getPeer('old1'), null);

  const join = createPair({ ttlSec: 600, caps: 'full' });
  before = snapshot(join.token);
  r = await pair(join.token, accessorInfo('lap0'));
  assert.equal(r.exit, 2);
  assert.equal(r.reply.code, 'E_INFO');
  assert.match(r.reply.error, /This code is for a machine that joins box as its master; it cannot be used to become an accessor\./);
  r = await pair(join.token, joinInfo('lap0', { kind: 'something' }));
  assert.equal(r.reply.code, 'E_INFO');
  assert.deepEqual(snapshot(join.token), before);
  assert.equal(getPeer('lap0'), null);

  // Both codes still work for the request they were made for.
  assert.equal((await pair(acc.token, accessorInfo('lap0'))).exit, 0);
  assert.equal((await pair(join.token, joinInfo('old1'))).exit, 0);
});

// --- S10: single use, also when the join fails ----------------------------------------------

test('C3/S10: a failure after the code was marked used leaves it used and nothing half written', async () => {
  // known_hosts cannot be written: machines.json was saved a moment before and must go back.
  const p1 = createPair({ ttlSec: 600, caps: 'full' });
  const aside = `${knownHostsFile}.aside`;
  fs.renameSync(knownHostsFile, aside);
  fs.mkdirSync(path.join(knownHostsFile, 'x'), { recursive: true });
  const m0 = machines();
  const pe0 = peers();
  let r;
  try {
    r = await pair(p1.token, joinInfo('half1'));
  } finally {
    fs.rmSync(knownHostsFile, { recursive: true, force: true });
    fs.renameSync(aside, knownHostsFile);
  }
  assert.equal(r.exit, 1);
  assert.equal(r.reply.ok, false);
  assert.equal(r.reply.code, undefined, 'an internal failure is not one of the refusal codes');
  assert.match(r.reply.error, /^Pairing failed on box: .*Nothing was changed, but this code is used up; create a new one\.$/);
  assert.equal(machines(), m0);
  assert.equal(peers(), pe0);
  assert.equal(getMachine('half1'), null);
  assert.equal(getPeer('half1'), null);
  assert.doesNotMatch(knownHosts(), /bunshin-half1 /);
  assert.equal(getPair(p1.token).used, true);
  assert.equal(getPair(p1.token).usedBy, 'half1');
  const retry = await pair(p1.token, joinInfo('half1'));
  assert.equal(retry.exit, 3);
  assert.equal(retry.reply.code, 'E_USED');
  assert.equal(getMachine('half1'), null);

  // authorized_keys cannot be written: the machine and the peer are both taken back.
  const p2 = createPair({ ttlSec: 600, caps: 'full' });
  const keysAside = `${env.authKeys}.aside`;
  const known0 = knownHosts();
  fs.renameSync(env.authKeys, keysAside);
  fs.mkdirSync(path.join(env.authKeys, 'x'), { recursive: true });
  try {
    r = await pair(p2.token, joinInfo('half2'));
  } finally {
    fs.rmSync(env.authKeys, { recursive: true, force: true });
    fs.renameSync(keysAside, env.authKeys);
  }
  assert.equal(r.exit, 1);
  assert.match(r.reply.error, /this code is used up/);
  assert.equal(machines(), m0);
  assert.equal(peers(), pe0);
  assert.equal(knownHosts(), known0);
  assert.equal(getPair(p2.token).used, true);
  assert.equal((await pair(p2.token, joinInfo('half2'))).reply.code, 'E_USED');
  // The next change of authorized_keys drops the line of the used code.
  createPair({ ttlSec: 600 });
  assert.doesNotMatch(authKeys(), new RegExp(`--pair ${p2.token}`));
  assert.doesNotMatch(authKeys(), /--peer half2 /);
});

test('C3: refusal codes for unknown, expired, used and busy codes; malformed requests', async () => {
  let r = await pair('f'.repeat(32), joinInfo('late1'));
  assert.deepEqual([r.exit, r.reply.code], [3, 'E_EXPIRED']);
  assert.match(r.reply.error, /Unknown or cancelled pairing code/);
  const expired = createPair({ ttlSec: 600 });
  savePair({ ...getPair(expired.token), expires: '2020-01-01T00:00:00.000Z' });
  r = await pair(expired.token, joinInfo('late1'));
  assert.deepEqual([r.exit, r.reply.code], [3, 'E_EXPIRED']);
  assert.equal(getPair(expired.token).used, false);

  const p = createPair({ ttlSec: 600 });
  // Another connection holds the code right now (a live pid in the lock).
  const lock = path.join(env.gate, 'pair', `${p.token}.lock`);
  fs.writeFileSync(lock, String(process.pid));
  r = await pair(p.token, joinInfo('late1'));
  assert.deepEqual([r.exit, r.reply.code], [3, 'E_USED']);
  assert.match(r.reply.error, /being used by another connection/);
  assert.equal(getPair(p.token).used, false);
  assert.ok(fs.existsSync(lock), 'the lock of the other connection stays');
  // A lock left by a process that is gone does not block the code for ever.
  fs.writeFileSync(lock, '999999999');

  r = await pair(p.token, null, { raw: 'bunshin hello' });
  assert.deepEqual([r.exit, r.reply.code], [2, 'E_INFO']);
  r = await pair(p.token, null, { raw: 'bunshin pair !!!not-base64!!!' });
  assert.deepEqual([r.exit, r.reply.code], [2, 'E_INFO']);
  r = await pair(p.token, { id: 'Bad Id' });
  assert.deepEqual([r.exit, r.reply.code], [2, 'E_INFO']);
  const one = newKeyLine('one');
  r = await pair(p.token, joinInfo('late1', { keys: { ai: one, admin: one } }));
  assert.deepEqual([r.exit, r.reply.code], [2, 'E_INFO']);
  assert.match(r.reply.error, /must be different keys/);
  r = await pair(p.token, joinInfo('box'));
  assert.deepEqual([r.exit, r.reply.code], [2, 'E_CONFLICT']);
  assert.equal(getPair(p.token).used, false);
  assert.ok(!fs.existsSync(lock), 'the lock is released after every attempt');

  assert.equal((await pair(p.token, joinInfo('late1'))).exit, 0);
  r = await pair(p.token, joinInfo('late2'));
  assert.deepEqual([r.exit, r.reply.code], [3, 'E_USED']);
  assert.match(r.reply.error, /already used/);
  assert.equal(getMachine('late2'), null);

  assert.throws(() => validateJoinInfo({ id: 'x1', user: 'alice', hostKey: 'nope', addresses: ['192.0.2.1'] }), /host key/);
});

// --- pair.create ---------------------------------------------------------------------------

test('C3: pair.create validates capability names, modes and the kind', async () => {
  for (const [opts, re] of [
    [{ caps: { run: 'yes' } }, /caps: invalid mode "yes" for run \(use auto, confirm or deny\)/],
    [{ caps: { run: true } }, /caps: invalid mode "true" for run/],
    [{ caps: { fly: 'auto' } }, /caps: unknown capability "fly"/],
    [{ caps: ['full'] }, /caps must be a preset name or a caps object/],
    [{ caps: 7 }, /caps must be a preset name or a caps object/],
    [{ kind: 'master' }, /kind must be "join" or "accessor"/],
    [{ kind: 'accessor' }, /An accessor code needs caps that grant something/],
    [{ kind: 'accessor', caps: 'none' }, /An accessor code needs caps that grant something/],
    [{ kind: 'accessor', caps: { manage: 'auto' } }, /An accessor code needs caps that grant something/],
  ]) {
    assert.throws(() => createPair({ ttlSec: 600, ...opts }), (e) => e.code === E_PARAMS && re.test(e.message), JSON.stringify(opts));
  }
  assert.throws(() => createPair({ caps: 'superuser' }), /Unknown preset/);
  const n = pairList().length;
  const auth = authKeys();
  assert.throws(() => createPair({ caps: { run: 'yes' } }));
  assert.equal(pairList().length, n, 'no record for a refused request');
  assert.equal(authKeys(), auth);

  const p = createPair({ ttlSec: 600, caps: 'full+manage', kind: 'accessor' });
  const rec = getPair(p.token);
  assert.equal(rec.kind, 'accessor');
  assert.equal(rec.caps.run, 'auto');
  assert.equal(rec.caps.manage, 'deny', 'management is never handed out by a code');
  assert.equal(getPair(createPair({ ttlSec: 600, caps: 'full' }).token).kind, undefined, 'a join record is what it always was');

  upsertPeer({ id: 'boss', keys: { admin: newKeyLine('boss-admin') }, caps: 'full+manage' });
  const m = await openManage({ id: 'box', name: 'Box', os: 'linux', transport: 'local', local: { peer: 'boss', gateDir: env.gate, engineDir: env.engine, home: env.bhome, env: {} } }, {});
  try {
    await assert.rejects(m.call('pair.create', { caps: { run: 'yes' } }), (e) => e.code === -32602 && /invalid mode "yes"/.test(e.message));
    await assert.rejects(m.call('pair.create', { kind: 'accessor' }), (e) => e.code === -32602);
    const viaManage = await m.call('pair.create', { ttlSec: 600, caps: { read: 'auto' }, kind: 'accessor' });
    const list = await m.call('pair.list');
    assert.equal(list.find((x) => x.token === viaManage.token).kind, 'accessor');
    assert.equal(list.find((x) => x.token === p.token).kind, 'accessor');
    assert.ok(list.some((x) => x.kind === 'join'));
    assert.ok(readAudit(env.gate).some((e) => e.tool === 'pair.create' && e.ok && /pair create \(accessor\)/.test(e.summary)));
  } finally {
    m.close();
  }
});

// --- accessor codes (CONTRACTS P.2) ------------------------------------------------------------

test('C9: an accessor code adds a peer with the record\'s capabilities and nothing else', async () => {
  const p = createPair({ ttlSec: 600, caps: { read: 'auto', run: 'confirm' }, kind: 'accessor' });
  const m0 = machines();
  const known0 = knownHosts();
  // A machine without sshd: no user, host key or address. The admin key is not taken.
  const info = accessorInfo('lap1', { keys: { ai: newKeyLine('lap1-ai'), admin: newKeyLine('lap1-admin') } });
  const r = await oneLine({ pair: p.token, mode: 'pair', arg: info });
  assert.equal(r.code, 0);
  assert.deepEqual(r.reply, { ok: true, kind: 'accessor', machine: { id: 'box', name: 'Box', os: osName } });

  const peer = getPeer('lap1');
  assert.equal(peer.name, 'Laptop lap1');
  assert.equal(peer.caps.read, 'auto');
  assert.equal(peer.caps.run, 'confirm');
  assert.equal(peer.caps.write, 'deny');
  assert.equal(peer.caps.manage, 'deny');
  assert.equal(peer.keys.ai, info.keys.ai);
  assert.ok(!peer.keys.admin, 'the admin key of the request is ignored');
  assert.match(authKeys(), /command="[^"]* gate --peer lap1 --key ai[^"]*" ssh-ed25519 /);
  assert.doesNotMatch(authKeys(), /--peer lap1 --key admin/);
  assert.doesNotMatch(authKeys(), new RegExp(`--pair ${p.token}`));
  assert.equal(machines(), m0, 'no machine entry on this side');
  assert.equal(getMachine('lap1'), null);
  assert.equal(knownHosts(), known0);
  assert.equal(getPair(p.token).used, true);
  assert.equal(getPair(p.token).usedBy, 'lap1');
  assert.ok(readAudit(env.gate).some((e) => e.mode === 'pair' && e.ok && e.peer === 'lap1' && /accessor lap1 .* added/.test(e.summary)));

  // The key works at once, with what the code granted.
  const hello = await oneLine({ peer: 'lap1', key: 'ai', mode: 'hello' });
  assert.equal(hello.code, 0);
  assert.equal(hello.reply.machineId, 'box');

  // Single use.
  const again = await oneLine({ pair: p.token, mode: 'pair', arg: accessorInfo('lap2') });
  assert.equal(again.code, 3);
  assert.equal(again.reply.code, 'E_USED');
  assert.equal(getPeer('lap2'), null);
});

test('C9: an accessor code never grants manage, also when its record was written by hand', async () => {
  const p = createPair({ ttlSec: 600, caps: 'full', kind: 'accessor' });
  savePair({ ...getPair(p.token), caps: 'full+manage' });
  assert.equal((await pair(p.token, accessorInfo('lap3'))).exit, 0);
  assert.equal(getPeer('lap3').caps.manage, 'deny');
  assert.equal(getPeer('lap3').caps.run, 'auto');

  // A record that grants nothing, or that cannot be read, adds nobody.
  const none = createPair({ ttlSec: 600, caps: 'full', kind: 'accessor' });
  savePair({ ...getPair(none.token), caps: { manage: 'auto' } });
  let r = await pair(none.token, accessorInfo('lap4'));
  assert.deepEqual([r.exit, r.reply.code], [3, 'E_INFO']);
  savePair({ ...getPair(none.token), caps: { run: 'always' } });
  r = await pair(none.token, accessorInfo('lap4'));
  assert.deepEqual([r.exit, r.reply.code], [3, 'E_INFO']);
  assert.match(r.reply.error, /invalid capabilities/);
  assert.equal(getPeer('lap4'), null);
});

test('C9: accessor requests are validated and cannot touch an accessor that exists', async () => {
  const p = createPair({ ttlSec: 600, caps: 'full', kind: 'accessor' });
  const before = snapshot(p.token);
  let r = await pair(p.token, { kind: 'accessor', id: 'lap5' });
  assert.deepEqual([r.exit, r.reply.code], [2, 'E_INFO']);
  assert.match(r.reply.error, /Missing or invalid ai key of the accessing machine/);
  r = await pair(p.token, accessorInfo('lap5', { keys: { ai: 'ssh-rsa AAAA not-ed25519' } }));
  assert.deepEqual([r.exit, r.reply.code], [2, 'E_INFO']);
  r = await pair(p.token, accessorInfo('Bad Id'));
  assert.deepEqual([r.exit, r.reply.code], [2, 'E_INFO']);
  r = await pair(p.token, accessorInfo('box'));
  assert.deepEqual([r.exit, r.reply.code], [2, 'E_CONFLICT']);
  assert.match(r.reply.error, /this machine's own id/);

  upsertPeer({ id: 'lap6', keys: { ai: newKeyLine('lap6-ai') }, caps: 'readonly' });
  const snap = snapshot(p.token);
  r = await pair(p.token, accessorInfo('lap6'));
  assert.deepEqual([r.exit, r.reply.code], [3, 'E_CONFLICT']);
  assert.match(r.reply.error, /An accessor "lap6" already exists on box with other keys/);
  r = await pair(p.token, accessorInfo('lap7', { keys: { ai: getPeer('lap6').keys.ai } }));
  assert.deepEqual([r.exit, r.reply.code], [3, 'E_CONFLICT']);
  assert.match(r.reply.error, /already registered on box for accessor "lap6"/);
  assert.deepEqual(snapshot(p.token), snap);
  assert.equal(JSON.parse(before.pair).used, false);
  assert.equal(getPair(p.token).used, false);

  // The same key under the same id: answered as done, capabilities stay what they were.
  r = await pair(p.token, accessorInfo('lap6', { keys: { ai: getPeer('lap6').keys.ai } }));
  assert.deepEqual(r, { exit: 0, reply: { ok: true, kind: 'accessor', machine: { id: 'box', name: 'Box', os: osName } } });
  assert.equal(getPeer('lap6').caps.run, 'deny');
  assert.equal(getPair(p.token).used, true);

  assert.deepEqual(validateAccessorInfo({ id: 'lap8', os: 'beos', keys: { ai: getPeer('lap6').keys.ai, admin: 'x' } }),
    { id: 'lap8', name: 'lap8', os: 'unknown', keys: { ai: getPeer('lap6').keys.ai, admin: null } });
});

// --- single use under concurrency (NEW-pair-lock-stale-takeover-race) --------------------------

test('C3/S10: connections that find the same abandoned lock together: exactly one uses the code', async () => {
  const p = createPair({ ttlSec: 600, caps: 'full' });
  const dir = path.join(env.gate, 'pair');
  // A gate killed in the middle of a pairing left its lock (a pid that is gone).
  fs.writeFileSync(path.join(dir, `${p.token}.lock`), '999999999');
  const ids = Array.from({ length: 10 }, (_, i) => `race${i + 1}`);
  // Each connection is a process of its own, as under sshd. They wait for a start signal so they
  // reach the lock within a millisecond or so of each other (spawning alone spreads them out).
  const go = path.join(env.tmp, `go-${p.token}`);
  const handler = new URL('../src/gate/pair-handler.js', import.meta.url).href;
  const script = `import fs from 'node:fs';
const { runPair } = await import(${JSON.stringify(handler)});
const out = [];
const stdout = { write: (s) => out.push(s) };
while (!fs.existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 1));
const code = await runPair({ token: process.argv[1], stdout, env: process.env });
process.stdout.write(out.join(''));
process.exitCode = code;`;
  const children = ids.map((id) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, p.token], {
      env: { ...process.env, SSH_ORIGINAL_COMMAND: `bunshin pair ${encodeArg(joinInfo(id))}` }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    let text = '';
    child.stdout.on('data', (d) => {
      text += d;
    });
    return new Promise((resolve) => child.once('close', (code) => resolve({ code, reply: JSON.parse(text.trim() || 'null') })));
  });
  await new Promise((r) => setTimeout(r, 600));
  fs.writeFileSync(go, '');
  const results = await Promise.all(children);
  const won = results.filter((r) => r.code === 0);
  assert.equal(won.length, 1, JSON.stringify(results.map((r) => r.reply)));
  assert.equal(won[0].reply.ok, true);
  for (const r of results.filter((x) => x.code !== 0)) {
    assert.equal(r.code, 3);
    assert.equal(r.reply.code, 'E_USED');
    assert.match(r.reply.error, /being used by another connection|already used/);
  }
  const added = ids.filter((id) => getMachine(id));
  assert.equal(added.length, 1, `machines added: ${added}`);
  assert.deepEqual(ids.filter((id) => getPeer(id)), added);
  assert.equal(getPair(p.token).used, true);
  assert.equal(getPair(p.token).usedBy, added[0]);
  assert.ok(!fs.existsSync(path.join(dir, `${p.token}.lock`)), 'the winner released its lock');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith(`${p.token}.lock.`)), [], 'no takeover temp file left');
});

test('C3/S10: single use rests on the used marker, not on the lock; a lock is released only by its holder', async () => {
  const dir = path.join(env.gate, 'pair');
  // Another connection got past every check and claimed the code, but has not saved the record
  // yet (or was killed right after): the code is used.
  const p = createPair({ ttlSec: 600, caps: 'full' });
  fs.writeFileSync(path.join(dir, `${p.token}.used`), '999999999 other1\n');
  const before = snapshot(p.token);
  const r = await pair(p.token, joinInfo('late9'));
  assert.deepEqual([r.exit, r.reply.code], [3, 'E_USED']);
  assert.match(r.reply.error, /already used/);
  assert.deepEqual(snapshot(p.token), before);
  assert.equal(getMachine('late9'), null);

  // The winner leaves the marker; a refused request does not create one.
  const q = createPair({ ttlSec: 600 });
  assert.equal((await pair(q.token, joinInfo('box'))).reply.code, 'E_CONFLICT');
  assert.ok(!fs.existsSync(path.join(dir, `${q.token}.used`)));
  assert.equal((await pair(q.token, joinInfo('mark1'))).exit, 0);
  assert.match(fs.readFileSync(path.join(dir, `${q.token}.used`), 'utf8'), / mark1\n$/);

  // A lock without a readable pid is someone's lock being written, unless it is old.
  const u = createPair({ ttlSec: 600 });
  const lock = path.join(dir, `${u.token}.lock`);
  fs.writeFileSync(lock, '');
  assert.equal((await pair(u.token, joinInfo('mark2'))).reply.code, 'E_USED');
  assert.ok(fs.existsSync(lock));
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  assert.equal((await pair(u.token, joinInfo('mark2'))).exit, 0);
  assert.ok(!fs.existsSync(lock));
});

test('pair.create prunes the markers and locks of records that are gone', async () => {
  const dir = path.join(env.gate, 'pair');
  const gone = 'e'.repeat(32);
  const kept = createPair({ ttlSec: 600 });
  const files = {
    goneUsed: `${gone}.used`, goneLock: `${gone}.lock`, keptLock: `${kept.token}.lock`, keptUsed: `${kept.token}.used`,
    oldTmp: `${kept.token}.lock.123.0badf00d`, newTmp: `${kept.token}.lock.124.0badf00e`,
  };
  for (const n of Object.values(files)) fs.writeFileSync(path.join(dir, n), '999999999');
  const old = new Date(Date.now() - 2 * 3600000);
  fs.utimesSync(path.join(dir, files.oldTmp), old, old);
  createPair({ ttlSec: 600 });
  const left = fs.readdirSync(dir);
  assert.ok(!left.includes(files.goneUsed) && !left.includes(files.goneLock), 'a cancelled or pruned record takes its marker and lock along');
  assert.ok(left.includes(files.keptLock) && left.includes(files.keptUsed), 'those of a record that exists stay');
  assert.ok(!left.includes(files.oldTmp) && left.includes(files.newTmp), 'a takeover temp file goes after an hour');
  for (const n of [files.keptLock, files.keptUsed, files.newTmp]) fs.rmSync(path.join(dir, n));
});
