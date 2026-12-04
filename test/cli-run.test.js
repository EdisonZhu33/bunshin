// `bunshin run` against the real gate over the local transport: exit codes when the command
// outlives the first tool call, never ends, or dies from a signal (finding run-cli-timeout-exit0).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cli, clientAndTarget } from './fixtures/ops-helpers.mjs';
import { parseRunStatus, runExitCode, remoteLauncher } from '../src/ops/remote.js';

const skip = process.platform === 'win32';
let T;
function setup() {
  if (!T) T = clientAndTarget('bt-clirun-');
  return T;
}
after(() => T?.cleanup());

test('parseRunStatus reads only the first line; runExitCode maps it like a shell', () => {
  let st = parseRunStatus('exit=3 (12 ms)\nout\n[stderr]\nerr');
  assert.deepEqual([st.kind, st.code, st.body], ['exit', 3, 'out\n[stderr]\nerr']);
  assert.equal(runExitCode(st), 3);
  assert.equal(runExitCode(parseRunStatus('exit=0 (1 ms)')), 0);
  assert.equal(runExitCode(parseRunStatus('exit=-1073741510 (1 ms)')), 1);
  st = parseRunStatus('exit=signal SIGKILL (40 ms)\npartial');
  assert.deepEqual([st.kind, st.signal], ['signal', 'SIGKILL']);
  assert.equal(runExitCode(st), 137);
  assert.equal(runExitCode(parseRunStatus('exit=signal SIGTERM (40 ms)')), 143);
  st = parseRunStatus('exit=timeout (60000 ms; the desktop session command was stopped)\nx');
  assert.equal(st.kind, 'timeout');
  assert.equal(runExitCode(st), 124);
  assert.equal(runExitCode(parseRunStatus('exit=unknown (5 ms)')), 1);
  st = parseRunStatus('status=running id=r1a2b3c4d (2004 ms so far)\nline 1\n[Still running. Call run_output with id "r1a2b3c4d" to wait for more output, or run_kill to stop it.]');
  assert.deepEqual([st.kind, st.id, st.body], ['running', 'r1a2b3c4d', 'line 1']);
  assert.equal(runExitCode(st), 124);
  // `exit=0` printed by the command itself is output, not a status
  st = parseRunStatus('hello\nexit=0 (1 ms)');
  assert.equal(st.kind, 'none');
  assert.equal(runExitCode(st), 1);
});

test('remoteLauncher addresses the installed launcher by path', () => {
  assert.match(remoteLauncher(false, 'version'), /^b="\$\{BUNSHIN_ROOT:-\$HOME\/\.local\/share\/bunshin\}\/bin\/bunshin"; \[ -f "\$b" \] \|\| b=\$\(command -v bunshin\); sh "\$b" version$/);
  // Windows: the gate's own root (install.ps1 takes a custom one through BUNSHIN_ROOT), else
  // ProgramData; or the literal root the caller asked the target for
  assert.equal(remoteLauncher(true, 'version'),
    "& (Join-Path $(if ($env:BUNSHIN_ROOT) { $env:BUNSHIN_ROOT } else { Join-Path $env:ProgramData 'bunshin' }) 'bin\\bunshin.cmd') version");
  assert.equal(remoteLauncher(true, 'version', { root: "D:\\Tools\\o'brien bunshin" }), "& (Join-Path 'D:\\Tools\\o''brien bunshin' 'bin\\bunshin.cmd') version");
  assert.equal(remoteLauncher(false, 'version', { root: '/opt/x' }), remoteLauncher(false, 'version'), 'POSIX jobs inherit the environment');
});

test('a command that outlives the first run call still returns its real exit code and output', { skip, timeout: 60000 }, () => {
  const { A, B } = setup();
  const marker = path.join(B.root, 'marker-late');
  const r = cli(A, ['run', 'gpu1', '--timeout', '30', '--', `echo first; sleep 2.5; echo finished > ${marker}; echo last; exit 7`], { BUNSHIN_RUN_CALL_MAX_S: '1' });
  assert.equal(r.status, 7, r.stderr + r.stdout);
  assert.match(r.stdout, /first\n(.*\n)*last\n/);
  assert.doesNotMatch(r.stdout, /Still running|run_output/);
  assert.match(r.stderr, /^exit=7 \(/m);
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'finished');
});

test('a command that never ends exits 124, names the run id and is stopped', { skip, timeout: 60000 }, async () => {
  const { A, B } = setup();
  const pidFile = path.join(B.root, 'sleeper.pid');
  const r = cli(A, ['run', 'gpu1', '--timeout', '2', '--', `echo $$ > ${pidFile}; echo started; exec sleep 300`]);
  assert.equal(r.status, 124, r.stderr + r.stdout);
  assert.match(r.stdout, /started/);
  assert.match(r.stderr, /运行号 r[0-9a-f]{8}/);
  assert.match(r.stderr, /已停止/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try {
      process.kill(pid, 0);
      await new Promise((res) => setTimeout(res, 100));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, 'the remote command was stopped');
});

test('a command killed by a signal maps to 128 + n; plain exit codes pass through', { skip, timeout: 60000 }, () => {
  const { A } = setup();
  let r = cli(A, ['run', 'gpu1', '--', 'echo before; kill -KILL $$']);
  assert.equal(r.status, 137, r.stderr + r.stdout);
  assert.match(r.stderr, /^exit=signal SIGKILL/m);
  assert.match(r.stdout, /before/);
  r = cli(A, ['run', 'gpu1', '--', 'echo ok; exit 3']);
  assert.equal(r.status, 3, r.stderr);
  assert.equal(r.stdout, 'ok\n');
  r = cli(A, ['run', 'gpu1', '--timeout', '0', '--', 'true']);
  assert.equal(r.status, 2);
});

test('--timeout above 600 warns and goes on by polling', { skip, timeout: 60000 }, () => {
  const { A } = setup();
  const r = cli(A, ['run', 'gpu1', '--timeout', '900', '--', 'echo quick']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /600 秒/);
  assert.equal(r.stdout, 'quick\n');
});
