// Detached jobs and the bookkeeping around `run` (src/gate/jobs.js, src/gate/job-finish.js):
// the finish hook and its notifications, the notice for the AI, process identity (pid reuse),
// orphan commands of a crashed gate, pruning, and the status warnings about job survival.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gateEnv, teardown, newKeyLine, McpClient, spawnGate, alive, sleep, waitFor } from './fixtures/gate-harness.mjs';
import { loadGate, saveGate, upsertPeer } from '../src/core/gatestore.js';
import { lineReader } from '../src/core/jsonl.js';
import {
  JOB_FINISH_HOOK, PS_JOB_EPILOGUE, PS_PREFIX, desktopNotify, finishJob, jobStatus, listJobs, markJobAnnounced,
  logindShallKill, logindStateFrom, parseLoginctlManager, parseLoginctlUser, parseProcStatStart, parseStartKeyLines, pendingJobNotices, processStartKey, processStartKeys,
  pruneJobs, pruneRunLogs, reapOrphanRuns, stopJob, windowsJobFiles,
} from '../src/gate/jobs.js';
import { dirSize, jobsSizeWarning, logindWarning, puppeteerLeftoverWarning } from '../src/gate/sysinfo.js';
import { nativeRule } from '../src/gate/tools-native.js';

// Jobs started here must never show a real desktop notification on the machine running the tests.
process.env.BUNSHIN_JOB_NOTIFY_CMD = 'off';
const env = gateEnv('bt-gjobs-');
const children = new Set();
after(async () => {
  // Each was started detached, so its pid is a process group: the shell and what it started.
  for (const c of children) {
    try {
      process.kill(-c.pid, 'SIGKILL');
    } catch { /* gone */ }
  }
  await teardown(env.gate);
  env.cleanup();
});
const skip = process.platform === 'win32';
upsertPeer({ id: 'alice', keys: { ai: newKeyLine('alice') }, caps: 'full' });
upsertPeer({ id: 'bob', keys: { ai: newKeyLine('bob') }, caps: 'full' });

const jobsDir = path.join(env.gate, 'jobs');
// Stand-ins for notify-send, loginctl and systemd-run. They are files of the repository because
// a temp directory may be mounted noexec.
const FAKE_BIN = fileURLToPath(new URL('./fixtures/gate-jobs-bin', import.meta.url));
const DAY = 86400000;
let seq = 0;

/** A job directory written by hand: {id, dir, meta}. `exit` (object) writes exit.json. */
function makeJob({ peer = 'alice', name = 'demo', pid = 999999999, startKey = 'x:1', started = Date.now() - 60000, exit, node = process.execPath, env: jobEnv = {} } = {}) {
  const id = `20260101-0000${String(10 + (seq % 50)).padStart(2, '0')}-${(0x1000 + seq++).toString(16)}`;
  const dir = path.join(jobsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const meta = { id, name, command: 'true', cwd: env.work, peer, started: new Date(started).toISOString(), pid, startKey, env: jobEnv };
  if (node) meta.node = node;
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
  if (exit) fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify(exit));
  fs.writeFileSync(path.join(dir, 'out.log'), 'some output\n');
  return { id, dir, meta };
}

const readExit = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'exit.json'), 'utf8'));

/** Run the finish hook as the wrappers do; resolves {code, out}. */
function runHook(args, { set = {}, drop = [] } = {}) {
  const e = { ...process.env, ...set };
  for (const k of drop) delete e[k];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [JOB_FINISH_HOOK, ...args], { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.once('exit', (code) => resolve({ code, out }));
  });
}

/** A stand-in for the Windows desktop helper: rendezvous file in RUN + JSON lines on 127.0.0.1. */
async function fakeHelper(reply = () => ({ shown: true })) {
  const calls = [];
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    lineReader(sock, (line) => {
      const m = JSON.parse(line);
      calls.push(m);
      sock.write(JSON.stringify({ id: m.id, result: reply(m) }) + '\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.mkdirSync(env.run, { recursive: true });
  const file = path.join(env.run, 'desktop-1.json');
  fs.writeFileSync(file, JSON.stringify({ port: server.address().port, token: 'ab'.repeat(16), pid: process.pid, sessionId: 1, user: 'alice', elevated: false, version: 'test', started: new Date().toISOString() }));
  return {
    calls,
    close: () => new Promise((resolve) => {
      fs.rmSync(file, { force: true });
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}

/** A process that carries a job id in its environment, like a job's wrapper does. */
async function jobLikeProcess(id) {
  const child = spawn('/bin/sh', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore', env: { ...process.env, BUNSHIN_JOB_ID: id } });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  children.add(child);
  child.unref();
  return child;
}

// --- B1: exit code, finish hook, notifications ------------------------------------------------

test('a job that exits 7 records code 7 and its end; the hook completes exit.json without a desktop', { skip }, async () => {
  const c = await McpClient.open({ peer: 'alice' });
  const t0 = Date.now();
  const s = await c.text('job_start', { command: 'echo working; exit 7', name: 'seven', cwd: env.work });
  const id = /Started job (\S+)/.exec(s.text)[1];
  const dir = path.join(jobsDir, id);
  const exit = await waitFor(() => {
    try {
      const e = readExit(dir);
      return e.notified ? e : null;
    } catch {
      return null;
    }
  }, 15000, 'the finish hook');
  assert.equal(exit.code, 7);
  assert.equal(typeof exit.ended, 'number');
  assert.ok(exit.ended >= t0 - 1000 && exit.ended <= Date.now() + 1000, String(exit.ended));
  assert.equal(exit.notified, 'none');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  assert.equal(meta.node, process.execPath);
  assert.equal(meta.env.BUNSHIN_GATE_DIR, env.gate);
  assert.equal(meta.env.BUNSHIN_RUN_DIR, env.run);
  assert.equal(meta.peer, 'alice');
  if (process.platform === 'linux') assert.match(meta.startKey, /^[0-9a-f-]*:\d+$/);
  const o = await c.text('job_output', { id });
  assert.match(o.text, new RegExp(`^job ${id}: finished exit=7 ended \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z \\(started `));
  assert.match(o.text, /\nworking$/);
  // The hook's own output never lands in the job's log.
  assert.equal(fs.readFileSync(path.join(dir, 'out.log'), 'utf8'), 'working\n');
  await c.close();
});

test('the wrapper records the exit code by itself when the hook cannot run', { skip }, async () => {
  // A gate whose node binary is gone by the time the job ends (an update replaced it).
  const jobsJs = fileURLToPath(new URL('../src/gate/jobs.js', import.meta.url));
  const script = `Object.defineProperty(process, 'execPath', { value: '/nonexistent/bin/node' });
    const { startJob } = await import(${JSON.stringify(jobsJs)});
    const m = await startJob({ command: 'exit 9', peer: 'alice' });
    console.log(JSON.stringify(m));`;
  const meta = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.once('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || `exit ${code}`))));
  });
  assert.equal(meta.node, '/nonexistent/bin/node');
  const dir = path.join(jobsDir, meta.id);
  const t0 = Date.now();
  const exit = await waitFor(() => {
    try {
      return readExit(dir);
    } catch {
      return null;
    }
  }, 10000, 'the wrapper to record the exit code');
  assert.equal(exit.code, 9);
  assert.equal(typeof exit.ended, 'number');
  assert.ok(Math.abs(exit.ended - t0) < 60000, String(exit.ended));
  await sleep(300);
  assert.equal(readExit(dir).notified, undefined, 'the hook did not run');
  assert.deepEqual([jobStatus(meta).status, jobStatus(meta).code], ['finished', 9]);
  assert.equal(fs.readFileSync(path.join(dir, 'out.log'), 'utf8'), '', 'its failure is not in the job output');
});

test('finish hook: one desktop notification through the helper, with the paths saved in meta.json', { skip }, async () => {
  const helper = await fakeHelper();
  try {
    const paths = { BUNSHIN_ROOT: env.broot, BUNSHIN_GATE_DIR: env.gate, BUNSHIN_HOME: env.bhome, BUNSHIN_RUN_DIR: env.run, BUNSHIN_ENGINE_DIR: env.engine };
    const job = makeJob({ name: 'train model', started: Date.now() - 95000, env: paths });
    // Like a job created through WMI on Windows: none of the gate's variables in the environment.
    const r = await runHook([job.dir, '5'], { set: { BUNSHIN_DESKTOP_ANY_OS: '1' }, drop: [...Object.keys(paths), 'BUNSHIN_JOB_NOTIFY_CMD'] });
    assert.equal(r.code, 0, r.out);
    const sent = helper.calls.filter((m) => m.method === 'notify');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].params.title, 'bunshin');
    assert.match(sent[0].params.message, /^Job "train model" on Box finished: exit=5 after 1 min 3\d s \(started by alice\)$/);
    const exit = readExit(job.dir);
    assert.equal(exit.code, 5);
    assert.equal(exit.notified, 'desktop');
    assert.equal(typeof exit.ended, 'number');
    // Run again (a wrapper retried): the code stays and nobody is notified twice.
    assert.equal((await runHook([job.dir, '0'], { set: { BUNSHIN_DESKTOP_ANY_OS: '1' }, drop: ['BUNSHIN_JOB_NOTIFY_CMD'] })).code, 0);
    assert.equal(helper.calls.filter((m) => m.method === 'notify').length, 1);
    assert.deepEqual(readExit(job.dir), exit);

    // The wrapper's own record wins over the argument, and a helper that cannot show it counts as none.
    const kept = makeJob({ exit: { code: 3, ended: 1700000000000 } });
    await runHook([kept.dir, '9'], { set: { BUNSHIN_DESKTOP_ANY_OS: '1' }, drop: ['BUNSHIN_JOB_NOTIFY_CMD'] });
    assert.deepEqual(readExit(kept.dir), { code: 3, ended: 1700000000000, notified: 'desktop' });
  } finally {
    await helper.close();
  }
  const quiet = await fakeHelper(() => ({ shown: false }));
  try {
    const job = makeJob();
    await runHook([job.dir, '0'], { set: { BUNSHIN_DESKTOP_ANY_OS: '1' }, drop: ['BUNSHIN_JOB_NOTIFY_CMD'] });
    assert.equal(quiet.calls.filter((m) => m.method === 'notify').length, 1);
    assert.equal(readExit(job.dir).notified, 'none');
  } finally {
    await quiet.close();
  }
});

test('finish hook: features.notify false sends nothing; no helper, no meta.json, no directory: exit 0', { skip }, async () => {
  const helper = await fakeHelper();
  const gate = loadGate();
  try {
    saveGate({ ...gate, features: { ...gate.features, notify: false } });
    const job = makeJob();
    const r = await runHook([job.dir, '2'], { set: { BUNSHIN_DESKTOP_ANY_OS: '1' }, drop: ['BUNSHIN_JOB_NOTIFY_CMD'] });
    assert.equal(r.code, 0, r.out);
    assert.equal(helper.calls.length, 0);
    assert.deepEqual({ ...readExit(job.dir), ended: 0 }, { code: 2, ended: 0, notified: 'none' });
  } finally {
    saveGate(gate);
    await helper.close();
  }
  // No helper running: silently none.
  const lonely = makeJob();
  assert.equal((await runHook([lonely.dir, '1'], { set: { BUNSHIN_DESKTOP_ANY_OS: '1' }, drop: ['BUNSHIN_JOB_NOTIFY_CMD'] })).code, 0);
  assert.equal(readExit(lonely.dir).notified, 'none');
  // meta.json missing: the code is still recorded.
  const bare = makeJob();
  fs.rmSync(path.join(bare.dir, 'meta.json'));
  const r = await runHook([bare.dir, '4']);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, '');
  assert.equal(readExit(bare.dir).code, 4);
  assert.equal(readExit(bare.dir).notified, 'none');
  // Nothing sensible to work on: still exit 0, and nothing is created.
  const gone = path.join(jobsDir, '20200101-000000-dead');
  assert.equal((await runHook([gone, '1'])).code, 0);
  assert.equal(fs.existsSync(gone), false);
  assert.equal((await runHook([])).code, 0);
  assert.equal((await runHook(['relative/dir'])).code, 0);
  const notJob = path.join(env.work, 'not-a-job');
  fs.mkdirSync(notJob);
  assert.equal((await runHook([notJob, '1'])).code, 0);
  assert.deepEqual(fs.readdirSync(notJob), []);
});

test('finishJob keeps a stopped job as it is; a garbage code becomes null', { skip }, async () => {
  let shown = 0;
  const notify = async () => {
    shown++;
    return true;
  };
  const stopped = makeJob({ exit: { code: null, stopped: true, ended: 1700000000000, notified: 'none' } });
  await finishJob(stopped.dir, '0', { notify });
  assert.deepEqual(readExit(stopped.dir), { code: null, stopped: true, ended: 1700000000000, notified: 'none' });
  assert.equal(shown, 0);
  const odd = makeJob();
  const rec = await finishJob(odd.dir, 'abc', { now: 1700000001000, notify });
  assert.deepEqual(rec, { code: null, ended: 1700000001000, notified: 'desktop' });
  assert.equal(shown, 1);
  const neg = makeJob();
  assert.equal((await finishJob(neg.dir, '-1073741510', { notify: async () => false })).code, -1073741510);
  assert.equal(await finishJob(path.join(env.work, 'nope'), '0', { notify }), null);
});

test('desktopNotify on Linux: notify-send only with a session bus; the test override', { skip }, async () => {
  const log = path.join(env.root, 'notify.log');
  const bus = path.join(env.root, 'bus');
  const base = { PATH: FAKE_BIN, GATE_JOBS_FAKE_LOG: log, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` };
  // The bus named in the environment does not exist: nothing is run.
  assert.equal(await desktopNotify('bunshin', 'hello', { platform: 'linux', env: base }), false);
  assert.equal(fs.existsSync(log), false);
  fs.writeFileSync(bus, '');
  assert.equal(await desktopNotify('bunshin', '-n hello "x"', { platform: 'linux', env: base }), true);
  assert.equal(fs.readFileSync(log, 'utf8'), `unix:path=${bus}|--app-name=bunshin|--|bunshin|-n hello "x"|`);
  // BUNSHIN_JOB_NOTIFY_CMD: off shows nothing, a program gets <title> <message> and its exit code decides.
  fs.rmSync(log);
  assert.equal(await desktopNotify('t', 'm', { platform: 'linux', env: { ...base, BUNSHIN_JOB_NOTIFY_CMD: 'off' } }), false);
  assert.equal(fs.existsSync(log), false);
  assert.equal(await desktopNotify('t', 'm s g', { env: { PATH: '/nonexistent', GATE_JOBS_FAKE_LOG: log, BUNSHIN_JOB_NOTIFY_CMD: path.join(FAKE_BIN, 'record-args') } }), true);
  assert.equal(fs.readFileSync(log, 'utf8'), 't|m s g|');
  assert.equal(await desktopNotify('t', 'm', { env: { BUNSHIN_JOB_NOTIFY_CMD: path.join(FAKE_BIN, 'missing') } }), false);
  // An OS without a mechanism of its own.
  assert.equal(await desktopNotify('t', 'm', { platform: 'freebsd', env: {} }), false);
});

// --- B1: the notice for the AI ------------------------------------------------------------------

test('pendingJobNotices: a finished job is announced once, only to the peer that started it', () => {
  const now = Date.now();
  // Whatever earlier tests left behind is not part of this test.
  pendingJobNotices('alice');
  pendingJobNotices('bob');
  const done = makeJob({ name: 'nightly "build"\n', exit: { code: 3, ended: now - 185000, notified: 'none' } });
  const running = makeJob({ name: 'still going' });
  const stopped = makeJob({ exit: { code: null, stopped: true, ended: now - 1000, notified: 'none' } });
  const old = makeJob({ node: null, exit: { code: 0, ended: '2026-01-01T00:00:00Z' } });
  const bobs = makeJob({ peer: 'bob', name: '', exit: { code: 0, ended: now - 5000, notified: 'none' } });
  assert.deepEqual(pendingJobNotices('carol', { now }), []);
  assert.deepEqual(pendingJobNotices('', { now }), []);
  assert.deepEqual(pendingJobNotices('alice', { now }), [`[bunshin] Job ${done.id} "nightly "build"" finished 3 min ago: exit=3. Read its output with job_output.`]);
  assert.deepEqual(pendingJobNotices('alice', { now }), [], 'never twice');
  assert.ok(fs.existsSync(path.join(done.dir, 'announced')));
  assert.equal(fs.existsSync(path.join(stopped.dir, 'announced')), false);
  assert.equal(fs.existsSync(path.join(old.dir, 'announced')), false, 'jobs of a version without notices are left alone');
  assert.deepEqual(pendingJobNotices('bob', { now }), [`[bunshin] Job ${bobs.id} "true" finished 5 s ago: exit=0. Read its output with job_output.`]);
  // The running job is announced when it ends, also by a call that comes much later.
  fs.writeFileSync(path.join(running.dir, 'exit.json'), JSON.stringify({ code: 0, ended: now }));
  assert.deepEqual(pendingJobNotices('alice', { now: now + 3 * 3600000 }), [`[bunshin] Job ${running.id} "still going" finished 3 h ago: exit=0. Read its output with job_output.`]);
  // Another gate process announced it first (the marker exists): nothing here.
  const elsewhere = makeJob({ exit: { code: 0, ended: now } });
  markJobAnnounced(elsewhere.id);
  assert.deepEqual(pendingJobNotices('alice', { now }), []);
  // At most ten per call; the rest follows with the next call.
  const many = Array.from({ length: 12 }, () => makeJob({ exit: { code: 0, ended: now } }));
  assert.equal(pendingJobNotices('alice', { now }).length, 10);
  assert.equal(pendingJobNotices('alice', { now }).length, 2);
  assert.ok(many.every((j) => fs.existsSync(path.join(j.dir, 'announced'))));
});

test('job_output and job_list show the end to the peer that started the job: no notice afterwards', async () => {
  pendingJobNotices('alice');
  const ctx = { os: 'linux', peerId: 'alice', machineId: 'box', decide: () => ({ mode: 'auto' }) };
  const seen = makeJob({ exit: { code: 0, ended: Date.now(), notified: 'none' } });
  const listed = makeJob({ exit: { code: 1, ended: Date.now(), notified: 'none' } });
  const bobs = makeJob({ peer: 'bob', exit: { code: 0, ended: Date.now(), notified: 'none' } });
  assert.match((await nativeRule('job_output').handler(ctx, { id: seen.id })).content[0].text, /finished exit=0/);
  assert.ok(fs.existsSync(path.join(seen.dir, 'announced')));
  // Reading somebody else's job tells its owner nothing.
  await nativeRule('job_output').handler(ctx, { id: bobs.id });
  assert.equal(fs.existsSync(path.join(bobs.dir, 'announced')), false);
  assert.equal(fs.existsSync(path.join(listed.dir, 'announced')), false);
  assert.match((await nativeRule('job_list').handler(ctx, {})).content[0].text, new RegExp(`${listed.id}\\s+finished exit=1`));
  assert.ok(fs.existsSync(path.join(listed.dir, 'announced')));
  assert.deepEqual(pendingJobNotices('alice'), []);
  assert.equal(pendingJobNotices('bob').length, 1);
});

test('a session that asked for job notices gets the end of its job with the next tool result', { skip }, async () => {
  const open = async (peer, jobNotices) => {
    const c = new McpClient(spawnGate({ peer, mode: 'mcp' }));
    await c.rpc.request('initialize', { protocolVersion: '2025-06-18', capabilities: jobNotices ? { experimental: { bunshin: { jobNotices: true } } } : {}, clientInfo: { name: 'test', version: '0' } });
    c.rpc.notify('notifications/initialized');
    return c;
  };
  const c = await open('alice', true);
  // (A job that ends before job_start returns is announced with that very result.)
  const s = await c.text('job_start', { command: 'sleep 0.5; exit 2', name: 'quick' });
  assert.ok(!s.text.includes('[bunshin] Job'));
  const id = /Started job (\S+)/.exec(s.text)[1];
  await waitFor(() => fs.existsSync(path.join(jobsDir, id, 'exit.json')), 10000, 'the job to end');
  // A client that did not ask (bunshin run, another accessor) neither gets nor consumes the notice.
  const plain = await open('alice', false);
  assert.ok(!(await plain.text('notes_get')).text.includes('[bunshin] Job'));
  await plain.close();
  const other = await open('bob', true);
  assert.ok(!(await other.text('notes_get')).text.includes('[bunshin] Job'));
  await other.close();
  const r = await c.text('notes_get');
  assert.match(r.text, new RegExp(`\\n\\[bunshin\\] Job ${id} "quick" finished \\d+ s ago: exit=2\\. Read its output with job_output\\.$`));
  assert.ok(!(await c.text('notes_get')).text.includes('[bunshin] Job'), 'once');
  // Reading the job's output shows its end: no notice is added to that result or later.
  const s2 = await c.text('job_start', { command: 'sleep 0.5', name: 'second' });
  const id2 = /Started job (\S+)/.exec(s2.text)[1];
  await waitFor(() => fs.existsSync(path.join(jobsDir, id2, 'exit.json')), 10000, 'the second job to end');
  const o = await c.text('job_output', { id: id2 });
  assert.match(o.text, /finished exit=0/);
  assert.ok(!o.text.includes('[bunshin] Job'));
  assert.ok(!(await c.text('notes_get')).text.includes('[bunshin] Job'));
  await c.close();
});

// --- B1: process identity ----------------------------------------------------------------------

test('processStartKey: stable for a live process, null for none; the parsers', async () => {
  const mine = processStartKey(process.pid);
  assert.equal(typeof mine, 'string');
  assert.equal(processStartKey(process.pid), mine);
  assert.equal(processStartKey(999999999), null);
  assert.equal(processStartKey(0), null);
  assert.equal(processStartKey(null), null);
  const child = await jobLikeProcess('none');
  const keys = processStartKeys([process.pid, child.pid, 999999999]);
  assert.equal(keys.get(process.pid), mine);
  assert.equal(typeof keys.get(child.pid), 'string');
  assert.notEqual(keys.get(child.pid), mine);
  assert.equal(keys.get(999999999), null);
  // /proc/<pid>/stat: the command name may contain spaces and parentheses.
  const stat = '4242 (my (odd) name) S 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 987654 1000 10 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0';
  assert.equal(parseProcStatStart(stat), '987654');
  assert.equal(parseProcStatStart('garbage'), null);
  assert.equal(parseProcStatStart(''), null);
  // macOS `ps -o pid= -o lstart=` and the Windows listing (UTC ticks of CreationDate).
  assert.deepEqual([...parseStartKeyLines('  501 Thu Dec  3 17:26:00 2026\n 7 Thu Dec  3 09:01:02 2026\n\n')], [[501, 'Thu Dec 3 17:26:00 2026'], [7, 'Thu Dec 3 09:01:02 2026']]);
  assert.deepEqual([...parseStartKeyLines('1234 639000000000000000\r\n88 639000000012345678\r\n')], [[1234, '639000000000000000'], [88, '639000000012345678']]);
  assert.deepEqual([...parseStartKeyLines('no pid here\n')], []);
});

test('a job whose pid now belongs to another process is unknown, and job_stop kills nothing', { skip }, async () => {
  // The test's own pid with a key that is not its own: alive, but not this job.
  const self = makeJob({ pid: process.pid, startKey: 'not-my-start' });
  assert.deepEqual(jobStatus(self.meta), { status: 'unknown', code: null, ended: null, endedMs: null, detail: 'gone' });
  const refused = stopJob(self.id);
  assert.equal(refused.stopped, false);
  assert.equal(refused.status, 'unknown');
  assert.match(refused.reason, /nothing to stop/);
  assert.equal(fs.existsSync(path.join(self.dir, 'exit.json')), false, 'not recorded as stopped');

  // A live process that even carries the job id, started at another time than the job was.
  const id = makeJob().id;
  const child = await jobLikeProcess(id);
  const dir = path.join(jobsDir, id);
  const meta = { ...JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')), pid: child.pid, startKey: 'another:1' };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
  assert.equal(jobStatus(meta).status, 'unknown');
  const ctx = { os: 'linux', peerId: 'alice', machineId: 'box', decide: () => ({ mode: 'auto' }) };
  const viaTool = await nativeRule('job_stop').handler(ctx, { id });
  assert.equal(viaTool.isError, true);
  assert.match(viaTool.content[0].text, new RegExp(`^job ${id} was not stopped: `));
  assert.match((await nativeRule('job_list').handler(ctx, {})).content[0].text, new RegExp(`${id}\\s+unknown`));
  await sleep(200);
  assert.ok(alive(child.pid), 'the other process was not touched');

  // No key recorded and nothing else to go by (a job of an older version off Linux, or one whose
  // /proc entry cannot be read): alive, but unverified. On Linux the job id in the environment decides.
  const noKey = { ...meta, startKey: null };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(noKey));
  if (process.platform === 'linux') assert.equal(jobStatus(noKey).status, 'running');
  else assert.deepEqual([jobStatus(noKey).status, jobStatus(noKey).detail], ['unknown', 'unverified']);

  // With the right identity it is running and job_stop stops it.
  const right = { ...meta, startKey: processStartKey(child.pid) };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(right));
  assert.equal(jobStatus(right).status, 'running');
  assert.equal(listJobs().find((j) => j.id === id).status, 'running');
  const stopped = stopJob(id);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.status, 'stopped');
  await waitFor(() => !alive(child.pid), 5000, 'the job to die');
  const exit = readExit(dir);
  assert.equal(exit.stopped, true);
  assert.equal(typeof exit.ended, 'number');
  // Stopping it again reports the state and changes nothing.
  assert.deepEqual([stopJob(id).status, stopJob(id).stopped], ['stopped', false]);
});

test('Windows job files: the script ends with the exit epilogue, run.cmd keeps the code and runs the hook', () => {
  const dir = 'C:\\ProgramData\\bunshin\\data\\jobs\\20260101-000000-abcd';
  const f = windowsJobFiles({
    dir, command: 'python train.py # 100%', id: '20260101-000000-abcd',
    node: 'C:\\Program Files\\nodejs\\node.exe', ps: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', hook: 'C:\\ProgramData\\bunshin\\app\\src\\gate\\job-finish.js',
  });
  assert.equal(f.cmdPs1.charCodeAt(0), 0xfeff, 'UTF-8 BOM for PowerShell 5.1');
  // The epilogue starts on a line of its own (a trailing comment in the command cannot swallow it)
  // and reads $? before anything else.
  assert.equal(f.cmdPs1, `\uFEFF${PS_PREFIX}\r\npython train.py # 100%\r\n${PS_JOB_EPILOGUE}\r\n`);
  assert.deepEqual(PS_JOB_EPILOGUE.split('\r\n'), [
    '$bunshinJobOk = $?',
    'if ($bunshinJobOk) { exit 0 }',
    'if (($LASTEXITCODE -is [int]) -and ($LASTEXITCODE -ne 0)) { exit $LASTEXITCODE }',
    'exit 1',
  ]);
  const lines = f.runCmd.split('\r\n');
  assert.deepEqual(lines, [
    '@echo off',
    'set "BUNSHIN_JOB_ID=20260101-000000-abcd"',
    `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${dir}\\cmd.ps1" > "${dir}\\out.log" 2>&1`,
    'set "BUNSHIN_JOB_CODE=%ERRORLEVEL%"',
    `> "${dir}\\exit.json.tmp" echo {"code":%BUNSHIN_JOB_CODE%}`,
    `move /y "${dir}\\exit.json.tmp" "${dir}\\exit.json" >nul 2>&1`,
    `"C:\\Program Files\\nodejs\\node.exe" "C:\\ProgramData\\bunshin\\app\\src\\gate\\job-finish.js" "${dir}" %BUNSHIN_JOB_CODE% >nul 2>&1`,
    '',
  ]);
  // A percent sign in a path would start a variable in a batch file.
  assert.match(windowsJobFiles({ dir, command: 'x', id: 'i', node: 'C:\\100%\\node.exe', ps: 'p.exe', hook: 'h.js' }).runCmd, /"C:\\100%%\\node\.exe" "h\.js"/);
  assert.equal(path.basename(JOB_FINISH_HOOK), 'job-finish.js');
  assert.ok(fs.existsSync(JOB_FINISH_HOOK));
});

// --- B5: commands a crashed gate left running ----------------------------------------------------

test('a gate killed with SIGKILL leaves its run behind; the next session ends it', { skip }, async () => {
  const c = await McpClient.open({ peer: 'alice' });
  const r = await c.text('run', { command: 'sleep 60 & echo child=$!; echo shell=$$; wait', timeout_s: 1 });
  assert.match(r.text, /^status=running/);
  const child = Number(/child=(\d+)/.exec(r.text)[1]);
  const shell = Number(/shell=(\d+)/.exec(r.text)[1]);
  const pidsFile = path.join(env.gate, 'runs', `${c.child.pid}.pids`);
  const rec = JSON.parse(fs.readFileSync(pidsFile, 'utf8'));
  assert.equal(rec.gate.pid, c.child.pid);
  assert.deepEqual(rec.runs.map((x) => x.pid), [shell]);
  c.child.kill('SIGKILL');
  await c.child.exited;
  await sleep(300);
  assert.ok(alive(shell) && alive(child), 'nothing cleaned up: the gate had no chance to');
  const next = await McpClient.open({ peer: 'alice' });
  await waitFor(() => !alive(shell) && !alive(child), 5000, 'the orphan to be reaped');
  assert.equal(fs.existsSync(pidsFile), false);
  // A session that ends normally leaves no record behind.
  const own = path.join(env.gate, 'runs', `${next.child.pid}.pids`);
  const r2 = await next.text('run', { command: 'sleep 30', timeout_s: 1 });
  assert.match(r2.text, /^status=running/);
  assert.ok(fs.existsSync(own));
  await next.close();
  assert.equal(fs.existsSync(own), false);
});

test('reaping kills only a process whose identity still matches; a live gate keeps its record', { skip }, async () => {
  const runs = path.join(env.gate, 'runs');
  fs.mkdirSync(runs, { recursive: true });
  const dead = spawn('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore' });
  await new Promise((resolve) => dead.once('exit', resolve));
  const other = await jobLikeProcess('none');
  const orphan = await jobLikeProcess('none');
  const write = (gatePid, body) => {
    const f = path.join(runs, `${gatePid}.pids`);
    fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
    return f;
  };
  // Dead gate, but the recorded pid is another process by now (the key differs): left alone.
  const stale = write(dead.pid, { gate: { pid: dead.pid, key: 'k' }, runs: [{ id: 'r1', pid: other.pid, key: 'not-its-start' }, { id: 'r2', pid: other.pid }, { id: 'r3', pid: 999999999, key: 'x' }] });
  assert.equal(await reapOrphanRuns(), 0);
  assert.equal(fs.existsSync(stale), false, 'the record is removed either way');
  await sleep(100);
  assert.ok(alive(other.pid));
  // A gate that is alive keeps its record and its commands, whatever the record says.
  const live = write(process.pid, { gate: { pid: process.pid, key: processStartKey(process.pid) }, runs: [{ id: 'r1', pid: orphan.pid, key: processStartKey(orphan.pid) }] });
  assert.equal(await reapOrphanRuns(), 0);
  assert.ok(fs.existsSync(live) && alive(orphan.pid));
  fs.rmSync(live);
  // The gate pid is alive but it is a different process than the one that wrote the record.
  const reused = write(other.pid, { gate: { pid: other.pid, key: 'an-earlier-process' }, runs: [{ id: 'r1', pid: orphan.pid, key: processStartKey(orphan.pid) }] });
  assert.equal(await reapOrphanRuns(), 1);
  assert.equal(fs.existsSync(reused), false);
  await waitFor(() => !alive(orphan.pid), 5000, 'the orphan to die');
  assert.ok(alive(other.pid));
  // A torn record of a dead gate is just removed.
  const torn = write(dead.pid, '{"gate":');
  assert.equal(await reapOrphanRuns(), 0);
  assert.equal(fs.existsSync(torn), false);
});

test('pruneRunLogs keeps the .pids file of a live gate whatever its age', () => {
  const runs = path.join(env.gate, 'runs');
  fs.mkdirSync(runs, { recursive: true });
  const old = new Date(Date.now() - 10 * DAY);
  const mk = (name) => {
    const f = path.join(runs, name);
    fs.writeFileSync(f, '{}');
    fs.utimesSync(f, old, old);
    return f;
  };
  const live = mk(`${process.pid}.pids`);
  const deadGate = mk('999999999.pids');
  const oldLog = mk('r0000aaaa.log');
  const fresh = path.join(runs, 'r0000bbbb.log');
  fs.writeFileSync(fresh, 'x');
  pruneRunLogs(3);
  assert.ok(fs.existsSync(live), 'a session can stay open for days');
  assert.equal(fs.existsSync(deadGate), false);
  assert.equal(fs.existsSync(oldLog), false);
  assert.ok(fs.existsSync(fresh));
  fs.rmSync(live);
  fs.rmSync(fresh);
});

// --- B6: pruning, jobs that may not survive a logout -------------------------------------------

test('pruneJobs: finished, stopped and gone jobs past the keep time go; running and recent unknown stay; once per hour', async () => {
  const now = Date.UTC(2026, 5, 1);
  // Jobs of earlier tests are not part of this one; the stamp of that clean-up is removed again.
  pruneJobs({ now, force: true });
  fs.rmSync(path.join(jobsDir, '.pruned'));
  const before = new Set(fs.readdirSync(jobsDir));
  const oldDone = makeJob({ exit: { code: 0, ended: now - 15 * DAY, notified: 'none' } });
  const oldStopped = makeJob({ exit: { code: null, stopped: true, ended: now - 20 * DAY } });
  const oldIso = makeJob({ exit: { code: 1, ended: new Date(now - 30 * DAY).toISOString() } });
  const noEnded = makeJob({ exit: { code: 1 } }); // minimal file of the Windows wrapper: the file time counts
  fs.utimesSync(path.join(noEnded.dir, 'exit.json'), new Date(now - 16 * DAY), new Date(now - 16 * DAY));
  const recent = makeJob({ exit: { code: 0, ended: now - 13 * DAY } });
  const unknown = makeJob({ started: now - 100 * DAY }); // no exit.json, no such process, files written lately
  const running = makeJob({ started: now - 100 * DAY });
  const live = await jobLikeProcess(running.id);
  fs.writeFileSync(path.join(running.dir, 'meta.json'), JSON.stringify({ ...running.meta, pid: live.pid, startKey: processStartKey(live.pid) }));
  // Gone without an exit status (reboot, OOM killer, exit.json not written on a full disk) and
  // untouched for longer than the keep time: removed. Also when its pid now belongs to another process.
  const gone = makeJob({ started: now - 40 * DAY });
  const other = await jobLikeProcess('another-job');
  const reused = makeJob({ started: now - 40 * DAY, pid: other.pid, startKey: 'an-earlier-process' });
  const age = (j, days) => {
    for (const f of ['meta.json', 'out.log']) fs.utimesSync(path.join(j.dir, f), new Date(now - days * DAY), new Date(now - days * DAY));
  };
  age(gone, 30);
  age(reused, 30);
  // A running job that has been silent for a month stays: the process check decides, not the age.
  age(running, 30);
  // Gone, but its output was written within the keep time: stays for now.
  const goneRecent = makeJob({ started: now - 40 * DAY });
  age(goneRecent, 30);
  fs.utimesSync(path.join(goneRecent.dir, 'out.log'), new Date(now - 2 * DAY), new Date(now - 2 * DAY));
  const left = () => fs.readdirSync(jobsDir).filter((n) => !before.has(n) && n !== '.pruned').sort();
  assert.equal(pruneJobs({ now }), 6);
  assert.ok(alive(other.pid), 'pruning never kills anything');
  assert.deepEqual(left(), [recent.id, unknown.id, running.id, goneRecent.id].sort());
  fs.rmSync(goneRecent.dir, { recursive: true });
  assert.deepEqual(left(), [recent.id, unknown.id, running.id].sort());
  // Within the hour nothing is looked at again, also from another gate process (the stamp is a file).
  const late = makeJob({ exit: { code: 0, ended: now - 15 * DAY } });
  assert.equal(pruneJobs({ now: now + 59 * 60000 }), 0);
  assert.ok(fs.existsSync(late.dir));
  assert.equal(pruneJobs({ now: now + 61 * 60000 }), 1);
  assert.equal(fs.existsSync(late.dir), false);
  // BUNSHIN_JOB_KEEP_DAYS: 0 keeps everything, another number is the limit.
  const saved = process.env.BUNSHIN_JOB_KEEP_DAYS;
  try {
    process.env.BUNSHIN_JOB_KEEP_DAYS = '0';
    assert.equal(pruneJobs({ now: now + 400 * DAY, force: true }), 0);
    process.env.BUNSHIN_JOB_KEEP_DAYS = '10';
    assert.equal(pruneJobs({ now, force: true }), 1);
    assert.equal(fs.existsSync(recent.dir), false);
    process.env.BUNSHIN_JOB_KEEP_DAYS = 'nonsense';
    assert.equal(pruneJobs({ now, force: true }), 0);
  } finally {
    if (saved === undefined) delete process.env.BUNSHIN_JOB_KEEP_DAYS;
    else process.env.BUNSHIN_JOB_KEEP_DAYS = saved;
  }
  assert.deepEqual(left(), [unknown.id, running.id].sort());
  // Only job directories are ever removed.
  fs.writeFileSync(path.join(jobsDir, 'stray.txt'), 'x');
  fs.mkdirSync(path.join(jobsDir, 'not-a-job'));
  fs.writeFileSync(path.join(jobsDir, 'not-a-job', 'exit.json'), JSON.stringify({ code: 0, ended: 1 }));
  pruneJobs({ now, force: true });
  assert.ok(fs.existsSync(path.join(jobsDir, 'stray.txt')) && fs.existsSync(path.join(jobsDir, 'not-a-job')));
  fs.rmSync(path.join(jobsDir, 'stray.txt'));
  fs.rmSync(path.join(jobsDir, 'not-a-job'), { recursive: true });
});

test('pruneJobs removes old jobs also when the stamp cannot be written (full disk)', () => {
  const now = Date.UTC(2026, 6, 1);
  const stamp = path.join(jobsDir, '.pruned');
  fs.rmSync(stamp, { recursive: true, force: true });
  // A directory in place of the stamp: writing it fails (EISDIR), as writing fails with ENOSPC.
  fs.mkdirSync(stamp);
  try {
    const done = makeJob({ exit: { code: 0, ended: now - 30 * DAY } });
    const gone = makeJob({ started: now - 40 * DAY });
    for (const f of ['meta.json', 'out.log']) fs.utimesSync(path.join(gone.dir, f), new Date(now - 30 * DAY), new Date(now - 30 * DAY));
    const removed = pruneJobs({ now });
    assert.equal(fs.existsSync(done.dir), false);
    assert.equal(fs.existsSync(gone.dir), false);
    assert.equal(removed, 2, fs.readdirSync(jobsDir).join(' '));
    // listJobs prunes too and does not fail over the stamp.
    const again = makeJob({ exit: { code: 0, ended: Date.now() - 30 * DAY } });
    assert.ok(!listJobs().some((j) => j.id === again.id));
    assert.equal(fs.existsSync(again.dir), false);
  } finally {
    fs.rmSync(stamp, { recursive: true, force: true });
  }
});

// Output of real loginctl (systemd 255). The kill settings are properties of the manager, read
// with `show-session` and no session id; the user object has Linger but no kill setting.
const LOGIND_MANAGER_DEFAULT = 'KillUserProcesses=no\nKillOnlyUsers=\nKillExcludeUsers=root\n';
const LOGIND_MANAGER_KILL = 'KillUserProcesses=yes\nKillOnlyUsers=\nKillExcludeUsers=root\n';
const LOGIND_USER_FULL = [
  'UID=1000', 'GID=1000', 'Name=alice', 'Timestamp=Mon 2026-11-30 09:12:01 UTC', 'TimestampMonotonic=12345678',
  'RuntimePath=/run/user/1000', 'Service=user@1000.service', 'Slice=user-1000.slice', 'Display=3', 'State=active',
  'Sessions=3', 'IdleHint=no', 'IdleSinceHint=0', 'IdleSinceHintMonotonic=0', 'Linger=no', '',
].join('\n');

test('logind: the kill settings come from the manager, Linger from the user (real loginctl output)', () => {
  assert.deepEqual(parseLoginctlManager(LOGIND_MANAGER_DEFAULT), { killUserProcesses: false, killOnlyUsers: [], killExcludeUsers: ['root'] });
  assert.deepEqual(parseLoginctlManager('KillUserProcesses=yes\nKillOnlyUsers=alice bob\nKillExcludeUsers=root carol\n'),
    { killUserProcesses: true, killOnlyUsers: ['alice', 'bob'], killExcludeUsers: ['root', 'carol'] });
  // A loginctl that leaves empty properties out.
  assert.deepEqual(parseLoginctlManager('KillUserProcesses=yes\nKillExcludeUsers=root\n'), { killUserProcesses: true, killOnlyUsers: null, killExcludeUsers: ['root'] });
  assert.deepEqual(parseLoginctlUser(LOGIND_USER_FULL), { linger: false });
  assert.deepEqual(parseLoginctlUser('Linger=yes\n'), { linger: true });
  // The user object has no kill setting: a show-user answer says nothing about it.
  assert.equal(logindStateFrom(null, LOGIND_USER_FULL, 'alice').killProcesses, null);
  assert.equal(logindStateFrom(LOGIND_USER_FULL, LOGIND_USER_FULL, 'alice').killProcesses, null);

  const m = (text) => parseLoginctlManager(text);
  assert.equal(logindShallKill(m(LOGIND_MANAGER_DEFAULT), 'alice'), false);
  assert.equal(logindShallKill(m(LOGIND_MANAGER_KILL), 'alice'), true);
  assert.equal(logindShallKill(m(LOGIND_MANAGER_KILL), 'root'), false, 'root is excluded by default');
  assert.equal(logindShallKill(m('KillUserProcesses=yes\nKillOnlyUsers=\nKillExcludeUsers=\n'), 'root'), true, 'an empty exclude list spares no one');
  assert.equal(logindShallKill(m('KillUserProcesses=yes\nKillOnlyUsers=\nKillExcludeUsers=root alice\n'), 'alice'), false);
  // KillOnlyUsers overrides KillUserProcesses, both ways.
  assert.equal(logindShallKill(m('KillUserProcesses=no\nKillOnlyUsers=alice\nKillExcludeUsers=root\n'), 'alice'), true);
  assert.equal(logindShallKill(m('KillUserProcesses=yes\nKillOnlyUsers=alice\nKillExcludeUsers=root\n'), 'bob'), false);
  // ...but an excluded user stays excluded.
  assert.equal(logindShallKill(m('KillUserProcesses=no\nKillOnlyUsers=alice\nKillExcludeUsers=alice\n'), 'alice'), false);
  assert.equal(logindShallKill(m('Failed to connect to bus: No such file or directory\n'), 'alice'), null);
  assert.equal(logindShallKill(null, 'alice'), null);
});

test('status warnings: logind kills user processes, large job logs, leftover browser download', () => {
  const kill = logindStateFrom(LOGIND_MANAGER_KILL, 'Linger=no\n', 'alice');
  assert.deepEqual(kill, { killProcesses: true, linger: false });
  assert.match(logindWarning(kill), /jobs may be killed when the last session of this user ends.*enable lingering with `loginctl enable-linger`/);
  assert.equal(logindWarning(logindStateFrom(LOGIND_MANAGER_KILL, 'Linger=yes\n', 'alice')), null);
  assert.equal(logindWarning(logindStateFrom(LOGIND_MANAGER_DEFAULT, 'Linger=no\n', 'alice')), null);
  assert.equal(logindWarning(logindStateFrom(LOGIND_MANAGER_KILL, 'Linger=no\n', 'root')), null);
  assert.deepEqual(logindStateFrom(null, null, 'alice'), { killProcesses: null, linger: null });
  assert.equal(logindWarning(logindStateFrom('', '', 'alice')), null);
  assert.equal(logindWarning(null), null);

  const tree = path.join(env.root, 'tree');
  fs.mkdirSync(path.join(tree, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'one'), Buffer.alloc(1000));
  fs.writeFileSync(path.join(tree, 'a', 'b', 'two'), Buffer.alloc(2500));
  if (process.platform !== 'win32') fs.symlinkSync('/', path.join(tree, 'a', 'link'));
  assert.deepEqual(dirSize(tree), { bytes: 3500, truncated: false, exists: true });
  assert.equal(dirSize(tree, { maxEntries: 1 }).truncated, true);
  assert.deepEqual(dirSize(path.join(tree, 'missing')), { bytes: 0, truncated: false, exists: false });

  assert.equal(jobsSizeWarning({ bytes: 1024 ** 3, truncated: false, exists: true }, '/g/jobs'), null);
  const big = jobsSizeWarning({ bytes: 2.5 * 1024 ** 3, truncated: false, exists: true }, '/g/jobs');
  assert.match(big, /^job logs use 2\.5 GB in \/g\/jobs; finished jobs and jobs whose process is gone are removed after 14 days, a running job keeps its whole log; /);
  // It says how to free the space now: no tool deletes a job.
  assert.match(big, /end jobs that are no longer needed with job_stop and delete the directories of jobs that are not running from \/g\/jobs/);
  const savedKeep = process.env.BUNSHIN_JOB_KEEP_DAYS;
  process.env.BUNSHIN_JOB_KEEP_DAYS = '0';
  try {
    assert.match(jobsSizeWarning({ bytes: 2 * 1024 ** 3, truncated: false, exists: true }, '/g/jobs'), /; jobs are never removed \(BUNSHIN_JOB_KEEP_DAYS=0\), /);
  } finally {
    if (savedKeep === undefined) delete process.env.BUNSHIN_JOB_KEEP_DAYS;
    else process.env.BUNSHIN_JOB_KEEP_DAYS = savedKeep;
  }
  assert.match(jobsSizeWarning({ bytes: 3 * 1024 ** 3, truncated: true, exists: true }, '/g/jobs'), /more than 3 GB/);
  assert.equal(puppeteerLeftoverWarning({ bytes: 0, truncated: false, exists: false }, '/h/.cache/puppeteer'), null);
  assert.equal(puppeteerLeftoverWarning({ bytes: 600 * 1024 ** 2, truncated: false, exists: true }, '/h/.cache/puppeteer'), '/h/.cache/puppeteer (600 MB) holds a browser the engine of an earlier bunshin version downloaded; bunshin no longer uses it and it can be deleted');
});

test('status reports a leftover engine puppeteer-cache and never fails over the housekeeping checks', async () => {
  const { systemStatus } = await import('../src/gate/sysinfo.js');
  const cache = path.join(env.home, '.claude-server-commander', 'puppeteer-cache');
  fs.mkdirSync(path.join(cache, 'chrome'), { recursive: true });
  fs.writeFileSync(path.join(cache, 'chrome', 'bin'), Buffer.alloc(4096));
  const st = await systemStatus({ gate: loadGate() });
  assert.ok(st.warnings.includes(`${cache} (1 MB) holds a browser the engine of an earlier bunshin version downloaded; bunshin no longer uses it and it can be deleted`), JSON.stringify(st.warnings));
  assert.ok(fs.existsSync(cache), 'nothing deletes it');
  fs.rmSync(cache, { recursive: true });
  assert.ok(!(await systemStatus({ gate: loadGate() })).warnings.some((w) => /puppeteer/.test(w)));
});

test('Linux with KillUserProcesses=yes: the job starts in a transient user scope and is still tracked', { skip: process.platform !== 'linux' }, async () => {
  const log = path.join(env.root, 'systemd-run.log');
  const jobsJs = fileURLToPath(new URL('../src/gate/jobs.js', import.meta.url));
  const script = `import { startJob } from ${JSON.stringify(jobsJs)}; const m = await startJob({ command: 'sleep 0.3; exit 4', peer: 'alice' }); console.log(JSON.stringify(m));`;
  // A process of its own: what logind says is asked once per gate process.
  const start = (kill, more = {}) => new Promise((resolve, reject) => {
    const e = { ...process.env, PATH: `${FAKE_BIN}${path.delimiter}${process.env.PATH}`, GATE_JOBS_FAKE_LOG: log, GATE_JOBS_FAKE_KILL: kill, ...more };
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.once('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || `exit ${code}`))));
  });
  const meta = await start('yes');
  // One line per call (the command itself may span lines).
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('--user '));
  assert.match(calls[0], /^--user --scope --quiet --collect --unit=bunshin-probe-\d+-[0-9a-f]+ \/bin\/sh -c :$/, 'probed with the same options');
  assert.match(calls[1], new RegExp(`^--user --scope --quiet --collect --unit=bunshin-job-${meta.id} /bin/sh -c `));
  assert.equal(calls.length, 2);
  // The recorded pid is the wrapper itself (systemd-run execs it), so status and job_stop still work.
  assert.equal(typeof meta.startKey, 'string');
  const exit = await waitFor(() => {
    try {
      return readExit(path.join(jobsDir, meta.id));
    } catch {
      return null;
    }
  }, 10000, 'the job in the scope to finish');
  assert.equal(exit.code, 4);
  // Default logind settings: the ssh session's scope is the safer place, nothing is moved.
  fs.rmSync(log);
  const plain = await start('no');
  assert.equal(fs.existsSync(log), false);
  await waitFor(() => fs.existsSync(path.join(jobsDir, plain.id, 'exit.json')), 10000, 'the plain job to finish');
  // This user excluded from the killing: no scope either.
  const me = os.userInfo().username;
  const spared = await start('yes', { GATE_JOBS_FAKE_KILL_EXCLUDE: `root ${me}` });
  assert.equal(fs.existsSync(log), false);
  await waitFor(() => fs.existsSync(path.join(jobsDir, spared.id, 'exit.json')), 10000, 'the spared job to finish');
  // KillOnlyUsers naming this user kills its processes even with KillUserProcesses=no.
  const only = await start('no', { GATE_JOBS_FAKE_KILL_ONLY: me });
  assert.match(fs.readFileSync(log, 'utf8'), new RegExp(`--unit=bunshin-job-${only.id} `));
  await waitFor(() => fs.existsSync(path.join(jobsDir, only.id, 'exit.json')), 10000, 'the KillOnlyUsers job to finish');
});

test('Linux: logindUserState asks loginctl for the manager kill settings and the user Linger; status warns', { skip: process.platform !== 'linux' }, async () => {
  const jobsJs = fileURLToPath(new URL('../src/gate/jobs.js', import.meta.url));
  const sysinfoJs = fileURLToPath(new URL('../src/gate/sysinfo.js', import.meta.url));
  const script = `import { logindUserState } from ${JSON.stringify(jobsJs)}; import { logindWarning } from ${JSON.stringify(sysinfoJs)};
    const s = logindUserState(); console.log(JSON.stringify({ s, w: logindWarning(s) }));`;
  // The stand-in prints only the properties asked for, like the real loginctl.
  const ask = (more) => new Promise((resolve, reject) => {
    const e = { ...process.env, PATH: `${FAKE_BIN}${path.delimiter}${process.env.PATH}`, ...more };
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.once('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || `exit ${code}`))));
  });
  const killed = await ask({ GATE_JOBS_FAKE_KILL: 'yes' });
  assert.deepEqual(killed.s, { killProcesses: true, linger: false });
  assert.match(killed.w, /jobs may be killed when the last session of this user ends/);
  assert.deepEqual((await ask({ GATE_JOBS_FAKE_KILL: 'yes', GATE_JOBS_FAKE_LINGER: 'yes' })).s, { killProcesses: true, linger: true });
  const dflt = await ask({ GATE_JOBS_FAKE_KILL: 'no' });
  assert.deepEqual(dflt.s, { killProcesses: false, linger: false });
  assert.equal(dflt.w, null);
});

test('Linux: when systemd-run fails for a job after the probe passed, the job starts without the scope', { skip: process.platform !== 'linux' }, async () => {
  const log = path.join(env.root, 'systemd-run-fail.log');
  const jobsJs = fileURLToPath(new URL('../src/gate/jobs.js', import.meta.url));
  // Two jobs in one gate process: the second does not try the scope again.
  const script = `import { startJob } from ${JSON.stringify(jobsJs)};
    const a = await startJob({ command: 'echo one; exit 4', peer: 'alice' });
    const b = await startJob({ command: 'exit 5', peer: 'alice' });
    console.log(JSON.stringify([a, b]));`;
  const [a, b] = await new Promise((resolve, reject) => {
    const e = { ...process.env, PATH: `${FAKE_BIN}${path.delimiter}${process.env.PATH}`, GATE_JOBS_FAKE_LOG: log, GATE_JOBS_FAKE_KILL: 'yes', GATE_JOBS_FAKE_JOBFAIL: '1' };
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.once('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || `exit ${code}`))));
  });
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('--user '));
  assert.match(calls[0], /--unit=bunshin-probe-/);
  assert.match(calls[1], new RegExp(`--unit=bunshin-job-${a.id} `));
  assert.equal(calls.length, 2, 'the failed runner is not used again');
  for (const [m, code] of [[a, 4], [b, 5]]) {
    const exit = await waitFor(() => {
      try {
        return readExit(path.join(jobsDir, m.id));
      } catch {
        return null;
      }
    }, 10000, 'the job to finish');
    assert.equal(exit.code, code, 'the command ran, once');
    assert.equal(typeof m.startKey, 'string');
  }
  // The job's output is the command's, without systemd-run's error message.
  assert.equal(fs.readFileSync(path.join(jobsDir, a.id, 'out.log'), 'utf8'), 'one\n');
});
