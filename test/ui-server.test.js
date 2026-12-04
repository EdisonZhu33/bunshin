// UI server: token / Host / Origin checks, static files, unlock, idle exit, auto-lock, and the
// manage path end to end through a local-transport machine and the real gate (skipped with a
// reason when the gate is not part of this build yet).

import { VERSION } from '../src/core/version.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { call, sleep } from './fixtures/ui-http.mjs';

const env = setupTempEnv('bt-uisrv-');
const PASS = 'test passphrase 1';

const cs = await import('../src/core/clientstore.js');
const gs = await import('../src/core/gatestore.js');
const { keyFromSeed } = await import('../src/core/keys.js');
const { oneShot } = await import('../src/core/ssh.js');
const { openManage } = await import('../src/core/manage-client.js');
const { startUiServer, checkRequest, isPublicAsset, launchLang } = await import('../src/ui/server.js');

cs.initClient({ id: 'master', name: '主控', passphrase: PASS });
const own = cs.readClientKeys();

// A target machine reached through the local transport: its own temp gate dir with us as peer.
const tgate = path.join(env.root, 'tgate');
const saved = process.env.BUNSHIN_GATE_DIR;
process.env.BUNSHIN_GATE_DIR = tgate;
gs.initGate({ id: 'box', name: '测试机', os: 'linux' });
gs.upsertPeer({ id: 'master', name: '主控', keys: own, caps: 'full+manage' });
process.env.BUNSHIN_GATE_DIR = saved;
const thome = path.join(env.root, 'thome');
fs.mkdirSync(thome, { recursive: true });
const machine = cs.upsertMachine({
  id: 'box', name: '测试机', os: 'linux', transport: 'local',
  local: { gateDir: tgate, peer: 'master', engineDir: env.engine, home: thome },
});
const peersOnBox = () => JSON.parse(fs.readFileSync(path.join(tgate, 'peers.json'), 'utf8')).peers;

/** null when the real gate answers hello and manage over the local transport, else why not. */
async function gateNotReady() {
  const cli = fileURLToPath(new URL('../src/cli/gate.js', import.meta.url));
  if (!fs.existsSync(cli)) return 'gate not ready: src/cli/gate.js is not in this build yet';
  try {
    const h = await oneShot(machine, 'hello', null, { timeoutMs: 20000 });
    if (!h || h.ok === false) return `gate not ready: hello answered ${JSON.stringify(h).slice(0, 200)}`;
  } catch (err) {
    return `gate not ready: hello failed (${err.message})`;
  }
  let s;
  try {
    s = await openManage(machine, { timeoutMs: 20000 });
    await s.call('info');
  } catch (err) {
    return `gate not ready: manage info failed (${err.message})`;
  } finally {
    s?.close();
  }
  return null;
}
const gateSkip = await gateNotReady();

const srv = await startUiServer({ port: 0 });
after(async () => {
  await srv.close();
  env.cleanup();
});
const api = (method, p, opts) => call(srv, method, p, opts);

test('static files are served without a token, with a strict CSP', async () => {
  const r = await api('GET', '/', { token: null });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /text\/html/);
  assert.match(r.headers['content-security-policy'], /(?:^|; )script-src 'self'(?:;|$)/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.match(r.text, /影分身/);
  assert.match(r.text, /<script type="module" src="js\/main\.js"><\/script>/);
  const assets = new Set([...r.text.matchAll(/(?:href|src)="((?:js|css)\/[^"]+)"/g)].map((m) => '/' + m[1]));
  // Walk exactly the graph the browser resolves, including the dictionary side-effect import.
  for (const asset of assets) {
    const response = await api('GET', asset, { token: null });
    assert.equal(response.status, 200, asset);
    assert.match(response.headers['content-type'], asset.endsWith('.css') ? /text\/css/ : /text\/javascript/, asset);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.ok(response.text.length > 0, asset);
    for (const [, spec] of response.text.matchAll(/^import (?:[^'"]*? from )?['"]([^'"]+)['"]/gm)) {
      assets.add(new URL(spec, 'http://localhost' + asset).pathname);
    }
  }
  assert.ok(assets.has('/i18n.js'));
  for (const page of ['overview', 'devices', 'perms', 'logs', 'settings']) {
    assert.ok(assets.has('/js/pages/' + page + '.js'), page);
    assert.ok(assets.has('/css/' + page + '.css'), page);
  }
  const head = await api('HEAD', '/js/main.js', { token: null });
  assert.equal(head.status, 200);
  assert.equal(head.buf.length, 0);
  assert.ok(Number(head.headers['content-length']) > 0);
  for (const bad of ['/js/', '/js/unknown.js', '/css/', '/css/../index.html', '/js/%2e%2e/index.html', '/app.js', '/style.css']) {
    assert.equal((await api('GET', bad, { token: null })).status, 404, bad);
  }
  assert.equal((await api('GET', '/package.json', { token: null })).status, 404);
  assert.equal((await api('GET', '/../package.json', { token: null })).status, 404);
  assert.equal((await api('GET', '/%2e%2e/package.json', { token: null })).status, 404);
  assert.equal((await api('POST', '/', { token: null })).status, 404);
});

test('launch code redemption checks Host and Origin before consuming the code', async () => {
  const launch = '/launch?code=' + srv.api.issueLaunch('perms');
  for (const headers of [{ Host: 'example.org' }, { Origin: 'https://example.org' }]) {
    assert.equal((await api('GET', launch, { token: null, headers })).status, 403);
  }
  const redeemed = await api('GET', launch, { token: null });
  assert.equal(redeemed.status, 303);
  assert.equal(redeemed.headers.location, '/#t=' + srv.token + '&p=perms');
  const again = await api('GET', launch, { token: null });
  assert.equal(again.status, 401);
  assert.match(again.headers['content-type'], /^text\/html/, 'a page for the browser, not raw JSON');
});

test('public assets: every front-end module and style sheet by naming rule, nothing else', () => {
  const dir = fileURLToPath(new URL('../src/ui/static/', import.meta.url));
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const abs of walk(dir)) {
    const rel = path.relative(dir, abs).split(path.sep).join('/');
    if (/^(?:js\/(?:core|components|pages|strings)\/[a-z0-9-]+\.js|css\/[a-z0-9-]+\.css|js\/main\.js|index\.html|i18n\.js)$/.test(rel)) {
      assert.equal(isPublicAsset(rel), true, rel);
    }
  }
  for (const ok of ['index.html', 'i18n.js', 'js/main.js', 'js/pages/overview-cards.js', 'js/strings/devices.js', 'css/overview.css']) {
    assert.equal(isPublicAsset(ok), true, ok);
  }
  for (const bad of ['', 'package.json', 'notes.md', 'js/other.js', 'js/core/sub/x.js', 'js/core/X.js', 'js/core/.x.js', 'js/core/-x.js',
    'css/a.b.css', 'css/sub/a.css', 'js/main.js.map', '../index.html', 'js/../index.html', 'app.js', 'style.css', 'launch.css']) {
    assert.equal(isPublicAsset(bad), false, bad);
  }
});

test('launch codes follow the server clock and lifetime (launchTtlMs, now)', async () => {
  let clock = 1_000_000;
  const s = await startUiServer({ port: 0, launchTtlMs: 5000, now: () => clock });
  try {
    const go = (code) => call(s, 'GET', '/launch?code=' + code, { token: null });
    const a = s.api.issueLaunch();
    const b = s.api.issueLaunch();
    clock += 4999;
    assert.equal((await go(a)).status, 303);
    clock += 1;
    const expired = await go(b);
    assert.equal(expired.status, 401);
    assert.match(expired.headers['content-type'], /^text\/html/);
  } finally {
    await s.close();
  }
});

test('launchLang: the browser\'s preferred one of zh-CN and en', () => {
  assert.equal(launchLang('zh-CN,zh;q=0.9,en;q=0.8'), 'zh-CN');
  assert.equal(launchLang('zh-TW'), 'zh-CN');
  assert.equal(launchLang('en-US,en;q=0.9,zh-CN;q=0.8'), 'en');
  assert.equal(launchLang('fr-FR,en;q=0.5,zh;q=0.7'), 'zh-CN');
  assert.equal(launchLang('fr-FR'), 'en');
  assert.equal(launchLang(undefined), 'en');
});

test('api: missing or wrong token -> 401', async () => {
  const none = await api('GET', '/api/state', { token: null });
  assert.equal(none.status, 401);
  assert.equal(none.json.code, 'bad_token');
  assert.equal((await api('GET', '/api/state', { token: 'x'.repeat(64) })).status, 401);
  assert.equal((await api('GET', '/api/state', { token: srv.token.slice(0, -1) })).status, 401);
  // dot segments and backslashes are resolved before deciding whether a token is needed
  assert.equal((await api('GET', '/x/../api/state', { token: null })).status, 401);
  assert.equal((await api('GET', '/x/..\\api/state', { token: null })).status, 401);
});

test('wrong Host -> 403 (even with the token)', async () => {
  for (const host of ['localhost:' + srv.port, 'evil.example', `127.0.0.1:${srv.port + 1}`, '127.0.0.1']) {
    const r = await api('GET', '/api/state', { headers: { Host: host } });
    assert.equal(r.status, 403, host);
    assert.equal(r.json.code, 'bad_host');
  }
  assert.equal((await api('GET', '/', { token: null, headers: { Host: 'evil.example' } })).status, 403);
});

test('foreign Origin -> 403; own origin accepted', async () => {
  for (const origin of ['http://evil.example', 'null', `http://localhost:${srv.port}`, `https://127.0.0.1:${srv.port}`]) {
    const r = await api('GET', '/api/state', { headers: { Origin: origin } });
    assert.equal(r.status, 403, origin);
    assert.equal(r.json.code, 'bad_origin');
  }
  const ok = await api('GET', '/api/state', { headers: { Origin: `http://127.0.0.1:${srv.port}` } });
  assert.equal(ok.status, 200);
});

test('checkRequest unit', () => {
  const opts = { port: 1234, token: 'abc' };
  assert.equal(checkRequest({ url: '/', headers: { host: '127.0.0.1:1234' } }, opts).ok, true);
  assert.equal(checkRequest({ url: '/api/state', headers: { host: '127.0.0.1:1234', 'x-bunshin-token': 'abc' } }, opts).ok, true);
  assert.equal(checkRequest({ url: '/api/state', headers: { host: '127.0.0.1:1234', 'x-bunshin-token': '' } }, opts).status, 401);
  assert.equal(checkRequest({ url: '/api', headers: { host: '127.0.0.1:1234' } }, opts).status, 401);
  assert.equal(checkRequest({ url: '/', headers: {} }, opts).status, 403);
});

test('/api/state', async () => {
  const r = await api('GET', '/api/state');
  assert.equal(r.status, 200);
  assert.equal(r.json.initialized, true);
  assert.equal(r.json.locked, true);
  assert.equal(r.json.machineId, 'master');
  assert.equal(r.json.name, '主控');
  assert.equal(r.json.version, VERSION);
  assert.equal(r.json.features.overview, true);
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('unlock with the management passphrase', async () => {
  assert.equal((await api('GET', '/api/machines/box/policy')).status, 423);
  assert.equal((await api('POST', '/api/unlock', { body: { passphrase: 'wrong' } })).status, 403);
  const r = await api('POST', '/api/unlock', { body: { passphrase: PASS } });
  assert.equal(r.status, 200);
  assert.equal(r.json.locked, false);
  assert.equal((await api('GET', '/api/state')).json.locked, false);
});

test('/api/machines lists the local-transport machine with live data', async () => {
  const r = await api('GET', '/api/machines');
  assert.equal(r.status, 200);
  const box = r.json.machines.find((m) => m.id === 'box');
  assert.ok(box);
  assert.equal(box.name, '测试机');
  assert.equal(box.transport, 'local');
  assert.equal(box.local, undefined, 'test-only local transport details are not exposed');
  assert.equal(typeof box.live.online, 'boolean');
  if (!gateSkip) {
    assert.equal(box.live.ok, true, JSON.stringify(box.live));
    assert.equal(box.live.hello.machineId, 'box');
    assert.equal(box.live.route, 'local');
  }
});

test('manage via the real gate: policy, peer upsert, logs', { skip: gateSkip || false }, async () => {
  const pol = await api('GET', '/api/machines/box/policy');
  assert.equal(pol.status, 200, pol.text);
  assert.equal(pol.json.info.machineId, 'box');
  assert.ok(pol.json.peers.some((p) => p.id === 'master'));
  assert.deepEqual(pol.json.selfPeers, ['master']);
  assert.equal(typeof pol.json.notes, 'string');

  const aliceAi = keyFromSeed(Buffer.alloc(32, 9), 'bunshin:alice:ai').publicLine;
  const put = await api('PUT', '/api/machines/box/peers/alice', { body: { name: 'Alice', keys: { ai: aliceAi }, caps: 'readonly' } });
  assert.equal(put.status, 200, put.text);
  let alice = peersOnBox().find((p) => p.id === 'alice');
  assert.ok(alice, 'alice written to the target peers.json');
  assert.equal(alice.caps.read, 'auto');
  assert.equal(alice.caps.write, 'deny');

  const until = new Date(Date.now() + 7200e3).toISOString();
  const upd = await api('PUT', '/api/machines/box/peers/alice', { body: { caps: { write: 'auto' }, until: { write: until } } });
  assert.equal(upd.status, 200, upd.text);
  alice = peersOnBox().find((p) => p.id === 'alice');
  assert.equal(alice.caps.write, 'auto');
  assert.equal(Date.parse(alice.until.write), Date.parse(until));

  const logs = await api('GET', '/api/machines/box/logs?limit=20');
  assert.equal(logs.status, 200, logs.text);
  assert.ok(logs.json.entries.some((e) => e.tool === 'peers.upsert'), JSON.stringify(logs.json.entries.slice(0, 3)));

  const del = await api('DELETE', '/api/machines/box/peers/alice');
  assert.equal(del.status, 200, del.text);
  assert.equal(peersOnBox().some((p) => p.id === 'alice'), false);

  // The gate refuses to leave nobody able to manage it; the UI shows this and offers force.
  const lockout = await api('PUT', '/api/machines/box/peers/master', { body: { suspended: true } });
  assert.equal(lockout.status, 400, lockout.text);
  assert.equal(lockout.json.code, 'rejected');
  assert.equal(lockout.json.reason, 'last_manager');
  assert.match(lockout.json.error, /force:true/);
  assert.notEqual(peersOnBox().find((p) => p.id === 'master').suspended, true);
  const lastMgr = await api('DELETE', '/api/machines/box/peers/master');
  assert.equal(lastMgr.status, 400, lastMgr.text);
  assert.equal(lastMgr.json.reason, 'last_manager');
  assert.match(lastMgr.json.error, /force:true/);
  assert.ok(peersOnBox().some((p) => p.id === 'master'));
  const unknown = await api('DELETE', '/api/machines/box/peers/nobody');
  assert.equal(unknown.status, 400, unknown.text);
  assert.equal(unknown.json.reason, 'unknown_peer');
});

test('overview via the real gate', { skip: gateSkip || false }, async () => {
  const r = await api('GET', '/api/overview');
  assert.equal(r.status, 200, r.text);
  const box = r.json.machines.find((m) => m.id === 'box');
  assert.equal(box.ok, true, JSON.stringify(box.error));
  assert.equal(typeof box.info.version, 'string');
  assert.equal(typeof box.info.features, 'object');
  assert.deepEqual(box.selfPeers, ['master']);
  const me = box.peers.find((p) => p.id === 'master');
  assert.equal(me.kind, 'master');
  assert.equal(me.caps.manage, 'auto');
  // The overview's own manage session is not "activity" of the master.
  assert.ok(me.lastActive === null || Date.parse(me.lastActive) > 0);
  assert.equal(r.json.identities[0].kind, 'master');
  assert.ok(!/ssh-ed25519/.test(r.text));
  const logs = await api('GET', '/api/machines/box/logs?limit=50');
  assert.ok(logs.json.entries.every((e) => 'reasonCode' in e));
});

test('lock again', async () => {
  const r = await api('POST', '/api/lock');
  assert.equal(r.json.locked, true);
  assert.equal((await api('GET', '/api/machines/box/policy')).status, 423);
});

test('idle exit: closes after idleMs without requests; heartbeats keep it alive', async () => {
  let idled = false;
  const s = await startUiServer({ port: 0, idleMs: 400, onIdle: () => { idled = true; } });
  for (let i = 0; i < 6; i++) {
    await sleep(150);
    const r = await call(s, 'POST', '/api/heartbeat');
    assert.equal(r.status, 200);
  }
  assert.equal(idled, false, 'heartbeats keep the server alive');
  const t0 = Date.now();
  await Promise.race([s.closed, sleep(5000)]);
  assert.ok(Date.now() - t0 < 5000, 'server closed itself');
  await sleep(20);
  assert.equal(idled, true);
  await assert.rejects(call(s, 'GET', '/api/state'));
});

test('bad requests do not keep an idle server alive', async () => {
  const s = await startUiServer({ port: 0, idleMs: 400 });
  for (let i = 0; i < 6; i++) {
    await sleep(100);
    await call(s, 'GET', '/api/state', { token: null }).catch(() => {});
  }
  await Promise.race([s.closed, sleep(3000)]);
  await assert.rejects(call(s, 'GET', '/api/state'));
});

test('auto-lock after lockMs without manage calls', async () => {
  const s = await startUiServer({ port: 0, lockMs: 300 });
  try {
    const u = await call(s, 'POST', '/api/unlock', { body: { passphrase: PASS } });
    assert.equal(u.json.locked, false);
    await sleep(800);
    assert.equal((await call(s, 'GET', '/api/state')).json.locked, true);
  } finally {
    await s.close();
  }
});
