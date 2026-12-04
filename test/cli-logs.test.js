// `bunshin logs`: the gateway's call log on this machine, with its filters and --json
// (CONTRACTS §R.6). The log is prepared by hand in the temp client home.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cli, installEnv } from './fixtures/ops-helpers.mjs';
import { formatLogs, sinceTime } from '../src/cli/logs.js';

const E = installEnv('bt-cli-logs-');
after(() => E.cleanup());

const NOW = Date.now();
const ago = (ms) => new Date(NOW - ms).toISOString();
const H = 3600000;
const D = 24 * H;
/** Newest last, like the file is written. */
const ENTRIES = [
  { ts: ago(40 * D), machine: 'gpu1', tool: 'run', ok: true, ms: 120, summary: 'uname -a' },
  { ts: ago(3 * D), machine: 'gpu1', tool: 'read_file', ok: true, ms: 15, summary: '/etc/hostname' },
  { ts: ago(26 * H), machine: 'win1', tool: 'run', ok: false, ms: 900, summary: 'Get-Process', error: 'run is not allowed for alice-pc on win1' },
  { ts: ago(5 * H), machine: 'gpu1', tool: 'run', ok: true, ms: 300, summary: 'nvidia-smi' },
  { ts: ago(2 * H), machine: 'gpu1', tool: 'transfer', ok: false, ms: 5000, summary: 'local:/tmp/a -> gpu1:/data/a', error: 'Cannot reach gpu1' },
  { ts: ago(10 * 60000), machine: 'win1', tool: 'screenshot', ok: true, ms: 700, summary: 'screen 0' },
];

function writeLog() {
  const dir = path.join(E.bhome, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const byMonth = new Map();
  for (const e of ENTRIES) {
    const month = e.ts.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) || '') + JSON.stringify(e) + '\n');
  }
  for (const [month, text] of byMonth) fs.writeFileSync(path.join(dir, `gateway-${month}.jsonl`), text);
}

const json = (...args) => {
  const r = cli(E, ['logs', '--json', ...args]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const summaries = (list) => list.map((e) => e.summary);

test('no log yet: a plain sentence, exit 0', () => {
  const r = cli(E, ['logs']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /没有符合条件的记录/);
  assert.deepEqual(json(), []);
});

test('filters: machine, tool, errors, since, count; --json is the entries in time order', () => {
  writeLog();
  assert.deepEqual(json(), ENTRIES, 'everything, oldest first');
  assert.deepEqual(summaries(json('--machine', 'win1')), ['Get-Process', 'screen 0']);
  assert.deepEqual(summaries(json('--tool', 'run')), ['uname -a', 'Get-Process', 'nvidia-smi']);
  assert.deepEqual(summaries(json('--errors')), ['Get-Process', 'local:/tmp/a -> gpu1:/data/a']);
  assert.deepEqual(summaries(json('--errors', '--machine', 'gpu1')), ['local:/tmp/a -> gpu1:/data/a']);
  assert.deepEqual(summaries(json('--since', '1d')), ['nvidia-smi', 'local:/tmp/a -> gpu1:/data/a', 'screen 0']);
  assert.deepEqual(summaries(json('--since', '30d', '--tool', 'run', '--machine', 'gpu1')), ['nvidia-smi']);
  // an absolute time in the past is what a log filter is for
  assert.deepEqual(summaries(json('--since', ago(4 * D))), summaries(ENTRIES.slice(1)));
  // -n keeps the newest ones
  assert.deepEqual(summaries(json('-n', '2')), ['local:/tmp/a -> gpu1:/data/a', 'screen 0']);
  assert.deepEqual(summaries(json('--count', '1', '--tool', 'run')), ['nvidia-smi']);
  assert.deepEqual(json('--machine', 'nosuch'), []);
});

test('text output: one row per call, failures with the start of the reason', () => {
  const r = cli(E, ['logs', '--since', '2d']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 5, r.stdout);
  assert.match(lines[0], /^时间\s+机器\s+工具\s+结果\s+毫秒\s+内容$/);
  assert.match(lines[1], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\s+win1\s+run\s+失败\s+900\s+Get-Process → run is not allowed for alice-pc on win1$/);
  assert.match(lines[2], /\s+gpu1\s+run\s+ok\s+300\s+nvidia-smi$/);
  assert.match(lines[4], /\s+win1\s+screenshot\s+ok\s+700\s+screen 0$/);
  assert.equal(formatLogs([{ ts: 'not a time', tool: 'machines', ok: true }]).split('\n')[1].trim().replace(/\s+/g, ' '), 'not a time - machines ok');
});

test('bad input is refused with exit 2', () => {
  for (const args of [['--since', '30'], ['--since', 'yesterday'], ['-n', '0'], ['-n', 'many'], ['extra'], ['--bogus']]) {
    const r = cli(E, ['logs', ...args]);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '');
  }
  assert.match(cli(E, ['logs', '--since', '30']).stderr, /--since.*no unit/);
});

test('sinceTime: durations count back from now, dates are local midnight', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  assert.equal(sinceTime('2h', now), '2026-12-03T10:00:00.000Z');
  assert.equal(sinceTime('1d12h', now), '2026-12-02T00:00:00.000Z');
  assert.equal(sinceTime('2026-11-30T08:00:00Z', now), '2026-11-30T08:00:00.000Z');
  assert.equal(sinceTime('2026-11-30', now), new Date(2026, 10, 30).toISOString());
});
