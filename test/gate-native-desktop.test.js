// The gate side of the desktop tools (src/gate/tools-native.js): screenshot, desktop_windows,
// input, clipboard, notify and `run` in the desktop session, against a stand-in for the desktop
// helper client. What is sent to the helper, what comes back to the AI, timeouts and errors.
// The helper itself is tested on Windows (test/desktop).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { gateEnv, newKeyLine, readAudit } from './fixtures/gate-harness.mjs';
import { getPeer, loadGate, saveGate, upsertPeer } from '../src/core/gatestore.js';
import { GateContext } from '../src/gate/index.js';
import { callTool } from '../src/gate/mcp-session.js';
import { NATIVE_TOOLS, inputTimeoutMs, nativeRule } from '../src/gate/tools-native.js';

const env = gateEnv('bt-gndesk-');
after(() => env.cleanup());

const full = { read: 'auto', write: 'auto', run: 'auto', admin: 'auto', screen: 'auto', input: 'auto', transfer: 'auto' };
upsertPeer({ id: 'boss', keys: { ai: newKeyLine('boss') }, caps: full });
upsertPeer({ id: 'user', keys: { ai: newKeyLine('user') }, caps: { ...full, admin: 'deny' } });

/** A stand-in for the desktop helper client: records calls, answers from `replies`. */
function fakeDesktop(replies = {}) {
  const calls = [];
  return {
    calls,
    async call(method, params, opts) {
      calls.push({ method, params, opts });
      const r = replies[method];
      if (r instanceof Error) throw r;
      return typeof r === 'function' ? r(params) : r ?? {};
    },
  };
}

function winCtx(peerId, desktop) {
  const ctx = new GateContext({ gate: loadGate(), peer: getPeer(peerId), peerId, key: 'ai', mode: 'mcp' });
  ctx.os = 'windows';
  ctx.desktop = async () => desktop;
  ctx.desktopInfo = async () => (desktop ? { available: true, elevated: false } : { available: false });
  return ctx;
}

const text = (r) => (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const call = (ctx, name, args = {}) => callTool(ctx, { name, arguments: args });
const def = (name) => NATIVE_TOOLS.find((t) => t.name === name);

const SHOT = { width: 1600, height: 900, scale: 0.8333, source: { x: 0, y: 0, width: 1920, height: 1080 }, data: 'QUJD', mime: 'image/jpeg' };

// --- screenshot, window list ---------------------------------------------------------------------

test('screenshot: defaults and arguments sent to the helper, image and coordinate mapping returned', async () => {
  // Like the helper: the image fits the limits it was given.
  const d = fakeDesktop({ screenshot: (p) => (p.maxHeight >= 900 && p.maxWidth >= 1600 ? SHOT : { ...SHOT, width: 160, height: 90, scale: 0.0833 }) });
  const ctx = winCtx('user', d);
  const r = await call(ctx, 'screenshot');
  assert.equal(r.isError, undefined);
  assert.deepEqual(d.calls[0], { method: 'screenshot', params: { maxWidth: 1600, maxHeight: 1600, format: 'jpeg' }, opts: { timeoutMs: 20000 } });
  assert.deepEqual(r.content[0], { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' });
  assert.equal(r.content[1].text, 'image 1600x900 of screen region x=0 y=0 1920x1080, scale 0.8333: image (ix,iy) -> screen (0 + ix/0.8333, 0 + iy/0.8333). input with coords "image" maps this automatically.');
  assert.equal(d.calls.length, 1);

  const region = { x: 10, y: 20, width: 300, height: 200 };
  await call(ctx, 'screenshot', { monitor: 'all', region, max_width: 800, max_height: 600, format: 'png' });
  assert.deepEqual(d.calls[1].params, { monitor: 'all', region, maxWidth: 800, maxHeight: 600, format: 'png' });
  await call(ctx, 'screenshot', { monitor: 0, max_width: 5, max_height: 99999, format: 'gif' });
  assert.deepEqual(d.calls[2].params, { monitor: 0, maxWidth: 100, maxHeight: 7680, format: 'jpeg' }, 'limits of the schema apply');

  // A result without mime or source still gives a usable answer.
  const bare = fakeDesktop({ screenshot: { width: 64, height: 48, data: 'eA==' } });
  const rb = await call(winCtx('user', bare), 'screenshot', { format: 'png' });
  assert.equal(rb.content[0].mimeType, 'image/png');
  assert.match(rb.content[1].text, /^image 64x48 of screen region x=0 y=0 64x48, scale 1: /);
  assert.deepEqual(Object.keys(def('screenshot').inputSchema.properties).sort(), ['format', 'max_height', 'max_width', 'monitor', 'region']);
});

test('screenshot: a tall image is bounded by max_height, also with a helper that only knows maxWidth', async () => {
  // A portrait monitor: an older helper scales by width only and returns the full height.
  const old = fakeDesktop({
    screenshot: (p) => {
      const scale = Math.min(1, p.maxWidth / 1080);
      return { width: Math.round(1080 * scale), height: Math.round(1920 * scale), scale, source: { x: 0, y: 0, width: 1080, height: 1920 }, data: 'eA==' };
    },
  });
  const r = await call(winCtx('user', old), 'screenshot');
  assert.deepEqual(old.calls.map((c) => c.params.maxWidth), [1600, 900], 'taken again, narrow enough for the height to fit');
  assert.match(r.content[1].text, /^image 900x1600 of screen region x=0 y=0 1080x1920, scale 0\.8333/);
  // A helper that honors maxHeight is asked once.
  const fresh = fakeDesktop({ screenshot: (p) => ({ width: 900, height: p.maxHeight, scale: 0.8333, source: { x: 0, y: 0, width: 1080, height: 1920 }, data: 'eA==' }) });
  await call(winCtx('user', fresh), 'screenshot', { max_height: 1200 });
  assert.equal(fresh.calls.length, 1);
  assert.equal(fresh.calls[0].params.maxHeight, 1200);
});

test('desktop tools without a helper say so; desktop_windows returns the list', async () => {
  const none = winCtx('user', null);
  for (const [name, args] of [['screenshot', {}], ['desktop_windows', {}], ['input', { actions: [{ type: 'key', keys: 'a' }] }], ['clipboard', { action: 'get' }], ['notify', { title: 't', message: 'm' }], ['run', { command: 'whoami' }]]) {
    const r = await call(none, name, args);
    assert.equal(r.isError, true, name);
    assert.equal(text(r), 'The desktop helper is not running on box (is a user logged in?)', name);
  }
  const wins = [{ hwnd: 66, title: 'Notepad', process: 'notepad.exe', x: 0, y: 0, width: 800, height: 600, minimized: false, foreground: true }];
  const d = fakeDesktop({ windows: { windows: wins } });
  const r = await call(winCtx('user', d), 'desktop_windows');
  assert.deepEqual(JSON.parse(text(r)), { windows: wins });
  assert.deepEqual(d.calls, [{ method: 'windows', params: {}, opts: undefined }]);
});

// --- input -------------------------------------------------------------------------------------

test('input: actions and coordinate space sent to the helper; the time limit follows the work', async () => {
  const d = fakeDesktop({ input: { done: 3 }, screenshot: SHOT });
  const ctx = winCtx('user', d);
  const actions = [{ type: 'move', x: 5, y: 6 }, { type: 'click', button: 'left' }, { type: 'wait', ms: 2000 }];
  const r = await call(ctx, 'input', { actions });
  assert.equal(text(r), 'done 3 action(s)');
  // 15 s base + 100 ms per action + the waits; the helper gets one second less to stop by itself.
  assert.deepEqual(d.calls[0], { method: 'input', params: { actions, coords: 'screen', budgetMs: 16300 }, opts: { timeoutMs: 17300 } });
  await call(ctx, 'input', { actions: [{ type: 'click', x: 1, y: 2 }], coords: 'image' });
  assert.equal(d.calls[1].params.coords, 'image');
  await call(ctx, 'input', { actions: [{ type: 'click', x: 1, y: 2 }], coords: 'anything' });
  assert.equal(d.calls[2].params.coords, 'screen');

  // Typing takes time: 1 ms per character on top (the helper needs about a quarter of that).
  assert.equal(inputTimeoutMs([{ type: 'type', text: 'x'.repeat(5000) }]), 15000 + 100 + 5000);
  assert.equal(inputTimeoutMs([{ type: 'type', text: 'x'.repeat(100000) }]), 115100);
  assert.equal(inputTimeoutMs([{ type: 'wait', ms: 999999 }]), 15000 + 100 + 10000, 'one wait counts 10 s at most');
  assert.equal(inputTimeoutMs([{ type: 'wait', ms: -5 }, { type: 'type' }, null]), 15300);
  assert.equal(inputTimeoutMs(Array.from({ length: 1000 }, () => ({ type: 'wait', ms: 10000 }))), 600000, 'never more than ten minutes');
  const long = 'k'.repeat(5000);
  await call(ctx, 'input', { actions: [{ type: 'type', text: long }] });
  assert.equal(d.calls[3].opts.timeoutMs, 20100);
  assert.equal(d.calls[3].params.budgetMs, 19100);
  assert.equal(d.calls[3].params.actions[0].text, long, 'the helper gets the text unchanged');

  // screenshot_after appends the image; `done` falls back to the number of actions.
  const d2 = fakeDesktop({ input: {}, screenshot: SHOT });
  const r2 = await call(winCtx('user', d2), 'input', { actions: [{ type: 'key', keys: 'ctrl+s' }], screenshot_after: true });
  assert.deepEqual(r2.content.map((c) => c.type), ['text', 'image', 'text']);
  assert.equal(r2.content[0].text, 'done 1 action(s)');
  assert.deepEqual(d2.calls[1].params, { maxWidth: 1600, maxHeight: 1600, format: 'jpeg' });

  for (const bad of [{}, { actions: [] }, { actions: 'click' }]) {
    const e = await call(ctx, 'input', bad);
    assert.equal(e.isError, true);
    assert.match(text(e), /input needs a non-empty "actions" array/);
  }
  assert.equal(d.calls.length, 4);
});

test('input: the helper stopping at its budget, and an open confirmation dialog, are reported as errors', async () => {
  const slow = fakeDesktop({ input: new Error('timeout: 3 of 7 actions done') });
  const r = await call(winCtx('user', slow), 'input', { actions: [{ type: 'type', text: 'abc' }] });
  assert.equal(r.isError, true);
  assert.equal(text(r), 'input ran out of time on box: 3 of 7 actions were done and the next one may be partly done (a long text can stop in the middle). Look at the screen before sending the rest.');
  const busy = fakeDesktop({ input: new Error('confirm-pending: a confirmation dialog is open'), run: new Error('confirm-pending: a confirmation dialog is open') });
  const ctx = winCtx('user', busy);
  for (const [name, args] of [['input', { actions: [{ type: 'key', keys: 'enter' }] }], ['run', { command: 'whoami' }]]) {
    const e = await call(ctx, name, args);
    assert.equal(e.isError, true, name);
    assert.equal(text(e), 'A confirmation dialog is open on box; try again after it was answered.', name);
  }
  // The helper's own words (desktop/BunshinDesktop.cs). An input call that the dialog stopped
  // half way says how far it got, so the AI does not type the first part twice.
  const half = fakeDesktop({ input: new Error('confirm-pending: a bunshin confirmation dialog is open on this computer; input is blocked until the person there answers it. 2 of 5 action(s) were done.') });
  const h = await call(winCtx('user', half), 'input', { actions: [{ type: 'key', keys: 'enter' }] });
  assert.equal(h.isError, true);
  assert.equal(text(h), 'A confirmation dialog is open on box; try again after it was answered. 2 of 5 actions were done before the dialog opened; do not send those again.');
  const none = fakeDesktop({ input: new Error('confirm-pending: a bunshin confirmation dialog is open on this computer; input is blocked until the person there answers it. 0 of 5 action(s) were done.') });
  assert.equal(text(await call(winCtx('user', none), 'input', { actions: [{ type: 'key', keys: 'enter' }] })), 'A confirmation dialog is open on box; try again after it was answered.');
  const refusedRun = fakeDesktop({ run: new Error('confirm-pending: a bunshin confirmation dialog is open on this computer; run is refused until the person there answers it.') });
  assert.equal(text(await call(winCtx('user', refusedRun), 'run', { command: 'whoami' })), 'A confirmation dialog is open on box; try again after it was answered.');
});

test('input: what was typed is not written to the audit log', async () => {
  const d = fakeDesktop({ input: { done: 3 } });
  const actions = [{ type: 'click', x: 10, y: 20 }, { type: 'type', text: 'hunter2-secret' }, { type: 'key', keys: 'enter' }];
  await call(winCtx('user', d), 'input', { actions });
  const lines = readAudit(env.gate).filter((x) => x.tool === 'input');
  const e = lines[lines.length - 1];
  assert.equal(e.summary, '[{"type":"click","x":10,"y":20},"type <14 chars>",{"type":"key","keys":"enter"}]');
  assert.ok(!JSON.stringify(readAudit(env.gate)).includes('hunter2'), 'nowhere in the audit log');
  assert.equal(d.calls[0].params.actions[1].text, 'hunter2-secret');
  // The person asked to approve the call may see what will be typed.
  assert.match(nativeRule('input').confirmSummary({ actions }), /hunter2-secret/);
  assert.equal(nativeRule('input').summary({}), '[]');
  assert.equal(nativeRule('input').summary({ actions: [{ type: 'type' }, 'odd', null] }), '["type <0 chars>","odd",null]');
});

// --- clipboard, notify ---------------------------------------------------------------------------

test('clipboard get and set', async () => {
  const d = fakeDesktop({ clipboard_get: { text: '剪贴板 text' }, clipboard_set: {} });
  const ctx = winCtx('user', d);
  assert.equal(text(await call(ctx, 'clipboard', { action: 'get' })), '剪贴板 text');
  assert.equal(text(await call(ctx, 'clipboard', { action: 'set', text: 'new' })), 'Clipboard set.');
  assert.equal(text(await call(ctx, 'clipboard', { action: 'set' })), 'Clipboard set.');
  assert.deepEqual(d.calls.map((c) => [c.method, c.params]), [['clipboard_get', {}], ['clipboard_set', { text: 'new' }], ['clipboard_set', { text: '' }]]);
  const bad = await call(ctx, 'clipboard', { action: 'paste' });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /clipboard action must be "get" or "set"/);
  // The audit summary names the action, never the text.
  assert.deepEqual(readAudit(env.gate).filter((x) => x.tool === 'clipboard').slice(-4).map((x) => x.summary), ['clipboard get', 'clipboard set', 'clipboard set', 'clipboard paste']);
  const empty = fakeDesktop({ clipboard_get: {} });
  assert.equal(text(await call(winCtx('user', empty), 'clipboard', { action: 'get' })), '');
});

test('notify: shown, not shown, and switched off on the machine', async () => {
  const d = fakeDesktop({ notify: { shown: true } });
  const ctx = winCtx('user', d);
  assert.equal(text(await call(ctx, 'notify', { title: 'Done', message: 'Build finished' })), 'Notification shown.');
  assert.deepEqual(d.calls[0], { method: 'notify', params: { title: 'Done', message: 'Build finished' }, opts: undefined });
  await call(ctx, 'notify', {});
  assert.deepEqual(d.calls[1].params, { title: 'bunshin', message: '' });

  // A helper without a tray icon cannot show it: that is not a success.
  const hidden = fakeDesktop({ notify: { shown: false } });
  const r = await call(winCtx('user', hidden), 'notify', { title: 't', message: 'm' });
  assert.equal(r.isError, true);
  assert.match(text(r), /^The notification could not be shown on box/);
  // An older helper that reports nothing is taken at its word, as before.
  assert.equal(text(await call(winCtx('user', fakeDesktop({ notify: {} })), 'notify', { title: 't', message: 'm' })), 'Notification shown.');

  // The machine's notify switch also governs the tool.
  const gate = loadGate();
  saveGate({ ...gate, features: { ...gate.features, notify: false } });
  try {
    const off = fakeDesktop({ notify: { shown: true } });
    const r2 = await call(winCtx('user', off), 'notify', { title: 't', message: 'm' });
    assert.equal(r2.isError, true);
    assert.equal(text(r2), 'Notifications are switched off on box.');
    assert.equal(off.calls.length, 0);
  } finally {
    saveGate(gate);
  }
});

// --- run in the desktop session ------------------------------------------------------------------

test('desktop-session run: parameters, time limit, result format', async () => {
  const d = fakeDesktop({ run: { exitCode: 0, stdout: 'alice\r\n', stderr: '', timedOut: false } });
  const ctx = winCtx('user', d);
  const r = await call(ctx, 'run', { command: 'whoami' });
  assert.match(text(r), /^exit=0 \(\d+ ms\)\nalice\r?$/);
  assert.deepEqual(d.calls[0], { method: 'run', params: { command: 'whoami', timeoutMs: 60000 }, opts: { timeoutMs: 65000 } });
  await call(ctx, 'run', { command: 'dir', shell: 'cmd', cwd: 'D:\\work', timeout_s: 5 });
  assert.deepEqual(d.calls[1], { method: 'run', params: { command: 'dir', timeoutMs: 5000, cwd: 'D:\\work', shell: 'cmd' }, opts: { timeoutMs: 10000 } });
  await call(ctx, 'run', { command: 'x', shell: 'powershell', timeout_s: 99999 });
  assert.equal(d.calls[2].params.shell, 'powershell');
  assert.equal(d.calls[2].params.timeoutMs, 600000, 'ten minutes at most');
  // With admin, session "desktop" can still be asked for.
  const boss = fakeDesktop({ run: { exitCode: 0, stdout: '', stderr: '' } });
  await call(winCtx('boss', boss), 'run', { command: 'x', session: 'desktop' });
  assert.equal(boss.calls.length, 1);

  // At the timeout the helper stops the command: there is no id to continue with.
  const late = fakeDesktop({ run: { exitCode: null, stdout: 'partial', stderr: 'warn', timedOut: true } });
  const t = text(await call(winCtx('user', late), 'run', { command: 'ping -t localhost', timeout_s: 1 }));
  assert.match(t, /^exit=timeout \(\d+ ms; the desktop session command was stopped\)\npartial\n\[stderr\]\nwarn$/);
  assert.ok(!/status=running|id=/.test(t));
  // The description tells the AI before it finds out.
  assert.match(def('run').description, /In the desktop session only powershell and cmd exist and a command that is still running at timeout_s is stopped: there is no id and no run_output/);
  assert.match(def('run').inputSchema.properties.session.description, /the command is stopped at timeout_s/);
  const e = await call(ctx, 'run', { command: '  ' });
  assert.match(text(e), /run needs a non-empty "command"/);
});

test('desktop-session run: bash and sh are refused, not run with PowerShell', async () => {
  const d = fakeDesktop({ run: { exitCode: 0, stdout: '', stderr: '' } });
  const ctx = winCtx('user', d);
  for (const shell of ['bash', 'sh']) {
    const r = await call(ctx, 'run', { command: 'ls -la', shell });
    assert.equal(r.isError, true);
    assert.equal(text(r), `shell "${shell}" is not available in the desktop session of box: use powershell or cmd there (session "service" can run it and needs admin).`);
  }
  assert.equal(d.calls.length, 0, 'nothing was sent to the helper');
});

test('desktop-session run: a leading ~ in cwd is the desktop user\'s profile', async () => {
  const d = fakeDesktop({
    run: (p) => (p.command === 'echo %USERPROFILE%' ? { exitCode: 0, stdout: 'C:\\Users\\alice\r\n', stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' }),
  });
  const ctx = winCtx('user', d);
  await call(ctx, 'run', { command: 'dir', cwd: '~/proj/sub' });
  assert.deepEqual(d.calls.map((c) => c.params), [
    { command: 'echo %USERPROFILE%', shell: 'cmd', timeoutMs: 10000 },
    { command: 'dir', timeoutMs: 60000, cwd: 'C:\\Users\\alice\\proj\\sub' },
  ]);
  // Asked once per helper connection.
  await call(ctx, 'run', { command: 'dir', cwd: '~\\Desktop' });
  assert.equal(d.calls.length, 3);
  assert.equal(d.calls[2].params.cwd, 'C:\\Users\\alice\\Desktop');
  // `~` alone is the helper's default directory; other paths pass unchanged.
  await call(ctx, 'run', { command: 'dir', cwd: '~' });
  assert.equal('cwd' in d.calls[3].params, false);
  await call(ctx, 'run', { command: 'dir', cwd: '~other\\x' });
  assert.equal(d.calls[4].params.cwd, '~other\\x');
  assert.equal(d.calls.length, 5);
  // The profile cannot be found out: an error instead of a wrong directory.
  const odd = fakeDesktop({ run: (p) => (p.command === 'echo %USERPROFILE%' ? { exitCode: 0, stdout: '%USERPROFILE%\r\n', stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' }) });
  const r = await call(winCtx('user', odd), 'run', { command: 'dir', cwd: '~/x' });
  assert.equal(r.isError, true);
  assert.match(text(r), /Cannot expand "~" in cwd/);
  assert.equal(odd.calls.length, 1);
});
