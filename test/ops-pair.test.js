// Pairing between two temp installations over the local transport (DESIGN §9.2, §15).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { installEnv, writeHostKey, REPO } from './fixtures/ops-helpers.mjs';
import { fileURLToPath } from 'node:url';
import { decodeCode } from '../src/core/pairing.js';
import { sshdConfigPort, pairCommands, buildPairCode, RAW_BASE } from '../src/ops/pair.js';

const STUB_SSH = fileURLToPath(new URL('./fixtures/cli-stub-manage-ssh.mjs', import.meta.url));

const bin = path.join(REPO, 'bin', 'bunshin.mjs');
const hasGate = fs.existsSync(path.join(REPO, 'src', 'cli', 'gate.js')) && fs.existsSync(path.join(REPO, 'src', 'gate', 'pair-handler.js'));
const skip = process.platform === 'win32' || !hasGate;

const A = installEnv('bt-ops-pairA-');
const B = installEnv('bt-ops-pairB-');
after(() => {
  A.cleanup();
  B.cleanup();
});

const cli = (E, args, extra = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...E.env, ...extra }, encoding: 'utf8', timeout: 60000 });

/** Run an ops function in a child process with installation E's environment. */
function inChild(E, code, extra = {}) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...E.env, ...extra }, encoding: 'utf8', timeout: 60000, cwd: REPO });
  return r;
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/** machines.json override that reaches installation M's real gate over the local transport. */
const localOverride = (M) => ({
  transport: 'local',
  local: { gateDir: M.gate, home: M.bhome, root: M.broot, runDir: M.run, env: { HOME: M.home, USERPROFILE: M.home, BUNSHIN_AUTHORIZED_KEYS: M.authKeys } },
});

/** `joinPair(code, opts)` as installation E, in a child process: {status, result|error, progress}. */
function joinAs(E, code, override, opts = {}) {
  const r = inChild(E, `
    import { joinPair } from ${JSON.stringify(path.join(REPO, 'src', 'ops', 'pair.js'))};
    try {
      const r = await joinPair(${JSON.stringify(code)}, { ...${JSON.stringify(opts)}, masterOverride: ${JSON.stringify(override)}, onProgress: (m) => process.stderr.write(m + '\\n') });
      process.stdout.write(JSON.stringify(r));
    } catch (e) { process.stdout.write(JSON.stringify({ error: e.message, code: e.code })); process.exitCode = 1; }
  `);
  let out = {};
  try {
    out = JSON.parse(r.stdout);
  } catch { /* reported through status */ }
  return { status: r.status, out, progress: r.stderr, raw: r.stdout + r.stderr };
}

/** A fresh installation with a host key and sshd port for the pairing code. */
async function newInstall(prefix, port) {
  const E = installEnv(prefix);
  await writeHostKey(path.join(E.root, 'etc', 'hk.pub'));
  Object.assign(E.env, { BUNSHIN_SSHD_HOST_KEY: path.join(E.root, 'etc', 'hk.pub'), BUNSHIN_SSHD_PORT: String(port) });
  return E;
}

test('sshdConfigPort: first Port wins, Include followed, Match stops', () => {
  const d = path.join(A.root, 'sshd');
  fs.mkdirSync(path.join(d, 'conf.d'), { recursive: true });
  fs.writeFileSync(path.join(d, 'conf.d', '10-port.conf'), 'Port 2200\n');
  fs.writeFileSync(path.join(d, 'sshd_config'), `# Port 1\nInclude ${d}/conf.d/*.conf\nPort 2222\n`);
  assert.equal(sshdConfigPort(path.join(d, 'sshd_config')), 2200);
  fs.writeFileSync(path.join(d, 'b'), 'PasswordAuthentication no\nMatch User alice\n  Port 3333\n');
  assert.equal(sshdConfigPort(path.join(d, 'b')), null);
  fs.writeFileSync(path.join(d, 'c'), 'port=2022\n');
  assert.equal(sshdConfigPort(path.join(d, 'c')), 2022);
  assert.equal(sshdConfigPort(path.join(d, 'missing')), null);
});

test('buildPairCode / pairCommands produce a decodable code', () => {
  const hostKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
  const keys = { ai: `${hostKey} bunshin:m:ai`, admin: null };
  const r = buildPairCode(
    { token: 'a'.repeat(32), seedB64: Buffer.alloc(32, 7).toString('base64'), expires: new Date(Date.now() + 600000).toISOString() },
    { id: 'm', name: 'M', os: 'linux', routes: [{ host: '192.0.2.5', port: 22, user: 'alice' }], hostKey, keys },
  );
  const d = decodeCode(r.code);
  assert.equal(d.m.id, 'm');
  assert.deepEqual(d.m.keys, { ai: keys.ai });
  assert.ok(r.commands.linux.includes(`sh -s -- --pair ${r.code}`));
  assert.ok(r.commands.windows.startsWith(`$c='${r.code}'; irm `));
  assert.ok(r.commands.windows.endsWith('install.ps1 | iex'));
  assert.equal(pairCommands('X').join, 'bunshin pair join X');
  assert.throws(() => buildPairCode({ token: 'a'.repeat(32), seedB64: 'x', expires: Date.now() + 1000 }, { id: 'm', routes: [], hostKey, keys }), /network address/);
  assert.throws(() => buildPairCode({ token: 'a'.repeat(32), seedB64: 'x', expires: Date.now() + 1000 }, { id: 'm', routes: [{ host: '192.0.2.5' }], hostKey: null, keys }), /host key/);
});

test('pair create (master A) -> join (target B) over the local transport', { skip, timeout: 120000 }, async () => {
  const hkA = await writeHostKey(path.join(A.root, 'etc', 'ssh_host_ed25519_key.pub'));
  const hkB = await writeHostKey(path.join(B.root, 'etc', 'ssh_host_ed25519_key.pub'));
  Object.assign(A.env, { BUNSHIN_SSHD_HOST_KEY: path.join(A.root, 'etc', 'ssh_host_ed25519_key.pub'), BUNSHIN_SSHD_PORT: '2201' });
  Object.assign(B.env, { BUNSHIN_SSHD_HOST_KEY: path.join(B.root, 'etc', 'ssh_host_ed25519_key.pub'), BUNSHIN_SSHD_PORT: '2202' });

  let r = cli(A, ['init', '--id', 'master1', '--name', '主控', '--passphrase-env', 'TP'], { TP: 'pw-a' });
  assert.equal(r.status, 0, r.stderr);
  r = cli(B, ['init', '--id', 'target1', '--name', '目标', '--passphrase-env', 'TP'], { TP: 'pw-b' });
  assert.equal(r.status, 0, r.stderr);

  // 1. Master creates a code (gate dir writable -> direct pair.create, gate initialized on demand).
  r = cli(A, ['pair', 'create', '--ttl', '10m', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const created = JSON.parse(r.stdout);
  assert.equal(created.via, 'local');
  const decoded = decodeCode(created.code);
  assert.equal(decoded.m.id, 'master1');
  assert.equal(decoded.m.hostKey, hkA);
  assert.ok(decoded.m.routes.length > 0);
  assert.ok(decoded.m.routes.every((x) => x.port === 2201));
  assert.ok(decoded.m.keys.ai && decoded.m.keys.admin);
  assert.ok(Math.abs(decoded.e * 1000 - Date.parse(created.expires)) < 1000);
  assert.ok(Math.abs(Date.parse(created.expires) - Date.now() - 600000) < 60000);
  const pairFile = path.join(A.gate, 'pair', `${decoded.t}.json`);
  assert.ok(fs.existsSync(pairFile));
  const akA = fs.readFileSync(A.authKeys, 'utf8');
  assert.match(akA, new RegExp(`expiry-time="\\d{12}",command="[^"]* gate --pair ${decoded.t}" ssh-ed25519 \\S+ bunshin:pair`));

  // 2. Target joins; the master is reached through the local transport.
  const override = localOverride(A);
  const join = (code) => {
    const j = joinAs(B, code, override);
    return { status: j.status, stdout: JSON.stringify(j.out), stderr: j.progress };
  };
  r = join(created.code);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const joined = JSON.parse(r.stdout);
  assert.equal(joined.masterId, 'master1');
  assert.equal(joined.machineId, 'target1');

  // Target: master is a full+manage peer, in authorized_keys with its ai + admin keys.
  const peersB = readJson(path.join(B.gate, 'peers.json')).peers;
  const m = peersB.find((p) => p.id === 'master1');
  assert.ok(m);
  assert.equal(m.caps.manage, 'auto');
  assert.equal(m.caps.run, 'auto');
  assert.equal(m.keys.ai.split(' ')[1], decoded.m.keys.ai.split(' ')[1]);
  const akB = fs.readFileSync(B.authKeys, 'utf8');
  assert.ok(akB.includes('--peer master1 --key ai'));
  assert.ok(akB.includes('--peer master1 --key admin'));

  // Master: target in machines.json with routes from its addresses, pinned host key.
  const machinesA = readJson(path.join(A.bhome, 'machines.json')).machines;
  const t = machinesA.find((x) => x.id === 'target1');
  assert.ok(t, 'target recorded on the master');
  assert.equal(t.hostKey, hkB);
  assert.equal(t.name, '目标');
  assert.ok(t.routes.length > 0 && t.routes.every((x) => x.port === 2202));
  assert.ok(fs.readFileSync(path.join(A.bhome, 'known_hosts'), 'utf8').includes(`bunshin-target1 ${hkB}`));
  // the target got no rights on the master, and the pairing line is gone
  assert.ok(!(readJson(path.join(A.gate, 'peers.json')).peers || []).some((p) => p.id === 'target1'));
  assert.ok(!fs.readFileSync(A.authKeys, 'utf8').includes('--pair'));
  assert.equal(readJson(pairFile).used, true);

  // 3. A code works once.
  r = join(created.code);
  assert.equal(r.status, 1);
  assert.match(JSON.parse(r.stdout).error, /already used/);
});

test('pair join refuses a malformed code and a code from this machine itself', { skip, timeout: 60000 }, async () => {
  const E = installEnv('bt-ops-pairC-');
  try {
    await writeHostKey(path.join(E.root, 'hk.pub'));
    E.env.BUNSHIN_SSHD_HOST_KEY = path.join(E.root, 'hk.pub');
    assert.equal(cli(E, ['init', '--id', 'solo', '--passphrase-env', 'TP'], { TP: 'pw' }).status, 0);
    const c = cli(E, ['pair', 'create', '--json']);
    assert.equal(c.status, 0, c.stderr);
    const { code } = JSON.parse(c.stdout);
    const self = cli(E, ['pair', 'join', code]);
    assert.equal(self.status, 1);
    assert.match(self.stderr, /same as the master/);
    const bad = cli(E, ['pair', 'join', 'bunshin1.AAAA']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Invalid pairing code/);
    const ttl = cli(E, ['pair', 'create', '--ttl', '5s']);
    assert.equal(ttl.status, 1);
    assert.match(ttl.stderr, /between 1 minute and 7 days/);
  } finally {
    E.cleanup();
  }
});

test('accessor code on Windows: the installer one-liner is client-only ($cl=1 / -ClientOnly) and joins with the code', () => {
  for (const baseUrl of [undefined, 'https://mirror.example.com/i']) {
    const c = pairCommands('bunshin1.ACC', { accessor: true, baseUrl });
    const base = baseUrl || RAW_BASE;
    // The machine joining with an accessor code needs no sshd and no gate (CONTRACTS §P):
    // install.ps1 in client-only mode, which runs `pair join` itself with the code in $c.
    assert.equal(c.windows, `${baseUrl ? `$env:BUNSHIN_INSTALL_BASE='${base}'; ` : ''}$c='bunshin1.ACC'; $cl=1; irm ${base}/install.ps1 | iex`);
    // The Linux one-liner installs the client part only (install.sh without --gate / --pair).
    assert.doesNotMatch(c.linux, /--gate|--pair/);
    assert.match(c.linux, /&& ~\/\.local\/bin\/bunshin pair join bunshin1\.ACC$/);
    // Offline: the Windows installer with the switch, never without it.
    const winLine = c.offline.split('\n').find((l) => l.includes('install.ps1'));
    assert.match(winLine, /install\\install\.ps1 -FromDir \. -ClientOnly -Pair bunshin1\.ACC$/);
    assert.doesNotMatch(c.offline, /--pair/);
  }
  // The switch and the variable are what install.ps1 reads.
  const ps1 = fs.readFileSync(new URL('../install/install.ps1', import.meta.url), 'utf8');
  assert.match(ps1, /\[switch\] \$ClientOnly,/);
  assert.ok(ps1.includes("Get-Variable -Name cl -ValueOnly -ErrorAction SilentlyContinue"));
  // A normal join code (the new machine becomes a target) keeps its full-install one-liner.
  assert.match(pairCommands('bunshin1.J').windows, /^\$c='bunshin1\.J'; irm .*install\.ps1 \| iex$/);
  assert.doesNotMatch(pairCommands('bunshin1.J').windows + pairCommands('bunshin1.J').offline, /\$cl=|ClientOnly/);
});

test('pairCommands: installer base URL from the option or BUNSHIN_INSTALL_BASE, offline alternative', () => {
  const code = 'bunshin1.CODE';
  const d = pairCommands(code);
  assert.equal(d.linux, `curl -fsSL ${RAW_BASE}/install.sh | sh -s -- --pair ${code}`);
  assert.equal(d.windows, `$c='${code}'; irm ${RAW_BASE}/install.ps1 | iex`);
  assert.equal(d.join, `bunshin pair join ${code}`);
  assert.match(d.offline, /install\/install\.sh --from-dir \. --pair bunshin1\.CODE/);
  assert.match(d.offline, /install\\install\.ps1 -FromDir \. -Pair bunshin1\.CODE/);

  const c = pairCommands(code, { baseUrl: 'https://mirror.example.com/bunshin/install/' });
  assert.equal(c.linux, `curl -fsSL https://mirror.example.com/bunshin/install/install.sh | BUNSHIN_INSTALL_BASE=https://mirror.example.com/bunshin/install sh -s -- --pair ${code}`);
  assert.equal(c.windows, `$env:BUNSHIN_INSTALL_BASE='https://mirror.example.com/bunshin/install'; $c='${code}'; irm https://mirror.example.com/bunshin/install/install.ps1 | iex`);
  assert.match(c.offline, /--from-dir \. --pair/);

  const before = process.env.BUNSHIN_INSTALL_BASE;
  process.env.BUNSHIN_INSTALL_BASE = 'http://192.0.2.7:8080/i';
  try {
    assert.ok(pairCommands(code).linux.startsWith('curl -fsSL http://192.0.2.7:8080/i/install.sh | BUNSHIN_INSTALL_BASE=http://192.0.2.7:8080/i sh'));
    // the option wins over the environment
    assert.ok(pairCommands(code, { baseUrl: 'https://example.com/x' }).linux.includes('https://example.com/x/install.sh'));
  } finally {
    if (before === undefined) delete process.env.BUNSHIN_INSTALL_BASE;
    else process.env.BUNSHIN_INSTALL_BASE = before;
  }
  // The value goes into a command people paste: nothing that could end the word.
  for (const bad of ['ftp://example.com/x', 'https://example.com/a b', "https://example.com/';rm -rf", 'https://example.com/$(id)', 'example.com']) {
    assert.throws(() => pairCommands(code, { baseUrl: bad }), /Invalid installer base URL/, bad);
  }
});

test('pair create prints the offline alternative and follows BUNSHIN_INSTALL_BASE / --base-url', { skip, timeout: 60000 }, async () => {
  const E = await newInstall('bt-ops-pairBase-', 2203);
  try {
    assert.equal(cli(E, ['init', '--id', 'base1', '--passphrase-env', 'TP'], { TP: 'pw' }).status, 0);
    let r = cli(E, ['pair', 'create']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /github\.com\/EdisonZhu33\/bunshin\/releases\/latest\/download/);
    assert.match(r.stdout, /不联网下载的做法/);
    assert.match(r.stdout, /install\/install\.sh --from-dir \. --pair bunshin1\./);
    r = cli(E, ['pair', 'create'], { BUNSHIN_INSTALL_BASE: 'https://mirror.example.com/i' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /curl -fsSL https:\/\/mirror\.example\.com\/i\/install\.sh \| BUNSHIN_INSTALL_BASE=https:\/\/mirror\.example\.com\/i sh -s -- --pair/);
    assert.doesNotMatch(r.stdout, /github\.com\/EdisonZhu33\/bunshin\/releases\/latest\/download/);
    assert.match(r.stdout, /不联网下载的做法/);
    r = cli(E, ['pair', 'create', '--base-url', 'https://other.example.com/z', '--json'], { BUNSHIN_INSTALL_BASE: 'https://mirror.example.com/i' });
    const j = JSON.parse(r.stdout);
    assert.ok(j.commands.windows.includes("irm https://other.example.com/z/install.ps1 | iex"));
    assert.ok(j.commands.offline.includes('-Pair ' + j.code));
    assert.deepEqual(j.warnings, []);
    // a bad base is refused before any token is created
    const before = fs.readdirSync(path.join(E.gate, 'pair')).length;
    r = cli(E, ['pair', 'create', '--base-url', 'https://example.com/a b']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Invalid installer base URL/);
    assert.equal(fs.readdirSync(path.join(E.gate, 'pair')).length, before);
    // --caps without --accessor is a usage error
    assert.equal(cli(E, ['pair', 'create', '--caps', 'full']).status, 2);
  } finally {
    E.cleanup();
  }
});

test('pair create without a management key warns, and still works', { skip, timeout: 60000 }, async () => {
  const E = await newInstall('bt-ops-pairNoAdmin-', 2204);
  try {
    assert.equal(cli(E, ['init', '--id', 'noadm', '--no-admin']).status, 0);
    const r = cli(E, ['pair', 'create', '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /No management key yet: this machine will not be able to change permissions on the other side\. Run "bunshin init" \(sets a passphrase\), then "bunshin machine admin-key <id>"\./);
    const j = JSON.parse(r.stdout);
    assert.equal(j.warnings.length, 1);
    assert.equal(decodeCode(j.code).m.keys.admin, undefined);
  } finally {
    E.cleanup();
  }
});

test('a refused join leaves no peer for the master; other keys under the master id need --replace', { skip, timeout: 120000 }, async () => {
  const M = await newInstall('bt-ops-pairM-', 2210);
  const J1 = await newInstall('bt-ops-pairJ1-', 2211);
  const J2 = await newInstall('bt-ops-pairJ2-', 2212);
  const J3 = await newInstall('bt-ops-pairJ3-', 2213);
  try {
    assert.equal(cli(M, ['init', '--id', 'master2', '--passphrase-env', 'TP'], { TP: 'pw' }).status, 0);
    let r = cli(M, ['pair', 'create', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const { code } = JSON.parse(r.stdout);
    const over = localOverride(M);

    // J1 uses the code up.
    assert.equal(cli(J1, ['gate', 'init', '--id', 'join1']).status, 0);
    let j = joinAs(J1, code, over);
    assert.equal(j.status, 0, j.raw);
    assert.ok(readJson(path.join(J1.gate, 'peers.json')).peers.some((p) => p.id === 'master2'));

    // J2 is refused by the master (code used): nothing about the master stays on J2.
    assert.equal(cli(J2, ['gate', 'init', '--id', 'join2']).status, 0);
    j = joinAs(J2, code, over);
    assert.equal(j.status, 1, j.raw);
    assert.match(j.out.error, /refused the pairing/);
    assert.deepEqual(readJson(path.join(J2.gate, 'peers.json')).peers, []);
    const ak = fs.existsSync(J2.authKeys) ? fs.readFileSync(J2.authKeys, 'utf8') : '';
    assert.ok(!ak.includes('master2'), 'no authorized_keys line for the master');

    // A master that cannot be reached at all: the same.
    r = cli(M, ['pair', 'create', '--json']);
    const code2 = JSON.parse(r.stdout).code;
    j = joinAs(J2, code2, { ...over, local: { ...over.local, gateDir: path.join(M.root, 'no-such-gate') } });
    assert.equal(j.status, 1, j.raw);
    assert.deepEqual(readJson(path.join(J2.gate, 'peers.json')).peers, []);

    // J3 already has a peer called master2 with another key: the join stops before the
    // master hears of it (the code stays unused), unless --replace is given.
    assert.equal(cli(J3, ['gate', 'init', '--id', 'join3']).status, 0);
    const { newKeyLine } = await import('./fixtures/gate-harness.mjs');
    const other = newKeyLine('someone-else');
    assert.equal(cli(J3, ['peer', 'add', 'master2', '--ai-key', other, '--caps', 'readonly']).status, 0);
    j = joinAs(J3, code2, over);
    assert.equal(j.status, 1, j.raw);
    assert.match(j.out.error, /already exists on this machine with different keys/);
    assert.match(j.out.error, /--replace/);
    assert.equal(readJson(path.join(M.gate, 'pair', `${decodeCode(code2).t}.json`)).used, false);
    assert.ok(!readJson(path.join(M.bhome, 'machines.json')).machines.some((m) => m.id === 'join3'));
    let p3 = readJson(path.join(J3.gate, 'peers.json')).peers.find((p) => p.id === 'master2');
    assert.equal(p3.keys.ai.split(' ')[1], other.split(' ')[1]);
    assert.equal(p3.caps.run, 'deny');
    j = joinAs(J3, code2, over, { replace: true });
    assert.equal(j.status, 0, j.raw);
    p3 = readJson(path.join(J3.gate, 'peers.json')).peers.find((p) => p.id === 'master2');
    assert.equal(p3.keys.ai.split(' ')[1], decodeCode(code2).m.keys.ai.split(' ')[1]);
    assert.equal(p3.caps.manage, 'auto');
    assert.ok(readJson(path.join(M.bhome, 'machines.json')).machines.some((m) => m.id === 'join3'));
    // the CLI knows the flag
    assert.equal(cli(J3, ['pair', 'join', 'bunshin1.AAAA', '--replace']).status, 1);
    assert.equal(cli(J3, ['pair', 'create', '--replace']).status, 2);
  } finally {
    for (const E of [M, J1, J2, J3]) E.cleanup();
  }
});

test('gate data that cannot be written: pair create goes through manage on the own entry', { skip: skip || process.getuid?.() === 0, timeout: 60000 }, async () => {
  const E = await newInstall('bt-ops-pairRO-', 2220);
  const log = path.join(E.root, 'stub.log');
  const replies = path.join(E.root, 'replies.json');
  const pairDir = path.join(E.gate, 'pair');
  try {
    assert.equal(cli(E, ['init', '--id', 'winlike', '--passphrase-env', 'TP'], { TP: 'pw' }).status, 0);
    assert.equal(cli(E, ['gate', 'init', '--id', 'winlike']).status, 0);
    assert.equal(cli(E, ['init', '--self']).status, 0);
    fs.mkdirSync(pairDir, { recursive: true });
    fs.chmodSync(pairDir, 0o500);
    const stub = { BUNSHIN_SSH: STUB_SSH, STUB_MANAGE_LOG: log, STUB_MANAGE_REPLIES: replies, TP: 'pw' };
    const token = 'c'.repeat(32);
    const good = { token, seedB64: Buffer.alloc(32, 9).toString('base64'), expires: new Date(Date.now() + 600000).toISOString() };

    // 1. The manage path is taken and the code is built from its answer.
    fs.writeFileSync(replies, JSON.stringify({ methods: { 'pair.create': { result: good } } }));
    let r = cli(E, ['pair', 'create', '--json', '--passphrase-env', 'TP'], stub);
    assert.equal(r.status, 0, r.stderr);
    const made = JSON.parse(r.stdout);
    assert.equal(made.via, 'manage');
    const d = decodeCode(made.code);
    assert.equal(d.t, token);
    assert.equal(d.m.id, 'winlike');
    assert.ok(d.m.routes.every((x) => x.port === 2220 && !x.jump && !x.via));
    let calls = readLog(log).filter((e) => e.method);
    assert.deepEqual(calls.map((e) => e.method), ['pair.create']);
    assert.deepEqual(calls[0].params, { ttlSec: 600, caps: 'none' });
    assert.deepEqual(fs.readdirSync(pairDir), [], 'nothing was written locally');

    // 2. A token whose code cannot be built is cancelled again.
    fs.rmSync(log);
    fs.writeFileSync(replies, JSON.stringify({ methods: { 'pair.create': { result: { ...good, expires: 'not a time' } } } }));
    r = cli(E, ['pair', 'create', '--json', '--passphrase-env', 'TP'], stub);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no valid expiry/);
    calls = readLog(log).filter((e) => e.method);
    assert.deepEqual(calls.map((e) => e.method), ['pair.create', 'pair.cancel']);
    assert.deepEqual(calls[1].params, { token });

    // 3. What the code needs is checked before a token is asked for: without a host key no
    //    request reaches the gate at all.
    fs.rmSync(log);
    const machinesFile = path.join(E.bhome, 'machines.json');
    const saved = fs.readFileSync(machinesFile, 'utf8');
    const noKey = JSON.parse(saved);
    for (const x of noKey.machines) delete x.hostKey;
    fs.writeFileSync(machinesFile, JSON.stringify(noKey));
    r = cli(E, ['pair', 'create', '--passphrase-env', 'TP'], { ...stub, BUNSHIN_SSHD_HOST_KEY: path.join(E.root, 'missing.pub') });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /host key/);
    assert.equal(readLog(log).length, 0, 'no request was sent');

    // 4. Without an entry for this machine the manage path is not possible: the error says
    //    how to get write access instead of failing with a raw EACCES.
    fs.writeFileSync(machinesFile, JSON.stringify({ version: 1, machines: [] }));
    r = cli(E, ['pair', 'create', '--passphrase-env', 'TP'], stub);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Cannot write the gate data here/);
    assert.match(r.stderr, /Run as administrator|account that installed bunshin/);
    assert.doesNotMatch(r.stderr, /EACCES/);
    assert.equal(readLog(log).length, 0, 'no request was sent');
    fs.writeFileSync(machinesFile, saved);
  } finally {
    try {
      fs.chmodSync(pairDir, 0o700);
    } catch { /* not created */ }
    E.cleanup();
  }
});
