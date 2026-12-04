import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import {
  CAPS, presetCaps, decide, effectiveCaps, checkPath, protectedPaths, normalizePath, isInside,
  capLabelZh, capApplies, isProtected, isExpired, corePaths, coversCorePath, startupPaths, profileAlias, realish, shellFolderValue,
  readRedirectedDocuments, windowsSystemExe,
} from '../src/core/policy.js';
import { appDir, launcherPath } from '../src/core/platform.js';

const env = setupTempEnv('bt-policy-');
after(() => env.cleanup());

const NOW = new Date('2026-12-03T12:00:00Z');
const peer = (over = {}) => ({
  id: 'alice',
  name: 'alice',
  caps: { ...presetCaps('none'), read: 'auto', write: 'confirm', run: 'auto', screen: 'auto', admin: 'auto' },
  until: {},
  expires: null,
  paths: { read: [], write: [] },
  suspended: false,
  ...over,
});

test('presets', () => {
  const full = presetCaps('full');
  assert.deepEqual(Object.keys(full).sort(), [...CAPS].sort());
  assert.equal(full.manage, 'deny');
  assert.ok(CAPS.filter((c) => c !== 'manage').every((c) => full[c] === 'auto'));
  assert.ok(CAPS.every((c) => presetCaps('full+manage')[c] === 'auto'));
  const ro = presetCaps('readonly');
  assert.equal(ro.read, 'auto');
  assert.equal(ro.transfer, 'auto');
  assert.ok(CAPS.filter((c) => c !== 'read' && c !== 'transfer').every((c) => ro[c] === 'deny'));
  assert.ok(CAPS.every((c) => presetCaps('none')[c] === 'deny'));
  assert.throws(() => presetCaps('godmode'), /Unknown preset/);
  // independent copies
  presetCaps('full').read = 'deny';
  assert.equal(presetCaps('full').read, 'auto');
});

test('decide auto / confirm / deny / missing', () => {
  const p = peer();
  assert.deepEqual(decide(p, 'read', { os: 'linux', now: NOW }), { mode: 'auto', reason: '' });
  assert.equal(decide(p, 'write', { os: 'linux', now: NOW }).mode, 'confirm');
  const d = decide(p, 'forward', { os: 'linux', now: NOW });
  assert.equal(d.mode, 'deny');
  assert.match(d.reason, /forward is not granted/);
  const missing = peer({ caps: { read: 'auto' } });
  assert.equal(decide(missing, 'write', { os: 'linux', now: NOW }).mode, 'deny');
  assert.equal(decide(peer({ caps: { read: 'yes' } }), 'read', { os: 'linux', now: NOW }).mode, 'deny');
  assert.equal(decide(p, 'bogus', { os: 'linux', now: NOW }).mode, 'deny');
  assert.equal(decide(null, 'read', { os: 'linux', now: NOW }).mode, 'deny');
});

test('decide suspended and expires', () => {
  const s = decide(peer({ suspended: true }), 'read', { os: 'linux', now: NOW });
  assert.equal(s.mode, 'deny');
  assert.match(s.reason, /suspended/);
  const e = decide(peer({ expires: '2026-12-03T11:59:59Z' }), 'read', { os: 'linux', now: NOW });
  assert.equal(e.mode, 'deny');
  assert.match(e.reason, /expired/);
  assert.equal(decide(peer({ expires: '2026-12-03T12:00:01Z' }), 'read', { os: 'linux', now: NOW }).mode, 'auto');
  // exactly at expiry -> denied
  assert.equal(decide(peer({ expires: NOW.toISOString() }), 'read', { os: 'linux', now: NOW }).mode, 'deny');
});

test('decide until (temporary grant)', () => {
  const p = peer({ until: { run: '2026-12-03T11:00:00Z', read: '2026-12-04T00:00:00Z' } });
  const r = decide(p, 'run', { os: 'linux', now: NOW });
  assert.equal(r.mode, 'deny');
  assert.match(r.reason, /run grant .* expired/);
  assert.equal(decide(p, 'read', { os: 'linux', now: NOW }).mode, 'auto');
  assert.equal(decide(p, 'read', { os: 'linux', now: new Date('2026-12-05T00:00:00Z') }).mode, 'deny');
  // until on a cap that is denied stays denied
  assert.equal(decide(peer({ until: { forward: '2027-01-01T00:00:00Z' } }), 'forward', { os: 'linux', now: NOW }).mode, 'deny');
});

test('decide OS-inapplicable caps', () => {
  const p = peer();
  for (const cap of ['screen', 'admin', 'input']) {
    const d = decide({ ...p, caps: { ...p.caps, input: 'auto' } }, cap, { os: 'linux', now: NOW });
    assert.equal(d.mode, 'deny', cap);
    assert.equal(d.reason, 'not supported on linux');
    assert.equal(decide({ ...p, caps: { ...p.caps, input: 'auto' } }, cap, { os: 'macos', now: NOW }).reason, 'not supported on macos');
  }
  assert.equal(decide(p, 'screen', { os: 'windows', now: NOW }).mode, 'auto');
  assert.equal(capApplies('screen', 'windows'), true);
  assert.equal(capApplies('screen', 'linux'), false);
  assert.equal(capApplies('read', 'linux'), true);
  const eff = effectiveCaps(p, { os: 'linux', now: NOW });
  assert.equal(eff.screen, 'deny');
  assert.equal(eff.read, 'auto');
  assert.equal(eff.write, 'confirm');
});

test('capLabelZh', () => {
  assert.equal(capLabelZh('read'), '读文件');
  assert.equal(capLabelZh('input'), '操控键鼠');
  assert.equal(capLabelZh('manage'), '管理');
  assert.equal(capLabelZh('forward'), '端口转发');
});

test('normalizePath posix', () => {
  const o = { os: 'linux', home: '/home/alice', cwd: '/srv/app' };
  assert.equal(normalizePath('~/x/../y', o), '/home/alice/y');
  assert.equal(normalizePath('~', o), '/home/alice');
  assert.equal(normalizePath('data/../logs/', o), '/srv/app/logs');
  assert.equal(normalizePath('/a//b/./c', o), '/a/b/c');
  assert.equal(normalizePath('~bob/x', o), '/srv/app/~bob/x');
  assert.throws(() => normalizePath('', o));
  assert.throws(() => normalizePath('/a\0b', o));
});

test('normalizePath windows-style paths', () => {
  const o = { os: 'windows', home: 'C:\\Users\\alice', cwd: 'D:\\work' };
  assert.equal(normalizePath('c:/Users/Alice/../alice/.ssh/', o), 'C:\\Users\\alice\\.ssh');
  assert.equal(normalizePath('~\\Documents', o), 'C:\\Users\\alice\\Documents');
  assert.equal(normalizePath('~/Documents', o), 'C:\\Users\\alice\\Documents');
  assert.equal(normalizePath('src\\a.txt', o), 'D:\\work\\src\\a.txt');
  assert.equal(normalizePath('\\Windows\\System32', o), 'D:\\Windows\\System32');
  assert.equal(normalizePath('\\\\?\\C:\\Users\\alice\\.ssh\\id', o), 'C:\\Users\\alice\\.ssh\\id');
  assert.equal(normalizePath('\\\\.\\c:\\x', o), 'C:\\x');
  assert.equal(normalizePath('\\\\?\\UNC\\server\\share\\x', o), '\\\\server\\share\\x');
  assert.equal(normalizePath('C:\\Users\\alice\\.ssh.\\id', o), 'C:\\Users\\alice\\.ssh\\id');
  assert.equal(normalizePath('C:\\Users\\alice\\.ssh::$INDEX_ALLOCATION\\id', o), 'C:\\Users\\alice\\.ssh\\id');
  assert.equal(normalizePath('C:\\Users\\alice\\.ssh \\id', o), 'C:\\Users\\alice\\.ssh\\id');
  assert.equal(normalizePath('C:\\', o), 'C:\\');
  assert.equal(normalizePath('c:', o), 'C:\\');
});

test('isInside', () => {
  const w = { os: 'windows' };
  assert.equal(isInside('C:\\USERS\\Alice\\.SSH\\id', 'c:/users/alice/.ssh', w), true);
  assert.equal(isInside('C:\\Users\\alice\\.sshx', 'C:\\Users\\alice\\.ssh', w), false);
  assert.equal(isInside('C:\\anything', 'C:\\', w), true);
  assert.equal(isInside('D:\\x', 'C:\\', w), false);
  const l = { os: 'linux' };
  assert.equal(isInside('/home/alice/.ssh/id', '/home/alice/.ssh', l), true);
  assert.equal(isInside('/home/alice/.ssh', '/home/alice/.ssh', l), true);
  assert.equal(isInside('/home/alice/.sshx', '/home/alice/.ssh', l), false);
  assert.equal(isInside('/home/alice/.SSH', '/home/alice/.ssh', l), false);
  assert.equal(isInside('/x', '/', l), true);
  assert.equal(isInside('/Users/alice/.SSH/k', '/Users/alice/.ssh', { os: 'macos' }), true);
});

test('protectedPaths defaults, extra and allow', () => {
  const lin = protectedPaths({ os: 'linux', home: '/home/alice' });
  for (const p of ['/home/alice/.ssh', '/home/alice/.bunshin', '/home/alice/.aws', '/home/alice/.docker/config.json', '/home/alice/.config/gh', '/home/alice/.claude-server-commander']) {
    assert.ok(lin.includes(p), p);
  }
  assert.ok(!lin.some((p) => p.includes('Library')));
  const mac = protectedPaths({ os: 'macos', home: '/Users/alice' });
  assert.ok(mac.includes('/Users/alice/Library/Keychains'));
  const win = protectedPaths({ os: 'windows', home: 'C:\\Users\\alice' });
  for (const p of [
    'C:\\Users\\alice\\.ssh', 'C:\\ProgramData\\ssh', 'C:\\ProgramData\\bunshin\\data', 'C:\\ProgramData\\bunshin\\run',
    'C:\\Users\\alice\\AppData\\Roaming\\Microsoft\\Credentials', 'C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data',
    'C:\\Windows\\System32\\config', 'C:\\Users\\alice\\AppData\\Roaming\\GitHub CLI',
    'C:\\Users\\alice\\.claude-server-commander',
  ]) {
    assert.ok(win.includes(p), p);
  }
  const extra = protectedPaths({ os: 'linux', home: '/home/alice', features: { protectExtra: ['~/secrets', '/etc/shadow'], protectAllow: ['~/.aws'] } });
  assert.ok(extra.includes('/home/alice/secrets'));
  assert.ok(extra.includes('/etc/shadow'));
  assert.ok(!extra.includes('/home/alice/.aws'));
  // running OS: bunshin's own (env-overridden) dirs are protected too
  const own = protectedPaths({ home: env.home });
  assert.ok(own.includes(env.gate));
  assert.ok(own.includes(env.bhome));
});

test('checkPath protected paths (windows rules on any host)', () => {
  const o = { os: 'windows', home: 'C:\\Users\\alice', features: { protect: true } };
  const p = peer();
  const r = checkPath(p, 'read', 'c:/users/ALICE/.ssh/id_ed25519', o);
  assert.equal(r.ok, false);
  assert.match(r.reason, /protected/);
  assert.equal(checkPath(p, 'read', '\\\\?\\C:\\Users\\alice\\.ssh\\id', o).ok, false);
  assert.equal(checkPath(p, 'read', 'C:\\Users\\alice\\.ssh::$INDEX_ALLOCATION\\x', o).ok, false);
  assert.equal(checkPath(p, 'write', 'C:\\Windows\\System32\\config\\SAM', o).ok, false);
  assert.equal(checkPath(p, 'read', 'C:\\Users\\alice\\Documents\\a.txt', o).ok, true);
  // reading an ancestor (directory listing) is fine, writing it is not
  assert.equal(checkPath(p, 'read', 'C:\\Users\\alice', o).ok, true);
  assert.equal(checkPath(p, 'write', 'C:\\Users\\alice', o).ok, false);
  assert.equal(checkPath(p, 'write', 'C:\\Users\\alice\\new-dir', o).ok, true);
  // protection off
  assert.equal(checkPath(p, 'read', 'C:\\Users\\alice\\.ssh\\id', { ...o, features: { protect: false } }).ok, true);
  // allow exemption
  assert.equal(checkPath(p, 'read', 'C:\\Users\\alice\\.ssh\\config', { ...o, features: { protectAllow: ['~\\.ssh\\config'] } }).ok, true);
  assert.equal(checkPath(p, 'read', 'C:\\Users\\alice\\.ssh\\id', { ...o, features: { protectAllow: ['~\\.ssh\\config'] } }).ok, false);
  assert.equal(isProtected('C:\\Users\\alice\\.aws\\credentials', o), true);
});

test('checkPath posix rules and allow-lists', () => {
  const o = { os: 'linux', home: '/home/alice', resolveLinks: false };
  const p = peer({ paths: { read: ['/data', '~/proj'], write: ['/data/out'] } });
  assert.equal(checkPath(p, 'read', '/data/x.csv', o).ok, true);
  assert.equal(checkPath(p, 'read', '/home/alice/proj/a.py', o).ok, true);
  const bad = checkPath(p, 'read', '/etc/passwd', o);
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /outside the read paths/);
  assert.equal(checkPath(p, 'read', '/data/../etc/passwd', o).ok, false);
  assert.equal(checkPath(p, 'write', '/data/x.csv', o).ok, false);
  assert.equal(checkPath(p, 'write', '/data/out/x.csv', o).ok, true);
  assert.equal(checkPath(p, 'read', '~/.ssh/id_ed25519', o).ok, false);
  assert.equal(checkPath(peer(), 'read', '/home/alice/.gnupg/x', o).ok, false);
  assert.equal(checkPath(peer(), 'read', 'notes.txt', { ...o, cwd: '/home/alice/.ssh' }).ok, false);
});

test('checkPath resolves symlinks on the running OS', { skip: process.platform === 'win32' }, () => {
  const ssh = path.join(env.home, '.ssh');
  fs.mkdirSync(ssh, { recursive: true });
  fs.writeFileSync(path.join(ssh, 'id'), 'secret');
  const link = path.join(env.root, 'innocent');
  fs.symlinkSync(ssh, link);
  const r = checkPath(peer(), 'read', path.join(link, 'id'), { home: env.home });
  assert.equal(r.ok, false);
  assert.equal(checkPath(peer(), 'read', path.join(link, 'id'), { home: env.home, resolveLinks: false }).ok, true);
  // allow-list escape through a symlink
  const data = path.join(env.root, 'data');
  fs.mkdirSync(data);
  fs.symlinkSync('/etc', path.join(data, 'etc'));
  const p = peer({ paths: { read: [data], write: [] } });
  assert.equal(checkPath(p, 'read', path.join(data, 'etc', 'hostname'), { home: env.home }).ok, false);
  assert.equal(checkPath(p, 'read', path.join(data, 'file.txt'), { home: env.home }).ok, true);
});

test('isExpired; decide fails closed on unparsable times', () => {
  assert.equal(isExpired(null, NOW), false);
  assert.equal(isExpired(undefined, NOW), false);
  assert.equal(isExpired('', NOW), false);
  assert.equal(isExpired('2026-12-03T12:00:01Z', NOW), false);
  assert.equal(isExpired('2026-12-03T12:00:00Z', NOW), true);
  assert.equal(isExpired(Date.parse('2026-12-04T00:00:00Z') / 1000, NOW), false); // epoch seconds
  assert.equal(isExpired('garbage', NOW), true);
  assert.equal(isExpired(0, NOW), true);
  const d = decide(peer({ expires: 'soon' }), 'read', { os: 'linux', now: NOW });
  assert.equal(d.mode, 'deny');
  assert.match(d.reason, /invalid time/);
  assert.equal(decide(peer({ expires: 0 }), 'read', { os: 'linux', now: NOW }).mode, 'deny');
  assert.equal(decide(peer({ until: { read: 'tomorrow-ish' } }), 'read', { os: 'linux', now: NOW }).mode, 'deny');
  assert.equal(decide(peer({ until: { read: null } }), 'read', { os: 'linux', now: NOW }).mode, 'auto');
});

test('checkPath: Windows administrative shares map to the local disk; device paths are refused', () => {
  const o = { os: 'windows', home: 'C:\\Users\\alice', features: {} };
  const p = peer();
  for (const viaShare of [
    '\\\\localhost\\C$\\Users\\alice\\.ssh\\id_ed25519',
    '//127.0.0.1/c$/Users/alice/.ssh/id',
    '\\\\?\\UNC\\localhost\\c$\\Users\\alice\\.aws\\credentials',
    '\\\\MYPC\\ADMIN$\\System32\\config\\SAM',
  ]) {
    const r = checkPath(p, 'read', viaShare, o);
    assert.equal(r.ok, false, viaShare);
    assert.match(r.reason, /protected path/);
  }
  assert.equal(checkPath(p, 'write', '\\\\localhost\\c$\\Users\\alice', o).ok, false);
  for (const dev of [
    '\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\Users\\alice\\.ssh\\id',
    '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1\\Users\\alice\\.ssh\\id',
    '\\\\.\\PhysicalDrive0',
    '\\??\\GLOBALROOT\\Device\\HarddiskVolume3\\x',
    '//./pipe/x',
  ]) {
    const r = checkPath(p, 'read', dev, o);
    assert.equal(r.ok, false, dev);
    assert.match(r.reason, /device path/);
  }
  // unaffected: ordinary files through a share, other UNC shares, \\?\C: and \??\C: forms
  assert.equal(checkPath(p, 'read', '\\\\localhost\\C$\\data\\x.csv', o).ok, true);
  assert.equal(checkPath(p, 'read', '\\\\server\\share\\x', o).ok, true);
  assert.equal(normalizePath('\\??\\c:\\x', o), 'C:\\x');
  assert.equal(checkPath(p, 'read', '\\??\\C:\\Users\\alice\\.ssh\\id', o).ok, false);
  assert.equal(checkPath(p, 'read', '\\\\?\\C:\\data\\x', o).ok, true);
});

// --- bunshin's own paths, startup files and the wider default list ---------------------------

const noRun = (mode = 'deny') => peer({ caps: { ...presetCaps('full'), run: mode } });
const SWITCHES = [{}, { protect: false }, { protectAllow: ['~'] }, { protect: false, protectAllow: ['/'] }];

test('core paths: bunshin\'s code, data and login files stay closed whatever the switches say', { skip: process.platform === 'win32' }, () => {
  const p = peer({ caps: presetCaps('full+manage') });
  const mine = [
    path.join(appDir(), 'src', 'gate', 'index.js'),
    path.join(env.engine, 'node_modules', 'x', 'index.js'),
    launcherPath(),
    path.join(env.broot, 'bin', 'bunshin'),
    path.join(env.broot, 'node', 'bin', 'node'),
    path.join(env.gate, 'peers.json'),
    path.join(env.gate, 'confirm-grants.json'),
    path.join(env.bhome, 'machines.json'),
    path.join(env.run, 'desktop-1.json'),
    path.join(env.home, '.local', 'bin', 'bunshin'),
    path.join(env.home, '.ssh', 'authorized_keys'),
    '~/.ssh/authorized_keys2',
  ];
  for (const features of [...SWITCHES, { protectAllow: [env.gate, env.bhome, appDir()] }]) {
    const o = { home: env.home, features };
    for (const f of mine) {
      const r = checkPath(p, 'write', f, o);
      assert.equal(r.ok, false, `${f} ${JSON.stringify(features)}`);
      assert.match(r.reason, /belongs to bunshin itself and cannot be written through bunshin tools\./);
    }
    for (const f of [path.join(env.gate, 'peers.json'), path.join(env.bhome, 'keys', 'ai'), path.join(env.run, 'desktop-1.json')]) {
      const r = checkPath(p, 'read', f, o);
      assert.equal(r.ok, false, `${f} ${JSON.stringify(features)}`);
      assert.match(r.reason, /belongs to bunshin itself and cannot be read through bunshin tools\./);
      assert.equal(isProtected(f, o), true);
    }
  }
  // reading the code is not refused; only the data, key and run directories are
  assert.equal(checkPath(p, 'read', path.join(appDir(), 'package.json'), { home: env.home }).ok, true);
  // the file named by BUNSHIN_AUTHORIZED_KEYS, wherever it is
  const saved = process.env.BUNSHIN_AUTHORIZED_KEYS;
  const other = path.join(env.root, 'elsewhere', 'keys');
  try {
    assert.equal(checkPath(p, 'write', other, { home: env.home, features: { protect: false } }).ok, true);
    process.env.BUNSHIN_AUTHORIZED_KEYS = other;
    assert.equal(checkPath(p, 'write', other, { home: env.home, features: { protect: false } }).ok, false);
    assert.ok(corePaths({ home: env.home }).write.includes(other));
  } finally {
    process.env.BUNSHIN_AUTHORIZED_KEYS = saved;
  }
});

test('core paths: the Node that runs the gate (and the one the launcher names) cannot be replaced', { skip: process.platform === 'win32' }, () => {
  // The installer prefers a Node that is already there (often in the home directory, nvm and
  // the like) and writes its path into the launcher: replacing it replaces the gate.
  const p = noRun();
  const parent = path.dirname(process.execPath);
  for (const features of [...SWITCHES, { protect: false, protectAllow: ['~', '/', parent] }]) {
    const o = { home: env.home, features };
    for (const f of [process.execPath, parent]) {
      const r = checkPath(p, 'write', f, o);
      assert.equal(r.ok, false, `${f} ${JSON.stringify(features)}`);
      assert.match(r.reason, /belongs to bunshin itself/);
    }
    assert.equal(checkPath(p, 'read', process.execPath, o).ok, true, 'reading it is fine');
  }
  // BUNSHIN_NODE (set by the launcher): that path, and a link to the running Node
  const saved = process.env.BUNSHIN_NODE;
  const dir = path.join(env.root, 'other-node', 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const other = path.join(dir, 'node');
  fs.writeFileSync(other, '#!/bin/sh\n', { mode: 0o755 });
  const link = path.join(env.root, 'node-link');
  fs.symlinkSync(process.execPath, link);
  const o = { home: env.home, features: { protect: false } };
  try {
    assert.equal(checkPath(p, 'write', other, o).ok, true);
    process.env.BUNSHIN_NODE = other;
    assert.match(checkPath(p, 'write', other, o).reason, /belongs to bunshin itself/);
    assert.match(checkPath(p, 'write', dir, o).reason, /belongs to bunshin itself/, 'nor the directory above it');
    assert.equal(checkPath(p, 'write', path.join(dir, 'npm'), o).ok, true, 'a neighbour is not affected');
    process.env.BUNSHIN_NODE = link;
    assert.match(checkPath(p, 'write', link, o).reason, /belongs to bunshin itself/);
  } finally {
    if (saved === undefined) delete process.env.BUNSHIN_NODE;
    else process.env.BUNSHIN_NODE = saved;
  }
});

test('core paths: ancestor rule for writes and symlinks into them', { skip: process.platform === 'win32' }, () => {
  const p = peer({ caps: presetCaps('full') });
  const o = { home: env.home, features: { protect: false } };
  // replacing ~/.ssh or the parent of the install directory replaces what is inside
  for (const f of [path.join(env.home, '.ssh'), env.root, path.dirname(appDir()), env.home]) {
    const r = checkPath(p, 'write', f, o);
    assert.equal(r.ok, false, f);
    assert.match(r.reason, /belongs to bunshin itself/);
  }
  assert.equal(checkPath(p, 'read', env.home, o).ok, true, 'listing an ancestor is fine');
  // a link placed in an allowed directory does not lead in
  const data = path.join(env.root, 'core-links');
  fs.mkdirSync(data, { recursive: true });
  fs.symlinkSync(appDir(), path.join(data, 'app'));
  fs.symlinkSync(env.gate, path.join(data, 'g'));
  const lp = peer({ caps: presetCaps('full'), paths: { read: [], write: [data] } });
  assert.match(checkPath(lp, 'write', path.join(data, 'app', 'bin', 'bunshin.mjs'), o).reason, /belongs to bunshin itself/);
  assert.match(checkPath(lp, 'write', path.join(data, 'g', 'new-file.json'), o).reason, /belongs to bunshin itself/);
  assert.match(checkPath(lp, 'read', path.join(data, 'g', 'peers.json'), o).reason, /belongs to bunshin itself/);
  assert.equal(checkPath(lp, 'write', path.join(data, 'ok.txt'), o).ok, true);
  // a home directory that is itself a symlink: both spellings are covered
  const homeLink = path.join(env.root, 'home-link');
  fs.symlinkSync(env.home, homeLink);
  assert.equal(checkPath(p, 'write', path.join(env.home, '.ssh', 'authorized_keys2'), { home: homeLink, features: { protect: false } }).ok, false);
  assert.equal(checkPath(p, 'write', path.join(homeLink, '.ssh', 'authorized_keys2'), { home: env.home, features: { protect: false } }).ok, false);
  assert.equal(checkPath(noRun(), 'write', path.join(env.home, '.zshrc'), { home: homeLink, features: { protect: false } }).ok, false);
});

test('startup files: writing them needs run set to allow, independent of the protect switches', { skip: process.platform === 'win32' }, () => {
  for (const features of SWITCHES) {
    const o = { home: env.home, features };
    for (const mode of ['deny', 'confirm']) {
      for (const f of [
        '~/.bashrc', '~/.profile', '~/.zshenv', '~/.config/fish/config.fish', '~/.config/autostart/x.desktop', '~/.config/systemd/user/x.service', '~/.config/environment.d/a.conf', '~/.pam_environment', '~/.xprofile',
        // sourced by default ~/.bashrc files (Fedora / RHEL: ~/.bashrc.d/*, Debian / Ubuntu: ~/.bash_aliases)
        '~/.bashrc.d/x.sh', '~/.bash_aliases',
        // a user unit there can shadow a default-enabled one
        '~/.local/share/systemd/user/x.service',
        // csh / tcsh / ksh startup files, X session scripts, Plasma login environment
        '~/.cshrc', '~/.tcshrc', '~/.login', '~/.kshrc', '~/.xsession', '~/.xinitrc', '~/.config/plasma-workspace/env/x.sh',
      ]) {
        const r = checkPath(noRun(mode), 'write', f, o);
        assert.equal(r.ok, false, `${f} run=${mode} ${JSON.stringify(features)}`);
        assert.match(r.reason, /run automatically at login or at the next connection.*needs the run permission set to allow for alice/);
      }
      // the directory that holds such a file cannot be replaced either
      assert.equal(checkPath(noRun(mode), 'write', '~/.config', o).ok, false);
      assert.equal(checkPath(noRun(mode), 'read', '~/.bashrc', o).ok, true, 'reading is not affected');
      assert.equal(checkPath(noRun(mode), 'write', '~/notes/.bashrc', o).ok, true, 'only the real startup places');
    }
    assert.equal(checkPath(peer({ caps: presetCaps('full') }), 'write', '~/.bashrc', o).ok, true, `run=auto ${JSON.stringify(features)}`);
    assert.equal(checkPath(null, 'write', '~/.bashrc', o).ok, false, 'no peer, no run');
  }
  // an expired run grant is not "allow"
  const lapsed = peer({ caps: presetCaps('full'), until: { run: '2020-01-01T00:00:00Z' } });
  assert.equal(checkPath(lapsed, 'write', '~/.bashrc', { home: env.home }).ok, false);
  // ssh's own per-user files run or redirect commands too (with protect off they are otherwise open)
  for (const f of ['~/.ssh/rc', '~/.ssh/environment', '~/.ssh/config']) {
    assert.match(checkPath(noRun(), 'write', f, { home: env.home, features: { protect: false } }).reason, /run automatically/);
  }
  // a link in an allowed directory that points at a startup file
  const data = path.join(env.root, 'startup-links');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(env.home, '.bashrc'), '# rc\n');
  fs.symlinkSync(path.join(env.home, '.bashrc'), path.join(data, 'innocent.txt'));
  const lp = { ...noRun(), paths: { read: [], write: [data] } };
  assert.match(checkPath(lp, 'write', path.join(data, 'innocent.txt'), { home: env.home, features: { protect: false } }).reason, /run automatically/);
  assert.equal(checkPath(lp, 'write', path.join(data, 'plain.txt'), { home: env.home, features: { protect: false } }).ok, true);
  // a dangling link: the write would create the startup file at the link's target
  assert.ok(!fs.existsSync(path.join(env.home, '.zshrc')));
  fs.symlinkSync(path.join(env.home, '.zshrc'), path.join(data, 'dangling.txt'));
  fs.symlinkSync('dangling.txt', path.join(data, 'chain.txt'));
  for (const n of ['dangling.txt', 'chain.txt']) {
    assert.match(checkPath(lp, 'write', path.join(data, n), { home: env.home, features: { protect: false } }).reason, /run automatically/, n);
  }
  fs.symlinkSync('loop-b', path.join(data, 'loop-a'));
  fs.symlinkSync('loop-a', path.join(data, 'loop-b'));
  assert.equal(checkPath(lp, 'write', path.join(data, 'loop-a'), { home: env.home, features: { protect: false } }).ok, true, 'a link loop does not hang the check');
});

test('a dangling relative link behind a linked directory is followed from its real directory', { skip: process.platform === 'win32' }, () => {
  // h/work/sshlink -> ../.ssh and a dangling h/.ssh/newkeys -> ../.ssh/authorized_keys2: a
  // write to h/work/sshlink/newkeys creates ~/.ssh/authorized_keys2. Joining the target to the
  // unresolved directory would give h/work/.ssh/authorized_keys2 instead.
  const h = path.join(env.root, 'dotdot-home');
  const ssh = path.join(h, '.ssh');
  const work = path.join(h, 'work');
  fs.mkdirSync(ssh, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.symlinkSync('../.ssh', path.join(work, 'sshlink'));
  fs.symlinkSync('../.ssh/authorized_keys2', path.join(ssh, 'newkeys'));
  const via = path.join(work, 'sshlink', 'newkeys');
  assert.equal(realish(via), path.join(fs.realpathSync(ssh), 'authorized_keys2'));
  const writer = peer({ caps: { ...presetCaps('none'), write: 'auto' }, paths: { read: [], write: [h] } });
  for (const features of SWITCHES) {
    const o = { home: h, features };
    assert.equal(checkPath(writer, 'write', path.join(ssh, 'authorized_keys2'), o).ok, false, `direct ${JSON.stringify(features)}`);
    assert.equal(checkPath(writer, 'write', via, o).ok, false, `through the links ${JSON.stringify(features)}`);
  }
  // a plain file next to it stays writable
  assert.equal(checkPath(writer, 'write', path.join(work, 'notes.txt'), { home: h }).ok, true);
});

test('coversCorePath', () => {
  assert.equal(coversCorePath(env.gate, { home: env.home }), true);
  assert.equal(coversCorePath(path.join(env.gate, 'peers.json'), { home: env.home }), true);
  assert.equal(coversCorePath(path.join(env.bhome, 'keys'), { home: env.home }), true);
  assert.equal(coversCorePath('~/.bunshin', { home: env.home }), true);
  assert.equal(coversCorePath('~', { home: env.home }), false);
  assert.equal(coversCorePath('~/.ssh/authorized_keys', { home: env.home }), false);
  assert.equal(coversCorePath(env.root, { home: env.home }), false, 'a directory that only contains them stays valid');
  assert.equal(coversCorePath('', { home: env.home }), false);
  const w = { os: 'windows', home: 'C:\\Users\\alice' };
  assert.equal(coversCorePath('C:\\ProgramData\\bunshin\\data\\peers.json', w), true);
  assert.equal(coversCorePath('c:/programdata/BUNSHIN/run', w), true);
  assert.equal(coversCorePath('~\\.bunshin\\keys', w), true);
  assert.equal(coversCorePath('C:\\', w), false);
  assert.equal(coversCorePath('C:\\ProgramData\\bunshin', w), false);
});

test('core and startup lists for Windows and macOS', () => {
  const w = { os: 'windows', home: 'C:\\Users\\alice' };
  const full = peer({ caps: presetCaps('full') });
  const core = corePaths(w);
  for (const e of ['C:\\ProgramData\\bunshin', 'C:\\ProgramData\\ssh', 'C:\\Users\\alice\\.bunshin', 'C:\\Users\\alice\\.ssh\\authorized_keys', 'C:\\Users\\alice\\.ssh\\authorized_keys2']) assert.ok(core.write.includes(e), e);
  for (const e of ['C:\\ProgramData\\bunshin\\data', 'C:\\ProgramData\\bunshin\\run', 'C:\\Users\\alice\\.bunshin']) assert.ok(core.read.includes(e), e);
  for (const features of SWITCHES) {
    const o = { ...w, features };
    for (const f of [
      'C:\\ProgramData\\ssh\\administrators_authorized_keys', 'c:/programdata/ssh/sshd_config', 'C:\\ProgramData\\ssh\\ssh_host_ed25519_key',
      'C:\\ProgramData\\ssh\\anything\\else.txt', 'C:\\ProgramData\\bunshin\\app\\src\\gate\\index.js', 'C:\\ProgramData\\bunshin\\bin\\bunshin.cmd',
      'C:\\ProgramData\\bunshin\\node\\node.exe', 'C:\\ProgramData\\bunshin\\engine\\node_modules\\x.js', 'C:\\ProgramData\\bunshin\\app\\desktop\\bunshin-desktop.exe',
      'C:\\ProgramData\\bunshin\\data\\peers.json', '\\\\localhost\\C$\\ProgramData\\bunshin\\bin\\bunshin.cmd', 'C:\\ProgramData\\bunshin\\bin\\bunshin.cmd::$DATA',
      'C:\\Users\\alice\\.ssh\\authorized_keys', 'C:\\ProgramData', 'C:\\Users\\alice\\.ssh',
    ]) {
      const r = checkPath(full, 'write', f, o);
      assert.equal(r.ok, false, `${f} ${JSON.stringify(features)}`);
      assert.match(r.reason, /belongs to bunshin itself/);
    }
    assert.match(checkPath(full, 'read', 'C:\\ProgramData\\bunshin\\data\\peers.json', o).reason, /belongs to bunshin itself/);
    for (const f of [
      'C:\\Users\\alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.lnk',
      'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.cmd',
      'C:\\Users\\alice\\Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1', 'C:\\Users\\alice\\Documents\\PowerShell\\profile.ps1',
      'C:\\Users\\bob\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.lnk',
    ]) {
      assert.match(checkPath(noRun('confirm'), 'write', f, o).reason, /run automatically/, f);
      assert.equal(checkPath(full, 'write', f, o).ok, true, f);
    }
    assert.equal(checkPath(noRun(), 'write', 'C:\\Users\\alice\\Documents\\report.docx', o).ok, true);
  }
  assert.ok(startupPaths(w).includes('C:\\Users\\alice\\Documents\\PowerShell'));
  const m = { os: 'macos', home: '/Users/alice', resolveLinks: false };
  assert.ok(startupPaths(m).includes('/Users/alice/Library/LaunchAgents'));
  assert.ok(!startupPaths({ os: 'linux', home: '/home/alice' }).some((e) => e.includes('Library')));
  assert.match(checkPath(noRun(), 'write', '/Users/alice/Library/LaunchAgents/com.example.plist', m).reason, /run automatically/);
  assert.match(checkPath(noRun(), 'write', '/Users/ALICE/.ZSHRC', m).reason, /run automatically/, 'case-insensitive on macOS');
  assert.match(checkPath(full, 'write', '/Users/alice/.local/share/bunshin/app/src/x.js', { ...m, features: { protect: false } }).reason, /belongs to bunshin itself/);
  assert.match(checkPath(full, 'write', '/Users/alice/.ssh/authorized_keys', { ...m, features: { protect: false } }).reason, /belongs to bunshin itself/);
});

test('Windows: PowerShell profiles in a OneDrive Documents folder are startup files', () => {
  const w = { os: 'windows', home: 'C:\\Users\\alice' };
  const full = peer({ caps: presetCaps('full') });
  for (const features of SWITCHES) {
    const o = { ...w, features };
    for (const mode of ['deny', 'confirm']) {
      for (const f of [
        'C:\\Users\\alice\\OneDrive\\Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1',
        'C:\\Users\\alice\\OneDrive\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1',
        'c:/users/alice/onedrive - contoso/documents/windowspowershell/profile.ps1',
        'C:\\Users\\alice\\OneDrive - Personal\\Documents\\PowerShell',
        // the same place in another user profile
        'C:\\Users\\bob\\OneDrive\\Documents\\WindowsPowerShell\\profile.ps1',
        // replacing the folders that hold them
        'C:\\Users\\alice\\OneDrive', 'C:\\Users\\alice\\OneDrive - Contoso\\Documents',
      ]) {
        const r = checkPath(noRun(mode), 'write', f, o);
        assert.equal(r.ok, false, `${f} run=${mode} ${JSON.stringify(features)}`);
        assert.match(r.reason, /run automatically at login/, f);
        assert.equal(checkPath(full, 'write', f, o).ok, true, `run=auto ${f}`);
      }
      for (const f of [
        'C:\\Users\\alice\\OneDrive\\Documents\\report.docx', 'C:\\Users\\alice\\OneDrive\\Pictures\\PowerShell\\x.ps1',
        'C:\\Users\\alice\\OneDriveTemp\\Documents\\PowerShell\\x.ps1', 'C:\\Users\\alice\\Projects\\OneDrive\\Documents\\PowerShell\\x.ps1',
      ]) {
        assert.equal(checkPath(noRun(mode), 'write', f, o).ok, true, f);
      }
      assert.equal(checkPath(noRun(mode), 'read', 'C:\\Users\\alice\\OneDrive\\Documents\\PowerShell\\profile.ps1', o).ok, true, 'reading is not affected');
    }
  }
});

test('shellFolderValue reads a redirected Documents folder from reg query output', () => {
  const env = { USERPROFILE: 'C:\\Users\\alice', OneDrive: 'C:\\Users\\alice\\OneDrive' };
  const out = (v, type = 'REG_EXPAND_SZ') => `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders\r\n    Personal    ${type}    ${v}\r\n\r\n`;
  assert.equal(shellFolderValue(out('%USERPROFILE%\\OneDrive\\Documents'), 'Personal', env), 'C:\\Users\\alice\\OneDrive\\Documents');
  assert.equal(shellFolderValue(out('%userprofile%\\OneDrive - Contoso\\Documents'), 'Personal', env), 'C:\\Users\\alice\\OneDrive - Contoso\\Documents');
  assert.equal(shellFolderValue(out('D:\\Docs', 'REG_SZ'), 'Personal', env), 'D:\\Docs');
  assert.equal(shellFolderValue(out('\\\\server.example.com\\home\\alice\\Documents'), 'Personal', env), '\\\\server.example.com\\home\\alice\\Documents');
  assert.equal(shellFolderValue(out('%NOT_SET%\\Documents'), 'Personal', env), null, 'an unknown variable is not guessed');
  assert.equal(shellFolderValue(out('Documents'), 'Personal', env), null, 'a relative value is ignored');
  assert.equal(shellFolderValue('ERROR: The system was unable to find the specified registry key or value.', 'Personal', env), null);
  // the folder it names holds startup files like the default Documents folder
  assert.ok(startupPaths({ os: 'windows', home: 'C:\\Users\\alice' }).includes('C:\\Users\\alice\\Documents\\WindowsPowerShell'));
});

test('Windows system tools are spawned by absolute path, never by bare name (cwd hijack)', () => {
  assert.equal(windowsSystemExe(['System32', 'reg.exe'], { SystemRoot: 'C:\\WINDOWS' }), 'C:\\WINDOWS\\System32\\reg.exe');
  assert.equal(windowsSystemExe(['System32', 'reg.exe'], { windir: 'D:\\Win' }), 'D:\\Win\\System32\\reg.exe');
  assert.equal(windowsSystemExe(['System32', 'reg.exe'], {}), 'C:\\Windows\\System32\\reg.exe');
  for (const bad of ['Windows', '.', '%TEMP%\\x', 'C:\\Win;C:\\Users\\alice', '\\\\server\\share']) {
    assert.equal(windowsSystemExe(['System32', 'reg.exe'], { SystemRoot: bad }), 'C:\\Windows\\System32\\reg.exe', bad);
  }
  // readRedirectedDocuments: every program it starts is an absolute System32 path.
  const calls = [];
  const exec = (file, args) => {
    calls.push(file);
    if (file.endsWith('reg.exe')) throw new Error('exit 1');
    return Buffer.from('D:\\Docs\r\n');
  };
  assert.equal(readRedirectedDocuments({ exec, env: { SystemRoot: 'C:\\Windows' } }), 'D:\\Docs');
  assert.deepEqual(calls, ['C:\\Windows\\System32\\reg.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']);
  // No bare-name spawn of a system tool left in the policy source.
  const src = fs.readFileSync(new URL('../src/core/policy.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /(?:execFileSync|execFile|spawnSync|spawn)\(\s*['"`][A-Za-z0-9_.-]+['"`]/);
});

test('redirected Documents: reg output that lost characters to the console code page is asked from PowerShell', () => {
  const env = { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\alice' };
  const reg = (v) => Buffer.from(`\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders\r\n    Personal    REG_EXPAND_SZ    ${v}\r\n\r\n`, 'latin1');
  const run = (regOut, psOut) => {
    const calls = [];
    const value = readRedirectedDocuments({
      env,
      exec: (file) => {
        calls.push(path.win32.basename(file));
        if (file.endsWith('reg.exe')) return regOut;
        if (psOut instanceof Error) throw psOut;
        return Buffer.from(psOut, 'utf8');
      },
    });
    return { value, calls };
  };
  // plain ASCII: reg.exe alone
  assert.deepEqual(run(reg('%USERPROFILE%\\OneDrive\\Documents'), 'unused'), { value: 'C:\\Users\\alice\\OneDrive\\Documents', calls: ['reg.exe'] });
  // a Cyrillic/CJK folder on an OEM 437/850 machine: reg.exe prints '?' (ASCII) for each character
  assert.deepEqual(run(reg('D:\\????\\'), 'D:\\Документы\\\r\n'), { value: 'D:\\Документы\\', calls: ['reg.exe', 'powershell.exe'] });
  assert.deepEqual(run(reg('D:\\文档?'), 'D:\\文档\r\n'), { value: 'D:\\文档', calls: ['reg.exe', 'powershell.exe'] }, 'non-ASCII bytes');
  // PowerShell output that is not a clean absolute path is not used
  assert.equal(run(reg('D:\\????'), 'D:\\????\r\n').value, null, 'a "?" is never a real path character');
  assert.equal(run(reg('D:\\????'), 'Documents').value, null, 'relative');
  assert.equal(run(reg('D:\\????'), new Error('timeout')).value, null, 'PowerShell failed');
  assert.equal(run(Buffer.alloc(0), '\uFFFD').value, null);
});

test('default protected list: added entries per OS', () => {
  const p = peer();
  const lin = { os: 'linux', home: '/home/alice', resolveLinks: false };
  for (const f of [
    '~/.config/microsoft-edge/Default/Login Data', '~/.config/vivaldi/Default/Cookies', '~/.config/opera/Login Data',
    '~/.config/BraveSoftware/Brave-Browser/Default/Login Data', '~/snap/firefox/common/.mozilla/firefox/x/logins.json',
    '~/snap/chromium/common/chromium/Default/Cookies', '~/.var/app/org.mozilla.firefox/.mozilla/firefox/x/key4.db',
    '~/.var/app/com.google.Chrome/config/google-chrome/Default/Login Data', '~/.pgpass', '~/.npmrc', '~/.pypirc', '~/.vault-token',
    '~/.config/rclone/rclone.conf', '~/.claude-server-commander-logs/fuzzy-search.log', '~/.claude-server-commander-logs',
    '~/Documents/passwords.kdbx', '/srv/share/Team.KDBX',
  ]) {
    assert.match(checkPath(p, 'read', f, lin).reason, /protected (path|file)/, f);
    assert.equal(isProtected(f, lin), true, f);
  }
  assert.equal(checkPath(p, 'read', '~/Documents/passwords.kdbx.txt', lin).ok, true);
  assert.equal(checkPath(p, 'read', '~/Documents/passwords.kdbx', { ...lin, features: { protectAllow: ['~/Documents'] } }).ok, true);
  assert.equal(checkPath(p, 'read', '~/.npmrc', { ...lin, features: { protect: false } }).ok, true);
  const mac = { os: 'macos', home: '/Users/alice', resolveLinks: false };
  for (const f of [
    '~/Library/Application Support/BraveSoftware/Brave-Browser/Default/Login Data', '~/Library/Application Support/Microsoft Edge/Default/Cookies',
    '~/Library/Application Support/Vivaldi/Default/Login Data', '~/Library/Application Support/com.operasoftware.Opera/Login Data',
    '~/Library/Application Support/Firefox/Profiles/x/logins.json', '~/.pgpass', '~/.claude-server-commander-logs/fuzzy-search.log',
  ]) assert.match(checkPath(p, 'read', f, mac).reason, /protected path/, f);
  const win = { os: 'windows', home: 'C:\\Users\\alice' };
  for (const f of [
    'C:\\Users\\alice\\.gnupg\\private-keys-v1.d\\k.key', 'C:\\Users\\alice\\AppData\\Roaming\\gnupg\\pubring.kbx',
    'C:\\Users\\alice\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Default\\Login Data',
    'C:\\Users\\alice\\AppData\\Local\\Vivaldi\\User Data\\Default\\Login Data', 'C:\\Users\\alice\\AppData\\Roaming\\Opera Software\\Opera Stable\\Login Data',
    'C:\\Users\\alice\\.claude-server-commander-logs\\fuzzy-search.log', 'C:\\Users\\alice\\.npmrc', 'C:\\Users\\alice\\.pypirc', 'C:\\Users\\alice\\.vault-token',
    'C:\\Users\\alice\\AppData\\Roaming\\rclone\\rclone.conf', 'C:\\Users\\alice\\AppData\\Roaming\\postgresql\\pgpass.conf',
    'D:\\vault\\keys.kdbx',
    // the same places in every other profile
    'C:\\Users\\bob\\.ssh\\id_ed25519', 'c:/users/BOB/AppData/Local/Google/Chrome/User Data/Default/Login Data',
    'C:\\Users\\bob\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\x\\logins.json', '\\\\localhost\\C$\\Users\\bob\\.aws\\credentials',
  ]) {
    const r = checkPath(p, 'read', f, win);
    assert.equal(r.ok, false, f);
    assert.match(r.reason, /protected (path|file)/, f);
  }
  assert.match(checkPath(p, 'read', 'C:\\Users\\bob\\.ssh\\id_ed25519', win).reason, /in another user profile/);
  assert.match(checkPath(p, 'read', 'C:\\Users\\bob\\.bunshin\\keys\\ai', win).reason, /belongs to bunshin itself/);
  assert.equal(checkPath(p, 'write', 'C:\\Users\\bob', win).ok, false, 'a whole profile cannot be replaced');
  assert.equal(checkPath(p, 'read', 'C:\\Users\\bob\\Documents\\a.txt', win).ok, true);
  assert.equal(checkPath(p, 'read', 'C:\\Users\\Public\\Documents\\a.txt', win).ok, true);
  assert.equal(checkPath(p, 'read', 'C:\\Users\\bob\\.ssh\\config', { ...win, features: { protectAllow: ['C:\\Users\\bob\\.ssh'] } }).ok, true, 'released by naming that profile');
  assert.equal(checkPath(p, 'read', 'C:\\Users\\bob\\.ssh\\config', { ...win, features: { protectAllow: ['~\\.ssh'] } }).ok, false, 'releasing the own profile does not release others');
  assert.equal(profileAlias('C:\\Users\\bob\\x\\y', win), 'C:\\Users\\alice\\x\\y');
  assert.equal(profileAlias('C:\\Users\\alice\\x', win), null);
  assert.equal(profileAlias('D:\\data\\x', win), null);
  assert.equal(profileAlias('/home/bob/x', { os: 'linux', home: '/home/alice' }), null);
  // protectedPaths({ kind }) keeps the read result for existing callers and offers the write list
  const wr = protectedPaths({ ...win, kind: 'write' });
  assert.ok(wr.includes('C:\\ProgramData\\bunshin') && wr.includes('C:\\Users\\alice\\.gnupg'));
  assert.ok(!protectedPaths(win).includes('C:\\ProgramData\\bunshin'));
  assert.ok(protectedPaths({ ...win, features: { protectAllow: ['C:\\'] } }).includes('C:\\ProgramData\\bunshin\\data'), 'protectAllow never removes core paths');
});
