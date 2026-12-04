// Open the management UI in an app-like browser window (DESIGN §12): Edge --app on Windows
// (fallback: the default browser), Chrome --app on macOS (fallback `open`), xdg-open on Linux
// desktops.

import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { restrictToCurrentUser } from '../core/keys.js';
import { osName } from '../core/platform.js';

/**
 * Candidate msedge.exe paths (Program Files (x86) first, then Program Files).
 * @param {object} [env]
 * @returns {string[]}
 */
export function edgeCandidates(env = process.env) {
  const out = [];
  for (const base of [env['ProgramFiles(x86)'], env.ProgramFiles, 'C:\\Program Files (x86)', 'C:\\Program Files']) {
    if (!base) continue;
    const p = path.win32.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/** Spawn detached and ignore the child; resolves with its exit code (null if unknown in time). */
function launch(spawnFn, cmd, args, { wait = false, opts = {} } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false, ...opts });
    } catch {
      resolve({ ok: false, code: null });
      return;
    }
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    child.once?.('error', () => done({ ok: false, code: null }));
    if (wait) {
      child.once?.('exit', (code) => done({ ok: code === 0, code }));
    } else {
      child.once?.('spawn', () => done({ ok: true, code: null }));
      // Injected fakes may not emit 'spawn'.
      if (!child.once) done({ ok: true, code: null });
    }
    child.unref?.();
  });
}

/** The bootstrap document is removed at the latest this long after it was written. */
const BOOTSTRAP_MAX_MS = 10 * 60 * 1000;

/**
 * A private bootstrap document that forwards to `url`, so that the launch code is not on the
 * browser's command line (only the document's path is). Only the current account can read it.
 * @param {string} url
 * @returns {{href:string, cleanup:()=>void}}
 */
function bootstrapFile(url) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-window-'));
  let href;
  try {
    const file = path.join(dir, 'launch.html');
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    restrictToCurrentUser(file);
    fs.writeFileSync(file, '<meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=' + url + '">');
    href = pathToFileURL(file).href;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  let timer = null;
  const cleanup = () => {
    process.off('exit', cleanup);
    if (timer) clearTimeout(timer);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the code expires on its own */ }
  };
  process.once('exit', cleanup);
  // Backstop only: normally the file goes once its code was used (opts.until) or at exit.
  timer = setTimeout(cleanup, BOOTSTRAP_MAX_MS);
  timer.unref?.();
  return { href, cleanup };
}

/**
 * Open `url` in a standalone window.
 *
 * A launch URL (`/launch?code=…`) goes to the app-window browsers (Edge / Chrome `--app`) through
 * a private bootstrap file, so the code stays off their command line. Fallbacks open the http URL
 * itself with the default http handler (not a file:// document, which would go to whatever app
 * owns .html). On Linux the http URL goes to xdg-open directly: snap and Flatpak browsers have a
 * private /tmp and cannot read a bootstrap file there.
 * @param {string} url is the loopback root or a one-time /launch URL
 * @param {{os?:string, env?:object, spawn?:Function, exists?:(p:string)=>boolean, until?:Promise<unknown>}} [opts]
 *   spawn / exists are injectable for tests. until: the bootstrap file is removed once it settles
 *   (the CLI passes "the code was used or expired"); otherwise at exit or after 10 minutes.
 * @returns {Promise<{opened:boolean, method:string}>} method: edge | browser | chrome | open | xdg-open | none.
 *   edge, chrome and open are a window that really started; browser and xdg-open only mean the
 *   handler was started (it may still fail), so the caller should also print a link.
 */
export async function openWindow(url, opts = {}) {
  const osn = opts.os || osName;
  const env = opts.env || process.env;
  const spawnFn = opts.spawn || nodeSpawn;
  const exists = opts.exists || ((p) => fs.existsSync(p));
  if (!/^http:\/\/127\.0\.0\.1:\d+\/(?:launch\?code=[0-9a-f]{64})?$/.test(url)) throw new Error('openWindow: unexpected URL');
  if (osn === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return { opened: false, method: 'none' };
  const isLaunch = url.includes('?code=');
  /** URL for an --app window: the bootstrap file for a launch URL. */
  const appUrl = () => {
    if (!isLaunch) return { href: url, cleanup: () => {} };
    const b = bootstrapFile(url);
    opts.until?.then(b.cleanup, b.cleanup);
    return b;
  };

  if (osn === 'windows') {
    const edge = edgeCandidates(env).find((p) => exists(p));
    if (edge) {
      const app = appUrl();
      const r = await launch(spawnFn, edge, [`--app=${app.href}`, '--window-size=1200,800']);
      if (r.ok) return { opened: true, method: 'edge' };
      app.cleanup();
    }
    // The default http handler (url.dll hands an http URL to the default browser).
    const r = await launch(spawnFn, 'rundll32.exe', ['url.dll,FileProtocolHandler', url]);
    return { opened: r.ok, method: r.ok ? 'browser' : 'none' };
  }

  if (osn === 'macos') {
    const app = appUrl();
    const r = await launch(spawnFn, 'open', ['-na', 'Google Chrome', '--args', `--app=${app.href}`], { wait: true });
    if (r.ok) return { opened: true, method: 'chrome' };
    app.cleanup();
    const r2 = await launch(spawnFn, 'open', [url], { wait: true });
    return { opened: r2.ok, method: r2.ok ? 'open' : 'none' };
  }

  if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    const r = await launch(spawnFn, 'xdg-open', [url]);
    return { opened: r.ok, method: r.ok ? 'xdg-open' : 'none' };
  }
  return { opened: false, method: 'none' };
}

/** True when `method` (from openWindow) means a window surely started. */
export function surelyOpened(method) {
  return method === 'edge' || method === 'chrome' || method === 'open';
}
