// UI API against a fake gate reached through a fake `ssh` (test/fixtures/ui-fake-gate.mjs), so
// every manage path of the UI is covered without depending on the real gate.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { call, sleep, testPort } from './fixtures/ui-http.mjs';

const env = setupTempEnv('bt-uiapi-');
process.env.BUNSHIN_SSH = fileURLToPath(new URL('./fixtures/ui-fake-gate.mjs', import.meta.url));
process.env.UI_FAKE_ROOT = path.join(env.root, 'targets');
const PASS = 'correct horse battery';

const cs = await import('../src/core/clientstore.js');
const gs = await import('../src/core/gatestore.js');
const { keyFromSeed } = await import('../src/core/keys.js');
const { appendAudit } = await import('../src/core/log.js');
const { startUiServer } = await import('../src/ui/server.js');
const { classifyConn, connHost, gateReason, logReasonCode, pushReason, sameSecret, LAUNCH_MAX, LAUNCH_TTL_MS } = await import('../src/ui/api.js');

cs.initClient({ id: 'master', name: '主控', passphrase: PASS });
const own = cs.readClientKeys();
const aiKey = (n, name) => keyFromSeed(Buffer.alloc(32, n), `bunshin:${name}:ai`).publicLine;
const aliceAi = aiKey(7, 'alice');
const carolAi = aiKey(8, 'carol');
const aihostAi = aiKey(11, 'aihost');
const boxPeerAi = aiKey(12, 'box');
const oldAi = aiKey(13, 'old');

/** Run `fn` with BUNSHIN_GATE_DIR pointing at `dir`. */
function inGate(dir, fn) {
  const saved = process.env.BUNSHIN_GATE_DIR;
  process.env.BUNSHIN_GATE_DIR = dir;
  try {
    return fn();
  } finally {
    process.env.BUNSHIN_GATE_DIR = saved;
  }
}

const boxDir = path.join(process.env.UI_FAKE_ROOT, '192.0.2.10');
inGate(boxDir, () => {
  gs.initGate({ id: 'box', name: '测试机', os: 'linux' });
  gs.upsertPeer({ id: 'master', name: '主控', keys: own, caps: 'full+manage' });
});
cs.upsertMachine({ id: 'box', name: '测试机', os: 'linux', routes: [{ host: '192.0.2.10', port: 22, user: 'alice' }] });
cs.upsertMachine({ id: 'dead', name: '离线机', os: 'linux', routes: [{ host: '192.0.2.1', port: 22, user: 'alice' }] });

// box2: an outside visitor (aihost), a peer whose id is a registered device's id ("box"), a
// suspended peer, and carol under another id (merged with carol on box by her key).
const box2Dir = path.join(process.env.UI_FAKE_ROOT, '192.0.2.11');
const AIHOST_TS = new Date(Date.now() - 5 * 60e3).toISOString();
const AIHOST_UNTIL = new Date(Date.now() + 2 * 3600e3).toISOString();
inGate(box2Dir, () => {
  gs.initGate({ id: 'box2', name: '第二台', os: 'linux' });
  gs.upsertPeer({ id: 'master', name: '主控', keys: own, caps: 'full+manage' });
  gs.upsertPeer({ id: 'aihost', name: 'aihost', keys: { ai: aihostAi }, caps: { read: 'auto', run: 'confirm' }, until: { run: AIHOST_UNTIL }, paths: { write: ['/data/out'] } });
  gs.upsertPeer({ id: 'box', name: '测试机', keys: { ai: boxPeerAi }, caps: 'readonly' });
  gs.upsertPeer({ id: 'carol-2', name: '', keys: { ai: carolAi }, caps: 'full' });
  gs.upsertPeer({ id: 'old', name: '旧电脑', keys: { ai: oldAi }, caps: 'full', suspended: true });
  appendAudit({ ts: new Date(Date.now() - 50 * 60e3).toISOString(), peer: 'aihost', key: 'ai', mode: 'mcp', tool: 'run', cap: 'run', decision: 'deny', ok: false, ms: 1, summary: 'rm -rf /', error: 'Permission denied on box2: run is not granted to aihost.' });
  appendAudit({ ts: AIHOST_TS, peer: 'aihost', key: 'ai', mode: 'mcp', tool: 'read_file', cap: 'read', decision: 'auto', ok: true, ms: 3, summary: '/etc/hostname' });
});
cs.upsertMachine({ id: 'box2', name: '第二台', os: 'linux', routes: [{ host: '192.0.2.11', port: 22, user: 'alice' }] });
// nomgr: the master may use it but not manage it (its own entry lacks manage).
inGate(path.join(process.env.UI_FAKE_ROOT, '192.0.2.12'), () => {
  gs.initGate({ id: 'nomgr', name: '不可管理', os: 'linux' });
  gs.upsertPeer({ id: 'master', name: '主控', keys: own, caps: 'full' });
});
cs.upsertMachine({ id: 'nomgr', name: '不可管理', os: 'linux', routes: [{ host: '192.0.2.12', port: 22, user: 'alice' }] });

const OVERVIEW_LIMIT_MS = 3000;
const srv = await startUiServer({ port: testPort(0), overviewTimeoutMs: OVERVIEW_LIMIT_MS });
after(async () => {
  await srv.close();
  env.cleanup();
});

const peersOnBox = () => inGate(boxDir, () => gs.loadPeers().peers);
const api = (method, p, opts) => call(srv, method, p, opts);

test('locked: manage endpoints answer 423 until unlocked', async () => {
  const r = await api('GET', '/api/machines/box/policy');
  assert.equal(r.status, 423);
  assert.equal(r.json.code, 'locked');
  const k = await api('GET', '/api/known-peers');
  assert.equal(k.status, 423);
  const p = await api('POST', '/api/push', { body: { id: 'newbox', ssh: 'alice@192.0.2.20' } });
  assert.equal(p.status, 423);
  const o = await api('GET', '/api/overview');
  assert.equal(o.status, 423);
  assert.equal(o.json.code, 'locked');
  assert.equal((await api('GET', '/api/overview?passive=1')).status, 423);
  assert.equal((await api('GET', '/api/machines/box/logs?passive=1')).status, 423);
  // updates run code and restart things: never without the key
  const us = await api('POST', '/api/update');
  assert.equal(us.status, 423, us.text);
  assert.equal(us.json.code, 'locked');
  const um = await api('POST', '/api/machines/box/update');
  assert.equal(um.status, 423, um.text);
  assert.equal(um.json.code, 'locked');
});

test('state: features of this server', async () => {
  const r = await api('GET', '/api/state');
  assert.deepEqual(r.json.features, { overview: true, update: true, restore: true });
});

test('unlock: wrong passphrase 403, right one unlocks', async () => {
  const bad = await api('POST', '/api/unlock', { body: { passphrase: 'nope' } });
  assert.equal(bad.status, 403);
  assert.equal(bad.json.code, 'bad_passphrase');
  const empty = await api('POST', '/api/unlock', { body: {} });
  assert.equal(empty.status, 400);
  const ok = await api('POST', '/api/unlock', { body: { passphrase: PASS } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.locked, false);
  assert.ok(ok.json.lockAt > Date.now());
  const hb = await api('POST', '/api/heartbeat');
  assert.deepEqual([hb.json.ok, hb.json.locked], [true, false]);
});

test('machines: list without and with live hello/status', async () => {
  const quick = await api('GET', '/api/machines?live=0');
  assert.equal(quick.status, 200);
  assert.deepEqual(quick.json.machines.map((m) => m.id).sort(), ['box', 'box2', 'dead', 'nomgr']);
  assert.equal(quick.json.selfId, 'master');
  assert.ok(quick.json.machines.every((m) => m.live === undefined && m.self === false));

  const r = await api('GET', '/api/machines');
  const box = r.json.machines.find((m) => m.id === 'box');
  assert.equal(box.live.online, true);
  assert.equal(box.live.ok, true);
  assert.equal(box.live.hello.machineId, 'box');
  assert.equal(box.live.hello.caps.run, 'auto');
  assert.equal(box.live.status.disks.length, 2);
  assert.match(box.live.route, /192\.0\.2\.10/);
  const dead = r.json.machines.find((m) => m.id === 'dead');
  assert.equal(dead.live.online, false);
  assert.match(dead.live.error, /Connection refused/);
  assert.equal(dead.live.errorCode, 'refused');
  assert.equal(dead.live.errorHost, '192.0.2.1:22');
  assert.equal(dead.live.statusErrorCode, null);
  assert.equal(box.live.errorCode, null);
  assert.equal(box.live.errorHost, null);

  const one = await api('GET', '/api/machines?id=box');
  assert.deepEqual(one.json.machines.map((m) => m.id), ['box']);
});

test('policy: info + peers + notes, own peer marked', async () => {
  const r = await api('GET', '/api/machines/box/policy');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.info.machineId, 'box');
  assert.equal(r.json.info.features.protect, true);
  assert.deepEqual(r.json.peers.map((p) => p.id), ['master']);
  assert.deepEqual(r.json.selfPeers, ['master']);
  assert.match(r.json.notes, /Linux/);
  assert.equal(r.json.machine.name, '测试机');
});

test('peers: upsert creates and updates the target peers.json', async () => {
  const until = new Date(Date.now() + 3600e3).toISOString();
  const c = await api('PUT', '/api/machines/box/peers/alice', { body: { name: 'Alice 笔记本', keys: { ai: aliceAi }, caps: 'readonly' } });
  assert.equal(c.status, 200, c.text);
  assert.equal(c.json.peer.id, 'alice');
  let alice = peersOnBox().find((p) => p.id === 'alice');
  assert.equal(alice.name, 'Alice 笔记本');
  assert.equal(alice.caps.read, 'auto');
  assert.equal(alice.caps.run, 'deny');

  const u = await api('PUT', '/api/machines/box/peers/alice', { body: { caps: { run: 'auto' }, until: { run: until }, paths: { read: ['/srv/data'] } } });
  assert.equal(u.status, 200, u.text);
  alice = peersOnBox().find((p) => p.id === 'alice');
  assert.equal(alice.caps.run, 'auto');
  assert.equal(alice.until.run, until);
  assert.deepEqual(alice.paths.read, ['/srv/data']);
  assert.equal(alice.keys.ai.split(' ')[1], aliceAi.split(' ')[1]);

  const clear = await api('PUT', '/api/machines/box/peers/alice', { body: { until: { run: null } } });
  assert.equal(clear.status, 200);
  assert.equal(peersOnBox().find((p) => p.id === 'alice').until.run, undefined);
});

test('peers: invalid input is refused (by the API or by the gate)', async () => {
  const badMode = await api('PUT', '/api/machines/box/peers/alice', { body: { caps: { run: 'maybe' } } });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.json.code, 'bad_request');
  const badCap = await api('PUT', '/api/machines/box/peers/alice', { body: { caps: { fly: 'auto' } } });
  assert.equal(badCap.status, 400);
  const badKey = await api('PUT', '/api/machines/box/peers/bob', { body: { keys: { ai: 'ssh-ed25519 nope' } } });
  assert.equal(badKey.status, 400);
  assert.equal(badKey.json.code, 'rejected');
  assert.equal(badKey.json.reason, 'bad_key');
  const taken = await api('PUT', '/api/machines/box/peers/bob', { body: { keys: { ai: aliceAi } } });
  assert.equal(taken.status, 400);
  assert.equal(taken.json.reason, 'key_in_use');
  assert.deepEqual(taken.json.detail, { peer: 'alice' });
  const badTime = await api('PUT', '/api/machines/box/peers/alice', { body: { expires: 'someday' } });
  assert.equal(badTime.status, 400);
  assert.equal(badTime.json.reason, 'bad_time');
  const badPath = await api('PUT', '/api/machines/box/peers/alice', { body: { paths: { read: '/srv' } } });
  assert.equal(badPath.status, 400);
  assert.equal(badPath.json.reason, 'bad_path');
  const badId = await api('PUT', '/api/machines/box/peers/Bad%20Id', { body: {} });
  assert.equal(badId.status, 400);
  const unknown = await api('GET', '/api/machines/nope/policy');
  assert.equal(unknown.status, 404);
});

test('logs: audit entries newest first, filters passed through', async () => {
  const r = await api('GET', '/api/machines/box/logs?limit=50');
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.entries.length >= 3);
  assert.equal(r.json.entries[0].tool, 'peers.upsert');
  assert.ok(r.json.entries[0].ts >= r.json.entries[r.json.entries.length - 1].ts);
  const q = await api('GET', `/api/machines/box/logs?q=${encodeURIComponent('Alice 笔记本')}`);
  assert.equal(q.json.entries.length, 1);
  assert.equal(q.json.entries[0].tool, 'peers.upsert');
  const none = await api('GET', '/api/machines/box/logs?peer=nobody');
  assert.equal(none.json.entries.length, 0);
  const bad = await api('GET', '/api/machines/box/logs?peer=Bad!');
  assert.equal(bad.status, 400);
  assert.ok(r.json.entries.every((e) => e.reasonCode === null), 'entries without error have reasonCode null');
  const b2 = await api('GET', '/api/machines/box2/logs?peer=aihost');
  assert.deepEqual(b2.json.entries.map((e) => e.reasonCode), [null, 'not_granted']);
});

test('features and notes', async () => {
  const f = await api('PUT', '/api/machines/box/features', { body: { features: { protect: false, auditRetentionDays: 30, protectExtra: ['/srv/secret'] } } });
  assert.equal(f.status, 200, f.text);
  const g = inGate(boxDir, () => gs.loadGate());
  assert.equal(g.features.protect, false);
  assert.equal(g.features.auditRetentionDays, 30);
  assert.deepEqual(g.features.protectExtra, ['/srv/secret']);
  assert.equal((await api('PUT', '/api/machines/box/features', { body: { features: { fly: true } } })).status, 400);
  assert.equal((await api('PUT', '/api/machines/box/features', { body: { features: { protect: 'yes' } } })).status, 400);
  assert.equal((await api('PUT', '/api/machines/box/features', { body: { features: { confirmTimeoutSec: 1 } } })).status, 400);

  const n = await api('PUT', '/api/machines/box/notes', { body: { content: '- 项目在 /srv/app\n' } });
  assert.equal(n.status, 200);
  assert.equal(inGate(boxDir, () => gs.readNotes()), '- 项目在 /srv/app\n');
  assert.equal((await api('PUT', '/api/machines/box/notes', { body: { content: 5 } })).status, 400);
});

test('known peers: own identity plus peers seen on managed machines', async () => {
  const r = await api('GET', '/api/known-peers');
  assert.equal(r.status, 200, r.text);
  const self = r.json.peers.find((p) => p.self);
  assert.equal(self.id, 'master');
  assert.equal(self.keys.admin, own.admin);
  assert.ok(self.seenOn.includes('box'));
  const alice = r.json.peers.find((p) => p.id === 'alice');
  assert.deepEqual(alice.seenOn, ['box']);
  assert.equal(r.json.peers.filter((p) => p.id === 'master').length, 1);
  assert.equal(r.json.errors.dead.code, 'unreachable');
  assert.match(r.json.errors.dead.message, /Connection refused/);
  assert.equal(r.json.errors.nomgr.code, 'no_manage');
  // kinds and identity ids, as in GET /api/overview
  assert.equal(self.kind, 'master');
  assert.equal(self.kindBy, 'key');
  assert.equal(self.machineId, 'master');
  assert.match(self.identity, /^k_[0-9a-f]{16}$/);
  assert.equal(alice.kind, 'outside');
  assert.equal(alice.machineId, null);
  assert.equal(alice.keys.ai.split(' ')[1], aliceAi.split(' ')[1]);
  const boxPeer = r.json.peers.find((p) => p.id === 'box');
  assert.deepEqual([boxPeer.kind, boxPeer.kindBy, boxPeer.machineId], ['device', 'id', 'box']);
  assert.equal(r.json.peers[0].self, true, 'the master comes first');
});

test('suspend-all keeps our own peer; includeSelfAi cuts its non-manage caps', async () => {
  const r = await api('POST', '/api/machines/box/suspend-all', { body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.count, 1);
  assert.deepEqual(r.json.kept, ['master']);
  let peers = peersOnBox();
  assert.equal(peers.find((p) => p.id === 'alice').suspended, true);
  assert.equal(peers.find((p) => p.id === 'master').suspended, false);

  const r2 = await api('POST', '/api/machines/box/suspend-all', { body: { includeSelfAi: true } });
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.json.selfAiCut, true);
  peers = peersOnBox();
  const master = peers.find((p) => p.id === 'master');
  assert.equal(master.suspended, false);
  assert.ok(master.until.run && Date.parse(master.until.run) <= Date.now());
  assert.equal(master.until.manage, undefined);
  // management still works
  const pol = await api('GET', '/api/machines/box/policy');
  assert.equal(pol.status, 200);
  // restore for the following tests
  const restore = await api('PUT', '/api/machines/box/peers/master', { body: { until: null } });
  assert.equal(restore.status, 200, restore.text);
});

test('peer remove', async () => {
  const r = await api('DELETE', '/api/machines/box/peers/alice');
  assert.equal(r.status, 200, r.text);
  assert.equal(peersOnBox().some((p) => p.id === 'alice'), false);
  const again = await api('DELETE', '/api/machines/box/peers/alice');
  assert.equal(again.status, 400);
  assert.equal(again.json.code, 'rejected');
  assert.equal(again.json.reason, 'unknown_peer');
});

test('unreachable machine: manage call fails with 502', async () => {
  const r = await api('GET', '/api/machines/dead/policy');
  assert.equal(r.status, 502);
  assert.equal(r.json.code, 'unreachable');
  assert.match(r.json.error, /Connection refused/);
  assert.deepEqual(r.json.detail, { net: 'refused', host: '192.0.2.1:22' });
});

test('a machine that refuses the admin key: rejected, reason no_manage', async () => {
  const r = await api('GET', '/api/machines/nomgr/policy');
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, 'rejected');
  assert.equal(r.json.reason, 'no_manage');
});

// ---- GET /api/overview ----

let firstOverview = null;

test('overview: every machine with its access list, failures per machine, merged identities', async () => {
  // carol on box, carol-2 on box2: one identity by her key.
  inGate(boxDir, () => gs.upsertPeer({ id: 'carol', name: 'Carol', keys: { ai: carolAi }, caps: 'readonly' }));
  const r = await api('GET', '/api/overview');
  assert.equal(r.status, 200, r.text);
  firstOverview = r.json;
  const o = r.json;
  assert.equal(o.selfId, 'master');
  assert.equal(o.partial, true);
  assert.ok(Date.parse(o.generatedAt) > 0);
  assert.deepEqual(o.machines.map((m) => m.id), cs.loadMachines().machines.map((m) => m.id), 'machines.json order');
  assert.ok(!/ssh-ed25519/.test(r.text), 'no key text in the overview');

  const box = o.machines.find((m) => m.id === 'box');
  assert.equal(box.ok, true);
  assert.equal(box.self, false);
  assert.equal(box.name, '测试机');
  assert.ok(box.ms >= 0);
  assert.ok(Date.parse(box.fetchedAt) > 0);
  assert.deepEqual(Object.keys(box.info).sort(), ['desktop', 'engineVersion', 'featureSupport', 'features', 'os', 'version']);
  assert.equal(box.info.version, '0.1.0');
  assert.equal(box.info.features.protect, false, 'all features, as set earlier');
  assert.deepEqual(box.info.desktop, { available: false, user: null, elevated: false });
  assert.deepEqual(box.selfPeers, ['master']);
  assert.equal(box.error, undefined);
  assert.equal(box.stale, undefined);
  const masterOnBox = box.peers.find((p) => p.id === 'master');
  assert.deepEqual([masterOnBox.kind, masterOnBox.kindBy, masterOnBox.machineId], ['master', 'key', 'master']);
  assert.deepEqual(masterOnBox.keys, { ai: true, admin: true });

  const box2 = o.machines.find((m) => m.id === 'box2');
  assert.equal(box2.ok, true);
  const aihost = box2.peers.find((p) => p.id === 'aihost');
  assert.deepEqual(Object.keys(aihost.caps), ['read', 'write', 'run', 'admin', 'screen', 'input', 'transfer', 'forward', 'relay', 'manage']);
  assert.equal(aihost.caps.read, 'auto');
  assert.equal(aihost.caps.run, 'confirm');
  assert.equal(aihost.caps.write, 'deny');
  assert.deepEqual(aihost.until, { run: AIHOST_UNTIL });
  assert.deepEqual(aihost.paths, { read: [], write: ['/data/out'] });
  assert.equal(aihost.expires, null);
  assert.equal(aihost.suspended, false);
  assert.ok(Date.parse(aihost.added) > 0);
  assert.deepEqual(aihost.keys, { ai: true, admin: false });
  assert.deepEqual([aihost.kind, aihost.kindBy, aihost.machineId], ['outside', null, null]);
  assert.equal(aihost.lastActive, AIHOST_TS, 'newest activity entry of that peer');
  assert.equal(box2.peers.find((p) => p.id === 'old').suspended, true);
  const boxAsPeer = box2.peers.find((p) => p.id === 'box');
  assert.deepEqual([boxAsPeer.kind, boxAsPeer.kindBy, boxAsPeer.machineId], ['device', 'id', 'box']);

  const dead = o.machines.find((m) => m.id === 'dead');
  assert.deepEqual([dead.ok, dead.info, dead.peers, dead.selfPeers], [false, null, null, []]);
  assert.equal(dead.error.code, 'unreachable');
  assert.equal(dead.error.net, 'refused');
  assert.equal(dead.error.host, '192.0.2.1:22');
  assert.match(dead.error.message, /Connection refused/);
  assert.equal(dead.stale, undefined, 'no good copy yet');

  const nomgr = o.machines.find((m) => m.id === 'nomgr');
  assert.equal(nomgr.ok, false);
  assert.equal(nomgr.error.code, 'no_manage');

  // identities: master, then outside (most machines first), then devices
  const ids = o.identities;
  assert.deepEqual(ids.map((i) => i.kind), ['master', 'outside', 'outside', 'outside', 'device']);
  const [master, carol] = ids;
  assert.equal(master.id, 'master');
  assert.equal(master.name, '主控');
  assert.deepEqual(master.seenOn, ['box', 'box2']);
  assert.deepEqual([master.kindBy, master.machineId], ['key', 'master']);
  assert.match(master.identity, /^k_[0-9a-f]{16}$/);
  assert.equal(masterOnBox.identity, master.identity);
  assert.deepEqual(carol.ids.sort(), ['carol', 'carol-2']);
  assert.equal(carol.name, 'Carol', 'first non-empty name');
  assert.deepEqual(carol.seenOn, ['box', 'box2']);
  assert.equal(box2.peers.find((p) => p.id === 'carol-2').identity, carol.identity);
  const aihostId = ids.find((i) => i.id === 'aihost');
  assert.deepEqual(aihostId.seenOn, ['box2']);
  assert.equal(aihostId.lastActive, AIHOST_TS);
  assert.deepEqual(aihostId.keys, { ai: true, admin: false });
  assert.equal(aihostId.identity, aihost.identity);
  const dev = ids[ids.length - 1];
  assert.deepEqual([dev.id, dev.kindBy, dev.machineId], ['box', 'id', 'box']);
});

test('overview: activity=0 skips the last-active lookups; identical requests share one run', async () => {
  const [a, b] = await Promise.all([api('GET', '/api/overview?activity=0'), api('GET', '/api/overview?activity=0')]);
  assert.equal(a.status, 200);
  assert.equal(a.json.generatedAt, b.json.generatedAt, 'one run for both');
  const box2 = a.json.machines.find((m) => m.id === 'box2');
  assert.ok(box2.peers.every((p) => p.lastActive === null));
});

test('overview: a reload sent after a save never joins a run that started before it', async () => {
  // a server of its own with a long per-machine limit: the first run must outlast the save
  const srv2 = await startUiServer({ port: testPort(1), overviewTimeoutMs: 8000 });
  const api2 = (method, p, opts) => call(srv2, method, p, opts);
  const slow = path.join(boxDir, 'fake-slow-ms');
  let a;
  try {
    assert.equal((await api2('POST', '/api/unlock', { body: { passphrase: PASS } })).status, 200);
    const dave = await api2('PUT', '/api/machines/box/peers/dave', { body: { name: 'Dave', keys: { ai: aiKey(20, 'dave') }, caps: 'readonly' } });
    assert.equal(dave.status, 200, dave.text);
    fs.writeFileSync(slow, '1500');
    // e.g. a drawer was opened: a run for box starts and reads the list before the save
    a = api2('GET', '/api/overview?id=box&activity=0');
    await sleep(200);
    fs.rmSync(slow);
    await sleep(1500);
    const put = await api2('PUT', '/api/machines/box/peers/dave', { body: { caps: { run: 'auto' } } });
    assert.equal(put.status, 200, put.text);
    assert.equal(peersOnBox().find((p) => p.id === 'dave').caps.run, 'auto', 'stored');
    const b = await api2('GET', '/api/overview?id=box&activity=0');   // the reload after the save
    const ra = await a;
    assert.equal(ra.status, 200, ra.text);
    assert.equal(b.status, 200, b.text);
    assert.notEqual(b.json.generatedAt, ra.json.generatedAt, 'a run of its own');
    assert.equal(ra.json.machines[0].peers.find((p) => p.id === 'dave').caps.run, 'deny', 'the earlier run read before the save');
    assert.equal(b.json.machines[0].peers.find((p) => p.id === 'dave').caps.run, 'auto', 'shows the saved value');
  } finally {
    fs.rmSync(slow, { force: true });
    await a?.catch(() => {});
    await api2('DELETE', '/api/machines/box/peers/dave');
    await srv2.close();
  }
});

test('overview: after a lock and a quick unlock, a request does not join the run from before the lock', async () => {
  const srv2 = await startUiServer({ port: testPort(1), overviewTimeoutMs: 8000 });
  const api2 = (method, p, opts) => call(srv2, method, p, opts);
  const slow = path.join(boxDir, 'fake-slow-ms');
  let a;
  try {
    assert.equal((await api2('POST', '/api/unlock', { body: { passphrase: PASS } })).status, 200);
    fs.writeFileSync(slow, '1500');
    a = api2('GET', '/api/overview?id=box&activity=0');
    await sleep(150);
    await api2('POST', '/api/lock');
    assert.equal((await api2('POST', '/api/unlock', { body: { passphrase: PASS } })).status, 200);
    const b = api2('GET', '/api/overview?id=box&activity=0');
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.status, 423, 'the run from before the lock');
    assert.equal(rb.status, 200, rb.text);
    assert.equal((await api2('GET', '/api/state')).json.locked, false);
  } finally {
    fs.rmSync(slow, { force: true });
    await a?.catch(() => {});
    await srv2.close();
  }
});

test('sameSecret: equal non-empty strings only', () => {
  assert.equal(sameSecret('ab'.repeat(32), 'ab'.repeat(32)), true);
  assert.equal(sameSecret('ab'.repeat(32), 'ab'.repeat(31) + 'ac'), false);
  assert.equal(sameSecret('ab', 'abc'), false);
  assert.equal(sameSecret('', ''), false);
  assert.equal(sameSecret(undefined, undefined), false);
});

test('overview: a slow machine times out, the others stay intact, its last good copy comes as stale', async () => {
  const slow = path.join(box2Dir, 'fake-slow-ms');
  fs.writeFileSync(slow, String(OVERVIEW_LIMIT_MS * 3));
  try {
    const t0 = Date.now();
    const r = await api('GET', '/api/overview');
    assert.equal(r.status, 200, r.text);
    assert.ok(Date.now() - t0 < OVERVIEW_LIMIT_MS * 2.5, 'bounded by the per-machine limit');
    const o = r.json;
    assert.equal(o.partial, true);
    assert.equal(o.machines.find((m) => m.id === 'box').ok, true);
    const box2 = o.machines.find((m) => m.id === 'box2');
    assert.equal(box2.ok, false);
    assert.equal(box2.error.code, 'timeout');
    assert.equal(box2.peers, null);
    assert.ok(box2.ms >= OVERVIEW_LIMIT_MS - 50);
    const before = firstOverview.machines.find((m) => m.id === 'box2');
    assert.ok(box2.stale, 'last good copy');
    assert.ok(Date.parse(box2.stale.fetchedAt) >= Date.parse(before.fetchedAt));
    assert.deepEqual(box2.stale.peers.map((p) => p.id), before.peers.map((p) => p.id));
    assert.equal(box2.stale.peers.find((p) => p.id === 'aihost').kind, 'outside');
    assert.deepEqual(box2.stale.selfPeers, ['master']);
    // identities still include what only box2 knows
    assert.ok(o.identities.some((i) => i.id === 'aihost'));

    // ?id=: just that machine, identities complete (box2 from its last good copy)
    const one = await api('GET', '/api/overview?id=box&activity=0');
    assert.equal(one.status, 200);
    assert.deepEqual(one.json.machines.map((m) => m.id), ['box']);
    assert.equal(one.json.partial, false);
    assert.deepEqual(one.json.identities.map((i) => i.identity).sort(), o.identities.map((i) => i.identity).sort());
  } finally {
    fs.rmSync(slow, { force: true });
  }
});

test('overview: unknown or invalid id', async () => {
  const r = await api('GET', '/api/overview?id=nope');
  assert.equal(r.status, 404);
  assert.equal(r.json.code, 'not_found');
  assert.equal((await api('GET', '/api/overview?id=Bad!')).status, 400);
  assert.equal((await api('POST', '/api/overview')).status, 405);
});

test('passive=1: does not move the auto-lock time', async () => {
  const lockAt = (await api('GET', '/api/state')).json.lockAt;
  await sleep(30);
  assert.equal((await api('GET', '/api/overview?passive=1&activity=0&id=box')).status, 200);
  assert.equal((await api('GET', '/api/machines/box/logs?passive=1&limit=1')).status, 200);
  assert.equal((await api('GET', '/api/state')).json.lockAt, lockAt);
  await sleep(30);
  assert.equal((await api('GET', '/api/overview?activity=0&id=box')).status, 200);
  assert.ok((await api('GET', '/api/state')).json.lockAt > lockAt, 'a click does');
});

test('passive=1: past lockMs the answer is 423 and the key is locked', async () => {
  const s = await startUiServer({ port: testPort(1), lockMs: 1500 });
  try {
    assert.equal((await call(s, 'POST', '/api/unlock', { body: { passphrase: PASS } })).status, 200);
    const t0 = Date.now();
    assert.equal((await call(s, 'GET', '/api/machines/box/logs?passive=1&limit=1')).status, 200);
    assert.equal((await call(s, 'GET', '/api/overview?passive=1&activity=0&id=box')).status, 200);
    await sleep(Math.max(0, 1600 - (Date.now() - t0)));
    const r = await call(s, 'GET', '/api/overview?passive=1&id=box');
    assert.equal(r.status, 423);
    assert.equal(r.json.code, 'locked');
    assert.equal((await call(s, 'GET', '/api/state')).json.locked, true);
  } finally {
    await s.close();
  }
});

// ---- code tables (pure) ----

test('classifyConn and connHost', () => {
  const cases = [
    ['ssh: connect to host 192.0.2.1 port 22: Connection timed out', 'timeout'],
    ['ssh: connect to host 127.0.0.1 port 1: Connection refused', 'refused'],
    ['ssh: Could not resolve hostname nope.invalid: Name or service not known', 'dns'],
    ['ssh: connect to host 10.0.0.9 port 22: No route to host', 'no_route'],
    ['alice@10.0.0.9: Permission denied (publickey).', 'auth'],
    ['Host key verification failed.', 'hostkey'],
    ['WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!', 'hostkey'],
    ['Connection closed by UNKNOWN port 65535', 'jump'],
    ['channel 0: open failed: connect failed: stdio forwarding failed', 'jump'],
    ['kex_exchange_identification: read: Connection reset by peer', 'closed'],
    ['Connection closed by 10.0.0.9 port 22', 'closed'],
    ['hello on x ended (exit 127) without a reply: bash: bunshin: command not found', 'no_bunshin'],
    ["'bunshin' is not recognized as an internal or external command", 'no_bunshin'],
    ['Timed out after 6000 ms waiting for hello reply from x', 'timeout'],
    ['something else', 'unknown'],
  ];
  for (const [text, code] of cases) assert.equal(classifyConn(text), code, text);
  assert.equal(classifyConn(''), null);
  assert.equal(classifyConn(null), null);
  assert.equal(connHost('ssh: connect to host 192.0.2.1 port 2222: Connection refused'), '192.0.2.1:2222');
  assert.equal(connHost('ssh: Could not resolve hostname nope.invalid: Name or service not known'), 'nope.invalid');
  assert.equal(connHost('Connection closed by UNKNOWN port 65535', 'alice@10.0.0.9:22'), 'alice@10.0.0.9:22');
  assert.equal(connHost('x'), null);
});

test('gateReason: gate messages to reasons', () => {
  const P = -32602;
  const cases = [
    [{ code: -32001, message: 'manage is not granted' }, { reason: 'no_manage' }],
    [{ code: -32601, message: 'Method not found: peers.x' }, { reason: 'too_old' }],
    [{ code: P, message: 'This change would leave no peer able to manage this machine; pass force:true to do it anyway.' }, { reason: 'last_manager' }],
    [{ code: P, message: 'master is the last peer that can manage this machine; pass force:true to remove it anyway.' }, { reason: 'last_manager' }],
    [{ code: P, message: 'No peer "bob" on this machine' }, { reason: 'unknown_peer' }],
    [{ code: P, message: 'That key is already used by peer alice' }, { reason: 'key_in_use', detail: { peer: 'alice' } }],
    [{ code: P, message: 'keys.ai must be an OpenSSH ssh-ed25519 public key line' }, { reason: 'bad_key' }],
    [{ code: P, message: 'keys.ai and keys.admin must be different keys' }, { reason: 'bad_key' }],
    [{ code: P, message: 'Peer bob needs keys.ai or keys.admin' }, { reason: 'bad_key' }],
    [{ code: P, message: 'Unknown key kind "x"' }, { reason: 'bad_key' }],
    [{ code: P, message: 'Invalid peer id "Bad": use 1-32 chars' }, { reason: 'bad_id' }],
    [{ code: P, message: 'Invalid time for expires: soon' }, { reason: 'bad_time' }],
    [{ code: P, message: 'paths.write must be an array of paths' }, { reason: 'bad_path' }],
    [{ code: P, message: 'Unknown capability "fly"' }, { reason: 'bad_value' }],
    [{ code: -32002, message: 'The desktop helper could not be changed' }, {}],
  ];
  for (const [err, want] of cases) assert.deepEqual(gateReason(err), want, err.message);
});

test('logReasonCode: audit errors to reason codes', () => {
  const cases = [
    [null, null], ['', null], [undefined, null],
    ['access for bob is suspended', 'suspended'],
    ['Access to box for bob expired at 2026-12-01 10:00', 'expired'],
    ['run grant for bob expired at 2026-12-01 10:00', 'expired'],
    ['Permission denied on box: screen is not supported on linux.', 'not_supported'],
    ['Permission denied on box: run is not granted to bob.', 'not_granted'],
    ['unknown peer', 'unknown_peer'],
    ['bob is not allowed on box (no such peer in its permission list).', 'unknown_peer'],
    ['/etc/shadow is a protected path on this machine (system); bunshin file tools cannot access it.', 'protected_path'],
    ['\\\\.\\PhysicalDrive0 is a Windows device path; bunshin file tools accept drive paths', 'protected_path'],
    ['/srv/x is outside the write paths allowed for bob (/data).', 'path_not_allowed'],
    ['This action needs confirmation at box but nobody is there to confirm. Ask the user', 'no_one_to_confirm'],
    ['Nobody confirmed this screen request at box within 60 s, so it was denied.', 'confirm_timeout'],
    ['The user at box denied this screen request.', 'confirm_denied'],
    ['exit code 2', 'failed'],
  ];
  for (const [error, want] of cases) assert.equal(logReasonCode(error), want, String(error));
});

test('router: methods, unknown paths, bodies', async () => {
  assert.equal((await api('POST', '/api/machines/box/policy')).status, 405);
  assert.equal((await api('GET', '/api/nope')).status, 404);
  const notJson = await api('PUT', '/api/machines/box/notes', { body: '{oops' });
  assert.equal(notJson.status, 400);
  const wrongType = await api('PUT', '/api/machines/box/notes', { body: '{"content":"x"}', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(wrongType.status, 415);
  const arr = await api('PUT', '/api/machines/box/notes', { body: '[1]' });
  assert.equal(arr.status, 400);
});

test('push: input validated before anything runs', async () => {
  const badId = await api('POST', '/api/push', { body: { id: 'Bad Id', ssh: 'alice@192.0.2.20' } });
  assert.equal(badId.status, 400);
  const exists = await api('POST', '/api/push', { body: { id: 'box', ssh: 'alice@192.0.2.20' } });
  assert.equal(exists.status, 409);
  const badHost = await api('POST', '/api/push', { body: { id: 'newbox', ssh: 'alice@-oProxyCommand=x' } });
  assert.equal(badHost.status, 400);
  const badGrant = await api('POST', '/api/push', { body: { id: 'newbox', ssh: 'alice@192.0.2.20', grants: ['bob:root'] } });
  assert.equal(badGrant.status, 400);
});

test('push: progress lines are streamed, a failure ends with @@error', async () => {
  const r = await api('POST', '/api/push', { body: { id: 'newbox', name: '新机器', ssh: 'alice@192.0.2.1' } });
  if (r.status === 501) return; // push module not in this build
  assert.equal(r.status, 200, r.text);
  assert.match(r.headers['content-type'], /text\/plain/);
  const lines = r.text.trim().split('\n');
  assert.ok(lines.length >= 2, r.text);
  assert.ok(!lines[0].startsWith('@@'), 'progress comes first');
  const last = lines[lines.length - 1];
  assert.match(last, /^@@error /);
  const res = JSON.parse(last.slice('@@error '.length));
  assert.equal(res.ok, false);
  assert.match(res.error, /connect|refused/i);
  assert.equal(res.code, 'refused');
  assert.equal(res.step, 1);
  assert.equal(cs.getMachine('newbox'), null);
});

test('pushReason: known push failures to reasons the page explains itself', () => {
  assert.deepEqual(pushReason('The target did not run a POSIX shell (no output). Windows targets: use a pairing code (`bunshin pair create`).'), { reason: 'push_not_posix' });
  assert.deepEqual(pushReason('Unsupported target OS "FreeBSD" (Linux and macOS only)'), { reason: 'push_os', detail: { os: 'FreeBSD' } });
  assert.deepEqual(pushReason('Only 120 MB free in /home/bob on the target; bunshin needs about 500 MB.'), { reason: 'push_space', detail: { mb: 120 } });
  assert.deepEqual(pushReason('The target has neither Node.js >= 20 nor curl/wget to download it.'), { reason: 'push_no_node' });
  assert.deepEqual(pushReason('--grant x:full: unknown peer "x"; only identities …'), { reason: 'push_grant_peer', detail: { peer: 'x' } });
  assert.deepEqual(pushReason('Remote install failed (exit 2): tar: bad'), { reason: 'push_install' });
  assert.equal(pushReason('something else'), null);
});

test('forwards: start, list, stop through the forward manager', async () => {
  const l = await api('GET', '/api/forwards');
  if (!l.json.available) return; // forward module not in this build
  const s = await api('POST', '/api/forwards', { body: { machine: 'box', remotePort: 8888, localPort: testPort(2) || undefined } });
  assert.equal(s.status, 200, s.text);
  assert.ok(s.json.localPort > 0);
  const list = await api('GET', '/api/forwards');
  assert.deepEqual(list.json.forwards.map((f) => [f.machine, f.remotePort, f.localPort]), [['box', 8888, s.json.localPort]]);
  const off = await api('DELETE', `/api/forwards/${s.json.localPort}`);
  assert.equal(off.status, 200);
  assert.deepEqual((await api('GET', '/api/forwards')).json.forwards, []);
  const dead = await api('POST', '/api/forwards', { body: { machine: 'dead', remotePort: 8888, localPort: testPort(2) || undefined } });
  assert.equal(dead.status, 400);
  assert.match(dead.json.error, /dead/);
});

test('forwards: list, validation, stop unknown', async () => {
  const l = await api('GET', '/api/forwards');
  assert.equal(l.status, 200);
  if (!l.json.available) return; // forward module not in this build
  assert.deepEqual(l.json.forwards, []);
  assert.equal((await api('POST', '/api/forwards', { body: { machine: 'box', remotePort: 0 } })).status, 400);
  assert.equal((await api('POST', '/api/forwards', { body: { machine: 'nope', remotePort: 80 } })).status, 404);
  assert.equal((await api('DELETE', '/api/forwards/40000')).status, 404);
});

test('backup downloads a gzip of the client home without keys', async () => {
  const r = await api('POST', '/api/backup');
  if (r.status === 501) return; // backup module not in this build
  assert.equal(r.status, 200, r.text);
  assert.match(r.headers['content-disposition'], /attachment; filename="bunshin-backup-.*\.gz"/);
  const obj = JSON.parse(zlib.gunzipSync(r.buf).toString('utf8'));
  const names = Object.keys(obj.files || {});
  assert.ok(names.some((n) => n.endsWith('machines.json')), names.join(','));
  assert.ok(!names.some((n) => /keys\//.test(n)), 'no keys in the backup');
});

test('restore: dry run writes nothing; differing files need overwrite', async () => {
  const probe = path.join(env.bhome, 'ui-restore-probe.txt');
  fs.writeFileSync(probe, 'before');
  const b = await api('POST', '/api/backup');
  if (b.status === 501) return; // backup module not in this build
  const data = b.buf.toString('base64');
  fs.writeFileSync(probe, 'changed');

  const dry = await api('POST', '/api/restore', { body: { data, dryRun: true } });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.withKeys, false);
  assert.equal(dry.json.needsPassphrase, false);
  assert.ok(Date.parse(dry.json.created) > 0);
  const f = dry.json.files.find((x) => x.rel === 'home/ui-restore-probe.txt');
  assert.equal(f.state, 'differs');
  const c = dry.json.counts;
  assert.equal(c.new + c.same + c.differs, dry.json.files.length);
  assert.equal(fs.readFileSync(probe, 'utf8'), 'changed', 'dry run wrote nothing');

  const refused = await api('POST', '/api/restore', { body: { data, dryRun: false } });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.code, 'conflicts');
  assert.ok(refused.json.detail.conflicts.includes('home/ui-restore-probe.txt'));
  assert.equal(fs.readFileSync(probe, 'utf8'), 'changed');

  const ok = await api('POST', '/api/restore', { body: { data, dryRun: false, overwrite: true } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.dryRun, false);
  assert.ok(ok.json.written.includes('home/ui-restore-probe.txt'));
  assert.equal(fs.readFileSync(probe, 'utf8'), 'before');
  fs.rmSync(probe, { force: true });

  const bad = await api('POST', '/api/restore', { body: { data: Buffer.from('not a backup').toString('base64'), dryRun: true } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'bad_backup');
  const notOurs = await api('POST', '/api/restore', { body: { data: zlib.gzipSync('{"format":"x"}').toString('base64'), dryRun: true } });
  assert.equal(notOurs.status, 400);
  assert.equal(notOurs.json.code, 'bad_backup');
  assert.equal((await api('POST', '/api/restore', { body: {} })).status, 400);
  // a small file that unpacks to more than the limit is refused before anything reads it
  const bomb = zlib.gzipSync(Buffer.alloc(65 * 1024 * 1024 + 1), { level: 9 });
  assert.ok(bomb.length < 1024 * 1024);
  const big = await api('POST', '/api/restore', { body: { data: bomb.toString('base64'), dryRun: true } });
  assert.equal(big.status, 400, big.text);
  assert.equal(big.json.code, 'bad_backup');
});

test('restore: an encrypted backup needs its passphrase for the dry run', async () => {
  const { mod } = await import('../src/ops/backup.js').then((m) => ({ mod: m }), () => ({ mod: null }));
  if (!mod?.createBackup) return;
  const file = path.join(env.root, 'enc-backup.json.gz');
  mod.createBackup(file, { withKeys: true, passphrase: PASS });
  const data = fs.readFileSync(file).toString('base64');
  const noPass = await api('POST', '/api/restore', { body: { data, dryRun: true } });
  assert.equal(noPass.status, 200, noPass.text);
  assert.deepEqual([noPass.json.needsPassphrase, noPass.json.counts, noPass.json.files, noPass.json.withKeys], [true, null, null, true]);
  const wrong = await api('POST', '/api/restore', { body: { data, dryRun: true, passphrase: 'nope' } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.code, 'bad_passphrase');
  const right = await api('POST', '/api/restore', { body: { data, dryRun: true, passphrase: PASS } });
  assert.equal(right.status, 200, right.text);
  assert.equal(right.json.needsPassphrase, false);
  assert.ok(right.json.files.some((x) => x.rel === 'home/keys/admin.pem' && x.state === 'same'));
});

test('update: local facts without network; rollback without a previous version; remote update errors', async () => {
  const u = await api('GET', '/api/update');
  assert.equal(u.status, 200, u.text);
  assert.match(u.json.version, /^\d+\.\d+\.\d+/);
  assert.equal(u.json.canRollback, false);
  assert.equal(u.json.previousVersion, null);
  assert.equal(u.json.latest, null);
  const rb = await api('POST', '/api/update/rollback');
  assert.equal(rb.status, 409, rb.text);
  assert.equal(rb.json.code, 'failed');
  const dead = await api('POST', '/api/machines/dead/update');
  assert.equal(dead.status, 200);
  const last = dead.text.trim().split('\n').pop();
  assert.match(last, /^@@error /);
  const e = JSON.parse(last.slice('@@error '.length));
  assert.equal(e.code, 'unreachable');
  assert.equal(e.net, 'refused');
  assert.equal((await api('POST', '/api/machines/nope/update')).status, 404);
});

test('remove machine only touches machines.json', async () => {
  const r = await api('POST', '/api/machines/dead/remove');
  assert.equal(r.status, 200);
  assert.equal(cs.getMachine('dead'), null);
  assert.equal((await api('POST', '/api/machines/dead/remove')).status, 404);
});

test('lock: back to 423', async () => {
  const r = await api('POST', '/api/lock');
  assert.equal(r.json.locked, true);
  assert.equal((await api('GET', '/api/machines/box/policy')).status, 423);
  const hb = await api('POST', '/api/heartbeat');
  assert.equal(hb.json.locked, true);
  // the check for updates is the one outbound request: only when unlocked
  assert.equal((await api('GET', '/api/update?check=1')).status, 423);
  assert.equal((await api('GET', '/api/update')).status, 200);
  assert.equal((await api('POST', '/api/update/rollback')).status, 423);
  assert.equal((await api('POST', '/api/restore', { body: { data: 'eA==' } })).status, 423);
});

test('lock drops the last good copies', async () => {
  assert.equal((await api('POST', '/api/unlock', { body: { passphrase: PASS } })).status, 200);
  fs.writeFileSync(path.join(box2Dir, 'fake-slow-ms'), String(OVERVIEW_LIMIT_MS * 3));
  try {
    const r = await api('GET', '/api/overview?id=box2&activity=0');
    assert.equal(r.status, 200);
    assert.equal(r.json.machines[0].ok, false);
    assert.equal(r.json.machines[0].stale, undefined, 'nothing kept across the lock');
  } finally {
    fs.rmSync(path.join(box2Dir, 'fake-slow-ms'), { force: true });
    await api('POST', '/api/lock');
  }
});

test('settings and machine management endpoints share token, origin and unlock guards', async () => {
  const routes = [
    ['POST', '/api/backup'], ['POST', '/api/uninstall'], ['POST', '/api/admin-key'],
    ['POST', '/api/machines'], ['PUT', '/api/machines/box/routes'], ['GET', '/api/machines/box/jobs'],
    ['GET', '/api/gateway-logs'], ['POST', '/api/pair'], ['GET', '/api/pair'], ['DELETE', '/api/pair/bad'],
    // removing a machine from the list and port forwards change state like the others
    ['POST', '/api/machines/box/remove'], ['POST', '/api/forwards'], ['DELETE', '/api/forwards/40000'],
  ];
  for (const [method, url] of routes) {
    assert.equal((await api(method, url, { token: null })).status, 401, url);
    assert.equal((await api(method, url, { headers: { Origin: 'https://example.invalid' } })).status, 403, url);
    assert.equal((await api(method, url)).status, 423, url);
  }
  assert.equal((await api('POST', '/api/setup/passphrase', { token: null })).status, 401);
  assert.ok(cs.getMachine('box'), 'a locked remove changes nothing');
  assert.equal((await api('GET', '/api/forwards')).status, 200, 'listing forwards needs no unlock');
  await api('POST', '/api/unlock', { body: { passphrase: PASS } });
});

test('via routes are validated, persisted, editable, and receive extra overview time', async () => {
  const body = { id: 'routed', routes: [{ host: '192.0.2.10', via: 'box2' }] };
  const saved = await api('POST', '/api/machines', { body });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.json.machine.routes, [{ host: '192.0.2.10', port: 22, via: 'box2' }]);
  assert.equal((await api('POST', '/api/machines', { body })).status, 409);
  for (const route of [{ via: 'missing' }, { via: 'box2', jump: 'relay' }, { via: 'routed' }]) {
    const r = await api('PUT', '/api/machines/routed/routes', { body: { routes: [{ host: 'host', ...route }] } });
    assert.equal(r.json.code, 'bad_request');
  }
  const small = await startUiServer({ port: testPort(1), overviewTimeoutMs: 1 });
  try {
    await call(small, 'POST', '/api/unlock', { body: { passphrase: PASS } });
    const routed = await call(small, 'GET', '/api/overview?id=routed&activity=0');
    assert.equal(routed.json.machines[0].ok, true, routed.text);
    const direct = await call(small, 'GET', '/api/overview?id=box&activity=0');
    assert.equal(direct.json.machines[0].error.code, 'timeout');
  } finally { await small.close(); }
  const changed = await api('PUT', '/api/machines/routed/routes', { body: { routes: [{ host: 'host' }] } });
  assert.equal(changed.json.machine.routes[0].via, undefined);
  await api('POST', '/api/machines/routed/remove');
});

test('pair create, list, cancel through the self gate for both code kinds', async (t) => {
  t.mock.method(os, 'networkInterfaces', () => ({ lan: [{ address: '192.0.2.19', family: 'IPv4', internal: false }] }));
  const dir = path.join(process.env.UI_FAKE_ROOT, '192.0.2.19');
  inGate(dir, () => {
    gs.initGate({ id: 'master', os: 'linux' });
    gs.upsertPeer({ id: 'master', keys: own, caps: 'full+manage' });
  });
  cs.upsertMachine({ id: 'master', hostKey: aliceAi, routes: [{ host: '192.0.2.19' }] });
  const { decodeCode } = await import('../src/core/pairing.js');
  try {
    for (const kind of ['accessor', 'join']) {
      const r = await api('POST', '/api/pair', { body: { kind, baseUrl: 'https://example.invalid/install' } });
      assert.equal(r.status, 200, r.text);
      const decoded = decodeCode(r.json.code);
      assert.equal(decoded.kind, kind);
      assert.equal(Boolean(decoded.m.keys), kind === 'join');
      for (const k of ['offline', 'linux', 'windows', 'join']) assert.ok(r.json.commands[k].includes(r.json.code));
      assert.match(r.json.commands.linux, /example\.invalid/);
      const list = await api('GET', '/api/pair');
      assert.equal(list.json.pairs[0].token, decoded.t);
      assert.equal(list.json.pairs[0].kind, kind);
      assert.equal(list.json.pairs[0].seedB64, undefined);
      assert.equal((await api('DELETE', '/api/pair/' + decoded.t)).json.ok, true);
      assert.deepEqual((await api('GET', '/api/pair')).json.pairs, []);
    }
    assert.equal((await api('POST', '/api/pair', { body: { kind: 'other' } })).status, 400);
    assert.equal((await api('DELETE', '/api/pair/invalid')).status, 400);
  } finally { cs.removeMachine('master'); }
});

test('features report gate support, application results, and helper failures', async () => {
  const policy = await api('GET', '/api/machines/box/policy');
  assert.equal(policy.json.info.featureSupport.desktopElevated, false);
  assert.equal(policy.json.info.featureSupport.autoUpdate, true);
  const ok = await api('PUT', '/api/machines/box/features', { body: { notify: true } });
  assert.deepEqual(ok.json.applied, {});
  const marker = path.join(boxDir, 'fake-apply-error');
  fs.writeFileSync(marker, '');
  try {
    const fail = await api('PUT', '/api/machines/box/features', { body: { desktopElevated: true } });
    assert.equal(fail.json.code, 'E_APPLY');
  } finally { fs.unlinkSync(marker); }
});

test('explicit includeSelf suspends the caller and reports the gate kept list', async () => {
  const r = await api('POST', '/api/machines/box/suspend-all', { body: { includeSelf: true } });
  assert.deepEqual(r.json.kept, []);
  assert.equal(peersOnBox().find((p) => p.id === 'master').suspended, true);
  inGate(boxDir, () => gs.upsertPeer({ id: 'master', suspended: false }));
});

test('gateway log filters and unknown job states', async () => {
  const { appendGatewayLog } = await import('../src/core/log.js');
  appendGatewayLog({ tool: 'test', machine: 'box', ok: false, summary: 'example' });
  const log = await api('GET', '/api/gateway-logs?machine=box&tool=test&errors=1&since=1d');
  assert.equal(log.json.entries[0].summary, 'example');
  assert.equal((await api('GET', '/api/gateway-logs?since=invalid')).status, 400);
  const jobs = await api('GET', '/api/machines/box/jobs');
  assert.equal(jobs.status, 200, jobs.text);
  assert.equal(jobs.json.jobs[0].state, 'unknown');
});

test('private-key backup requires a fresh passphrase and can be previewed', async () => {
  for (const [body, status] of [[{ withKeys: true }, 400], [{ withKeys: true, passphrase: 'incorrect' }, 403]]) {
    assert.equal((await api('POST', '/api/backup', { body })).status, status);
  }
  const r = await api('POST', '/api/backup', { body: { withKeys: true, passphrase: PASS } });
  assert.equal(r.status, 200, r.text);
  const preview = await api('POST', '/api/restore', { body: { data: r.buf.toString('base64'), passphrase: PASS } });
  assert.equal(preview.json.withKeys, true);
});

test('update reports the local last check and an active installer lock without fetching', async () => {
  const { updateLockFile } = await import('../src/ops/update.js');
  const { updateStateFile } = await import('../src/ops/autoupdate.js');
  fs.mkdirSync(env.gate, { recursive: true });
  const checked = Date.now();
  fs.writeFileSync(updateStateFile(), JSON.stringify({ checked }));
  assert.equal((await api('GET', '/api/update')).json.lastAutoCheck, new Date(checked).toISOString());
  fs.mkdirSync(env.broot, { recursive: true });
  fs.writeFileSync(updateLockFile(), String(process.pid));
  try {
    const r = await api('POST', '/api/update');
    assert.match(r.text, /@@error .*"code":"failed"/);
  } finally { fs.unlinkSync(updateLockFile()); }
});

test('setup creates a missing key once and reports each registration or recovery command', async () => {
  // Separate client home and gate. Keep the main suite's keys, pins and peers intact.
  const prior = { ...process.env };
  const temp = setupTempEnv('bt-ui-key-');
  const s = await startUiServer({ port: testPort(1) });
  try {
    const { initWithoutAdmin } = await import('../src/ops/init.js');
    initWithoutAdmin({ id: 'late' });
    gs.initGate({ id: 'late' });
    gs.upsertPeer({ id: 'late', keys: cs.readClientKeys(), caps: 'full+manage' });
    cs.upsertMachine({ id: 'present', routes: [{ host: '192.0.2.10' }] });
    cs.upsertMachine({ id: 'offline', routes: [{ host: '192.0.2.1' }] });
    const before = await call(s, 'GET', '/api/state');
    assert.equal(before.json.hasAdminKey, false);
    assert.equal(before.json.gateAccess, 'ok');
    const setup = await call(s, 'POST', '/api/setup/passphrase', { body: { passphrase: PASS } });
    assert.equal(setup.status, 200, setup.text);
    assert.equal(setup.json.self.state, 'updated');
    assert.deepEqual(setup.json.results.map((r) => r.state), ['present', 'failed']);
    assert.ok(setup.json.results[1].command);
    assert.equal((await call(s, 'POST', '/api/setup/passphrase', { body: { passphrase: 'other' } })).status, 409);
    assert.equal((await call(s, 'POST', '/api/admin-key')).json.self.state, 'present');
    const state = await call(s, 'GET', '/api/state');
    assert.equal(state.json.hasAdminKey, true);
    const selfDir = path.join(process.env.UI_FAKE_ROOT, '192.0.2.24');
    inGate(selfDir, () => {
      gs.initGate({ id: 'late' });
      gs.upsertPeer({ id: 'master', keys: own, caps: 'full+manage' });
    });
    cs.upsertMachine({ id: 'late', routes: [{ host: '192.0.2.24' }] });
    fs.writeFileSync(path.join(temp.gate, 'update-state.json'), JSON.stringify({ checked: 1700000000000 }));
    const policy = await call(s, 'GET', '/api/machines/late/policy');
    assert.ok(policy.json.info.fixedPaths.core.write.includes(temp.gate));
    assert.ok(policy.json.info.fixedPaths.startup.length);
    assert.equal(policy.json.info.lastAutoCheck, '2023-11-14T22:13:20.000Z');
    // A directory in place of gate.json makes open('r+') fail on root and ordinary test users.
    const gate = gs.gatePaths().gateJson;
    fs.unlinkSync(gate);
    fs.mkdirSync(gate);
    // Still configured: gateViaSelf says whether this computer is in its own machine list (then the
    // UI goes through a manage session and shows no elevation banner).
    const viaSelf = await call(s, 'GET', '/api/state');
    assert.equal(viaSelf.json.gateAccess, 'denied');
    const selfId = cs.loadConfig().machineId;
    assert.equal(viaSelf.json.gateViaSelf, Boolean(cs.getMachine(selfId)));
    fs.unlinkSync(cs.clientPaths().config);
    const denied = await call(s, 'GET', '/api/state');
    assert.equal(denied.json.gateAccess, 'denied');
    assert.equal(denied.json.gateViaSelf, false);
    assert.equal(denied.json.setupRequired, false);
  } finally {
    await s.close();
    Object.assign(process.env, prior);
    temp.cleanup();
  }
});

test('uninstall returns kept paths and locks the key', { skip: process.platform === 'win32' }, async () => {
  assert.equal((await api('POST', '/api/uninstall', { body: {} })).status, 400);
  // Keep every external MCP config path and executable inside this disposable profile.
  for (const k of ['BUNSHIN_CLAUDE_BIN', 'BUNSHIN_CLAUDE_MD', 'BUNSHIN_CLAUDE_JSON', 'BUNSHIN_CODEX_CONFIG', 'BUNSHIN_AGENTS_MD']) {
    process.env[k] = path.join(env.home, k);
  }
  const r = await api('POST', '/api/uninstall', { body: { keepData: true } });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.kept.some((item) => item.includes(env.bhome)));
  assert.equal((await api('GET', '/api/state')).json.locked, true);
});

test('policy and live probe preserve optional gate metadata and support earlier gates', async () => {
  await api('POST', '/api/unlock', { body: { passphrase: PASS } });
  const id = 'desk';
  const dir = path.join(process.env.UI_FAKE_ROOT, '192.0.2.44');
  inGate(dir, () => {
    gs.initGate({ id, os: 'windows' });
    gs.upsertPeer({ id: 'master', keys: own, caps: 'full+manage' });
  });
  cs.upsertMachine({ id, routes: [{ host: '192.0.2.44' }] });
  try {
    const file = path.join(dir, 'fake-info.json');
    for (const modern of [true, false]) {
      const desktop = { available: false, ...(modern ? { hint: 'No signed-in desktop user' } : {}) };
      const fixedPaths = { core: { read: ['R'], write: ['W'] }, startup: ['S'] };
      const lastAutoCheck = '2026-01-02T00:00:00.000Z';
      fs.writeFileSync(file, JSON.stringify({ desktop, ...(modern ? { fixedPaths, lastAutoCheck } : {}) }));
      const policy = await api('GET', '/api/machines/desk/policy');
      assert.deepEqual(policy.json.info.fixedPaths, modern ? fixedPaths : null);
      assert.equal(policy.json.info.lastAutoCheck, modern ? lastAutoCheck : null);
      assert.equal(policy.json.info.desktop.hint, desktop.hint ?? null);
      const probe = await api('GET', '/api/machines?id=desk');
      assert.equal(probe.json.machines[0].live.hello.desktop.hint, desktop.hint ?? null);
    }
  } finally { cs.removeMachine(id); }
});

test('launch codes: several valid at once, each single-use, expire after 30 s, oldest dropped past the limit', async (t) => {
  const exchange = (code, headers) => api('GET', '/launch?code=' + code, { token: null, headers });
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const done = [];
  const first = srv.api.issueLaunch(null, { onDone: () => done.push('first') });
  const second = srv.api.issueLaunch('logs');
  // A newer code (a printed link) does not break the one the window was opened with.
  assert.equal((await exchange(first, { Origin: 'https://example.invalid' })).json.code, 'bad_origin');
  assert.equal((await exchange(first, { Host: 'example.invalid' })).json.code, 'bad_host');
  const one = await exchange(first);
  assert.equal(one.status, 303);
  assert.equal(one.headers.location, '/#t=' + srv.token);
  assert.deepEqual(done, ['first'], 'the opener hears that its code was used');
  assert.equal((await exchange(first)).status, 401, 'single use');
  assert.equal((await exchange(second)).headers.location, '/#t=' + srv.token + '&p=logs');

  // 30 s: valid at 29.999 s, gone at 30 s.
  const early = srv.api.issueLaunch();
  const late = srv.api.issueLaunch();
  clock += LAUNCH_TTL_MS - 1;
  assert.equal(LAUNCH_TTL_MS, 30000);
  assert.equal((await exchange(early)).status, 303);
  clock += 1;
  assert.equal((await exchange(late)).status, 401);

  // Past the limit the oldest outstanding code is replaced by the newest.
  const codes = [];
  const dropped = [];
  for (let i = 0; i <= LAUNCH_MAX; i++) codes.push(srv.api.issueLaunch(null, { onDone: () => dropped.push(i) }));
  assert.deepEqual(dropped, [0]);
  assert.equal((await exchange(codes[0])).status, 401);
  for (const c of codes.slice(1)) assert.equal((await exchange(c)).status, 303);
  assert.equal(srv.api.takeLaunch('0'.repeat(64)), null);
  for (const bad of [undefined, null, '', 'zz', codes[1].toUpperCase()]) assert.equal(srv.api.takeLaunch(bad), null);
});

test('a used, expired or unknown launch link gets a short bilingual page under the CSP, not JSON', async () => {
  const zh = await api('GET', '/launch?code=' + 'ab'.repeat(32), { token: null, headers: { 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' } });
  assert.equal(zh.status, 401);
  assert.match(zh.headers['content-type'], /^text\/html/);
  assert.match(zh.headers['content-security-policy'], /script-src 'self'/);
  assert.match(zh.headers['content-security-policy'], /style-src 'self'/);
  assert.equal(zh.headers['cache-control'], 'no-store');
  assert.match(zh.text, /^<!DOCTYPE html>/);
  assert.match(zh.text, /<html lang="zh-CN">/);
  assert.ok(zh.text.indexOf('链接已失效') < zh.text.indexOf('This link has expired'), 'the preferred language first');
  assert.match(zh.text, /bunshin ui/);
  assert.doesNotMatch(zh.text, /<script|\sstyle=|\son[a-z]+=|<style/i);
  assert.match(zh.text, /<link rel="stylesheet" href="\/launch\.css">/);
  const en = await api('GET', '/launch', { token: null, headers: { 'Accept-Language': 'en-US,en;q=0.9' } });
  assert.match(en.text, /<html lang="en">/);
  assert.ok(en.text.indexOf('This link has expired') < en.text.indexOf('链接已失效'));
  const css = await api('GET', '/launch.css', { token: null });
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /^text\/css/);
  assert.match(css.text, /prefers-color-scheme:dark/);
  assert.match(css.text, /prefers-reduced-transparency:reduce/);
  assert.equal((await api('POST', '/launch', { token: null })).status, 405);
  assert.equal((await api('GET', '/launch.css?x', { token: null })).status, 404);
});
