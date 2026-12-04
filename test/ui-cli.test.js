// `bunshin ui` as a process: prints the URL with the token, serves the API, exits on SIGTERM.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { call, testPort } from './fixtures/ui-http.mjs';

const env = setupTempEnv('bt-uicli-');
after(() => env.cleanup());
const bin = fileURLToPath(new URL('../bin/bunshin.mjs', import.meta.url));
const childEnv = { ...process.env, ...env.env, DISPLAY: '', WAYLAND_DISPLAY: '', BUNSHIN_DEBUG: '' };

const { initClient } = await import('../src/core/clientstore.js');
initClient({ id: 'master', name: '主控', passphrase: 'cli test pass' });

const { pageId, main } = await import('../src/cli/ui.js');
const { startUiServer } = await import('../src/ui/server.js');
const { openWindow } = await import('../src/ui/open-window.js');

test('pageId maps aliases and rejects unknown pages', () => {
  assert.equal(pageId(undefined), null);
  assert.equal(pageId('permissions'), 'perms');
  assert.equal(pageId('LOGS'), 'logs');
  assert.throws(() => pageId('nope'), (e) => e.exitCode === 2 && /Unknown page/.test(e.message));
});

test('bunshin ui --no-open exchanges a single-use launch URL and serves until SIGTERM', async (t) => {
  const child = spawn(process.execPath, [bin, 'ui', '--no-open', '--port', String(testPort(3)), '--page', 'logs'], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let out = '';
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const url = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no URL printed; stderr: ${err}`)), 15000);
    child.stdout.on('data', (d) => {
      out += d;
      const m = /(http:\/\/127\.0\.0\.1:\d+\/launch\?code=[0-9a-f]{64})/.exec(out);
      if (m) {
        clearTimeout(t);
        resolve(m[1]);
      }
    });
    child.once('exit', (code) => reject(new Error(`exited ${code}; stderr: ${err}`)));
  });
  const u = new URL(url);
  const srv = { port: Number(u.port) };
  const exchange = await call(srv, 'GET', u.pathname + u.search);
  assert.equal(exchange.status, 303, exchange.text);
  assert.match(exchange.headers.location, /^\/#t=[a-f0-9]{64}&p=logs$/);
  srv.token = exchange.headers.location.slice(4, 68);
  assert.equal((await call(srv, 'GET', u.pathname + u.search)).status, 401);
  assert.equal((await call(srv, 'GET', '/api/state', { token: u.searchParams.get('code') })).status, 401);
  const st = await call(srv, 'GET', '/api/state');
  assert.equal(st.status, 200);
  assert.equal(st.json.machineId, 'master');
  assert.equal((await call(srv, 'GET', '/api/state', { token: null })).status, 401);
  const code = await new Promise((resolve) => {
    child.once('exit', (c, sig) => resolve(c ?? sig));
    child.kill('SIGTERM');
  });
  assert.equal(code, 0);
  await assert.rejects(call(srv, 'GET', '/api/state'));
});

test('bunshin ui: bad arguments exit 2', () => {
  const r = spawnSync(process.execPath, [bin, 'ui', '--page', 'nope', '--no-open'], { env: childEnv, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Unknown page/);
  const r2 = spawnSync(process.execPath, [bin, 'ui', '--port', 'abc', '--no-open'], { env: childEnv, encoding: 'utf8', timeout: 15000 });
  assert.equal(r2.status, 2);
  const r3 = spawnSync(process.execPath, [bin, 'ui', 'extra', '--no-open'], { env: childEnv, encoding: 'utf8', timeout: 15000 });
  assert.equal(r3.status, 2);
});

const LINK_RE = /http:\/\/127\.0\.0\.1:\d+\/launch\?code=[0-9a-f]{64}/g;

/**
 * Run `bunshin ui` in process with an injected window opener, OS and terminal; returns what it
 * printed, the launch URL the window got, and helpers. The caller ends it with stop().
 */
async function runUi(args, { os, open, tty = false } = {}) {
  let srv;
  let out = '';
  const waiters = [];
  const stdout = { write: (x) => { out += x; for (const w of waiters.splice(0)) w(); return true; } };
  const stdin = tty ? Object.assign(new PassThrough(), { isTTY: true }) : null;
  const opened = [];
  const deps = {
    os,
    stdout,
    stdin,
    startUiServer: async (o) => (srv = await startUiServer({ ...o, port: 0 })),
    openWindow: async (url, o) => { opened.push(url); return open(url, o); },
  };
  const done = main(args, deps);
  const until = async (fn) => {
    const t0 = Date.now();
    while (!fn()) {
      if (Date.now() - t0 > 10000) throw new Error('timed out; printed: ' + out);
      await new Promise((r) => { waiters.push(r); setTimeout(r, 50); });
    }
  };
  await until(() => /自动退出/.test(out));
  return {
    get out() { return out; },
    links: () => out.match(LINK_RE) || [],
    opened,
    stdin,
    until,
    redeem: (link) => { const u = new URL(link); return call({ port: srv.port }, 'GET', u.pathname + u.search, { token: null }); },
    stop: async () => { await srv.close(); return done; },
  };
}

test('ui main: a window that did not open still leaves a usable link in the terminal', async () => {
  const r = await runUi([], { os: 'windows', open: async () => ({ opened: false, method: 'none' }) });
  try {
    assert.equal(r.opened.length, 1);
    assert.equal(r.links().length, 1);
    assert.equal((await r.redeem(r.links()[0])).status, 303);
  } finally { assert.equal(await r.stop(), 0); }
});

test('ui main: if opening throws, the link is printed', async () => {
  const r = await runUi([], { os: 'macos', open: async () => { throw new Error('boom'); } });
  try {
    assert.equal(r.links().length, 1);
  } finally { await r.stop(); }
});

test('ui main: on Linux the link is printed even when xdg-open started, and both codes work', async () => {
  const r = await runUi(['--page', 'perms'], { os: 'linux', open: async () => ({ opened: true, method: 'xdg-open' }) });
  try {
    const [printed] = r.links();
    assert.ok(printed);
    assert.notEqual(printed, r.opened[0], 'a code of its own');
    // The printed link does not break the window's code, nor the other way round.
    assert.equal((await r.redeem(r.opened[0])).headers.location.endsWith('&p=perms'), true);
    assert.equal((await r.redeem(printed)).status, 303);
  } finally { await r.stop(); }
});

test('ui main: Linux without a display (SSH, a server) prints the link and starts nothing', async () => {
  const spawned = [];
  const r = await runUi([], {
    os: 'linux',
    open: (url, o) => openWindow(url, { ...o, os: 'linux', env: {}, spawn: (...a) => { spawned.push(a); throw new Error('no'); } }),
  });
  try {
    assert.equal(spawned.length, 0);
    assert.equal(r.links().length, 1);
    assert.equal((await r.redeem(r.links()[0])).status, 303);
  } finally { await r.stop(); }
});

test('ui main: --no-open prints the link without trying a window', async () => {
  const r = await runUi(['--no-open'], { os: 'windows', open: async () => ({ opened: true, method: 'edge' }) });
  try {
    assert.equal(r.opened.length, 0);
    assert.equal(r.links().length, 1);
  } finally { await r.stop(); }
});

test('ui main: an opened Edge window prints no link; Enter prints a new one each time', async () => {
  const r = await runUi([], { os: 'windows', tty: true, open: async () => ({ opened: true, method: 'edge' }) });
  try {
    assert.equal(r.links().length, 0);
    assert.match(r.out, /已打开管理界面/);
    assert.match(r.out, /按回车/);
    r.stdin.write('\n');
    await r.until(() => r.links().length === 1);
    r.stdin.write('\n');
    await r.until(() => r.links().length === 2);
    const [a, b] = r.links();
    assert.notEqual(a, b);
    for (const link of [r.opened[0], a, b]) assert.equal((await r.redeem(link)).status, 303, link);
    const used = await r.redeem(a);
    assert.equal(used.status, 401);
    assert.match(used.text, /链接已失效/);
  } finally { await r.stop(); }
});
