// Desktop helper rendezvous verification (DESIGN §7 + Deviations): a record in RUN is trusted
// only when its pid owns the listening port, runs the installed helper binary (a file directly
// in ROOT\app\desktop) and runs as the account the helper was installed for. Which helper is
// used comes from probed facts, never from the record.

import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { initGate, loadGate, saveGate } from '../src/core/gatestore.js';
import {
  desktopInfo, desktopUnavailableMessage, findHelper, findHelpers, getDesktop, judgeHelper, parseNetstatOwner, parseProbeLine, resetDesktopCache,
  setHelperProbe, setHelperRestart, useBackgroundHelperLookup, useCachedHelperOnly, verifyHelper,
} from '../src/gate/desktop-client.js';

const env = setupTempEnv('bt-gdesk-');
const servers = [];
after(() => {
  setHelperProbe();
  setHelperRestart();
  resetDesktopCache();
  for (const s of servers) s.close();
  env.cleanup();
});

const ROOT = 'C:\\ProgramData\\bunshin';
const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const OTHER_SID = 'S-1-5-21-1111111111-2222222222-3333333333-1002';
const DESK = `${ROOT}\\app\\desktop`;
const info = { pid: 4242, port: 50123, token: 'ab'.repeat(32), started: '2026-12-03T10:00:00Z', file: 'x' };
const verifiedFile = () => path.join(env.gate, 'desktop-verified.json');
const stateFile = () => path.join(env.gate, 'install-state.json');

/** Start from nothing: no records, no cache, no install state, default hooks. */
function reset() {
  useCachedHelperOnly(false);
  setHelperProbe();
  setHelperRestart();
  resetDesktopCache();
  delete process.env.BUNSHIN_DESKTOP_ANY_OS;
  fs.rmSync(env.run, { recursive: true, force: true });
  fs.mkdirSync(env.run, { recursive: true });
  fs.mkdirSync(env.gate, { recursive: true });
  for (const f of ['desktop-verified.json', 'install-state.json', 'desktop-restart.json', 'desktop-probe.stamp']) fs.rmSync(path.join(env.gate, f), { force: true });
}
beforeEach(reset);

/** Image path of the genuine helper as the probe would report it for the temp install root. */
const realImage = (name = 'bunshin-desktop.exe') => path.win32.join(path.resolve(env.broot), 'app', 'desktop', name);
const record = (name, obj) => fs.writeFileSync(path.join(env.run, name), JSON.stringify({ port: 50001, token: 'cd'.repeat(32), pid: process.pid, sessionId: 1, started: new Date().toISOString(), ...obj }));

test('judgeHelper: only the installed binary, owning the port, running as the expected account', () => {
  const o = { root: ROOT, expectedOwner: SID };
  const good = { owner: 4242, image: `${DESK}\\bunshin-desktop.exe`, ownerSid: SID };
  assert.deepEqual(judgeHelper(info, good, o), { ok: true, reason: '' });
  // case-insensitive path and SID, `/` separators, a `\\?\` prefix
  assert.equal(judgeHelper(info, { ...good, image: 'c:/programdata/BUNSHIN/app/desktop/Bunshin-Desktop.EXE', ownerSid: SID.toLowerCase() }, o).ok, true);
  assert.equal(judgeHelper(info, { ...good, image: `\\\\?\\${DESK}\\bunshin-desktop.exe` }, o).ok, true);
  // the name build.ps1 gives a running helper it moves aside during an update
  assert.equal(judgeHelper(info, { ...good, image: `${DESK}\\bunshin-desktop.old-20260101120000-1a2b.exe` }, o).ok, true);

  // S13: other names, other places under ROOT, sub-directories
  for (const name of ['bunshin-desktop-x.exe', 'bunshin-desktop.old-1a2b.exe', 'bunshin-desktop.old-20260101120000-1a2b.exe.exe', 'bunshin-desktopx.exe', 'powershell.exe']) {
    assert.match(judgeHelper(info, { ...good, image: `${DESK}\\${name}` }, o).reason, /is not bunshin-desktop\.exe/, name);
  }
  for (const image of [
    `${ROOT}\\run\\bunshin-desktop.exe`,
    `${DESK}\\sub\\bunshin-desktop.exe`,
    `${ROOT}\\app\\bunshin-desktop.exe`,
    `${DESK}\\..\\..\\run\\bunshin-desktop.exe`,
    'C:\\Users\\alice\\bunshin-desktop.exe',
    'C:\\ProgramData\\bunshin-evil\\app\\desktop\\bunshin-desktop.exe',
    'D:\\ProgramData\\bunshin\\app\\desktop\\bunshin-desktop.exe',
  ]) {
    assert.match(judgeHelper(info, { ...good, image }, o).reason, /does not run from/, image);
  }

  assert.match(judgeHelper(info, { ...good, owner: 999 }, o).reason, /not owned by pid 4242/);
  assert.equal(judgeHelper(info, null, o).ok, false);
  assert.equal(judgeHelper(info, { ...good, image: null }, o).ok, false);

  // S16: the account
  assert.match(judgeHelper(info, { ...good, ownerSid: OTHER_SID }, o).reason, /runs as another account \(S-1-5-21-.*-1002\)/);
  assert.match(judgeHelper(info, { ...good, ownerSid: null }, o).reason, /runs as another account \(unknown\)/);
  for (const expectedOwner of [undefined, null, '', 'alice']) {
    const r = judgeHelper(info, good, { root: ROOT, expectedOwner });
    assert.equal(r.ok, false);
    assert.match(r.reason, /run the bunshin installer again/);
  }
});

test('parseProbeLine: the line the probe script prints', () => {
  const img = Buffer.from(`${DESK}\\bunshin-desktop.exe`, 'utf8').toString('base64');
  assert.deepEqual(parseProbeLine(`noise\r\nbunshin-probe|4242|${img}|${SID}|2|2026-12-03T10:00:00.1234567Z|2|${SID}\r\n`), {
    owner: 4242, image: `${DESK}\\bunshin-desktop.exe`, ownerSid: SID, sessionId: 2, created: '2026-12-03T10:00:00.1234567Z', consoleSessionId: 2, taskSid: SID,
  });
  assert.deepEqual(parseProbeLine('bunshin-probe|||||||'), { owner: null, image: null, ownerSid: null, sessionId: null, created: '', consoleSessionId: null, taskSid: null });
  assert.equal(parseProbeLine(''), null);
  assert.equal(parseProbeLine('bunshin-probe|1|2'), null);
});

test('verifyHelper: the expected account is install-state userSid, else the task principal, else nothing is accepted', () => {
  const me = { ...info, pid: process.pid };
  const calls = [];
  let taskSid = null;
  setHelperProbe((i, o) => {
    calls.push(o);
    return { owner: i.pid, image: realImage(), ownerSid: SID, sessionId: 1, created: '2026-12-03T09:00:00.0000000Z', consoleSessionId: 1, taskSid };
  });
  // Neither recorded: refused, and the reason reaches the unavailable message.
  assert.equal(verifyHelper(me), false);
  assert.deepEqual(calls.pop(), { wantTask: true }, 'the task principal is asked for when install-state has no userSid');
  record('desktop-1.json', {});
  assert.equal(findHelper(), null);
  assert.match(desktopUnavailableMessage('box'), /not running on box: a helper record was found but is not trusted: .*run the bunshin installer again/);
  // A refusal is remembered for a minute: the same record is not probed again meanwhile.
  const probed = calls.length;
  assert.equal(verifyHelper(me), false);
  assert.equal(calls.length, probed);
  fs.rmSync(verifiedFile());
  // A machine installed before this version: the scheduled task's principal decides.
  taskSid = SID;
  assert.equal(verifyHelper(me), true);
  fs.rmSync(verifiedFile());
  taskSid = OTHER_SID;
  assert.equal(verifyHelper(me), false);
  // install-state.json wins and the task is not asked. (Recording userSid is what the
  // installer does; a remembered refusal made without it does not count any more.)
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  assert.equal(verifyHelper(me), true);
  assert.deepEqual(calls.pop(), { wantTask: false });
  fs.rmSync(verifiedFile());
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: OTHER_SID }));
  assert.equal(verifyHelper(me), false, 'a helper of another account is refused');
});

test('findHelper skips planted records; a verification is reused for 60 s, only while its pid owns the port', () => {
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  let probes = 0;
  let netstats = 0;
  let created = '2026-12-03T09:00:00.0000000Z';
  let image = realImage();
  // Who listens on the genuine helper's port (the records carry this test's pid).
  let owner = process.pid;
  let netstat = (port) => (port === 50002 ? owner : process.pid);
  setHelperProbe((i) => {
    probes++;
    if (i.port === 50002) return { owner, image, ownerSid: SID, sessionId: 2, created, consoleSessionId: 2 };
    // A user's own listener: a copy of the helper started from RUN.
    return { owner: i.pid, image: path.win32.join(path.resolve(env.broot), 'run', 'bunshin-desktop.exe'), ownerSid: SID, sessionId: 2, created, consoleSessionId: 2 };
  }, {
    portOwner: (port) => {
      netstats++;
      return netstat(port);
    },
  });
  record('desktop-1.json', { port: 50001, started: new Date(Date.now() + 1000).toISOString() });
  record('desktop-2.json', { port: 50002, token: 'ef'.repeat(32), sessionId: 2 });
  const t0 = Date.now();
  const h = findHelper({ now: t0 });
  assert.equal(h.port, 50002, 'the genuine helper is found although the planted record claims to be newer');
  assert.equal(probes, 2);
  const entries = () => JSON.parse(fs.readFileSync(verifiedFile(), 'utf8')).entries;
  const cached = entries().filter((e) => !e.rejectedAt);
  assert.equal(cached.length, 1);
  assert.equal(cached[0].verifiedAt, t0);
  assert.match(cached[0].key, /^[0-9a-f]{64}$/);
  // The refusal of the planted record is remembered too (no facts, only why).
  const refused = entries().filter((e) => e.rejectedAt);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].rejectedAt, t0);
  assert.match(refused[0].reason, /does not run from/);

  // Inside 60 s (a new gate process reads the same file): nothing is probed, but the port
  // owner of the verified record is checked (netstat, no PowerShell).
  probes = 0;
  netstats = 0;
  assert.equal(findHelper({ now: t0 + 59000 }).port, 50002);
  assert.deepEqual([probes, netstats], [0, 1]);
  // A clock that went backwards does not keep an entry alive.
  probes = 0;
  findHelper({ now: t0 - 1000 });
  assert.equal(probes, 2);
  // After 60 s both records are probed again.
  probes = 0;
  const t1 = t0 + 61000;
  assert.equal(findHelper({ now: t1 }).port, 50002);
  assert.equal(probes, 2);
  assert.equal(entries().find((e) => !e.rejectedAt).verifiedAt, t1);

  // S17: the helper died without removing its record and another process listens on its port.
  // The record's pid is alive (recycled, or anything): the verification of a second ago is not
  // reused, the probe refuses the record at once.
  owner = 31337;
  probes = 0;
  assert.equal(findHelper({ now: t1 + 1000 }), null);
  assert.equal(probes, 1, 'only the record whose port changed hands; the planted one is still refused from memory');
  assert.deepEqual(entries().filter((e) => !e.rejectedAt), [], 'the stale verification is dropped');
  // A restarted genuine helper writes a new record (new token): verified under a new key at
  // once, the refusal of its predecessor's record does not hold it up.
  owner = process.pid;
  record('desktop-2.json', { port: 50002, token: '34'.repeat(32), sessionId: 2 });
  const t2 = t1 + 2000;
  assert.equal(findHelper({ now: t2 }).port, 50002);
  assert.notEqual(entries()[0].key, cached[0].key);
  // netstat gives no answer (failed, timed out): the verification is not taken on trust.
  netstat = () => null;
  probes = 0;
  assert.equal(findHelper({ now: t2 + 1000 }).port, 50002);
  assert.equal(probes, 1);
  netstat = (port) => (port === 50002 ? owner : process.pid);
  // What only the full probe sees: the pid was recycled by a process that also listens on the
  // port (new creation time, other image). Accepted until the verification expires (DESIGN
  // Deviations), refused after that.
  const t3 = t2 + 1000;
  created = '2026-12-03T11:11:11.0000000Z';
  image = 'C:\\Users\\alice\\bunshin-desktop.exe';
  assert.equal(findHelper({ now: t3 + 30000 }).port, 50002);
  assert.equal(findHelper({ now: t3 + 61000 }), null);
  assert.deepEqual(entries().filter((e) => !e.rejectedAt), []);
});

test('parseNetstatOwner: the pid listening on 127.0.0.1:<port>, whatever the state is called', () => {
  const out = [
    '',
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1000',
    '  TCP    0.0.0.0:50124          0.0.0.0:0              LISTENING       2000',
    '  TCP    127.0.0.1:50123        127.0.0.1:61000        ESTABLISHED     3000',
    '  TCP    127.0.0.1:50123        0.0.0.0:0              ABH\u00d6REN         4242',
    '  TCP    127.0.0.1:501230       0.0.0.0:0              LISTENING       5000',
    '  TCP    127.0.0.1:50125        0.0.0.0:0              LISTENING       0',
  ].join('\r\n');
  assert.equal(parseNetstatOwner(out, 50123), 4242);
  assert.equal(parseNetstatOwner(out, 50124), null, 'a listener on 0.0.0.0 is not the helper\'s');
  assert.equal(parseNetstatOwner(out, 50125), null);
  assert.equal(parseNetstatOwner(out, 135), null);
  assert.equal(parseNetstatOwner('', 50123), null);
});

test('findHelper: the console helper and the order come from probed facts, not from the records', () => {
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  // Record A claims the console session and a start time in the future; the OS says it runs
  // in session 3 and is older. Record B is the helper in the console session (1).
  const facts = {
    50001: { sessionId: 3, created: '2026-12-03T08:00:00.0000000Z' },
    50002: { sessionId: 1, created: '2026-12-03T09:00:00.0000000Z' },
    50003: { sessionId: 4, created: '2026-12-03T10:00:00.0000000Z' },
  };
  let consoleSessionId = 1;
  setHelperProbe((i) => ({ owner: i.pid, image: realImage(), ownerSid: SID, consoleSessionId, ...facts[i.port] }));
  record('desktop-a.json', { port: 50001, sessionId: 1, started: '2099-01-01T00:00:00Z' });
  record('desktop-b.json', { port: 50002, token: 'ef'.repeat(32), sessionId: 7, started: '2020-01-01T00:00:00Z', pid: process.ppid });
  assert.equal(findHelper().port, 50002);
  // No helper in the console session: the most recently created process, whatever `started` says.
  fs.rmSync(verifiedFile());
  consoleSessionId = null;
  record('desktop-c.json', { port: 50003, token: '12'.repeat(32), sessionId: 1, started: '2019-01-01T00:00:00Z' });
  assert.equal(findHelper().port, 50003);
});

/** A helper that answers `ping`; returns its port. */
async function fakeHelper(reply = {}) {
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        s.write(JSON.stringify({ id: msg.id, result: { user: 'alice', sessionId: 1, version: '0.1.0', ...reply } }) + '\n');
      }
    });
    s.on('error', () => {});
  });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server.address().port;
}

test('getDesktop starts the helper task once when no helper is found and uses the one that appears', async () => {
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  const port = await fakeHelper();
  let runs = 0;
  setHelperRestart(() => {
    runs++;
    // The task starts the helper; its rendezvous file shows up a moment later.
    setTimeout(() => record('desktop-1.json', { port }), 300);
  }, { waitMs: 3000 });
  const d = await getDesktop();
  assert.ok(d, 'the helper that appeared within the wait is used');
  assert.equal(runs, 1);
  assert.equal((await desktopInfo()).available, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.gate, 'desktop-restart.json'), 'utf8')).ok, true);
  // The helper goes away again: this process does not start the task a second time.
  resetDesktopCache();
  fs.rmSync(path.join(env.run, 'desktop-1.json'));
  assert.equal(await getDesktop(), null);
  assert.equal(runs, 1);
});

test('getDesktop: a start that brings no helper is not repeated by the next gate process; the message names the cause', async () => {
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  let runs = 0;
  setHelperRestart(() => {
    runs++;
  }, { waitMs: 300 });
  assert.equal(await getDesktop(), null);
  assert.equal(runs, 1);
  assert.match(desktopUnavailableMessage('box'), /not running on box: the scheduled task bunshin-desktop was started but no helper appeared/);
  // "Another gate process" (the per-process flag is cleared by setHelperRestart).
  resetDesktopCache();
  setHelperRestart(() => {
    runs++;
  }, { waitMs: 300 });
  assert.equal(await getDesktop(), null);
  assert.equal(runs, 1, 'not tried again within ten minutes of a failed attempt');
  // The command itself fails (nobody is logged in, no right to start the task).
  fs.rmSync(path.join(env.gate, 'desktop-restart.json'));
  resetDesktopCache();
  setHelperRestart(() => {
    throw new Error('schtasks failed');
  }, { waitMs: 300 });
  assert.equal(await getDesktop(), null);
  assert.match(desktopUnavailableMessage('box'), /the scheduled task bunshin-desktop could not be started/);
  // Without a restart command (the default off Windows) nothing is attempted.
  fs.rmSync(path.join(env.gate, 'desktop-restart.json'));
  resetDesktopCache();
  setHelperRestart();
  assert.equal(await getDesktop(), null);
  assert.ok(!fs.existsSync(path.join(env.gate, 'desktop-restart.json')));
  assert.equal(desktopUnavailableMessage('box'), 'The desktop helper is not running on box (is a user logged in?)');
});

test('desktopInfo().elevated: the helper\'s ping reply, or the desktopElevated switch', async () => {
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  initGate({ id: 'box' });
  const hint = 'The desktop helper is not running on box (is a user logged in?)';
  assert.deepEqual(await desktopInfo(), { available: false, elevated: false, hint });
  const setSwitch = (v) => {
    const g = loadGate();
    g.features.desktopElevated = v;
    saveGate(g);
  };
  setSwitch(true);
  assert.deepEqual(await desktopInfo(), { available: false, elevated: true, hint }, 'the switch counts while the helper is down');
  resetDesktopCache();
  record('desktop-1.json', { port: await fakeHelper({ elevated: false }) });
  assert.equal((await desktopInfo()).elevated, true, 'switch on, helper not restarted yet');
  setSwitch(false);
  assert.equal((await desktopInfo()).elevated, false);
  resetDesktopCache();
  record('desktop-1.json', { port: await fakeHelper({ elevated: true }) });
  const d = await desktopInfo();
  assert.equal(d.elevated, true, 'the helper reports that it runs elevated');
  assert.equal(d.user, 'alice');
  assert.equal(d.hint, undefined, 'no hint while the helper is usable');
});

test('desktopInfo().hint: the reason a desktop tool would give, only where a helper can exist', async () => {
  // Off Windows without the test hook there is no desktop at all: no hint.
  initGate({ id: 'box' });
  assert.deepEqual(await desktopInfo(), { available: false, elevated: false });
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  // The cause the lookup saw: a record that is not the installed helper.
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  setHelperProbe((i) => ({ owner: i.pid, image: 'C:\\Users\\x\\evil.exe', ownerSid: SID, sessionId: 1, created: '', consoleSessionId: 1 }));
  record('desktop-1.json', { port: await fakeHelper() });
  const planted = await desktopInfo({ machine: 'desk' });
  assert.equal(planted.available, false);
  assert.match(planted.hint, /^The desktop helper is not running on desk: a helper record was found but is not trusted: .*evil\.exe/);
  assert.equal(planted.hint, desktopUnavailableMessage('desk'), 'the same text as the tool error');
  // A verified helper that accepts the connection but does not answer ping.
  reset();
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  const mute = net.createServer((s) => s.on('error', () => {}));
  servers.push(mute);
  await new Promise((r) => mute.listen(0, '127.0.0.1', r));
  record('desktop-1.json', { port: mute.address().port });
  const silent = await desktopInfo({ timeoutMs: 200 });
  assert.equal(silent.available, false);
  assert.match(silent.hint, /^The desktop helper is not running on box: the helper \(pid \d+\) did not answer ping within \d+ s\.$/);
});

test('cache-only lookups (tcp, get, put, hash): a helper only through a valid cached verification, never a probe or a task start', async () => {
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  let probes = 0;
  let restarts = 0;
  let portOwner = process.pid;
  setHelperProbe((i) => {
    probes++;
    return { owner: i.pid, image: realImage(), ownerSid: SID, sessionId: 1, created: '2026-12-03T09:00:00.0000000Z', consoleSessionId: 1 };
  }, { portOwner: () => portOwner });
  setHelperRestart(() => {
    restarts++;
  }, { waitMs: 100 });
  record('desktop-1.json', { port: await fakeHelper() });
  // Nobody verified the record recently: not used, not probed, the task is not started.
  assert.equal(await getDesktop({ cachedOnly: true }), null);
  assert.deepEqual([probes, restarts], [0, 0]);
  // Another gate process (a desktop tool, hello) verified it: used without a probe.
  assert.ok(findHelper());
  assert.equal(probes, 1);
  resetDesktopCache();
  const d = await getDesktop({ cachedOnly: true });
  assert.ok(d);
  assert.equal((await d.call('ping')).user, 'alice');
  assert.equal(probes, 1);
  // S17: the port no longer belongs to the verified pid: not used, and not probed either.
  portOwner = 31337;
  resetDesktopCache();
  assert.equal(await getDesktop({ cachedOnly: true }), null);
  assert.equal(probes, 1);
  portOwner = process.pid;
  // The process-wide switch the one-shot modes use; an expired verification is not renewed.
  useCachedHelperOnly();
  resetDesktopCache();
  const entries = JSON.parse(fs.readFileSync(verifiedFile(), 'utf8')).entries;
  entries[0].verifiedAt -= 121000;
  fs.writeFileSync(verifiedFile(), JSON.stringify({ entries }));
  assert.equal(await getDesktop(), null);
  assert.deepEqual([probes, restarts], [1, 0]);
  // A full lookup later in the same process is not blocked by the cache-only miss.
  assert.ok(await getDesktop({ cachedOnly: false }));
  assert.equal(probes, 2);
});

// --- NEW-one-shot-tray-window-halved -----------------------------------------------------------

/** A helper stand-in whose answers can be switched off; counts the methods it was asked. */
async function switchableHelper() {
  const h = { answer: true, calls: [] };
  const server = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        h.calls.push(msg.method);
        if (h.answer) s.write(JSON.stringify({ id: msg.id, result: { user: 'alice', sessionId: 1 } }) + '\n');
      }
    });
    s.on('error', () => {});
  });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  h.port = server.address().port;
  return h;
}
const genuine = (i) => ({ owner: i.pid, image: realImage(), ownerSid: SID, sessionId: 1, created: '2026-12-03T09:00:00.0000000Z', consoleSessionId: 1 });
const readEntries = () => JSON.parse(fs.readFileSync(verifiedFile(), 'utf8')).entries;
const stampFile = () => path.join(env.gate, 'desktop-probe.stamp');
const ageStamp = (ms) => {
  const t = new Date(Date.now() - ms);
  fs.utimesSync(stampFile(), t, t);
};

test('background lookups (tcp, get, put, hash): a record nobody verified recently is probed without blocking, at most once per 30 s on the machine', async () => {
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  let syncProbes = 0;
  let asyncProbes = 0;
  let restarts = 0;
  let answer = genuine;
  setHelperProbe(() => {
    syncProbes++;
    throw new Error('a background lookup must not block on the probe');
  }, {
    portOwner: () => process.pid,
    probeAsync: (i) => {
      asyncProbes++;
      return new Promise((r) => setTimeout(() => r(answer(i)), 300)); // as slow as PowerShell
    },
  });
  setHelperRestart(() => {
    restarts++;
  }, { waitMs: 100 });
  const h = await switchableHelper();
  record('desktop-1.json', { port: h.port });
  useBackgroundHelperLookup();
  // The event loop keeps running while the probe runs (the data of the tunnel keeps flowing).
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 20);
  // Two notices of the same process at once share one probe and one connection.
  const [a, b] = await Promise.all([getDesktop(), getDesktop()]);
  clearInterval(ticker);
  assert.ok(a, 'found once the probe answered');
  assert.equal(a, b);
  assert.ok(ticks >= 5, `the event loop ran during the probe (${ticks} ticks)`);
  assert.deepEqual([syncProbes, asyncProbes, restarts], [0, 1, 0]);
  assert.ok(readEntries()[0].verifiedAt, 'the verification serves the next processes');
  // The next gate process: the cached verification, no probe.
  resetDesktopCache();
  assert.ok(await getDesktop());
  assert.equal(asyncProbes, 1);
  // The verification expired, but another process probed less than 30 s ago: no second
  // PowerShell (the stamp of the first one is still there), no helper for this notice.
  const entries = readEntries();
  entries[0].verifiedAt -= 61000;
  fs.writeFileSync(verifiedFile(), JSON.stringify({ entries }));
  resetDesktopCache();
  assert.equal(await getDesktop(), null);
  assert.equal(asyncProbes, 1);
  // 30 s later the slot is free again.
  ageStamp(31000);
  resetDesktopCache();
  assert.ok(await getDesktop());
  assert.equal(asyncProbes, 2);
  // A stamp dated in the future (clock went back) does not block for ever.
  const entries2 = readEntries();
  entries2[0].verifiedAt -= 61000;
  fs.writeFileSync(verifiedFile(), JSON.stringify({ entries: entries2 }));
  ageStamp(-3600000);
  resetDesktopCache();
  assert.ok(await getDesktop());
  assert.equal(asyncProbes, 3);
  // A planted record: refused by the background probe and remembered, so the next processes
  // neither probe it nor use it.
  reset();
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  setHelperProbe(() => {
    syncProbes++;
    return null;
  }, {
    portOwner: () => process.pid,
    probeAsync: async (i) => {
      asyncProbes++;
      return { ...genuine(i), image: 'C:\\Users\\x\\evil.exe' };
    },
  });
  record('desktop-1.json', { port: h.port });
  useBackgroundHelperLookup();
  assert.equal(await getDesktop(), null);
  assert.equal(asyncProbes, 4);
  assert.ok(readEntries()[0].rejectedAt);
  ageStamp(31000);
  resetDesktopCache();
  assert.equal(await getDesktop(), null);
  assert.equal(asyncProbes, 4, 'a refusal is not probed again within 60 s');
  // A probe that fails as a whole: nothing used, nothing remembered.
  reset();
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  answer = () => null;
  setHelperProbe(() => null, { portOwner: () => process.pid, probeAsync: async (i) => answer(i) });
  record('desktop-1.json', { port: h.port });
  useBackgroundHelperLookup();
  assert.equal(await getDesktop(), null);
  assert.ok(!fs.existsSync(verifiedFile()));
  // An explicit full lookup is still a full one; `cachedOnly` is still cache-only.
  answer = genuine;
  setHelperProbe(genuine, { portOwner: () => process.pid, probeAsync: async () => assert.fail('no background probe') });
  resetDesktopCache();
  ageStamp(31000);
  assert.equal(await getDesktop({ cachedOnly: true }), null);
  assert.ok(await getDesktop({ background: false }));
  assert.deepEqual([syncProbes, restarts], [0, 0]);
});

test('a process holding a live helper connection keeps its verification fresh for the one-shot processes (while trayActivity is on)', async (t) => {
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  process.env.BUNSHIN_DESKTOP_RENEW_MS = '60';
  t.after(() => delete process.env.BUNSHIN_DESKTOP_RENEW_MS);
  initGate({ id: 'box' });
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  let probes = 0;
  setHelperProbe((i) => {
    probes++;
    return genuine(i);
  }, { portOwner: () => process.pid });
  const h = await switchableHelper();
  record('desktop-1.json', { port: h.port });
  const verifiedAt = () => readEntries().find((e) => !e.rejectedAt)?.verifiedAt;
  const setVerifiedAt = (v) => {
    const entries = readEntries();
    entries.find((e) => !e.rejectedAt).verifiedAt = v;
    fs.writeFileSync(verifiedFile(), JSON.stringify({ entries }));
  };
  // The long-lived mcp gate: one full lookup (one probe), then it keeps its client.
  const client = await getDesktop();
  assert.ok(client);
  assert.equal(probes, 1);
  // 50 s later (as far as the cache is concerned) the verification is renewed after a ping.
  const old = Date.now() - 50000;
  setVerifiedAt(old);
  await waitUntil(() => verifiedAt() > old + 40000, 'renewed');
  assert.ok(h.calls.includes('ping'));
  // So a one-shot process 70 s after the probe (the old 60 s window) still finds the helper
  // without probing.
  assert.ok(findHelper({ probe: false, now: Date.now() + 30000 }));
  assert.equal(probes, 1);
  // trayActivity off: nothing reads the cache without a probe, nothing is renewed.
  const g = loadGate();
  g.features.trayActivity = false;
  saveGate(g);
  setVerifiedAt(old);
  await sleepMs(300);
  assert.equal(verifiedAt(), old);
  g.features.trayActivity = true;
  saveGate(g);
  // An expired verification is not renewed: that is the next probe's job.
  setVerifiedAt(Date.now() - 61000);
  const expired = verifiedAt();
  await sleepMs(300);
  assert.equal(verifiedAt(), expired);
  // A refused entry (another process probed again and refused it) is not turned back.
  const entries = readEntries();
  fs.writeFileSync(verifiedFile(), JSON.stringify({ entries: [{ id: entries[0].id, rejectedAt: Date.now(), reason: 'x', expect: SID }] }));
  await sleepMs(300);
  assert.ok(readEntries().every((e) => e.rejectedAt));
  fs.writeFileSync(verifiedFile(), JSON.stringify({ entries }));
  // A helper that no longer answers: no renewal.
  setVerifiedAt(old);
  h.answer = false;
  await sleepMs(400);
  assert.equal(verifiedAt(), old);
  h.answer = true;
  await waitUntil(() => verifiedAt() > old + 40000, 'renewed again once it answers');
  // The connection is closed: renewal stops with it.
  resetDesktopCache();
  setVerifiedAt(old);
  const pings = h.calls.length;
  await sleepMs(300);
  assert.equal(verifiedAt(), old);
  assert.equal(h.calls.length, pings);
});

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, what, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) assert.fail(`timed out waiting: ${what}`);
    await sleepMs(20);
  }
}

test('renewal from a connection opened on another process\'s verification: one background probe first; a process that is not the helper is dropped', async (t) => {
  process.env.BUNSHIN_DESKTOP_ANY_OS = '1';
  process.env.BUNSHIN_DESKTOP_RENEW_MS = '60';
  t.after(() => delete process.env.BUNSHIN_DESKTOP_RENEW_MS);
  initGate({ id: 'box' });
  fs.writeFileSync(stateFile(), JSON.stringify({ userSid: SID }));
  const h = await switchableHelper();
  record('desktop-1.json', { port: h.port });
  const info = findHelpers()[0];
  const id = (await import('node:crypto')).createHash('sha256').update(JSON.stringify([path.resolve(info.file), info.pid, info.port, info.token])).digest('hex');
  // Another gate process (a hello) verified the record 30 s ago; this process never probed it.
  const seededAt = Date.now() - 30000;
  const seed = () => fs.writeFileSync(verifiedFile(), JSON.stringify({ entries: [{ id, key: 'k', verifiedAt: seededAt, facts: { created: '', image: realImage(), ownerSid: SID, sessionId: 1, consoleSessionId: 1 } }] }));
  seed();
  let syncProbes = 0;
  let asyncProbes = 0;
  let facts = genuine;
  setHelperProbe(() => {
    syncProbes++;
    return null;
  }, {
    portOwner: () => process.pid,
    probeAsync: async (i) => {
      asyncProbes++;
      return facts(i);
    },
  });
  const client = await getDesktop();
  assert.ok(client, 'the cached verification is used');
  assert.equal(syncProbes, 0);
  // First the background probe of the connected process, which writes its own verification.
  await waitUntil(() => asyncProbes === 1, 'the vouching probe');
  await waitUntil(() => JSON.parse(fs.readFileSync(verifiedFile(), 'utf8')).entries[0].verifiedAt > seededAt + 20000, 'a fresh verification');
  // Then renewals by ping, without further probes.
  const pings = () => h.calls.filter((c) => c === 'ping').length;
  await waitUntil(() => pings() >= 2, 'renewal pings');
  assert.equal(asyncProbes, 1);
  // The same start, but the probe finds a process that is not the helper (a recycled pid that
  // listens on the helper's port): the connection is closed, the refusal remembered, nothing
  // renewed.
  resetDesktopCache();
  seed();
  facts = (i) => ({ ...genuine(i), image: 'C:\\Users\\x\\squatter.exe' });
  const bad = await getDesktop();
  assert.ok(bad);
  await waitUntil(() => bad.closed, 'the connection is dropped');
  assert.equal(asyncProbes, 2);
  const entries = JSON.parse(fs.readFileSync(verifiedFile(), 'utf8')).entries;
  assert.ok(entries.length === 1 && entries[0].rejectedAt, 'the refusal replaces the verification');
  assert.match(desktopUnavailableMessage('box'), /not trusted: .*squatter\.exe/);
  // A vouching probe that gets no answer at all: no renewal, no repeated PowerShell.
  resetDesktopCache();
  seed();
  facts = () => null;
  const mute = await getDesktop();
  assert.ok(mute);
  await waitUntil(() => asyncProbes === 3, 'the vouching probe');
  await sleepMs(400);
  assert.equal(asyncProbes, 3, 'not retried at every tick');
  assert.equal(JSON.parse(fs.readFileSync(verifiedFile(), 'utf8')).entries[0].verifiedAt, seededAt, 'not renewed');
  assert.equal(mute.closed, false, 'no verdict: the connection stays');
  resetDesktopCache();
});

test('Windows system tools are started by absolute path in the gate-c files (NEW-bare-exe-cwd-hijack)', () => {
  for (const f of ['desktop-client.js', 'manage.js', 'tcp.js', 'transfer.js', 'pair-handler.js']) {
    const src = fs.readFileSync(new URL(`../src/gate/${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /(?:execFileSync|execFile|spawnSync|spawn)\(\s*['"`][A-Za-z0-9_.-]+['"`]/, f);
  }
});
