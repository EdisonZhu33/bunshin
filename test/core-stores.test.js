import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { readJson, writeJsonAtomic, writeTextAtomic, ensureDir, mtimeMs } from '../src/core/store.js';
import * as gs from '../src/core/gatestore.js';
import * as cs from '../src/core/clientstore.js';
import { appendAudit, queryAudit, pruneAudit, appendGatewayLog, queryGatewayLog, pruneGatewayLog } from '../src/core/log.js';
import { keyFromSeed, loadAdminKey } from '../src/core/keys.js';
import { gateDir, homeDir, rootDir, runDir, engineDir } from '../src/core/platform.js';

const env = setupTempEnv('bt-stores-');
after(() => env.cleanup());
const posix = process.platform !== 'win32';
const mode = (p) => fs.statSync(p).mode & 0o777;
const pub = (n, c = '') => keyFromSeed(Buffer.alloc(32, n), c).publicLine;

test('platform paths follow env overrides', () => {
  assert.equal(gateDir(), env.gate);
  assert.equal(homeDir(), env.bhome);
  assert.equal(rootDir(), env.broot);
  assert.equal(runDir(), env.run);
  assert.equal(engineDir(), env.engine);
});

test('store: readJson / atomic writes / ensureDir / mtimeMs', () => {
  const f = path.join(env.root, 's', 'a.json');
  assert.deepEqual(readJson(f, { x: 1 }), { x: 1 });
  const fb = { list: [] };
  readJson(f, fb).list.push(1);
  assert.deepEqual(fb, { list: [] });
  assert.equal(mtimeMs(f), 0);
  writeJsonAtomic(f, { a: '你好' });
  assert.deepEqual(readJson(f), { a: '你好' });
  assert.ok(mtimeMs(f) > 0);
  if (posix) assert.equal(mode(f), 0o600);
  writeTextAtomic(f + '.txt', 'x', { mode: 0o644 });
  if (posix) assert.equal(mode(f + '.txt'), 0o644);
  assert.deepEqual(fs.readdirSync(path.dirname(f)).filter((n) => n.endsWith('.tmp')), []);
  fs.writeFileSync(f, '{broken');
  assert.throws(() => readJson(f, {}), (e) => e.code === 'EBADJSON');
  fs.writeFileSync(f, '﻿{"bom":true}');
  assert.deepEqual(readJson(f), { bom: true });
  const d = path.join(env.root, 's', 'deep', 'er');
  ensureDir(d, { mode: 0o700 });
  if (posix) assert.equal(mode(d), 0o700);
});

test('gatestore: initGate is idempotent', () => {
  assert.equal(gs.isGateInitialized(), false);
  assert.equal(gs.gateAccess(), 'missing');
  assert.throws(() => gs.loadGate(), (e) => e.code === 'ENOGATE');
  assert.equal(gs.loadGate({ optional: true }), null);
  const g = gs.initGate({ id: 'box', name: '实验室', os: 'windows' });
  assert.equal(g.machineId, 'box');
  assert.equal(g.features.protect, true);
  assert.equal(g.features.confirmTimeoutSec, 60);
  assert.equal(gs.gateAccess(), 'ok');
  const p = gs.gatePaths();
  for (const d of [p.dir, p.logs, p.jobs, p.pair]) {
    assert.ok(fs.statSync(d).isDirectory());
    if (posix) assert.equal(mode(d), 0o700);
  }
  assert.deepEqual(gs.loadPeers(), { version: 1, peers: [] });
  assert.match(gs.readNotes(), /PowerShell 5\.1/);
  gs.writeNotes('- custom');
  const g2 = gs.initGate();
  assert.equal(g2.created, g.created);
  assert.equal(g2.name, '实验室');
  assert.equal(gs.readNotes(), '- custom');
  assert.throws(() => gs.initGate({ id: 'Bad Id' }), /Invalid machine id/);
  // missing features get defaults on load
  const raw = readJson(p.gateJson);
  delete raw.features.auditRetentionDays;
  gs.saveGate(raw);
  assert.equal(gs.loadGate().features.auditRetentionDays, 90);
  assert.equal(gs.defaultMachineId('My-PC.example.org'), 'my-pc-example-org');
  assert.equal(gs.defaultMachineId('---'), 'machine');
});

test('gatestore: upsertPeer validation and merge', () => {
  assert.throws(() => gs.upsertPeer({ id: 'Nope!' , keys: { ai: pub(1) } }), /Invalid peer id/);
  assert.throws(() => gs.upsertPeer({ id: 'p1' }), /needs keys.ai or keys.admin/);
  assert.throws(() => gs.upsertPeer({ id: 'p1', keys: { ai: 'ssh-rsa AAAA' } }), /ssh-ed25519/);
  assert.throws(() => gs.upsertPeer({ id: 'p1', keys: { ai: pub(1) }, caps: { read: 'yes' } }), /Invalid mode/);
  assert.throws(() => gs.upsertPeer({ id: 'p1', keys: { ai: pub(1) }, caps: { fly: 'auto' } }), /Unknown capability/);
  assert.throws(() => gs.upsertPeer({ id: 'p1', keys: { ai: pub(1), admin: pub(1, 'x') } }), /different keys/);
  assert.throws(() => gs.upsertPeer({ id: 'p1', keys: { ai: pub(1) }, expires: 'soon' }), /Invalid time/);
  assert.deepEqual(gs.loadPeers().peers, []);

  const p = gs.upsertPeer({ id: 'master', keys: { ai: `  ${pub(1, 'bunshin:master:ai')}  ` }, caps: 'full' });
  assert.equal(p.name, 'master');
  assert.equal(p.keys.ai, pub(1, 'bunshin:master:ai'));
  assert.equal(p.keys.admin, null);
  assert.equal(p.caps.run, 'auto');
  assert.equal(p.caps.manage, 'deny');
  assert.equal(p.suspended, false);
  assert.ok(p.added);

  const q = gs.upsertPeer({ id: 'master', keys: { admin: pub(2) }, caps: { manage: 'auto', run: 'confirm' }, until: { write: '2026-12-04T10:00:00Z' }, paths: { read: ['/data'] }, name: '主控' });
  assert.equal(q.keys.ai, pub(1, 'bunshin:master:ai'));
  assert.equal(q.keys.admin, pub(2));
  assert.equal(q.caps.manage, 'auto');
  assert.equal(q.caps.run, 'confirm');
  assert.equal(q.caps.read, 'auto');
  assert.equal(q.until.write, '2026-12-04T10:00:00.000Z');
  assert.deepEqual(q.paths, { read: ['/data'], write: [] });
  assert.equal(q.name, '主控');
  assert.equal(q.added, p.added);

  const r = gs.upsertPeer({ id: 'master', until: { write: null }, suspended: true, expires: '2027-01-01T00:00:00Z' });
  assert.deepEqual(r.until, {});
  assert.equal(r.suspended, true);
  assert.equal(r.expires, '2027-01-01T00:00:00.000Z');
  assert.throws(() => gs.upsertPeer({ id: 'master', keys: { ai: null, admin: null } }), /needs keys/);
  // the same key may not belong to two peers
  assert.throws(() => gs.upsertPeer({ id: 'other', keys: { ai: pub(2, 'copy') } }), /already used by peer master/);
  gs.upsertPeer({ id: 'other', keys: { ai: pub(3) } });
  assert.equal(gs.getPeer('other').caps.read, 'deny');
  assert.equal(gs.loadPeers().peers.length, 2);
  assert.ok(gs.peersMtime() > 0);
  assert.equal(gs.removePeer('other'), true);
  assert.equal(gs.removePeer('other'), false);
  assert.equal(gs.getPeer('other'), null);
});

test('gatestore: gateAccess tells a missing gate from one this process may not use', { skip: !posix || process.getuid?.() === 0 }, () => {
  const p = gs.gatePaths();
  assert.equal(gs.gateAccess(), 'ok');
  const before = fs.readFileSync(p.gateJson, 'utf8');
  const mtime = fs.statSync(p.gateJson).mtimeMs;
  try {
    // the Windows case: the data directory is for administrators only
    fs.chmodSync(p.dir, 0o000);
    assert.equal(gs.isGateInitialized(), false, 'the old check calls this "no gate"');
    assert.equal(gs.gateAccess(), 'denied');
    // listable but read-only: saving would fail (temp file + rename in the directory)
    fs.chmodSync(p.dir, 0o500);
    assert.equal(gs.isGateInitialized(), true);
    assert.equal(gs.gateAccess(), 'denied');
    fs.chmodSync(p.dir, 0o700);
    // gate.json itself not writable
    fs.chmodSync(p.gateJson, 0o400);
    assert.equal(gs.gateAccess(), 'denied');
    fs.chmodSync(p.gateJson, 0o600);
    assert.equal(gs.gateAccess(), 'ok');
  } finally {
    fs.chmodSync(p.dir, 0o700);
    fs.chmodSync(p.gateJson, 0o600);
  }
  // the probe changes nothing
  assert.equal(fs.readFileSync(p.gateJson, 'utf8'), before);
  assert.equal(fs.statSync(p.gateJson).mtimeMs, mtime);
  // another gate directory: nothing there
  const saved = process.env.BUNSHIN_GATE_DIR;
  process.env.BUNSHIN_GATE_DIR = path.join(env.root, 'no-gate-here');
  try {
    assert.equal(gs.gateAccess(), 'missing');
    fs.mkdirSync(process.env.BUNSHIN_GATE_DIR);
    assert.equal(gs.gateAccess(), 'missing');
    // a file where the directory should be
    process.env.BUNSHIN_GATE_DIR = p.gateJson;
    assert.equal(gs.gateAccess(), 'missing');
  } finally {
    process.env.BUNSHIN_GATE_DIR = saved;
  }
});

test('gatestore: key lines are stored bare and compared by key', () => {
  const body = (n) => pub(n).split(' ').slice(0, 2).join(' ');
  // anything in front of the key type is refused: options would be dropped without notice
  assert.throws(() => gs.upsertPeer({ id: 'k1', keys: { ai: `command="x" ${pub(30)}` } }), /keys\.ai must start with "ssh-ed25519"/);
  assert.throws(() => gs.upsertPeer({ id: 'k1', keys: { ai: `from="192.0.2.0/24" ${pub(30, 'alice@laptop')}` } }), /without options or a host name/);
  assert.throws(() => gs.upsertPeer({ id: 'k1', keys: { admin: `gpu1.example.com ${pub(30)}` } }), /keys\.admin must start with "ssh-ed25519"/);
  assert.throws(() => gs.upsertPeer({ id: 'k1', keys: { ai: 'ssh-rsa AAAA' } }), /must be an OpenSSH ssh-ed25519 public key line/);
  assert.throws(() => gs.upsertPeer({ id: 'k1', keys: { ai: 42 } }), /must be an OpenSSH ssh-ed25519 public key line/);
  assert.equal(gs.getPeer('k1'), null);
  // stored form: type, key, comment (blanks collapsed, a comment with blanks kept)
  const a = gs.upsertPeer({ id: 'k1', keys: { ai: `\t${body(30)}   alice's   laptop \n` } });
  assert.equal(a.keys.ai, `${body(30)} alice's laptop`);
  assert.equal(gs.upsertPeer({ id: 'k2', keys: { ai: body(31) } }).keys.ai, body(31));
  // two spellings of one key are the same key
  assert.throws(() => gs.upsertPeer({ id: 'k3', keys: { ai: `${body(30)} another comment` } }), /already used by peer k1/);
  assert.throws(() => gs.upsertPeer({ id: 'k3', keys: { admin: `  ${body(31)}` } }), /already used by peer k2/);
  assert.throws(() => gs.upsertPeer({ id: 'k2', keys: { admin: `${body(31)} admin` } }), /different keys/);

  // A list written by an earlier version may hold a prefixed line. It stays editable: the
  // value sent back unchanged is kept, and it still counts as that key for the duplicate check.
  const legacy = `from="192.0.2.0/24" ${pub(32, 'old')}`;
  const data = gs.loadPeers();
  data.peers.push({ id: 'old', name: 'old', keys: { ai: legacy, admin: null }, caps: {}, until: {}, expires: null, paths: { read: [], write: [] }, suspended: false, note: '' });
  gs.savePeers(data);
  const edited = gs.upsertPeer({ ...gs.getPeer('old'), note: 'edited', suspended: true });
  assert.equal(edited.keys.ai, legacy);
  assert.equal(edited.note, 'edited');
  assert.equal(gs.upsertPeer({ id: 'old', keys: { ai: legacy }, name: 'renamed' }).name, 'renamed');
  assert.throws(() => gs.upsertPeer({ id: 'k3', keys: { ai: pub(32) } }), /already used by peer old/);
  // changing the value holds it to the rule
  assert.throws(() => gs.upsertPeer({ id: 'old', keys: { ai: `from="198.51.100.0/24" ${pub(32, 'old')}` } }), /must start with "ssh-ed25519"/);
  assert.equal(gs.upsertPeer({ id: 'old', keys: { ai: pub(32, 'old') } }).keys.ai, pub(32, 'old'));
  for (const id of ['k1', 'k2', 'old']) gs.removePeer(id);
});

test('gatestore: a duplicate left by an earlier version does not block edits', () => {
  // An earlier version compared whole lines, so a prefixed line hid a duplicate: alice and
  // dave hold one key, and so do eve's own ai and admin lines.
  const key = pub(40, 'shared');
  const own = pub(41);
  const rec = (id, keys) => ({ id, name: id, keys, caps: {}, until: {}, expires: null, paths: { read: [], write: [] }, suspended: false, note: '' });
  const data = gs.loadPeers();
  data.peers.push(
    rec('alice', { ai: key, admin: null }),
    rec('dave', { ai: `from="192.0.2.0/24" ${key}`, admin: null }),
    rec('eve', { ai: `from="198.51.100.0/24" ${own}`, admin: own }),
  );
  gs.savePeers(data);
  // suspend, change caps, save the unchanged record with one more field changed: all accepted
  assert.equal(gs.upsertPeer({ id: 'dave', suspended: true }).suspended, true);
  assert.equal(gs.upsertPeer({ id: 'alice', caps: 'none' }).caps.run, 'deny');
  assert.equal(gs.upsertPeer({ ...gs.getPeer('alice'), note: 'n1' }).note, 'n1');
  assert.equal(gs.upsertPeer({ ...gs.getPeer('dave'), suspended: false }).suspended, false);
  assert.equal(gs.upsertPeer({ ...gs.getPeer('eve'), note: 'n2' }).note, 'n2');
  assert.equal(gs.upsertPeer({ id: 'eve', suspended: true, keys: { admin: own } }).suspended, true);
  // removing one of eve's two lines is not a new duplicate either
  assert.equal(gs.upsertPeer({ id: 'eve', keys: { admin: null } }).keys.admin, null);
  // a key that changes is still held to the rule
  assert.throws(() => gs.upsertPeer({ id: 'frank', keys: { ai: key } }), /already used by peer alice/);
  assert.throws(() => gs.upsertPeer({ id: 'frank', keys: { admin: `${key.split(' ').slice(0, 2).join(' ')} other` } }), /already used by peer alice/);
  assert.equal(gs.getPeer('frank'), null);
  // a new key next to a legacy duplicate is checked on its own
  assert.equal(gs.upsertPeer({ id: 'alice', keys: { admin: pub(42) } }).keys.admin, pub(42));
  assert.throws(() => gs.upsertPeer({ id: 'eve', keys: { admin: own } }), /different keys/);
  assert.throws(() => gs.upsertPeer({ id: 'alice', keys: { ai: own } }), /already used by peer eve/);
  // dave changing to the bare form of the shared key is a change, and alice already has it
  assert.throws(() => gs.upsertPeer({ id: 'dave', keys: { ai: key } }), /already used by peer alice/);
  assert.equal(gs.getPeer('dave').keys.ai, `from="192.0.2.0/24" ${key}`);
  for (const id of ['alice', 'dave', 'eve']) gs.removePeer(id);
});

test('gatestore: pairs', () => {
  const t = 'e'.repeat(32);
  assert.deepEqual(gs.listPairs(), []);
  gs.savePair({ token: t, expires: '2026-12-03T12:10:00Z', caps: 'none', used: false, publicLine: pub(4) });
  assert.equal(gs.getPair(t).caps, 'none');
  assert.equal(gs.listPairs().length, 1);
  assert.throws(() => gs.savePair({ token: '../evil' }), /Invalid pairing token/);
  assert.equal(gs.getPair('../evil'), null);
  assert.equal(gs.removePair(t), true);
  assert.equal(gs.getPair(t), null);
  // a record whose content claims a different token than its file name is ignored
  const other = 'f'.repeat(32);
  fs.writeFileSync(path.join(gs.gatePaths().pair, `${t}.json`), JSON.stringify({ token: other, expires: '2099-01-01T00:00:00Z', used: false, publicLine: pub(5) }));
  assert.deepEqual(gs.listPairs(), []);
  fs.rmSync(path.join(gs.gatePaths().pair, `${t}.json`));
});

test('clientstore: initClient is idempotent', () => {
  assert.equal(cs.isClientInitialized(), false);
  assert.throws(() => cs.loadConfig(), (e) => e.code === 'ENOCLIENT');
  assert.throws(() => cs.initClient({ id: 'master' }), /passphrase is required/);
  const r1 = cs.initClient({ id: 'master', name: '主控', passphrase: 'pw' });
  assert.deepEqual(r1.created, { config: true, ai: true, admin: true });
  const k = cs.keyPaths();
  for (const f of [k.ai, k.aiPub, k.adminPem, k.adminPub]) assert.ok(fs.existsSync(f), f);
  if (posix) {
    assert.equal(mode(cs.clientPaths().dir), 0o700);
    assert.equal(mode(k.ai), 0o600);
    assert.equal(mode(k.adminPem), 0o600);
  }
  assert.match(fs.readFileSync(k.aiPub, 'utf8'), /bunshin:master:ai/);
  const adminPub = fs.readFileSync(k.adminPub, 'utf8').trim();
  assert.equal(loadAdminKey(fs.readFileSync(k.adminPem, 'utf8'), 'pw', 'bunshin:master:admin').publicLine, adminPub);
  const aiBefore = fs.readFileSync(k.ai, 'utf8');
  const r2 = cs.initClient();
  assert.deepEqual(r2.created, { config: false, ai: false, admin: false });
  assert.equal(fs.readFileSync(k.ai, 'utf8'), aiBefore);
  assert.equal(cs.loadConfig().machineId, 'master');
  assert.equal(cs.loadConfig().name, '主控');
  assert.deepEqual(cs.loadMachines(), { version: 1, machines: [] });
  assert.deepEqual(cs.readClientKeys(), { ai: fs.readFileSync(k.aiPub, 'utf8').trim(), admin: adminPub });
});

test('clientstore: machines, known_hosts pinning, state', () => {
  const kh = cs.clientPaths().knownHosts;
  fs.writeFileSync(kh, 'bunshin-other ssh-ed25519 AAAAother\nsomething-else ssh-rsa AAAAx\n');
  assert.throws(() => cs.upsertMachine({ id: 'gpu1', routes: [] }), /at least one route/);
  assert.throws(() => cs.upsertMachine({ id: 'gpu1', routes: [{ host: '-oProxyCommand=x' }] }), /Invalid route host/);
  assert.throws(() => cs.upsertMachine({ id: 'gpu1', routes: [{ host: '192.0.2.10', port: 70000 }] }), /Invalid route port/);
  assert.throws(() => cs.upsertMachine({ id: 'gpu1', routes: [{ host: '192.0.2.10', user: 'ssh://192.0.2.66:2222/' }] }), /Invalid route user/);
  assert.equal(cs.validateRoute({ host: '192.0.2.10', user: 'alice@example.com' }).user, 'alice@example.com');
  assert.equal(cs.validateRoute({ host: '192.0.2.10', user: 'EXAMPLE\\alice' }).user, 'EXAMPLE\\alice');
  assert.throws(() => cs.upsertMachine({ id: 'gpu1', os: 'beos', routes: [{ host: '192.0.2.10' }] }), /Invalid os/);
  const hk = pub(9, 'root@gpu1');
  const m = cs.upsertMachine({ id: 'gpu1', name: '实验室 GPU', os: 'linux', routes: [{ host: '192.0.2.10', user: 'alice' }, { host: '100.64.0.10', port: '2222', user: 'alice', jump: 'gw' }], hostKey: hk });
  assert.deepEqual(m.routes, [{ host: '192.0.2.10', port: 22, user: 'alice' }, { host: '100.64.0.10', port: 2222, user: 'alice', jump: 'gw' }]);
  assert.equal(m.hostKey, hk.split(' ').slice(0, 2).join(' '));
  const lines = () => fs.readFileSync(kh, 'utf8').trim().split('\n');
  assert.deepEqual(lines(), ['bunshin-other ssh-ed25519 AAAAother', 'something-else ssh-rsa AAAAx', `bunshin-gpu1 ${m.hostKey}`]);
  cs.pinHostKey('gpu1', `192.0.2.10 ${pub(10)}`);
  assert.deepEqual(lines(), ['bunshin-other ssh-ed25519 AAAAother', 'something-else ssh-rsa AAAAx', `bunshin-gpu1 ${pub(10)}`]);
  // merge keeps other fields
  cs.upsertMachine({ id: 'gpu1', notes: 'fast box' });
  assert.equal(cs.getMachine('gpu1').name, '实验室 GPU');
  assert.equal(cs.getMachine('gpu1').notes, 'fast box');
  // local transport needs no routes
  cs.upsertMachine({ id: 'loc', transport: 'local', local: { gateDir: env.gate, peer: 'master' } });
  const s = cs.loadState();
  s.routes.gpu1 = 1;
  s.lastSeen.gpu1 = new Date().toISOString();
  cs.saveState(s);
  assert.equal(cs.removeMachine('gpu1'), true);
  assert.equal(cs.removeMachine('gpu1'), false);
  assert.equal(cs.getMachine('gpu1'), null);
  assert.deepEqual(lines(), ['bunshin-other ssh-ed25519 AAAAother', 'something-else ssh-rsa AAAAx']);
  assert.equal(cs.loadState().routes.gpu1, undefined);
});

test('log: audit append/query/prune and gateway log', () => {
  const a1 = appendAudit({ peer: 'master', key: 'ai', mode: 'mcp', tool: 'run', cap: 'run', decision: 'auto', ok: true, ms: 5, summary: 'nvidia-smi' });
  assert.ok(a1.ts);
  appendAudit({ peer: 'other', key: 'ai', mode: 'mcp', tool: 'read_file', cap: 'read', decision: 'deny', ok: false, summary: '/home/alice/文档/x.txt' });
  appendAudit({ peer: 'master', key: 'admin', mode: 'manage', tool: 'peers.upsert', summary: 'x'.repeat(1000) });
  const all = queryAudit();
  assert.equal(all.length, 3);
  assert.equal(all[0].tool, 'peers.upsert');
  assert.equal(all[0].summary.length, 300);
  assert.equal(queryAudit({ peer: 'master' }).length, 2);
  assert.equal(queryAudit({ q: '文档' }).length, 1);
  assert.equal(queryAudit({ q: 'NVIDIA' }).length, 1);
  assert.equal(queryAudit({ limit: 1 }).length, 1);
  assert.equal(queryAudit({ since: new Date(Date.now() + 60000) }).length, 0);
  assert.equal(queryAudit({ until: '2000-01-01' }).length, 0);
  // old monthly file is pruned, current kept
  const logs = gs.gatePaths().logs;
  fs.writeFileSync(path.join(logs, 'audit-2020-01.jsonl'), '{"ts":"2020-01-05T00:00:00.000Z","peer":"old"}\n');
  assert.equal(queryAudit({ peer: 'old' }).length, 1);
  const removed = pruneAudit(90);
  assert.deepEqual(removed.map((f) => path.basename(f)), ['audit-2020-01.jsonl']);
  assert.equal(queryAudit().length, 3);
  // disabled audit log
  const g = gs.loadGate();
  g.features.auditLog = false;
  gs.saveGate(g);
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(gs.gatePaths().gateJson, t, t);
  assert.equal(appendAudit({ peer: 'x' }), null);
  assert.equal(queryAudit().length, 3);
  appendGatewayLog({ machine: 'gpu1', tool: 'run', ok: true, ms: 3, summary: 'ls' });
  const gl = queryGatewayLog({ machine: 'gpu1' });
  assert.equal(gl.length, 1);
  assert.ok(fs.readdirSync(cs.clientPaths().logs).some((n) => /^gateway-\d{4}-\d{2}\.jsonl$/.test(n)));
});

test('log: the gateway log is pruned by month and can be filtered by tool and failures', () => {
  const dir = cs.clientPaths().logs;
  const current = fs.readdirSync(dir).filter((n) => n.startsWith('gateway-'));
  assert.equal(current.length, 1);
  const now = Date.parse('2026-12-03T12:00:00Z');
  const put = (month) => fs.writeFileSync(path.join(dir, `gateway-${month}.jsonl`), `{"ts":"${month}-05T00:00:00.000Z","machine":"old","tool":"run","ok":true}\n`);
  // 90 days before 2026-12-03 is 2026-09-04: August ended before it, September did not
  for (const month of ['2025-01', '2026-08', '2026-09', '2026-11']) put(month);
  fs.writeFileSync(path.join(dir, 'gateway-notes.txt'), 'not a log');
  fs.writeFileSync(path.join(dir, 'audit-2020-01.jsonl'), '{}\n');
  const names = (files) => files.map((f) => path.basename(f)).sort();
  assert.deepEqual(names(pruneGatewayLog(undefined, { now })), ['gateway-2025-01.jsonl', 'gateway-2026-08.jsonl']);
  assert.deepEqual(pruneGatewayLog(90, { now }), []);
  assert.ok(fs.existsSync(path.join(dir, 'gateway-2026-09.jsonl')));
  // other files in the directory are never touched; 0 keeps everything
  assert.ok(fs.existsSync(path.join(dir, 'gateway-notes.txt')) && fs.existsSync(path.join(dir, 'audit-2020-01.jsonl')));
  assert.deepEqual(pruneGatewayLog(0, { now }), []);
  assert.deepEqual(pruneGatewayLog(-1, { now }), []);
  assert.deepEqual(names(pruneGatewayLog(30, { now })), ['gateway-2026-09.jsonl']);
  // the default is 90 days from today; the file of the running month always stays
  put('2020-02');
  assert.ok(names(pruneGatewayLog()).includes('gateway-2020-02.jsonl'));
  assert.ok(fs.existsSync(path.join(dir, current[0])));
  // the audit log has its own directory and prefix
  assert.equal(queryAudit().length, 3);
  // no log directory at all: nothing to do, no error
  const saved = process.env.BUNSHIN_HOME;
  process.env.BUNSHIN_HOME = path.join(env.root, 'no-client-home');
  try {
    assert.deepEqual(pruneGatewayLog(), []);
  } finally {
    process.env.BUNSHIN_HOME = saved;
  }
  for (const n of fs.readdirSync(dir)) if (n !== current[0]) fs.rmSync(path.join(dir, n));

  appendGatewayLog({ machine: 'gpu1', tool: 'read_file', ok: false, ms: 9, summary: '/data/x', error: 'no such file' });
  appendGatewayLog({ machine: 'gpu2', tool: 'run', ok: false, ms: 2, summary: 'false' });
  assert.equal(queryGatewayLog().length, 3);
  assert.deepEqual(queryGatewayLog({ tool: 'run' }).map((e) => e.machine).sort(), ['gpu1', 'gpu2']);
  assert.deepEqual(queryGatewayLog({ errors: true }).map((e) => e.tool).sort(), ['read_file', 'run']);
  assert.deepEqual(queryGatewayLog({ errors: true, tool: 'run', machine: 'gpu2' }).length, 1);
  // filters apply before the limit
  assert.equal(queryGatewayLog({ tool: 'read_file', limit: 1 })[0].error, 'no such file');
});

test('platform helpers', async () => {
  const p = await import('../src/core/platform.js');
  assert.ok(['windows', 'linux', 'macos'].includes(p.osName));
  assert.equal(typeof p.currentUser(), 'string');
  assert.ok(p.hostname());
  const a = p.localAddresses();
  assert.ok(Array.isArray(a.lan) && Array.isArray(a.tailscale));
  assert.ok(a.lan.every((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !ip.startsWith('127.')));
  assert.equal(p.isTailscaleAddress('100.64.0.1'), true);
  assert.equal(p.isTailscaleAddress('100.127.255.254'), true);
  assert.equal(p.isTailscaleAddress('100.128.0.1'), false);
  assert.equal(p.isTailscaleAddress('192.0.2.1'), false);
  assert.equal(p.isTailscaleAddress('fd7a:115c:a1e0::1'), true);
  if (process.platform !== 'win32') assert.equal(p.isWindowsAdmin(), false);
  if (process.platform !== 'win32') assert.equal(p.isElevated(), process.getuid() === 0);
  assert.equal(typeof p.isElevated(), 'boolean');
  // `whoami /groups` (table format): an elevated administrator ...
  const head = [
    '',
    'GROUP INFORMATION',
    '-----------------',
    '',
    'Group Name                                                    Type             SID          Attributes',
    '============================================================= ================ ============ ===============================================================',
    'Everyone                                                      Well-known group S-1-1-0      Mandatory group, Enabled by default, Enabled group',
  ];
  const elevated = [...head,
    'BUILTIN\\Administrators                                        Alias            S-1-5-32-544 Mandatory group, Enabled by default, Enabled group, Group owner',
    'BUILTIN\\Users                                                 Alias            S-1-5-32-545 Mandatory group, Enabled by default, Enabled group',
    'NT AUTHORITY\\NETWORK                                          Well-known group S-1-5-2      Mandatory group, Enabled by default, Enabled group',
    'Mandatory Label\\High Mandatory Level                          Label            S-1-16-12288',
    '',
  ].join('\r\n');
  // ... the same account in a normal terminal (filtered token: member "for deny only", medium) ...
  const filtered = [...head,
    'BUILTIN\\Administrators                                        Alias            S-1-5-32-544 Group used for deny only',
    'BUILTIN\\Users                                                 Alias            S-1-5-32-545 Mandatory group, Enabled by default, Enabled group',
    'NT AUTHORITY\\INTERACTIVE                                      Well-known group S-1-5-4      Mandatory group, Enabled by default, Enabled group',
    'Mandatory Label\\Medium Mandatory Level                        Label            S-1-16-8192',
    '',
  ].join('\r\n');
  // ... and a standard user.
  const standard = [...head,
    'BUILTIN\\Users                                                 Alias            S-1-5-32-545 Mandatory group, Enabled by default, Enabled group',
    'Mandatory Label\\Medium Mandatory Level                        Label            S-1-16-8192',
    '',
  ].join('\r\n');
  assert.equal(p.groupsShowElevated(elevated), true);
  assert.equal(p.groupsShowElevated(filtered), false, 'membership alone is not elevation');
  assert.ok(filtered.includes('S-1-5-32-544'));
  assert.equal(p.groupsShowElevated(standard), false);
  // a service or scheduled task running as SYSTEM; a localized label name changes nothing
  assert.equal(p.groupsShowElevated('Mandatory Label\\System Mandatory Level Label S-1-16-16384\r\n'), true);
  assert.equal(p.groupsShowElevated('Obligatorische Beschriftung\\Hohe Verbindlichkeitsstufe Bezeichnung S-1-16-12288\r\n'), true);
  assert.equal(p.groupsShowElevated('Mandatory Label\\Medium Plus Mandatory Level Label S-1-16-8448\r\n'), false);
  // only the label counts, not a SID that merely starts or continues like one
  assert.equal(p.groupsShowElevated('EXAMPLE\\group Group S-1-16-12288-1000\r\n'), false);
  assert.equal(p.groupsShowElevated('x S-1-16-122880 y'), false);
  assert.equal(p.groupsShowElevated(''), false);
  assert.equal(p.groupsShowElevated(undefined), false);
  // checkout: dev launcher is used for forced commands when nothing is installed
  assert.equal(p.launcherPath(), path.join(p.appDir(), 'bin', process.platform === 'win32' ? 'bunshin.cmd' : 'bunshin'));
  assert.equal(p.forcedCommand('--peer x --key ai'), `${p.launcherPath()} gate --peer x --key ai`);
  process.env.BUNSHIN_LAUNCHER = process.platform === 'win32' ? 'C:\\Program Files\\bunshin\\bunshin.cmd' : '/opt/b in/bunshin';
  assert.equal(p.forcedCommand(), process.platform === 'win32' ? '"C:\\Program Files\\bunshin\\bunshin.cmd" gate' : "'/opt/b in/bunshin' gate");
  delete process.env.BUNSHIN_LAUNCHER;
  // forced commands run through sh -c (POSIX) or cmd /c (Windows)
  assert.equal(p.shellQuotePath('/home/alice/.local/share/bunshin/bin/bunshin', 'linux'), '/home/alice/.local/share/bunshin/bin/bunshin');
  assert.equal(p.shellQuotePath('/opt/$HOME/`x`/b', 'linux'), "'/opt/$HOME/`x`/b'");
  assert.equal(p.shellQuotePath("/home/o'brien/bin/bunshin", 'linux'), "'/home/o'\\''brien/bin/bunshin'");
  assert.equal(p.shellQuotePath('C:\\ProgramData\\bunshin\\bin\\bunshin.cmd', 'windows'), 'C:\\ProgramData\\bunshin\\bin\\bunshin.cmd');
  assert.equal(p.shellQuotePath('C:\\A&B\\bunshin.cmd', 'windows'), '"C:\\A&B\\bunshin.cmd"');
  assert.throws(() => p.shellQuotePath('/opt/x\nrm', 'linux'), /control characters/);
  assert.equal(p.nodePath(), process.execPath);
});
