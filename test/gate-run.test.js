import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gateEnv, teardown, newKeyLine, McpClient, alive, sleep, waitFor, readAudit } from './fixtures/gate-harness.mjs';
import { upsertPeer, readNotes } from '../src/core/gatestore.js';
import { RunManager, keyCreatedMs, processStartKey, pruneRunLogs } from '../src/gate/jobs.js';

// Jobs started here must never show a real desktop notification on the machine running the tests.
process.env.BUNSHIN_JOB_NOTIFY_CMD = 'off';
const env = gateEnv('bt-grun-');
after(async () => {
  await teardown(env.gate);
  env.cleanup();
});
const skip = process.platform === 'win32';
upsertPeer({ id: 'alice', keys: { ai: newKeyLine('alice') }, caps: 'full' });

test('run: exit code, stdout, stderr section, cwd; audit has the command', { skip }, async () => {
  const c = await McpClient.open({ peer: 'alice' });
  const r = await c.text('run', { command: 'echo out; echo err >&2; exit 4' });
  assert.equal(r.isError, false);
  assert.match(r.text, /^exit=4 \(\d+ ms\)\nout\n\[stderr\]\nerr$/);
  const cwd = await c.text('run', { command: 'pwd', cwd: env.work });
  assert.equal(cwd.text.split('\n')[1], fs.realpathSync(env.work));
  assert.match((await c.text('run', { command: 'true', cwd: path.join(env.work, 'missing') })).text, /does not exist/);
  assert.match((await c.text('run', { command: '' })).text, /non-empty "command"/);
  const sh = await c.text('run', { command: 'echo "$0"', shell: 'sh' });
  assert.match(sh.text, /^exit=0/);
  assert.match((await c.text('run', { command: 'dir', shell: 'cmd' })).text, /only available on Windows/);
  // UTF-8 output survives
  assert.match((await c.text('run', { command: "printf '影分身\\n'" })).text, /影分身/);
  // node is on PATH even under a login shell
  assert.match((await c.text('run', { command: 'node -e "console.log(40+2)"' })).text, /^exit=0 .*\n42$/);
  await c.close();
  const e = readAudit(env.gate).find((x) => x.tool === 'run' && x.summary === 'echo out; echo err >&2; exit 4');
  assert.equal(e.decision, 'auto');
  assert.equal(e.ok, true);
  assert.equal(e.cap, 'run');
});

test('run past its timeout keeps running: run_output waits for the rest, then the id is gone', { skip }, async () => {
  const c = await McpClient.open({ peer: 'alice' });
  const r = await c.text('run', { command: 'echo start; sleep 1.5; echo end; exit 7', timeout_s: 1 });
  const id = /status=running id=(r[0-9a-f]+)/.exec(r.text)[1];
  assert.match(r.text, /\nstart\n/);
  assert.match(r.text, /run_output/);
  // A paged read in between shows the output so far and does not move the "last read" mark.
  const page = await c.text('run_output', { id, offset: 0 });
  assert.match(page.text, new RegExp(`^status=running id=${id} \\(\\d+ ms so far\\)\\nstart\\n\\n\\[bytes 0-6 of 6 so far; next_offset=6\\]$`));
  const o = await c.text('run_output', { id, wait_s: 10 });
  assert.match(o.text, /^exit=7 \(\d+ ms\)\nend$/, 'only new output since the last read');
  assert.match((await c.text('run_output', { id })).text, /No running command with id/);
  // The complete output stays readable with offset after the command ended.
  const whole = await c.text('run_output', { id, offset: 0 });
  assert.match(whole.text, /^exit=7 \(\d+ ms\)\nstart\nend\n\n\[bytes 0-10 of 10; end of output\]$/);
  assert.match((await c.text('run_output', { id, offset: -1 })).text, /offset must be/);
  assert.match((await c.text('run_output', { id: 'r00000000', offset: 0 })).text, /No output is kept for run id/);
  // run_output with a short wait returns status=running and nothing new
  const r2 = await c.text('run', { command: 'sleep 3', timeout_s: 1 });
  const id2 = /id=(r[0-9a-f]+)/.exec(r2.text)[1];
  const o2 = await c.text('run_output', { id: id2, wait_s: 0 });
  assert.match(o2.text, new RegExp(`^status=running id=${id2}`));
  await c.text('run_kill', { id: id2 });
  await c.close();
});

test('run_kill kills the whole process tree', { skip }, async () => {
  const c = await McpClient.open({ peer: 'alice' });
  const r = await c.text('run', { command: 'sleep 20 & echo child=$!; echo shell=$$; wait', timeout_s: 1 });
  const id = /id=(r[0-9a-f]+)/.exec(r.text)[1];
  const child = Number(/child=(\d+)/.exec(r.text)[1]);
  const shell = Number(/shell=(\d+)/.exec(r.text)[1]);
  assert.ok(alive(child) && alive(shell));
  const k = await c.text('run_kill', { id });
  assert.match(k.text, new RegExp(`^Killed ${id}\\.\\nexit=signal SIGKILL`));
  await waitFor(() => !alive(child) && !alive(shell), 5000, 'tree to die');
  await c.close();
});

test('long output keeps head and tail; all of it is read in pages with run_output and offset', { skip }, async () => {
  const c = await McpClient.open({ peer: 'alice' });
  const texts = [];
  const text = async (name, args) => {
    const r = await c.text(name, args);
    texts.push(r.text);
    return r;
  };
  const r = await text('run', { command: 'i=0; while [ $i -lt 20000 ]; do echo "line $i ééé"; i=$((i+1)); done' });
  assert.match(r.text, /^exit=0/);
  assert.match(r.text, /\nline 0 ééé\n/);
  assert.match(r.text, /line 19999 ééé$/);
  const m = /\[\.\.\. (\d+) bytes omitted; read all of it with run_output, id "(r[0-9a-f]+)" and offset 0 \.\.\.\]/.exec(r.text);
  assert.ok(m, 'omission note');
  assert.ok(r.text.length < 110 * 1024);
  assert.ok(!r.text.includes('�'), 'cut on UTF-8 boundaries');
  // The run is over for a plain run_output, as before; with offset its whole output is there.
  assert.match((await text('run_output', { id: m[2] })).text, /No running command with id/);
  let expected = '';
  for (let i = 0; i < 20000; i++) expected += `line ${i} ééé\n`;
  const total = Buffer.byteLength(expected);
  let offset = 0;
  let got = '';
  let pages = 0;
  for (;;) {
    // 49999 is odd on purpose: pages would end inside a 2-byte character if nothing prevented it.
    const p = await text('run_output', { id: m[2], offset, length: 49999 });
    const t = /\n\[bytes (\d+)-(\d+) of (\d+); (?:next_offset=(\d+)|end of output)\]$/.exec(p.text);
    assert.ok(t, p.text.slice(-200));
    assert.match(p.text, /^exit=0 \(\d+ ms\)\n/, 'the first line keeps its form');
    assert.equal(Number(t[1]), offset);
    assert.equal(Number(t[3]), total);
    assert.ok(!p.text.includes('�'), 'no page ends inside a character');
    got += p.text.slice(p.text.indexOf('\n') + 1, t.index);
    pages++;
    if (t[4] === undefined) break;
    assert.ok(Number(t[4]) > offset, 'every page advances');
    offset = Number(t[4]);
  }
  assert.equal(got, expected);
  assert.ok(pages >= 6);
  assert.match((await text('run_output', { id: m[2], offset: total })).text, new RegExp(`\\[bytes ${total}-${total} of ${total}; end of output\\]$`));
  // The log is inside the gate directory, which no tool may read: no result names a path in it.
  for (const t of texts) assert.ok(!t.includes(env.gate) && !/full (output|log):/.test(t), t.slice(0, 300));
  // a short run leaves no log behind
  const before = fs.readdirSync(path.join(env.gate, 'runs')).length;
  await c.text('run', { command: 'echo short' });
  await sleep(50);
  assert.equal(fs.readdirSync(path.join(env.gate, 'runs')).length, before);
  await c.close();
});

test('killAll while the session goes on: the commands die, run_output reports them, new runs work', { skip }, async () => {
  const runs = new RunManager();
  const r = await runs.start({ command: 'echo begin; sleep 30 & echo child=$!; echo shell=$$; wait', timeout_s: 1 });
  assert.equal(r.running, true);
  const child = Number(/child=(\d+)/.exec(r.text)[1]);
  const shell = Number(/shell=(\d+)/.exec(r.text)[1]);
  const pidsFile = path.join(env.gate, 'runs', `${process.pid}.pids`);
  assert.deepEqual(JSON.parse(fs.readFileSync(pidsFile, 'utf8')).runs.map((x) => x.pid), [shell]);
  runs.killAll();
  await waitFor(() => !alive(child) && !alive(shell), 5000, 'the killed tree to die');
  // The record stays until its last output and status were read; the first line keeps a parsed form.
  const o = await runs.output(r.id, 5);
  assert.match(o.text, /^exit=signal SIGKILL \(\d+ ms\)\n\[Stopped by bunshin: /);
  assert.equal(o.running, false);
  await assert.rejects(runs.output(r.id), /No running command with id/);
  // Its output is still there for a paged read, and nothing throws on the closed log.
  assert.match((await runs.output(r.id, undefined, { offset: 0 })).text, /^exit=signal SIGKILL \(\d+ ms\)\nbegin\nchild=\d+\nshell=\d+\n\n\[bytes 0-\d+ of \d+; end of output\]$/);
  const again = await runs.start({ command: 'echo again' });
  assert.match(again.text, /^exit=0 \(\d+ ms\)\nagain$/);
  assert.equal(fs.existsSync(pidsFile), false, 'nothing running: no orphan record');
  // killAll with nothing running is harmless, also twice (the exit handler calls it again).
  runs.killAll();
  runs.killAll();
});

/** Resolves once the run has ended and its close handling (setImmediate) ran. */
async function ended(runs, id) {
  await waitFor(() => !runs.runs.get(id) || runs.runs.get(id).done, 10000, 'the run to end');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('a run that ended unread keeps only its report; read with offset it is retired', { skip }, async () => {
  const runs = new RunManager({ reap: false });
  const r = await runs.start({ command: 'echo start; sleep 1.2; echo end; echo oops >&2; exit 3', timeout_s: 1 });
  assert.equal(r.running, true);
  await ended(runs, r.id);
  // Ended while nobody waited: the log is closed and the 2 MB windows are gone.
  const rec = runs.runs.get(r.id);
  assert.equal(rec.logFd, null);
  assert.equal(rec.out, null);
  assert.equal(rec.err, null);
  assert.ok(rec.pending);
  // Read only in pages: the record is retired at once, the log stays readable.
  const page = await runs.output(r.id, undefined, { offset: 0 });
  assert.match(page.text, /^exit=3 \(\d+ ms\)\nstart\nend\noops\n\n\[bytes 0-\d+ of \d+; end of output\]$/);
  assert.equal(runs.runs.size, 0);
  assert.ok(runs.finished.has(r.id));
  // A plain run_output still gets the end once (the first line keeps its parsed form), then the id is gone.
  const o = await runs.output(r.id);
  assert.match(o.text, new RegExp(`^exit=3 \\(\\d+ ms\\)\\n\\[Output not repeated here: read it with run_output, id "${r.id}" and offset 0\\.\\]$`));
  assert.equal(o.running, false);
  assert.equal(o.code, 3);
  await assert.rejects(runs.output(r.id), /No running command with id/);
  assert.match((await runs.output(r.id, undefined, { offset: 6 })).text, /^exit=3 .*\nend\noops\n\n\[bytes 6-/);
  // An unread end that is reported normally gives its rest, as before.
  const r2 = await runs.start({ command: 'echo a; sleep 1.2; echo b', timeout_s: 1 });
  await ended(runs, r2.id);
  assert.match((await runs.output(r2.id)).text, /^exit=0 \(\d+ ms\)\nb$/);
  assert.equal(runs.runs.size, 0);
  runs.killAll();
});

test('concurrent reads of one run: a paged and a plain wait for the end, in either order; two plain ones; run_kill', { skip }, async () => {
  const runs = new RunManager({ reap: false });
  const paged = (id) => runs.output(id, 10, { offset: 0 });
  const plainSeen = (o, id) => {
    assert.equal(o.running, false);
    assert.equal(o.code, 0);
    // Either the rest of the output or, when the other call took it, the status with the note.
    assert.match(o.text, new RegExp(`^exit=0 \\(\\d+ ms\\)\\n(done|\\[Output not repeated here: read it with run_output, id "${id}" and offset 0\\.\\])$`));
  };
  // The paged read waits first and retires the run before the plain one goes on.
  const a = await runs.start({ command: 'sleep 1.5; echo done', timeout_s: 1 });
  assert.equal(a.running, true);
  const [p1, o1] = await Promise.all([paged(a.id), runs.output(a.id)]);
  assert.match(p1.text, /^exit=0 \(\d+ ms\)\ndone\n\n\[bytes 0-5 of 5; end of output\]$/);
  plainSeen(o1, a.id);
  assert.match(o1.text, /Output not repeated here/);
  await assert.rejects(runs.output(a.id), /No running command with id/);
  // The plain read first: it reports the end, the paged one still reads the kept log.
  const b = await runs.start({ command: 'sleep 1.5; echo done', timeout_s: 1 });
  const [o2, p2] = await Promise.all([runs.output(b.id), paged(b.id)]);
  assert.match(o2.text, /^exit=0 \(\d+ ms\)\ndone$/);
  assert.match(p2.text, /^exit=0 \(\d+ ms\)\ndone\n\n\[bytes 0-5 of 5; end of output\]$/);
  // Two plain reads: one gets the rest, the other the status.
  const c = await runs.start({ command: 'sleep 1.5; echo done', timeout_s: 1 });
  const both = await Promise.all([runs.output(c.id), runs.output(c.id)]);
  for (const o of both) plainSeen(o, c.id);
  assert.equal(both.filter((o) => /\ndone$/.test(o.text)).length, 1);
  // run_kill while a paged read waits.
  const d = await runs.start({ command: 'sleep 30', timeout_s: 1 });
  const [p4, k4] = await Promise.all([paged(d.id), runs.kill(d.id)]);
  assert.match(p4.text, /^exit=signal SIG\w+ /);
  assert.match(k4.text, new RegExp(`^Killed ${d.id}\\.\\nexit=signal SIG\\w+ \\(\\d+ ms\\)\\n\\[Output not repeated here: read it with run_output, id "${d.id}" and offset 0\\.\\]$`));
  assert.equal(runs.runs.size, 0);
  runs.killAll();
});

test('paged read of a deleted log says so; a live manager keeps its logs young for pruneRunLogs', { skip }, async () => {
  const runs = new RunManager({ reap: false, logTouchMs: 50 });
  const r = await runs.start({ command: 'echo a; sleep 1.5; echo b', timeout_s: 1 });
  const logFile = runs.runs.get(r.id).logFile;
  // A log not written for days: the manager touches it, so another session's pruning keeps it.
  const old = new Date(Date.now() - 10 * 86400000);
  fs.utimesSync(logFile, old, old);
  await waitFor(() => fs.statSync(logFile).mtimeMs > Date.now() - 60000, 5000, 'the log to be touched');
  pruneRunLogs(3);
  assert.ok(fs.existsSync(logFile));
  // Deleted anyway: a paged read is an error, not an empty slice.
  fs.unlinkSync(logFile);
  await assert.rejects(runs.output(r.id, 0, { offset: 0 }), new RegExp(`The output of run "${r.id}" is no longer kept: its log was deleted \\(the command is still running`));
  await waitFor(() => runs.runs.get(r.id).done, 10000, 'the run to end');
  await assert.rejects(runs.output(r.id, undefined, { offset: 0 }), new RegExp(`The output of run "${r.id}" is no longer kept: its log was deleted\\.$`));
  // The plain read still has the captured output and the status.
  assert.match((await runs.output(r.id)).text, /^exit=0 \(\d+ ms\)\nb$/);
  // That read retired the run into `finished`; a paged read there words the missing log the same.
  assert.ok(!runs.runs.has(r.id) && runs.finished.has(r.id));
  const gone = new RegExp(`The output of run "${r.id}" is no longer kept: its log was deleted\\.$`);
  await assert.rejects(runs.output(r.id, undefined, { offset: 0 }), gone);
  // The main case: a finished run whose kept log is pruned later in a long session.
  const r2 = await runs.start({ command: 'echo a; sleep 1.2; echo b', timeout_s: 1 });
  await waitFor(() => runs.runs.get(r2.id).done, 10000, 'the second run to end');
  assert.match((await runs.output(r2.id)).text, /^exit=0 \(\d+ ms\)\nb$/);
  assert.ok(!runs.runs.has(r2.id) && runs.finished.has(r2.id));
  assert.match((await runs.output(r2.id, undefined, { offset: 0 })).text, /\na\nb\n/);
  fs.unlinkSync(runs.finished.get(r2.id).logFile);
  await assert.rejects(runs.output(r2.id, undefined, { offset: 0 }), new RegExp(`The output of run "${r2.id}" is no longer kept: its log was deleted\\.$`));
  // Retired by its first paged read (never read plainly), then pruned.
  const r3 = await runs.start({ command: 'echo a; sleep 1.2; echo b', timeout_s: 1 });
  await waitFor(() => runs.runs.get(r3.id).done, 10000, 'the third run to end');
  assert.match((await runs.output(r3.id, undefined, { offset: 0 })).text, /\na\nb\n/);
  assert.ok(!runs.runs.has(r3.id) && runs.finished.has(r3.id));
  fs.unlinkSync(runs.finished.get(r3.id).logFile);
  await assert.rejects(runs.output(r3.id, undefined, { offset: 0 }), new RegExp(`The output of run "${r3.id}" is no longer kept: its log was deleted\\.$`));
  runs.killAll();
  // With no log left to keep (a short run's log goes with its result), the timer stops.
  const quick = new RunManager({ reap: false, logTouchMs: 50 });
  assert.match((await quick.start({ command: 'echo hi' })).text, /^exit=0 \(\d+ ms\)\nhi$/);
  assert.equal(quick.finished.size, 0);
  await waitFor(() => quick._touchTimer === null, 5000, 'the touch timer to stop');
});

test('killed runs give up their log and buffers at once; at most 20 unread ends are kept', { skip }, async () => {
  const runs = new RunManager({ reap: false });
  const started = await Promise.all(Array.from({ length: 23 }, (_, i) => runs.start({ command: `echo n${i}; sleep 30`, timeout_s: 1 })));
  runs.killAll({ reason: 'test' });
  for (const r of started) await ended(runs, r.id);
  assert.equal(runs.runs.size, 20);
  for (const rec of runs.runs.values()) {
    assert.equal(rec.logFd, null);
    assert.equal(rec.out, null);
  }
  // The oldest ended runs gave way; their end is still told once, and their output is pageable.
  const gone = started.filter((r) => !runs.runs.has(r.id));
  assert.equal(gone.length, 3);
  const o = await runs.output(gone[0].id);
  assert.match(o.text, /^exit=signal SIGKILL \(\d+ ms\)\n\[Output not repeated here: .*\]\n\[Stopped by bunshin: test\.\]$/);
  assert.match((await runs.output(gone[0].id, undefined, { offset: 0 })).text, /\nn\d+\n/);
  // The kept ones report their last output and the reason.
  const kept = started.find((r) => runs.runs.has(r.id));
  assert.match((await runs.output(kept.id)).text, /^exit=signal SIGKILL \(\d+ ms\)\n\[Stopped by bunshin: test\.\]$/);
  for (const r of started) await runs.output(r.id, undefined, { offset: 0 });
  assert.equal(runs.runs.size, 0);
});

test('deferred start keys (the Windows way): runs are recorded after the lookup, only with a fitting key', { skip }, async () => {
  const pidsFile = path.join(env.gate, 'runs', `${process.pid}.pids`);
  const asked = [];
  let answer = null;
  const runs = new RunManager({
    reap: false, deferKeys: true,
    keyLookup: async (pids) => {
      asked.push(pids);
      await sleep(300);
      const m = new Map(pids.map((p) => [p, answer ? answer(p) : processStartKey(p)]));
      return m;
    },
  });
  const r = await runs.start({ command: 'sleep 30', timeout_s: 1 });
  assert.equal(r.running, true);
  const rec = runs.runs.get(r.id);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].includes(rec.pid));
  const saved = JSON.parse(fs.readFileSync(pidsFile, 'utf8'));
  assert.deepEqual(saved.runs, [{ id: r.id, pid: rec.pid, key: processStartKey(rec.pid) }]);
  assert.equal(saved.gate.pid, process.pid);
  await runs.kill(r.id);
  assert.equal(fs.existsSync(pidsFile), false);
  // A command that ended before the lookup came back is not recorded: its pid may be reused.
  const quick = await runs.start({ command: 'exit 0', timeout_s: 1 });
  assert.equal(quick.running, false);
  await sleep(400);
  assert.equal(fs.existsSync(pidsFile), false);
  // A Windows key whose creation time is not that of our spawn belongs to another process.
  answer = () => String(BigInt(Date.now() - 3600000) * 10000n + 621355968000000000n);
  const odd = await runs.start({ command: 'sleep 30', timeout_s: 1 });
  await sleep(400);
  assert.equal(fs.existsSync(pidsFile), false);
  await runs.kill(odd.id);
  // One that fits is taken.
  answer = () => String(BigInt(Date.now()) * 10000n + 621355968000000000n);
  const fits = await runs.start({ command: 'sleep 30', timeout_s: 1 });
  await sleep(400);
  assert.equal(JSON.parse(fs.readFileSync(pidsFile, 'utf8')).runs[0].id, fits.id);
  runs.killAll();
  assert.equal(fs.existsSync(pidsFile), false);
  assert.equal(keyCreatedMs('621355968000000000'), 0);
  assert.equal(keyCreatedMs(String(1700000000000n * 10000n + 621355968000000000n)), 1700000000000);
  assert.equal(keyCreatedMs('b3e1:12345'), null);
  assert.equal(keyCreatedMs(null), null);
});

test('jobs survive the gate process; job_output, job_list and job_stop work from a new session', { skip }, async () => {
  const marker = path.join(env.work, 'job-marker');
  let c = await McpClient.open({ peer: 'alice' });
  const s = await c.text('job_start', { command: `sleep 1; echo job-done; echo oops >&2; touch ${marker}; exit 3`, name: 'demo', cwd: env.work });
  const id = /Started job (\S+)/.exec(s.text)[1];
  const long = await c.text('job_start', { command: 'echo long-running; sleep 20' });
  const longId = /Started job (\S+)/.exec(long.text)[1];
  assert.equal((await c.close()).code, 0, 'gate exits while jobs run');
  await waitFor(() => fs.existsSync(marker), 10000, 'job to finish after the gate exited');
  c = await McpClient.open({ peer: 'alice' });
  const o = await waitFor(async () => {
    const t = await c.text('job_output', { id });
    return /finished exit=3/.test(t.text) && t;
  }, 5000, 'job status');
  assert.match(o.text, /job-done\noops/);
  const list = await c.text('job_list');
  assert.match(list.text, new RegExp(`${id}\\s+finished exit=3`));
  assert.match(list.text, new RegExp(`${longId}\\s+running`));
  assert.ok(list.text.indexOf(longId) < list.text.indexOf(id), 'newest first');
  const meta = JSON.parse(fs.readFileSync(path.join(env.gate, 'jobs', longId, 'meta.json'), 'utf8'));
  assert.equal(meta.peer, 'alice');
  assert.ok(alive(meta.pid));
  const stop = await c.text('job_stop', { id: longId });
  assert.match(stop.text, /stopped/);
  await waitFor(() => !alive(meta.pid), 5000, 'job to die');
  assert.match((await c.text('job_output', { id: longId, tail_lines: 5 })).text, /stopped[\s\S]*long-running/);
  assert.match((await c.text('job_output', { id: '../etc' })).text, /Invalid job id/);
  assert.match((await c.text('job_output', { id: '20200101-000000-abcd' })).text, /No job with id/);
  await c.close();
});

test('notes_get / notes_set', async () => {
  const c = await McpClient.open({ peer: 'alice' });
  assert.match((await c.text('notes_get')).text, /bash -lc/);
  await c.text('notes_set', { append: 'projects live in ~/work' });
  assert.match(readNotes(), /\n- \d{4}-\d{2}-\d{2}: projects live in ~\/work\n$/);
  await c.text('notes_set', { content: '- only this' });
  assert.equal(readNotes(), '- only this\n');
  assert.match((await c.text('notes_set', {})).text, /needs "content"/);
  await c.close();
});
