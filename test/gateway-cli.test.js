import { VERSION } from '../src/core/version.js';
// Client CLI commands against the stub gate: machine, hello, status, run, cp, doctor, forward.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupGatewayEnv, pubLine, BIN } from './fixtures/gw-env.mjs';
import { loadMachines } from '../src/core/clientstore.js';
import { runDoctor, probeEngine } from '../src/gateway/doctor.js';
import { parseRouteSpec } from '../src/cli/machine.js';

const skip = process.platform === 'win32';
const env = setupGatewayEnv('bt-gwcli-');
after(() => env.cleanup());
const cli = (...args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env }, encoding: 'utf8', timeout: 60000 });

test('parseRouteSpec', () => {
  assert.deepEqual(parseRouteSpec('alice@192.0.2.5:2222'), { host: '192.0.2.5', port: 2222, user: 'alice' });
  assert.deepEqual(parseRouteSpec('192.0.2.5'), { host: '192.0.2.5', port: 22 });
  assert.deepEqual(parseRouteSpec('[2001:db8::1]:2200', { user: 'bob' }), { host: '2001:db8::1', port: 2200, user: 'bob' });
  assert.deepEqual(parseRouteSpec('2001:db8::1'), { host: '2001:db8::1', port: 22 });
  assert.throws(() => parseRouteSpec('-oProxyCommand=x'), /Invalid route host/);
});

test('machine add / list / set / remove', () => {
  const hk = pubLine('host');
  const a = cli('machine', 'add', 'gpu1', '--host', '192.0.2.10', '--user', 'alice', '--route', '100.64.0.10:2222', '--hostkey', hk, '--os', 'linux', '--name', '实验室 GPU');
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /已添加 gpu1/);
  const m = loadMachines().machines.find((x) => x.id === 'gpu1');
  assert.deepEqual(m.routes, [{ host: '192.0.2.10', port: 22, user: 'alice' }, { host: '100.64.0.10', port: 2222, user: 'alice' }]);
  assert.equal(m.hostKey, hk.split(' ').slice(0, 2).join(' '));
  assert.match(fs.readFileSync(path.join(env.bhome, 'known_hosts'), 'utf8'), /^bunshin-gpu1 ssh-ed25519 /m);
  const l = cli('machine', 'list');
  assert.equal(l.status, 0);
  assert.match(l.stdout, /gpu1\s+实验室 GPU\s+linux\s+alice@192\.0\.2\.10:22 \| alice@100\.64\.0\.10:2222\s+SHA256:/);
  assert.match(l.stdout, /t1\s+测试机\s+linux\s+\(本地测试\)/);
  assert.equal(cli('machine', 'add', 'gpu1', '--host', '192.0.2.11').status, 1);
  const s = cli('machine', 'set', 'gpu1', '--name', 'renamed', '--host', '192.0.2.12', '--jump', 'gw.example');
  assert.equal(s.status, 0, s.stderr);
  const m2 = loadMachines().machines.find((x) => x.id === 'gpu1');
  assert.equal(m2.name, 'renamed');
  assert.deepEqual(m2.routes, [{ host: '192.0.2.12', port: 22, jump: 'gw.example' }]);
  const j = JSON.parse(cli('machine', 'list', '--json').stdout);
  assert.ok(j.some((x) => x.id === 'gpu1'));
  const r = cli('machine', 'remove', 'gpu1');
  assert.equal(r.status, 0);
  assert.ok(!loadMachines().machines.some((x) => x.id === 'gpu1'));
  assert.doesNotMatch(fs.readFileSync(path.join(env.bhome, 'known_hosts'), 'utf8'), /bunshin-gpu1/);
  assert.equal(cli('machine', 'remove', 'gpu1').status, 1);
  assert.equal(cli('machine', 'add', 'x1').status, 2);
  const nk = cli('machine', 'add', 'nokey', '--host', '192.0.2.20');
  assert.equal(nk.status, 0);
  assert.match(nk.stdout, /还没有主机公钥/);
  cli('machine', 'remove', 'nokey');
});

test('hello and status', { skip }, () => {
  const h = cli('hello', 't1');
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /^tgate（测试机）linux，经 local transport 连接/);
  assert.match(h.stdout, /自动允许：读文件\(read\)、写文件\(write\)、跑命令\(run\)/);
  assert.match(h.stdout, /不允许：管理\(manage\)/);
  assert.match(h.stdout, /说明书：\n {2}- Linux/);
  const hj = JSON.parse(cli('hello', 't1', '--json').stdout);
  assert.equal(hj.ok, true);
  assert.equal(hj.route, 'local transport');
  const d = cli('hello', 'dead');
  assert.equal(d.status, 1);
  assert.match(d.stderr, /bunshin: 连不上 dead：.*Connection refused/);
  const t2 = cli('hello', 't2');
  assert.equal(t2.status, 1);
  assert.match(t2.stderr, /t2 拒绝了连接：Peer nobody is not known/);
  assert.equal(cli('hello', 'zz').status, 1);

  const s = cli('status', 't1');
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout, /== t1（stub，linux）==/);
  assert.match(s.stdout, /磁盘 \/：已用 97%/);
  assert.match(s.stdout, /⚠ disk \/ almost full/);
  const all = cli('status');
  assert.equal(all.status, 1);
  assert.match(all.stdout, /== dead ==\n {2}拿不到状态/);
});

test('run: output, exit code, connection failure', { skip }, () => {
  const r = cli('run', 't1', '--', 'echo out-line; echo err-line >&2; exit 3');
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /^out-line\n\[stderr\]\nerr-line/);
  assert.match(r.stderr, /^exit=3 \(\d+ ms\)/);
  const ok = cli('run', 't1', 'true');
  assert.equal(ok.status, 0);
  const d = cli('run', 'dead', '--', 'true');
  assert.equal(d.status, 1);
  assert.match(d.stderr, /bunshin: Cannot reach dead/);
  assert.equal(cli('run', 't1').status, 2);
});

test('cp: local -> machine and back', { skip }, () => {
  const src = path.join(env.work, 'cli-src.txt');
  fs.writeFileSync(src, 'cli copy\n');
  const dst = path.join(env.work, 'cli-remote', 'x.txt');
  const r = cli('cp', `local:${src}`, `t1:${dst}`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Copied local:/);
  assert.equal(fs.readFileSync(dst, 'utf8'), 'cli copy\n');
  const again = cli('cp', `local:${src}`, `t1:${dst}`);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /传输失败：.*exists/);
  assert.equal(cli('cp', `local:${src}`, `t1:${dst}`, '--overwrite').status, 0);
  assert.equal(cli('cp', 'onlyone').status, 2);
});

test('forward runs in the foreground until SIGTERM', { skip }, async () => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [BIN, 'forward', 't1', String(echo.address().port)], { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const line = await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d;
        if (buf.includes('\n')) resolve(buf);
      });
      child.once('exit', (c) => reject(new Error(`exited ${c}`)));
    });
    const lp = Number(/127\.0\.0\.1:(\d+)/.exec(line)[1]);
    const got = await new Promise((resolve, reject) => {
      const c = net.connect(lp, '127.0.0.1');
      c.on('data', (d) => {
        resolve(d.toString());
        c.destroy();
      });
      c.on('error', reject);
      c.write('via-cli');
    });
    assert.equal(got, 'via-cli');
    child.kill('SIGTERM');
    const code = await new Promise((r) => child.once('exit', r));
    assert.equal(code, 0);
  } finally {
    child.kill('SIGKILL');
    echo.close();
  }
});

test('doctor: machine checks, local checks, exit codes', { skip }, async () => {
  const one = await runDoctor({ machineId: 't1' });
  assert.ok(one.ok, JSON.stringify(one.lines));
  const texts = one.lines.map((l) => `${l.level} ${l.text}`);
  assert.ok(texts.includes(`OK t1 (测试机): bunshin ${VERSION}`));
  assert.ok(texts.some((t) => /^OK t1 \(测试机\): reachable via local transport \(\d+ ms\)$/.test(t)));
  assert.ok(texts.some((t) => /^OK t1 \(测试机\): caps auto: read, write, run, transfer, forward, relay$/.test(t)));
  assert.ok(texts.includes('WARN t1 (测试机): disk / almost full (3 GB free)'));
  const bad = await runDoctor({ machineId: 'zz' });
  assert.equal(bad.ok, false);

  const r = cli('doctor');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /^OK {3}node v\d+/m);
  assert.match(r.stdout, /^OK {3}gate .*\(machine id tgate, 1 peer\(s\)\)/m);
  assert.match(r.stdout, /^WARN authorized_keys block out of sync .*\n {5}-> Run `bunshin gate sync`\./m);
  assert.match(r.stdout, /^FAIL engine not installed/m);
  assert.match(r.stdout, /^FAIL dead: cannot reach/m);
  assert.match(r.stdout, /^FAIL t2: the gate refused: Peer nobody is not known/m);
  assert.match(r.stdout, /检查完成：\d+ 项失败，\d+ 项警告。/);
  const j = JSON.parse(cli('doctor', '--machine', 't1', '--json').stdout);
  assert.equal(j.ok, true);
});

test('doctor --local checks this machine only and contacts no machine', { skip }, () => {
  const sshLog = path.join(env.root, 'doctor-local-ssh.log');
  const gateLogBefore = fs.existsSync(env.gateLog) ? fs.readFileSync(env.gateLog, 'utf8') : '';
  const run = (...args) => spawnSync(process.execPath, [BIN, 'doctor', ...args], { env: { ...process.env, FAKE_SSH_LOG: sshLog }, encoding: 'utf8', timeout: 60000 });
  const r = run('--local');
  assert.match(r.stdout, /^OK {3}node v\d+/m);
  assert.match(r.stdout, /^OK {3}gate .*\(machine id tgate, 1 peer\(s\)\)/m);
  assert.match(r.stdout, /^OK {3}machines\.json: 3 machine\(s\)/m);
  assert.doesNotMatch(r.stdout, /^(OK|WARN|FAIL)\s+(t1|t2|dead)\b/m, 'no line about another machine');
  assert.match(r.stdout, /检查完成：\d+ 项失败，\d+ 项警告。/);
  assert.ok(!fs.existsSync(sshLog), 'ssh was never started');
  assert.equal(fs.existsSync(env.gateLog) ? fs.readFileSync(env.gateLog, 'utf8') : '', gateLogBefore, 'no gate was started');
  // the same machines make the plain doctor fail (dead is unreachable): --local does not ask them
  const j = JSON.parse(run('--local', '--json').stdout);
  assert.ok(Array.isArray(j.lines) && j.lines.length > 3);
  assert.ok(!j.lines.some((l) => /^(t1|t2|dead)\b/.test(l.text)));
  assert.equal(j.ok, !j.lines.some((l) => l.level === 'FAIL'));
  assert.ok(!fs.existsSync(sshLog));
  const both = run('--local', '--machine', 't1');
  assert.equal(both.status, 2);
  assert.match(both.stderr, /--local/);
  assert.equal(run('extra').status, 2);
});

test('status and hello wait longer for a machine behind a relay than for a direct one', { skip, timeout: 60000 }, () => {
  const STUB = fileURLToPath(new URL('./fixtures/cli-stub-manage-ssh.mjs', import.meta.url));
  const replies = path.join(env.root, 'slow-replies.json');
  fs.writeFileSync(replies, JSON.stringify({ status: { ok: true, hostname: 'far', os: 'linux', uptimeSec: 60 } }));
  const hk = pubLine('host').split(' ').slice(0, 2).join(' ');
  env.setMachines([
    ...env.machines,
    { id: 'relay1', name: 'relay1', os: 'linux', routes: [{ host: '192.0.2.30', port: 22, user: 'alice' }], hostKey: hk },
    { id: 'near', name: 'near', os: 'linux', routes: [{ host: '192.0.2.31', port: 22, user: 'alice' }], hostKey: hk },
    { id: 'far', name: 'far', os: 'linux', routes: [{ host: '192.0.2.32', port: 22, user: 'alice', via: 'relay1' }], hostKey: hk },
  ]);
  try {
    // Every machine answers `status` after 1.5 s; the base limit is cut to 0.5 s. The direct
    // machine runs out of time, the one behind the relay gets the hop's extra 30 s and answers.
    const slow = { BUNSHIN_SSH: STUB, STUB_MANAGE_REPLIES: replies, STUB_MANAGE_DELAY_MS: '1500', BUNSHIN_STATUS_BASE_MS: '500' };
    const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ...slow }, encoding: 'utf8', timeout: 50000 });
    const near = run('status', 'near');
    assert.equal(near.status, 1, near.stdout);
    assert.match(near.stdout, /== near ==\n {2}拿不到状态：No status reply from near within \d+ s/);
    const far = run('status', 'far');
    assert.equal(far.status, 0, far.stdout + far.stderr);
    assert.match(far.stdout, /== far（far，linux）==/);
    // hello: an explicit --timeout is the limit, whatever the route
    const h = run('hello', 'far', '--timeout', '0.3');
    assert.equal(h.status, 0, h.stderr);
    assert.match(h.stdout, /^stub/);
    assert.equal(run('hello', 'far', '--timeout', 'soon').status, 2);
  } finally {
    env.setMachines(env.machines);
  }
});

test('doctor starts the real engine', { skip: !process.env.BUNSHIN_TEST_ENGINE_DIR }, async () => {
  const p = await probeEngine({ dir: process.env.BUNSHIN_TEST_ENGINE_DIR, timeoutMs: 30000 });
  assert.ok(p.ok, p.error);
  assert.equal(p.tools, 25);
});
