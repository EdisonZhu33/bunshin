import { VERSION } from '../src/core/version.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateEnv, teardown, newKeyLine, oneLine, readAudit, waitFor } from './fixtures/gate-harness.mjs';
import { getPair, getPeer, loadGate, saveGate, savePair, upsertPeer } from '../src/core/gatestore.js';
import { getMachine } from '../src/core/clientstore.js';
import { openManage } from '../src/core/manage-client.js';
import { oneShot } from '../src/core/ssh.js';
import { E_APPLY, E_DENIED, E_PARAMS, createPair, featureSupport, runManage, setFeatures, validateFeatures } from '../src/gate/manage.js';
import { routesFromAddresses } from '../src/gate/pair-handler.js';

const env = gateEnv('bt-gman-');
after(async () => {
  await teardown(env.gate);
  env.cleanup();
});

const bossKeys = { ai: newKeyLine('boss-ai'), admin: newKeyLine('boss-admin') };
upsertPeer({ id: 'boss', keys: bossKeys, caps: 'full+manage' });
const local = (peer, extraEnv = {}) => ({ id: 'box', name: 'Box', os: 'linux', transport: 'local', local: { peer, gateDir: env.gate, engineDir: env.engine, home: env.bhome, env: extraEnv } });
/** The key line of a peer in authorized_keys; the forced command may name the key (`--fp`). */
const keyLine = (peer, kind) => new RegExp(`command="[^"]* gate --peer ${peer} --key ${kind}( --fp SHA256:[A-Za-z0-9+/]{43})?"`);
const exitCode = (m) => new Promise((r) => (m.proc.exitCode !== null ? r(m.proc.exitCode) : m.proc.once('exit', r)));
const authKeys = () => (fs.existsSync(env.authKeys) ? fs.readFileSync(env.authKeys, 'utf8') : '');

test('manage: info, peers.upsert -> authorized_keys, suspend, features, notes, logs, status', async () => {
  const m = await openManage(local('boss'), {});
  try {
    const info = await m.call('info');
    assert.equal(info.machineId, 'box');
    assert.equal(info.version, VERSION);
    assert.equal(info.engineVersion, '0.3.4');
    assert.equal(info.desktop.available, false);
    assert.deepEqual((await m.call('peers.list')).map((p) => p.id), ['boss']);

    const gpuKey = newKeyLine('gpu-ai');
    const created = await m.call('peers.upsert', { peer: { id: 'gpu', name: '实验室', keys: { ai: gpuKey }, caps: 'full' } });
    assert.equal(created.caps.run, 'auto');
    assert.match(authKeys(), new RegExp(`${keyLine('gpu', 'ai').source} ssh-ed25519 \\S+ bunshin:gpu:ai`));
    assert.match(authKeys(), /--peer boss --key admin/);
    const upd = await m.call('peers.upsert', { peer: { id: 'gpu', caps: { run: 'deny' } } });
    assert.equal(upd.caps.run, 'deny');
    assert.equal(upd.caps.read, 'auto', 'partial update merges');
    await m.call('peers.upsert', { peer: { id: 'gpu', suspended: true } });
    assert.doesNotMatch(authKeys(), /--peer gpu/);
    await m.call('peers.upsert', { peer: { id: 'gpu', suspended: false, expires: '2099-01-01T00:00:00Z' } });
    assert.match(authKeys(), new RegExp(`${keyLine('gpu', 'ai').source},expiry-time="2099\\d{8}"`));
    await assert.rejects(m.call('peers.upsert', { peer: { id: 'new1', caps: 'full' } }), /needs keys\.ai or keys\.admin/);
    await assert.rejects(m.call('peers.upsert', {}), (e) => e.code === -32602);

    const f = await m.call('features.set', { features: { confirmTimeoutSec: 30, protectExtra: ['/srv/secret'] } });
    assert.equal(f.confirmTimeoutSec, 30);
    assert.equal(f.auditLog, true);
    assert.equal(loadGate().features.confirmTimeoutSec, 30);
    await assert.rejects(m.call('features.set', { features: { fly: true } }), /Unknown feature "fly"/);
    await assert.rejects(m.call('features.set', { features: { confirmTimeoutSec: 1 } }), /from 5 to 600/);

    assert.match((await m.call('notes.get')).content, /bash -lc/);
    assert.deepEqual(await m.call('notes.set', { content: '- GPU box\n' }), { ok: true });
    assert.equal((await m.call('notes.get')).content, '- GPU box\n');

    const logs = await m.call('logs.query', { peer: 'boss', limit: 50 });
    assert.ok(logs.length >= 5);
    assert.equal(logs[0].tool, 'notes.set', 'newest first');
    assert.ok(logs.some((e) => e.mode === 'manage' && e.tool === 'peers.upsert' && e.summary === 'upsert gpu' && e.ok));
    assert.ok(logs.some((e) => e.tool === 'features.set' && e.ok === false));
    assert.equal((await m.call('logs.query', { q: 'nothing-matches-this' })).length, 0);

    const st = await m.call('status');
    assert.equal(st.ok, true);
    await assert.rejects(m.call('nope.method'), (e) => e.code === -32601);
  } finally {
    m.close();
  }
});

test('manage: the last manager cannot lock itself out without force; suspendAll', async () => {
  upsertPeer({ id: 'p1', keys: { ai: newKeyLine('p1') }, caps: 'full' });
  upsertPeer({ id: 'p2', keys: { ai: newKeyLine('p2') }, caps: 'readonly' });
  const m = await openManage(local('boss'), {});
  try {
    await assert.rejects(m.call('peers.upsert', { peer: { id: 'boss', caps: { manage: 'deny' } } }), /leave no peer able to manage/);
    assert.equal(getPeer('boss').caps.manage, 'auto', 'reverted');
    await assert.rejects(m.call('peers.remove', { id: 'boss' }), /last peer that can manage/);
    await assert.rejects(m.call('peers.remove', { id: 'ghost' }), /No peer "ghost"/);
    assert.deepEqual(await m.call('peers.remove', { id: 'p2' }), { ok: true });
    assert.equal(getPeer('p2'), null);
    const r = await m.call('peers.suspendAll', { except: ['boss'] });
    assert.ok(r.count >= 1);
    assert.equal(getPeer('p1').suspended, true);
    assert.equal(getPeer('boss').suspended, false);
    assert.doesNotMatch(authKeys(), /--peer p1 /);
  } finally {
    m.close();
  }
});

test('manage: refused for a peer without manage; removing the caller with force ends the session', async () => {
  upsertPeer({ id: 'helper', keys: { admin: newKeyLine('helper-admin') }, caps: 'full' });
  const denied = await openManage(local('helper'), {});
  await assert.rejects(denied.call('info'), /manage is not granted to helper/);
  denied.close();

  upsertPeer({ id: 'boss2', keys: { admin: newKeyLine('boss2-admin') }, caps: 'full+manage' });
  const m = await openManage(local('boss2'), {});
  assert.deepEqual(await m.call('peers.remove', { id: 'boss2', force: true }), { ok: true });
  await assert.rejects(m.call('info'), /boss2 is not allowed on box/);
  assert.equal(await exitCode(m), 3);
  m.close();
});

test('pair.create / pair.list / pair.cancel manage the pairing line', async () => {
  const m = await openManage(local('boss'), {});
  try {
    const p = await m.call('pair.create', { ttlSec: 600 });
    assert.match(p.token, /^[0-9a-f]{32}$/);
    assert.equal(Buffer.from(p.seedB64, 'base64').length, 32);
    assert.ok(Math.abs(p.expiresEpoch * 1000 - (Date.now() + 600000)) < 10000);
    assert.match(authKeys(), new RegExp(`restrict,expiry-time="\\d{12}",command="[^"]* gate --pair ${p.token}" ssh-ed25519 \\S+ bunshin:pair`));
    assert.ok((await m.call('pair.list')).some((x) => x.token === p.token && x.used === false && x.caps === 'none'));
    assert.deepEqual(await m.call('pair.cancel', { token: p.token }), { ok: true });
    assert.doesNotMatch(authKeys(), new RegExp(p.token));
    await assert.rejects(m.call('pair.create', { ttlSec: 5 }), /ttlSec/);
    await assert.rejects(m.call('pair.create', { caps: 'superuser' }), /Unknown preset/);
  } finally {
    m.close();
  }
});

const joinInfo = (id, extra = {}) => ({
  id, name: `新机器 ${id}`, os: 'linux', user: 'alice', port: 2222,
  addresses: ['100.64.1.2', '192.0.2.20', 'bad host!'],
  hostKey: newKeyLine('host'), keys: { ai: newKeyLine(`${id}-ai`), admin: newKeyLine(`${id}-admin`) }, ...extra,
});

test('pair handler end to end over the local transport', async () => {
  const p = createPair({ ttlSec: 600 });
  assert.match(authKeys(), new RegExp(`--pair ${p.token}`));
  const info = joinInfo('newbox');
  const machine = { id: 'box', transport: 'local', local: { gateDir: env.gate, engineDir: env.engine, home: env.bhome } };
  const reply = await oneShot(machine, 'pair', info, { pair: p.token });
  assert.deepEqual(reply, { ok: true, masterId: 'box', kind: 'join' });
  const saved = getMachine('newbox');
  assert.equal(saved.name, '新机器 newbox');
  assert.deepEqual(saved.routes, [{ host: '192.0.2.20', port: 2222, user: 'alice' }, { host: '100.64.1.2', port: 2222, user: 'alice' }]);
  assert.equal(saved.hostKey, info.hostKey.split(' ').slice(0, 2).join(' '));
  const kh = fs.readFileSync(path.join(env.bhome, 'known_hosts'), 'utf8');
  assert.ok(kh.includes(`bunshin-newbox ${saved.hostKey}`));
  assert.equal(getPair(p.token).used, true);
  assert.equal(getPair(p.token).usedBy, 'newbox');
  assert.doesNotMatch(authKeys(), new RegExp(p.token), 'pairing line removed');
  assert.equal(getPeer('newbox'), null, 'the new machine gets no rights on the master');
  // The handler writes its audit entry after the reply: the reply can be read first.
  await waitFor(() => readAudit(env.gate).some((e) => e.mode === 'pair' && e.ok && e.peer === 'newbox'), 5000, 'the audit entry of the pairing');

  const again = await oneShot(machine, 'pair', joinInfo('other'), { pair: p.token }).catch((e) => e);
  assert.equal(again.ok, false);
  assert.match(again.error, /already used/);
});

test('pair handler: expired, unknown, invalid info, own id, caps grant', async () => {
  const machine = { id: 'box', transport: 'local', local: { gateDir: env.gate, engineDir: env.engine, home: env.bhome } };
  const expired = createPair({ ttlSec: 600 });
  savePair({ ...getPair(expired.token), expires: '2020-01-01T00:00:00.000Z' });
  let r = await oneShot(machine, 'pair', joinInfo('late'), { pair: expired.token });
  assert.match(r.error, /expired/);
  r = await oneShot(machine, 'pair', joinInfo('late'), { pair: 'f'.repeat(32) });
  assert.match(r.error, /Unknown or cancelled/);
  const p = createPair({ ttlSec: 600, caps: 'readonly' });
  const bad = await oneLine({ pair: p.token, mode: 'pair', arg: { id: 'Bad Id' } });
  assert.equal(bad.code, 2);
  assert.match(bad.reply.error, /Invalid machine id/);
  const noaddr = await oneLine({ pair: p.token, mode: 'pair', arg: joinInfo('x1', { addresses: ['-oProxyCommand=x'] }) });
  assert.match(noaddr.reply.error, /no usable address/);
  const own = await oneLine({ pair: p.token, mode: 'pair', arg: joinInfo('box') });
  assert.match(own.reply.error, /master's own id/);
  const hello = await oneLine({ pair: p.token, mode: 'hello' });
  assert.equal(hello.code, 2);
  assert.match(hello.reply.error, /only accepts "bunshin pair/);
  // still unused after the failures; a valid join with caps grants the new machine a peer entry
  r = await oneShot(machine, 'pair', joinInfo('granted'), { pair: p.token });
  assert.equal(r.ok, true);
  const peer = getPeer('granted');
  assert.equal(peer.caps.read, 'auto');
  assert.equal(peer.caps.run, 'deny');
  assert.match(authKeys(), /--peer granted --key ai/);
});

test('routesFromAddresses: LAN first, Tailscale last, invalid dropped, deduplicated', () => {
  assert.deepEqual(routesFromAddresses(['100.100.1.1', '192.0.2.5', '192.0.2.5', 'fd7a:115c:a1e0::1', '-x'], 22, 'alice').map((r) => r.host),
    ['192.0.2.5', '100.100.1.1', 'fd7a:115c:a1e0::1']);
});

// --- features: bunshin's own paths, one function that sets them, desktopElevated -----------------

test('C5: protectAllow cannot release bunshin\'s own directories', async () => {
  for (const entry of [env.gate, path.join(env.gate, 'peers.json'), path.join(env.gate, 'pair'), env.bhome, path.join(env.bhome, 'keys', 'ai'), env.run]) {
    assert.throws(() => validateFeatures({ protectAllow: [entry] }), (e) => e.code === E_PARAMS && e.message === `protectAllow: "${entry}" belongs to bunshin itself and cannot be released.`, entry);
  }
  assert.throws(() => validateFeatures({ protectAllow: ['/srv/data', ` ${env.gate} `] }), /belongs to bunshin itself/);
  // An entry that only contains such a directory stays valid (configurations in use have them).
  assert.deepEqual(validateFeatures({ protectAllow: ['~'] }), { protectAllow: ['~'] });
  assert.deepEqual(validateFeatures({ protectAllow: [env.root, '/', path.join(env.home, '.ssh')] }), { protectAllow: [env.root, '/', path.join(env.home, '.ssh')] });
  assert.deepEqual(validateFeatures({ protect: false, protectExtra: [env.gate], confirmTimeoutSec: 30 }), { protect: false, protectExtra: [env.gate], confirmTimeoutSec: 30 });
  // Through manage: a JSON-RPC parameter error, nothing stored, audited.
  const m = await openManage(local('boss'), {});
  try {
    await assert.rejects(m.call('features.set', { features: { protectAllow: ['/srv/data', env.gate] } }), (e) => e.code === -32602 && /belongs to bunshin itself and cannot be released/.test(e.message));
    assert.deepEqual(loadGate().features.protectAllow, []);
    const ok = await m.call('features.set', { features: { protectAllow: ['~'] } });
    assert.deepEqual(ok.protectAllow, ['~']);
    await m.call('features.set', { features: { protectAllow: [] } });
  } finally {
    m.close();
  }
});

test('C5: features.set applies desktopElevated through the run-level script, or saves nothing', async () => {
  const rec = path.join(env.root, 'run-level.log');
  // Stands in for desktop/set-run-level.ps1: same arguments, one JSON line, exit code.
  const script = fileURLToPath(new URL('./fixtures/gate-fake-run-level.sh', import.meta.url));
  const calls = () => (fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8').trim().split('\n') : []);

  let m = await openManage(local('boss', { BUNSHIN_SET_RUN_LEVEL_CMD: script, FAKE_RUN_LEVEL_LOG: rec }), {});
  try {
    const info = await m.call('info');
    assert.deepEqual(info.featureSupport, { desktopElevated: true, autoUpdate: process.platform !== 'win32', notify: true, trayActivity: process.platform === 'win32' });
    const on = await m.call('features.set', { features: { desktopElevated: true, confirmTimeoutSec: 45 } });
    assert.deepEqual(calls(), ['-Elevated 1']);
    assert.deepEqual(on.applied, { desktopElevated: 'Highest' });
    assert.equal(on.desktopElevated, true, 'the features stay at the top level of the reply');
    assert.equal(on.features.desktopElevated, true);
    assert.equal(on.features.applied, undefined, '`features` is the clean object');
    assert.equal(loadGate().features.desktopElevated, true);
    assert.equal(loadGate().features.confirmTimeoutSec, 45);
    // The same value again: nothing to apply.
    const same = await m.call('features.set', { features: { desktopElevated: true } });
    assert.deepEqual(same.applied, {});
    assert.deepEqual(calls(), ['-Elevated 1']);
    // The script fails: an apply error with its message, and nothing of the patch is saved.
    fs.writeFileSync(`${rec}.fail`, '');
    await assert.rejects(m.call('features.set', { features: { desktopElevated: false, confirmTimeoutSec: 50 } }),
      (e) => e.code === -32002 && e.code === E_APPLY && /Run this from an elevated session\./.test(e.message));
    assert.deepEqual(calls(), ['-Elevated 1', '-Elevated 0']);
    assert.equal(loadGate().features.desktopElevated, true);
    assert.equal(loadGate().features.confirmTimeoutSec, 45);
    fs.rmSync(`${rec}.fail`);
    const off = await m.call('features.set', { features: { desktopElevated: false } });
    assert.deepEqual(off.applied, { desktopElevated: 'Limited' });
    assert.equal(loadGate().features.desktopElevated, false);
    const logs = await m.call('logs.query', { q: 'features desktopElevated', limit: 10 });
    assert.ok(logs.some((e) => e.tool === 'features.set' && e.ok === false && /run level could not be changed/.test(e.error)));
  } finally {
    m.close();
  }

  // Without the override on a system that has no helper: stored, nothing applied, and the
  // gate says that the switch has no effect here.
  if (process.platform !== 'win32') {
    m = await openManage(local('boss'), {});
    try {
      assert.equal((await m.call('info')).featureSupport.desktopElevated, false);
      const r = await m.call('features.set', { features: { desktopElevated: true } });
      assert.deepEqual(r.applied, {});
      assert.equal(loadGate().features.desktopElevated, true);
      await m.call('features.set', { features: { desktopElevated: false } });
    } finally {
      m.close();
    }
    assert.deepEqual(featureSupport({ os: 'windows' }), { desktopElevated: true, autoUpdate: false, notify: true, trayActivity: true });
    // The Windows path itself (powershell.exe is not here): fails closed, value not saved.
    // PATH is emptied for the call so that a powershell.exe that does exist (WSL) is never run.
    const savedPath = process.env.PATH;
    process.env.PATH = env.root;
    try {
      await assert.rejects(setFeatures({ desktopElevated: true }, { os: 'windows' }), (e) => e.code === E_APPLY);
    } finally {
      process.env.PATH = savedPath;
    }
    assert.equal(loadGate().features.desktopElevated, false);
  }
  // setFeatures validates like validateFeatures and returns both parts.
  await assert.rejects(setFeatures({ fly: true }), (e) => e.code === E_PARAMS);
  const r = await setFeatures({ auditRetentionDays: 30 });
  assert.equal(r.features.auditRetentionDays, 30);
  assert.deepEqual(r.applied, {});
  const g = loadGate();
  g.features.auditRetentionDays = 90;
  saveGate(g);
});

test('C5: a desktopElevated value stored while the switch had no effect is applied when the helper runs otherwise', async (t) => {
  const net = await import('node:net');
  const { resetDesktopCache } = await import('../src/gate/desktop-client.js');
  const rec = path.join(env.root, 'run-level-2.log');
  const appliedFile = path.join(env.gate, 'desktop-run-level.json');
  const calls = () => (fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8').trim().split('\n') : []);
  const saved = { cmd: process.env.BUNSHIN_SET_RUN_LEVEL_CMD, log: process.env.FAKE_RUN_LEVEL_LOG };
  process.env.BUNSHIN_SET_RUN_LEVEL_CMD = fileURLToPath(new URL('./fixtures/gate-fake-run-level.sh', import.meta.url));
  process.env.FAKE_RUN_LEVEL_LOG = rec;
  const servers = [];
  t.after(() => {
    for (const [k, v] of [['BUNSHIN_SET_RUN_LEVEL_CMD', saved.cmd], ['FAKE_RUN_LEVEL_LOG', saved.log]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete process.env.BUNSHIN_DESKTOP_ANY_OS;
    resetDesktopCache();
    fs.rmSync(path.join(env.run, 'desktop-1.json'), { force: true });
    for (const srv of servers) srv.close();
  });
  const setStored = (v) => {
    const g = loadGate();
    g.features.desktopElevated = v;
    saveGate(g);
  };
  // The machine as an earlier version left it: the switch is on in gate.json, nothing applied it.
  setStored(true);
  fs.rmSync(appliedFile, { force: true });
  let asked = 0;
  const reports = (v) => async () => {
    asked++;
    return v;
  };
  let r = await setFeatures({ desktopElevated: true }, { helperElevated: reports(false) });
  assert.deepEqual(calls(), ['-Elevated 1'], 'the script runs although the stored value is the same');
  assert.deepEqual(r.applied, { desktopElevated: 'Highest' });
  assert.equal(JSON.parse(fs.readFileSync(appliedFile, 'utf8')).elevated, true);
  // Applied once: the same value is not applied again, whatever the helper says (a standard
  // user's helper never runs elevated; restarting it on every save would help nobody).
  r = await setFeatures({ desktopElevated: true, confirmTimeoutSec: 40 }, { helperElevated: reports(false) });
  assert.deepEqual(r.applied, {});
  assert.equal(calls().length, 1);
  assert.equal(asked, 1, 'the helper is not asked once the value is known to be applied');
  // Nothing recorded, the helper already runs as asked: nothing to do, and that is remembered.
  fs.rmSync(appliedFile);
  r = await setFeatures({ desktopElevated: true }, { helperElevated: reports(true) });
  assert.deepEqual(r.applied, {});
  assert.equal(calls().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(appliedFile, 'utf8')).elevated, true);
  // Nothing recorded and no helper to ask: as before, nothing is applied.
  fs.rmSync(appliedFile);
  r = await setFeatures({ desktopElevated: true }, { helperElevated: reports(null) });
  assert.deepEqual(r.applied, {});
  assert.equal(calls().length, 1);
  // A patch without desktopElevated never asks the helper or runs the script.
  asked = 0;
  await setFeatures({ confirmTimeoutSec: 45 }, { helperElevated: reports(false) });
  assert.equal(asked, 0);

  // The real report: the verified helper's ping (a fake helper, trusted as off Windows).
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        sock.write(JSON.stringify({ id: msg.id, result: { user: 'alice', sessionId: 1, elevated: false } }) + '\n');
      }
    });
    sock.on('error', () => {});
  });
  servers.push(server);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  fs.mkdirSync(env.run, { recursive: true });
  fs.writeFileSync(path.join(env.run, 'desktop-1.json'), JSON.stringify({ port: server.address().port, token: 'ab'.repeat(32), pid: process.pid, sessionId: 1 }));
  resetDesktopCache();
  r = await setFeatures({ desktopElevated: true });
  assert.deepEqual(r.applied, { desktopElevated: 'Highest' });
  assert.deepEqual(calls(), ['-Elevated 1', '-Elevated 1']);
  setStored(false);
  fs.rmSync(appliedFile, { force: true });
});

// --- peers.suspendAll -----------------------------------------------------------------------

test('C6: peers.suspendAll checks its parameters first and keeps the caller unless told otherwise', async () => {
  upsertPeer({ id: 'boss', suspended: false });
  for (const id of ['q1', 'q2', 'q3']) upsertPeer({ id, keys: { ai: newKeyLine(id) }, caps: 'readonly', suspended: false });
  upsertPeer({ id: 'p1', suspended: false });
  const active = () => ['boss', 'q1', 'q2', 'q3'].filter((id) => !getPeer(id).suspended);
  const m = await openManage(local('boss'), {});
  try {
    // S11: a single id instead of a list used to suspend everyone and leave no audit entry.
    for (const params of [{ except: 'boss' }, { except: ['boss', 7] }, { except: ['Not An Id'] }, { except: {} }, { except: null }, { includeSelf: 'yes' }]) {
      await assert.rejects(m.call('peers.suspendAll', params), (e) => e.code === -32602 && /peers\.suspendAll: (except must be an array of peer ids|includeSelf must be true or false)/.test(e.message), JSON.stringify(params));
    }
    assert.deepEqual(active(), ['boss', 'q1', 'q2', 'q3'], 'nobody was suspended');
    const refusedEntries = readAudit(env.gate).filter((e) => e.tool === 'peers.suspendAll' && e.ok === false);
    assert.equal(refusedEntries.length, 6, 'every refused call is in the audit log');
    assert.ok(refusedEntries.every((e) => typeof e.summary === 'string' && /except must be|includeSelf must be/.test(e.error)));

    // Default: the caller stays, also when it does not name itself.
    let r = await m.call('peers.suspendAll', { except: ['q1'] });
    assert.equal(r.count, r.kept.length === 2 ? r.count : -1);
    assert.deepEqual([...r.kept].sort(), ['boss', 'q1']);
    assert.deepEqual(active(), ['boss', 'q1']);
    assert.equal(getPeer('q2').suspended, true);
    assert.doesNotMatch(authKeys(), /--peer q2 /);
    r = await m.call('peers.suspendAll', {});
    assert.deepEqual(r, { count: 1, kept: ['boss'] });
    assert.deepEqual(active(), ['boss']);
    assert.deepEqual(await m.call('info').then((i) => i.machineId), 'box', 'the session still works');
    // The explicit list wins over includeSelf.
    upsertPeer({ id: 'q1', suspended: false });
    r = await m.call('peers.suspendAll', { except: ['boss'], includeSelf: true });
    assert.deepEqual(r, { count: 1, kept: ['boss'] });
    assert.equal(getPeer('boss').suspended, false);
    const ok = readAudit(env.gate).filter((e) => e.tool === 'peers.suspendAll' && e.ok);
    assert.ok(ok.some((e) => e.summary === 'suspend all except boss (caller included)'));
    assert.ok(ok.some((e) => e.summary === 'suspend all except '));
  } finally {
    m.close();
  }
});

test('C6: includeSelf suspends the caller too and its session ends', async () => {
  upsertPeer({ id: 'boss9', keys: { admin: newKeyLine('boss9-admin') }, caps: 'full+manage' });
  upsertPeer({ id: 'q1', suspended: false });
  const m = await openManage(local('boss9', { BUNSHIN_WATCH_MS: '100' }), {});
  const r = await m.call('peers.suspendAll', { except: ['boss'], includeSelf: true });
  assert.ok(r.count >= 2);
  assert.deepEqual(r.kept, ['boss']);
  assert.equal(getPeer('boss9').suspended, true);
  assert.equal(getPeer('q1').suspended, true);
  assert.equal(getPeer('boss').suspended, false);
  assert.equal(await exitCode(m), 3, 'the session ended by itself');
  await assert.rejects(m.call('info'), /suspended/);
  m.close();
  const audit = readAudit(env.gate);
  assert.ok(audit.some((e) => e.peer === 'boss9' && e.tool === 'peers.suspendAll' && e.ok && /caller included/.test(e.summary)));
  assert.ok(audit.some((e) => e.peer === 'boss9' && e.tool === 'session' && e.result === 'revoked' && /suspended/.test(e.error)));
});

// --- a manage session ends when the caller loses access (CONTRACTS D.2) ---------------------------

test('C2: an idle manage session is closed with exit 3 when its peer is suspended or loses manage', async () => {
  upsertPeer({ id: 'boss7', keys: { admin: newKeyLine('boss7-admin') }, caps: 'full+manage' });
  let m = await openManage(local('boss7', { BUNSHIN_WATCH_MS: '100' }), {});
  assert.equal((await m.call('info')).machineId, 'box');
  upsertPeer({ id: 'boss7', suspended: true }); // done by another manager, or at the machine
  assert.equal(await exitCode(m), 3);
  await assert.rejects(m.call('info'), /Access to box for boss7 is suspended/, 'the client learns why the session closed');
  m.close();

  upsertPeer({ id: 'boss7', suspended: false });
  m = await openManage(local('boss7', { BUNSHIN_WATCH_MS: '100' }), {});
  assert.equal((await m.call('info')).machineId, 'box');
  upsertPeer({ id: 'boss7', caps: { manage: 'deny' } });
  assert.equal(await exitCode(m), 3);
  await assert.rejects(m.call('info'), /manage is not granted to boss7/);
  m.close();
});

test('a call made between the gate\'s exit and the end of its output fails with the reason, not "closed"', async () => {
  // The gate's exit is reported before its last line was read. A caller that sees the exit and
  // calls again finds the pipe gone and must still learn why (this was a race: sometimes the
  // answer was a bare "Connection closed").
  upsertPeer({ id: 'boss11', keys: { admin: newKeyLine('boss11-admin') }, caps: 'full+manage' });
  const m = await openManage(local('boss11', { BUNSHIN_WATCH_MS: '100' }), {});
  assert.equal((await m.call('info')).machineId, 'box');
  const early = new Promise((resolve) => {
    m.proc.once('exit', () => {
      m.proc.stdin.destroy(); // what the closed pipe does a moment later by itself
      resolve(m.call('info').then(() => null, (err) => err));
    });
  });
  upsertPeer({ id: 'boss11', suspended: true });
  const err = await early;
  assert.match(String(err?.message), /Access to box for boss11 is suspended/);
  assert.equal(err.code, 'ECLOSED');
  await assert.rejects(m.call('info'), /Access to box for boss11 is suspended/, 'and later calls too');
  m.close();
  // After the caller's own close() nothing is waited for.
  const own = await openManage(local('boss'), {});
  own.close();
  await assert.rejects(own.call('info'), (e) => e.code === 'ECLOSED');
});

test('C2: runManage stops its watch when the session ends normally', async () => {
  const { PassThrough } = await import('node:stream');
  const watches = [];
  const ctx = {
    peerId: 'boss', machineId: 'box', stdin: new PassThrough(), stdout: new PassThrough(), audits: [],
    authorize: async () => ({ ok: true, decision: 'auto' }),
    audit: (e) => ctx.audits.push(e),
  };
  const lines = [];
  ctx.stdout.on('data', (d) => lines.push(...String(d).trim().split('\n')));
  const running = runManage(ctx, { watch: (c, opts) => {
    const w = { opts, stopped: false, stop: () => { w.stopped = true; } };
    watches.push(w);
    return w;
  } });
  ctx.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'pair.list' })}\n`);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(watches[0].opts.caps, ['manage']);
  assert.equal(JSON.parse(lines[0]).id, 1);
  ctx.stdin.end();
  assert.equal(await running, 0);
  assert.equal(watches[0].stopped, true);

  // Lost: the reason is written, the entry is audited, exit 3.
  const ctx2 = { ...ctx, stdin: new PassThrough(), stdout: new PassThrough(), audits: [] };
  ctx2.audit = (e) => ctx2.audits.push(e);
  const out = [];
  ctx2.stdout.on('data', (d) => out.push(String(d)));
  let lost;
  const second = runManage(ctx2, { watch: (c, opts) => {
    lost = opts.onLost;
    return { stop() {} };
  } });
  await new Promise((r) => setTimeout(r, 20));
  lost('Access to box for boss is suspended.');
  assert.equal(await second, 3);
  assert.deepEqual(JSON.parse(out.join('').trim()), { ok: false, error: 'Access to box for boss is suspended.', code: 'E_DENIED' });
  assert.ok(ctx2.audits.some((e) => e.tool === 'session' && e.result === 'revoked'));
  assert.equal(E_DENIED, -32001);
});

test('manage info: fixedPaths, lastAutoCheck and the desktop hint (ui-api-v2 policy.info)', async () => {
  const stateFile = path.join(env.gate, 'update-state.json');
  fs.rmSync(stateFile, { force: true });
  // A machine that can have a desktop helper (the test hook stands for Windows) but has none.
  const m = await openManage(local('boss', { BUNSHIN_DESKTOP_ANY_OS: '1' }), {});
  try {
    const info = await m.call('info');
    // The paths no switch releases, from policy.js, in the shape the UI documents.
    assert.deepEqual(Object.keys(info.fixedPaths).sort(), ['core', 'startup']);
    assert.deepEqual(Object.keys(info.fixedPaths.core).sort(), ['read', 'write']);
    assert.ok(info.fixedPaths.core.write.includes(env.gate), 'the gate data directory');
    assert.ok(info.fixedPaths.core.read.includes(env.gate));
    assert.ok(info.fixedPaths.startup.some((p) => p.endsWith('/.bashrc')), 'shell startup files');
    // Never checked: null.
    assert.equal(info.lastAutoCheck, null);
    // The helper-unavailable text a desktop tool would give.
    assert.deepEqual(info.desktop, { available: false, elevated: false, hint: 'The desktop helper is not running on box (is a user logged in?)' });
    // The automatic updater's record (src/ops/autoupdate.js writes `checked` in ms).
    fs.writeFileSync(stateFile, JSON.stringify({ checked: 1700000000000, commit: 'abc' }));
    assert.equal((await m.call('info')).lastAutoCheck, '2023-11-14T22:13:20.000Z');
    for (const bad of ['{"checked":"soon"}', '{"checked":1e300}', '[]', 'not json', '{"checked":0}']) {
      fs.writeFileSync(stateFile, bad);
      assert.equal((await m.call('info')).lastAutoCheck, null, bad);
    }
  } finally {
    m.close();
    fs.rmSync(stateFile, { force: true });
  }
  // Where no helper can exist there is no hint.
  const plain = await openManage(local('boss'), {});
  try {
    const info = await plain.call('info');
    assert.deepEqual(info.desktop, { available: false, elevated: false });
    assert.ok(info.fixedPaths && Object.hasOwn(info, 'lastAutoCheck'));
  } finally {
    plain.close();
  }
});
