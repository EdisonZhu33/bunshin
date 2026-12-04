// openWindow: which program is started on each OS (spawn is injected; nothing really opens).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openWindow, edgeCandidates, surelyOpened } from '../src/ui/open-window.js';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const URL1 = 'http://127.0.0.1:47920/';

/** Fake spawn: behavior(cmd, args) -> 'error' | exit code (number) | undefined (just spawns). */
function fakeSpawn(behavior = () => undefined) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.unref = () => {};
    const b = behavior(cmd, args);
    setImmediate(() => {
      if (b === 'error') {
        child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
        return;
      }
      child.emit('spawn');
      if (typeof b === 'number') child.emit('exit', b);
    });
    return child;
  };
  fn.calls = calls;
  return fn;
}

const winEnv = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files', ComSpec: 'C:\\Windows\\system32\\cmd.exe' };

test('edgeCandidates: Program Files (x86) first, then Program Files', () => {
  const c = edgeCandidates(winEnv);
  assert.equal(c[0], 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(c[1], 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(new Set(c).size, c.length);
});

test('windows: Edge --app window when msedge.exe exists', async () => {
  const spawn = fakeSpawn();
  const edge = 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe';
  const r = await openWindow(URL1, { os: 'windows', env: winEnv, spawn, exists: (p) => p === edge });
  assert.deepEqual(r, { opened: true, method: 'edge' });
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].cmd, edge);
  assert.deepEqual(spawn.calls[0].args, [`--app=${URL1}`, '--window-size=1200,800']);
  assert.equal(spawn.calls[0].opts.detached, true);
  assert.equal(spawn.calls[0].opts.stdio, 'ignore');
});

test('windows: default browser through start when Edge is missing or fails', async () => {
  const spawn = fakeSpawn();
  const r = await openWindow(URL1, { os: 'windows', env: winEnv, spawn, exists: () => false });
  assert.deepEqual(r, { opened: true, method: 'browser' });
  assert.equal(spawn.calls[0].cmd, 'rundll32.exe');
  assert.deepEqual(spawn.calls[0].args, ['url.dll,FileProtocolHandler', URL1]);

  const failing = fakeSpawn((cmd) => (cmd.endsWith('msedge.exe') ? 'error' : undefined));
  const r2 = await openWindow(URL1, { os: 'windows', env: winEnv, spawn: failing, exists: () => true });
  assert.equal(r2.method, 'browser');
  assert.equal(failing.calls.length, 2);
});

test('macos: Chrome --app, falling back to open', async () => {
  const ok = fakeSpawn(() => 0);
  assert.deepEqual(await openWindow(URL1, { os: 'macos', spawn: ok }), { opened: true, method: 'chrome' });
  assert.deepEqual(ok.calls[0].args, ['-na', 'Google Chrome', '--args', `--app=${URL1}`]);

  const noChrome = fakeSpawn((cmd, args) => (args[0] === '-na' ? 1 : 0));
  assert.deepEqual(await openWindow(URL1, { os: 'macos', spawn: noChrome }), { opened: true, method: 'open' });
  assert.deepEqual(noChrome.calls[1], { cmd: 'open', args: [URL1], opts: noChrome.calls[1].opts });

  const nothing = fakeSpawn(() => 1);
  assert.deepEqual(await openWindow(URL1, { os: 'macos', spawn: nothing }), { opened: false, method: 'none' });
});

test('linux: xdg-open only with a display', async () => {
  const spawn = fakeSpawn();
  assert.deepEqual(await openWindow(URL1, { os: 'linux', env: { DISPLAY: ':0' }, spawn }), { opened: true, method: 'xdg-open' });
  assert.deepEqual(spawn.calls[0].args, [URL1]);
  const headless = fakeSpawn();
  assert.deepEqual(await openWindow(URL1, { os: 'linux', env: {}, spawn: headless }), { opened: false, method: 'none' });
  assert.equal(headless.calls.length, 0);
  const missing = fakeSpawn(() => 'error');
  assert.deepEqual(await openWindow(URL1, { os: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' }, spawn: missing }), { opened: false, method: 'none' });
});

test('only plain 127.0.0.1 URLs are accepted (they reach a shell on Windows)', async () => {
  const spawn = fakeSpawn();
  for (const bad of ['http://127.0.0.1:1/#t=a"&calc', 'http://evil.example/', 'file:///etc/passwd', 'http://127.0.0.1:1/ x']) {
    await assert.rejects(openWindow(bad, { os: 'windows', env: winEnv, spawn, exists: () => false }), /unexpected URL/);
  }
  assert.equal(spawn.calls.length, 0);
});

test('app windows get the launch code through a private document, never on their command line', async () => {
  const code = 'be'.repeat(32);
  const url = URL1 + 'launch?code=' + code;
  for (const os of ['windows', 'macos']) {
    const spawn = fakeSpawn(() => 0);
    let used;
    const until = new Promise((r) => { used = r; });
    const r = await openWindow(url, { os, env: winEnv, exists: () => true, spawn, until });
    assert.equal(r.method, os === 'windows' ? 'edge' : 'chrome');
    assert.equal(spawn.calls.length, 1);
    const args = spawn.calls[0].args.join(' ');
    assert.ok(!args.includes(code));
    assert.doesNotMatch(args, /127\.0\.0\.1|#t=/);
    const file = fileURLToPath(/--app=(\S+)/.exec(args)[1]);
    assert.ok(fs.readFileSync(file, 'utf8').includes(url));
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // Removed once the code was used (not on a fixed timer that a slow browser start can beat).
    used();
    await new Promise((res) => setImmediate(res));
    assert.equal(fs.existsSync(path.dirname(file)), false);
  }
  const spawn = fakeSpawn();
  await assert.rejects(openWindow(URL1 + '#t=' + code, { spawn }), /unexpected URL/);
  assert.equal(spawn.calls.length, 0);
});

test('fallbacks open the http launch URL with the default http handler, not a file:// document', async () => {
  const url = URL1 + 'launch?code=' + 'c4'.repeat(32);
  // Windows without Edge: url.dll gets the http URL, and no bootstrap file is written.
  const noEdge = fakeSpawn();
  assert.deepEqual(await openWindow(url, { os: 'windows', env: winEnv, spawn: noEdge, exists: () => false }), { opened: true, method: 'browser' });
  assert.deepEqual(noEdge.calls.map((c) => [c.cmd, ...c.args]), [['rundll32.exe', 'url.dll,FileProtocolHandler', url]]);
  // Windows, Edge fails to start: its bootstrap file is removed, then the default browser.
  const edgeFails = fakeSpawn((cmd) => (cmd.endsWith('msedge.exe') ? 'error' : undefined));
  assert.equal((await openWindow(url, { os: 'windows', env: winEnv, spawn: edgeFails, exists: () => true })).method, 'browser');
  const file = fileURLToPath(edgeFails.calls[0].args[0].slice('--app='.length));
  assert.equal(fs.existsSync(path.dirname(file)), false);
  assert.deepEqual(edgeFails.calls[1].args, ['url.dll,FileProtocolHandler', url]);
  // macOS without Chrome: `open <http URL>`.
  const noChrome = fakeSpawn((cmd, args) => (args[0] === '-na' ? 1 : 0));
  assert.equal((await openWindow(url, { os: 'macos', spawn: noChrome })).method, 'open');
  assert.deepEqual(noChrome.calls[1].args, [url]);
});

test('linux: the http launch URL goes to xdg-open (snap / Flatpak browsers cannot read /tmp)', async () => {
  const url = URL1 + 'launch?code=' + 'd5'.repeat(32);
  const spawn = fakeSpawn();
  assert.deepEqual(await openWindow(url, { os: 'linux', env: { DISPLAY: ':1' }, spawn }), { opened: true, method: 'xdg-open' });
  assert.deepEqual(spawn.calls[0].args, [url]);
  // No display (SSH, a server): nothing is started; the CLI prints the link.
  const headless = fakeSpawn();
  assert.deepEqual(await openWindow(url, { os: 'linux', env: {}, spawn: headless }), { opened: false, method: 'none' });
  assert.equal(headless.calls.length, 0);
});

test('surelyOpened: only a started app window counts', () => {
  for (const m of ['edge', 'chrome', 'open']) assert.equal(surelyOpened(m), true, m);
  for (const m of ['browser', 'xdg-open', 'none', undefined]) assert.equal(surelyOpened(m), false, String(m));
});
