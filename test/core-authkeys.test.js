import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import {
  renderBlock, replaceBlock, removeBlock, formatExpiry, authorizedKeysFile, syncAuthorizedKeys,
  writeInPlace, BEGIN_MARKER, END_MARKER,
} from '../src/core/authkeys.js';
import { fingerprint, generateAdminKey, keyFromSeed } from '../src/core/keys.js';
import { initGate, upsertPeer, savePair } from '../src/core/gatestore.js';
import { presetCaps } from '../src/core/policy.js';

const env = setupTempEnv('bt-authkeys-');
after(() => env.cleanup());

const key = (n) => keyFromSeed(Buffer.alloc(32, n)).publicLine.split(' ').slice(0, 2).join(' ');
const NOW = new Date('2026-12-03T12:00:00Z');
const BASE = '/opt/bunshin/bin/bunshin gate';
const fp = (n) => fingerprint(key(n));

const peers = [
  { id: 'master', keys: { ai: `${key(1)} whatever`, admin: key(2) }, caps: presetCaps('full+manage'), suspended: false, expires: null },
  { id: 'temp', keys: { ai: key(3) }, caps: presetCaps('full'), expires: '2026-12-04T10:00:00Z' },
  { id: 'paused', keys: { ai: key(4) }, caps: presetCaps('full'), suspended: true },
  { id: 'gone', keys: { ai: key(5) }, caps: presetCaps('full'), expires: '2026-12-01T00:00:00Z' },
  { id: 'BAD ID', keys: { ai: key(6) } },
];
const pairs = [
  { token: 'a'.repeat(32), expires: '2026-12-03T12:10:00Z', used: false, publicLine: key(7) + ' bunshin:pair' },
  { token: 'b'.repeat(32), expires: '2026-12-03T12:10:00Z', used: true, publicLine: key(8) },
  { token: 'c'.repeat(32), expires: '2026-12-03T11:00:00Z', used: false, publicLine: key(9) },
];

test('renderBlock lines, comments, suspended/expired omitted', () => {
  const block = renderBlock(peers, pairs, { forcedCommandBase: BASE, now: NOW });
  const lines = block.split('\n');
  assert.equal(lines[0], BEGIN_MARKER);
  assert.equal(lines[lines.length - 1], END_MARKER);
  assert.equal(lines.length, 2 + 4);
  assert.equal(lines[1], `restrict,command="${BASE} --peer master --key ai --fp ${fp(1)}" ${key(1)} bunshin:master:ai`);
  assert.equal(lines[2], `restrict,command="${BASE} --peer master --key admin --fp ${fp(2)}" ${key(2)} bunshin:master:admin`);
  assert.equal(lines[3], `restrict,command="${BASE} --peer temp --key ai --fp ${fp(3)}",expiry-time="${formatExpiry('2026-12-04T10:00:00Z')}" ${key(3)} bunshin:temp:ai`);
  // pairing lines name no key
  assert.equal(lines[4], `restrict,expiry-time="${formatExpiry('2026-12-03T12:10:00Z')}",command="${BASE} --pair ${'a'.repeat(32)}" ${key(7)} bunshin:pair`);
  assert.ok(!block.includes('paused') && !block.includes('gone') && !block.includes('BAD'));
  assert.ok(!block.includes('b'.repeat(32)) && !block.includes('c'.repeat(32)));
});

test('renderBlock: the forced command names the key that the line authorizes', () => {
  const block = renderBlock(peers, pairs, { forcedCommandBase: BASE, now: NOW });
  const keyLines = block.split('\n').filter((l) => !l.startsWith('#'));
  // Each line is still one authorized_keys entry: options, key type, key, comment.
  const entry = /^restrict,(?:expiry-time="\d{12}",)?command="((?:[^"\\]|\\.)*)"(?:,expiry-time="\d{12}")? (ssh-ed25519) ([A-Za-z0-9+/=]+) (bunshin:\S+)$/;
  let peerLines = 0;
  for (const line of keyLines) {
    const m = entry.exec(line);
    assert.ok(m, line);
    const [, command, type, b64, comment] = m;
    const f = /^\/opt\/bunshin\/bin\/bunshin gate --peer ([a-z0-9-]+) --key (ai|admin) --fp (SHA256:[A-Za-z0-9+/]{43})$/.exec(command);
    if (comment === 'bunshin:pair') {
      assert.ok(!command.includes('--fp'));
      continue;
    }
    peerLines++;
    assert.ok(f, command);
    // the fingerprint is the one of the key on the same line, per key kind
    assert.equal(f[3], fingerprint(`${type} ${b64}`));
    assert.equal(comment, `bunshin:${f[1]}:${f[2]}`);
  }
  assert.equal(peerLines, 3);
  assert.notEqual(fp(1), fp(2));
  // the fingerprint is what `ssh-keygen -lf` prints and has nothing a shell or sshd would
  // read as syntax (the forced command goes through `sh -c` / `cmd /c`)
  assert.match(fp(1), /^SHA256:[A-Za-z0-9+/]{43}$/);
  // a stored line with a comment or extra blanks gives the same fingerprint
  const spaced = renderBlock([{ id: 'x', keys: { ai: `  ${key(1)}   some comment ` } }], [], { forcedCommandBase: BASE, now: NOW });
  assert.ok(spaced.includes(`--peer x --key ai --fp ${fp(1)}"`));
});

test('renderBlock escapes quotes in the forced command', () => {
  const block = renderBlock([peers[0]], [], { forcedCommandBase: '"C:\\Program Files\\bunshin\\bunshin.cmd" gate', now: NOW });
  assert.ok(block.includes(`command="\\"C:\\Program Files\\bunshin\\bunshin.cmd\\" gate --peer master --key ai --fp ${fp(1)}"`));
});

test('formatExpiry uses local time', () => {
  const d = new Date('2026-12-04T10:05:00Z');
  const p = (n) => String(n).padStart(2, '0');
  assert.equal(formatExpiry(d), `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`);
  const mod = new URL('../src/core/authkeys.js', import.meta.url).href;
  const run = (tz) => spawnSync(process.execPath, ['--input-type=module', '-e', `import {formatExpiry} from ${JSON.stringify(mod)}; process.stdout.write(formatExpiry('2026-12-04T10:05:00Z'))`], { env: { ...process.env, TZ: tz }, encoding: 'utf8' }).stdout;
  assert.equal(run('UTC'), '202612041005');
  assert.equal(run('Asia/Shanghai'), '202612041805');
  assert.equal(run('America/New_York'), '202612040505');
});

test('formatExpiry rounds up to the next minute (sshd must not cut the last minute off)', () => {
  const p = (n) => String(n).padStart(2, '0');
  const local = (iso) => {
    const d = new Date(iso);
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
  };
  assert.equal(formatExpiry('2026-12-03T12:00:30Z'), local('2026-12-03T12:01:00Z'));
  assert.equal(formatExpiry('2026-12-03T12:00:00.001Z'), local('2026-12-03T12:01:00Z'));
  assert.equal(formatExpiry('2026-12-03T12:00:00Z'), local('2026-12-03T12:00:00Z'));
  assert.equal(formatExpiry('2026-12-31T23:59:59Z'), local('2027-01-01T00:00:00Z'));
  // a one-minute pairing code created at :59.5 stays usable for its whole minute
  const created = Date.parse('2026-12-03T10:00:59.500Z');
  const block = renderBlock([], [{ token: 'a'.repeat(32), expires: new Date(created + 60000).toISOString(), used: false, publicLine: key(7) }], { forcedCommandBase: BASE, now: new Date(created) });
  assert.ok(block.includes(`expiry-time="${local('2026-12-03T10:02:00Z')}"`), block);
});

test('replaceBlock appends, replaces, is idempotent and keeps other lines', () => {
  const block = renderBlock(peers, pairs, { forcedCommandBase: BASE, now: NOW });
  const user = 'ssh-ed25519 AAAAuser1 alice@laptop\n# my comment\nssh-rsa AAAAuser2 bob';
  const once = replaceBlock(user, block);
  assert.ok(once.startsWith('ssh-ed25519 AAAAuser1 alice@laptop\n# my comment\nssh-rsa AAAAuser2 bob\n' + BEGIN_MARKER));
  assert.ok(once.endsWith(END_MARKER + '\n'));
  assert.equal(replaceBlock(once, block), once);
  // replacing with a different block keeps surrounding lines in place
  const withTail = once + 'ssh-ed25519 AAAAtail carol\n';
  const block2 = renderBlock([peers[0]], [], { forcedCommandBase: BASE, now: NOW });
  const replaced = replaceBlock(withTail, block2);
  assert.equal(replaced, user + '\n' + block2 + '\n' + 'ssh-ed25519 AAAAtail carol\n');
  assert.equal(replaceBlock(replaced, block2), replaced);
  // remove
  assert.equal(removeBlock(replaced), user + '\nssh-ed25519 AAAAtail carol\n');
  assert.equal(replaceBlock('', block2), block2 + '\n');
  assert.equal(replaceBlock('', null), '');
});

test('replaceBlock CRLF', () => {
  const block = renderBlock([peers[0]], [], { forcedCommandBase: BASE, now: NOW });
  const user = 'ssh-ed25519 AAAAuser1 alice\r\n';
  const out = replaceBlock(user, block, { eol: '\r\n' });
  assert.equal(out, user + block.split('\n').join('\r\n') + '\r\n');
  assert.ok(!/[^\r]\n/.test(out));
  assert.equal(replaceBlock(out, block, { eol: '\r\n' }), out);
  // eol is detected from the file when not given
  assert.equal(replaceBlock(user, block), out);
  // a file without trailing newline gets one before the block
  assert.equal(replaceBlock('ssh-ed25519 AAAAx a', block, { eol: '\r\n' }), 'ssh-ed25519 AAAAx a\r\n' + block.split('\n').join('\r\n') + '\r\n');
});

test('replaceBlock with an unterminated block keeps user lines', () => {
  const broken = `ssh-ed25519 AAAAa a\n${BEGIN_MARKER}\nrestrict ssh-ed25519 AAAAold bunshin:old:ai\nssh-ed25519 AAAAuser bob\n`;
  const block = renderBlock([peers[0]], [], { forcedCommandBase: BASE, now: NOW });
  const out = replaceBlock(broken, block);
  assert.ok(out.includes('ssh-ed25519 AAAAuser bob'));
  assert.ok(!out.includes('AAAAold'));
  assert.equal(out.split(BEGIN_MARKER).length, 2);
});

test('authorizedKeysFile', () => {
  const saved = process.env.BUNSHIN_AUTHORIZED_KEYS;
  delete process.env.BUNSHIN_AUTHORIZED_KEYS;
  try {
    assert.equal(authorizedKeysFile({ os: 'linux', home: '/home/alice' }), '/home/alice/.ssh/authorized_keys');
    assert.equal(authorizedKeysFile({ os: 'windows', isAdmin: false, home: 'C:\\Users\\alice' }), 'C:\\Users\\alice\\.ssh\\authorized_keys');
    assert.match(authorizedKeysFile({ os: 'windows', isAdmin: true, home: 'C:\\Users\\alice' }), /\\ssh\\administrators_authorized_keys$/);
  } finally {
    process.env.BUNSHIN_AUTHORIZED_KEYS = saved;
  }
  assert.equal(authorizedKeysFile(), env.authKeys);
});

test('syncAuthorizedKeys writes the block from gate data', () => {
  initGate({ id: 'box', name: 'box' });
  const admin = generateAdminKey('pw', 'bunshin:master:admin').publicLine;
  upsertPeer({ id: 'master', keys: { ai: keyFromSeed(Buffer.alloc(32, 11)).publicLine, admin }, caps: 'full+manage' });
  upsertPeer({ id: 'off', keys: { ai: keyFromSeed(Buffer.alloc(32, 12)).publicLine }, suspended: true });
  savePair({ token: 'd'.repeat(32), expires: new Date(Date.now() + 600000).toISOString(), caps: 'none', used: false, publicLine: keyFromSeed(Buffer.alloc(32, 13)).publicLine });
  fs.mkdirSync(path.dirname(env.authKeys), { recursive: true });
  fs.writeFileSync(env.authKeys, 'ssh-ed25519 AAAAmine alice@home\n');
  const r = syncAuthorizedKeys({ forcedCommandBase: BASE });
  assert.equal(r.file, env.authKeys);
  assert.equal(r.lines, 3);
  assert.equal(r.changed, true);
  const text = fs.readFileSync(env.authKeys, 'utf8');
  assert.ok(text.startsWith('ssh-ed25519 AAAAmine alice@home\n' + BEGIN_MARKER));
  assert.ok(text.includes('--peer master --key admin'));
  assert.ok(text.includes(`--pair ${'d'.repeat(32)}`));
  assert.ok(!text.includes('--peer off'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(env.authKeys).mode & 0o777, 0o600);
  assert.equal(syncAuthorizedKeys({ forcedCommandBase: BASE }).changed, false);
  assert.equal(fs.readFileSync(env.authKeys, 'utf8'), text);
});

test('syncAuthorizedKeys replaces a block written in the old format (no --fp)', () => {
  const aiLine = keyFromSeed(Buffer.alloc(32, 11)).publicLine;
  const body = aiLine.split(' ').slice(0, 2).join(' ');
  // what a version before --fp wrote, with a user line before and after it
  const oldBlock = [
    BEGIN_MARKER,
    `restrict,command="${BASE} --peer master --key ai" ${body} bunshin:master:ai`,
    `restrict,command="${BASE} --peer stale --key ai" ${key(40)} bunshin:stale:ai`,
    END_MARKER,
  ].join('\n');
  fs.writeFileSync(env.authKeys, `ssh-ed25519 AAAAmine alice@home\n${oldBlock}\nssh-ed25519 AAAAtail carol\n`);
  const r = syncAuthorizedKeys({ forcedCommandBase: BASE });
  assert.equal(r.changed, true);
  const text = fs.readFileSync(env.authKeys, 'utf8');
  assert.ok(text.startsWith('ssh-ed25519 AAAAmine alice@home\n' + BEGIN_MARKER));
  assert.ok(text.endsWith(END_MARKER + '\nssh-ed25519 AAAAtail carol\n'));
  assert.equal(text.split(BEGIN_MARKER).length, 2, 'one block');
  assert.ok(text.includes(`--peer master --key ai --fp ${fingerprint(aiLine)}" ${body} bunshin:master:ai`));
  // no line of the old format is left, for any peer
  const inBlock = text.slice(text.indexOf(BEGIN_MARKER), text.indexOf(END_MARKER)).split('\n').filter((l) => l.includes('--peer '));
  assert.ok(inBlock.length >= 2);
  assert.ok(inBlock.every((l) => /--key (ai|admin) --fp SHA256:[A-Za-z0-9+/]{43}"/.test(l)), inBlock.join('\n'));
  assert.ok(!text.includes('stale'));
  assert.equal(syncAuthorizedKeys({ forcedCommandBase: BASE }).changed, false);
  // an old block whose end marker was lost: its lines (old and new format) are still recognized
  const broken = `ssh-ed25519 AAAAmine alice@home\n${BEGIN_MARKER}\n` +
    `restrict,command="${BASE} --peer master --key ai" ${body} bunshin:master:ai\n` +
    `restrict,command="${BASE} --peer master --key admin --fp ${fp(41)}" ${key(41)} bunshin:master:admin\n` +
    'ssh-ed25519 AAAAtail carol\n';
  const fixed = replaceBlock(broken, renderBlock([{ id: 'only', keys: { ai: key(42) } }], [], { forcedCommandBase: BASE, now: NOW }));
  assert.ok(fixed.includes('ssh-ed25519 AAAAtail carol') && fixed.includes('ssh-ed25519 AAAAmine alice@home'));
  assert.ok(!fixed.includes('bunshin:master:'));
  assert.equal(fixed.split(BEGIN_MARKER).length, 2);
});

test('renderBlock fails closed on unparsable expiry; pairing lines need an expiry; DESIGN option name', () => {
  const block = renderBlock([
    { id: 'garbled', keys: { ai: key(20) }, expires: 'next tuesday' },
    { id: 'epoch', keys: { ai: key(21) }, expires: 0 },
    { id: 'forever', keys: { ai: key(22) }, expires: null },
  ], [
    { token: 'e'.repeat(32), used: false, publicLine: key(23) },
    { token: 'f'.repeat(32), used: false, expires: 'soon', publicLine: key(24) },
  ], { forcedCommand: BASE, now: NOW });
  assert.ok(!block.includes('garbled') && !block.includes('epoch'));
  assert.ok(!block.includes('e'.repeat(32)) && !block.includes('f'.repeat(32)));
  assert.ok(block.includes(`restrict,command="${BASE} --peer forever --key ai --fp ${fp(22)}" ${key(22)} bunshin:forever:ai`));
  // a forced command base can never smuggle in another line
  assert.throws(() => renderBlock([], [], { forcedCommandBase: `${BASE}\nssh-ed25519 AAAA evil` }), /Invalid forced command/);
});

test('replaceBlock finds a block behind a BOM or indentation (never two blocks)', () => {
  const oldBlock = renderBlock([peers[0]], [], { forcedCommandBase: BASE, now: NOW });
  const newBlock = renderBlock([peers[1]], [], { forcedCommandBase: BASE, now: NOW });
  // e.g. re-saved by an editor that adds a UTF-8 BOM
  const bom = '\uFEFF' + oldBlock + '\nssh-ed25519 AAAAuser bob\n';
  const out = replaceBlock(bom, newBlock);
  assert.equal(out.split('# >>> bunshin managed block').length, 2);
  assert.ok(!out.includes(key(1)) && !out.includes(key(2)), 'stale keys removed');
  assert.ok(out.includes(key(3)));
  assert.ok(out.endsWith('ssh-ed25519 AAAAuser bob\n'));
  const indented = 'ssh-ed25519 AAAAa a\n' + oldBlock.split('\n').map((l) => (l.startsWith('#') ? '  ' + l : l)).join('\n') + '\n';
  const out2 = replaceBlock(indented, newBlock);
  assert.equal(out2, 'ssh-ed25519 AAAAa a\n' + newBlock + '\n');
});

test('writeInPlace keeps the same file and handles shorter and longer content', () => {
  const f = path.join(env.root, 'inplace');
  fs.writeFileSync(f, 'x'.repeat(100));
  const ino = fs.statSync(f).ino;
  writeInPlace(f, 'short');
  assert.equal(fs.readFileSync(f, 'utf8'), 'short');
  writeInPlace(f, 'y'.repeat(300) + '你好');
  assert.equal(fs.readFileSync(f, 'utf8'), 'y'.repeat(300) + '你好');
  assert.equal(fs.statSync(f).ino, ino);
  assert.throws(() => writeInPlace(path.join(env.root, 'missing'), 'x'), /ENOENT/);
});

test('syncAuthorizedKeys writes through a symlinked authorized_keys', { skip: process.platform === 'win32' }, () => {
  const real = path.join(env.root, 'real_authorized_keys');
  fs.writeFileSync(real, 'ssh-ed25519 AAAAmine alice@home\n');
  fs.rmSync(env.authKeys, { force: true });
  fs.symlinkSync(real, env.authKeys);
  const r = syncAuthorizedKeys({ forcedCommandBase: BASE });
  assert.equal(r.changed, true);
  assert.ok(fs.lstatSync(env.authKeys).isSymbolicLink());
  const text = fs.readFileSync(real, 'utf8');
  assert.ok(text.startsWith('ssh-ed25519 AAAAmine alice@home\n' + BEGIN_MARKER));
  assert.ok(text.includes('--peer master --key ai'));
});
