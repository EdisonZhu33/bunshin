// Management UI HTTP server (DESIGN §12): binds 127.0.0.1, serves the static app without a
// token, guards /api/* with a per-run token plus Host/Origin checks, exits after an idle
// period (the page sends a heartbeat every 30 s) and auto-locks the admin key.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi, sameSecret, sendJson } from './api.js';

/** Server exits this long after the last request (ms). */
export const IDLE_MS = 10 * 60 * 1000;
/** Admin key is locked again this long after the last manage call (ms). */
export const LOCK_MS = 15 * 60 * 1000;

const STATIC_DIR = fileURLToPath(new URL('./static/', import.meta.url));
// Public assets: index.html, the dictionary i18n.js, and the front end's own module and style
// folders by naming rule (lower-case names only, one folder level under js/, no dot segments), so
// adding a page module or a per-area string file needs no server change. Anything else in the
// directory (notes, tests, backups, dotfiles) stays private.
const PUBLIC_ASSET_RE = /^(?:index\.html|i18n\.js|js\/main\.js|js\/(?:core|components|pages|strings)\/[a-z0-9][a-z0-9-]*\.js|css\/[a-z0-9][a-z0-9-]*\.css)$/;
/**
 * True when `file` (a path relative to the static folder, no leading slash) may be served.
 * @param {string} file
 * @returns {boolean}
 */
export function isPublicAsset(file) {
  return PUBLIC_ASSET_RE.test(file);
}
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** Headers sent with every response. */
const COMMON_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

/** True for paths handled by the API router. */
export function isApiPath(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/');
}

/**
 * Decide whether a request may proceed: Host must be exactly `127.0.0.1:<port>` (DNS
 * rebinding), any Origin must be `http://127.0.0.1:<port>`, and `/api/*` needs the
 * `X-Bunshin-Token` header. Static files need no token.
 * @param {{headers:object, url?:string}} req
 * @param {{port:number, token:string}} opts
 * @returns {{ok:true}|{ok:false, status:number, code:string, error:string}}
 */
export function checkRequest(req, { port, token }) {
  const self = `127.0.0.1:${port}`;
  const host = req.headers.host;
  if (host !== self) return { ok: false, status: 403, code: 'bad_host', error: `Host must be ${self}` };
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${self}`) {
    return { ok: false, status: 403, code: 'bad_origin', error: 'Cross-origin requests are not allowed' };
  }
  // Classify by the parsed path (the router uses the same parse): `/x/../api/state` or
  // `/x\\..\\api/state` must not slip past the token check.
  let p;
  try {
    p = new URL(String(req.url || '/'), `http://${self}`).pathname;
  } catch {
    return { ok: false, status: 400, code: 'bad_request', error: 'Bad URL' };
  }
  if (isApiPath(p)) {
    if (!sameSecret(req.headers['x-bunshin-token'], token)) {
      return { ok: false, status: 401, code: 'bad_token', error: 'Missing or wrong X-Bunshin-Token' };
    }
  }
  return { ok: true };
}

function serveStatic(req, res, pathname, staticDir) {
  // URL parsing normalizes dot segments and backslashes. Require the original public path, too.
  if (req.url.split('?')[0] !== pathname) return false;
  const file = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!isPublicAsset(file) || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  let body;
  try {
    body = fs.readFileSync(path.join(staticDir, file));
  } catch {
    return false;
  }
  const headers = { ...COMMON_HEADERS, 'Content-Type': STATIC_TYPES[path.extname(file)], 'Content-Length': body.length };
  if (file === 'index.html') headers['Content-Security-Policy'] = CSP;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

// The page an expired, used or unknown launch link lands on: no script, one same-origin style
// sheet, both languages (the one the browser prefers first).
const LAUNCH_CSS = `:root{color-scheme:light dark;--bg:#EEF1F6;--label:#1D1D1F;--label-2:#5E6068;--sep:rgba(60,60,67,.14);
--glass:rgba(255,255,255,.62);--solid:#FBFCFE;--hl:inset 0 1px 0 rgba(255,255,255,.9),0 0 0 .5px rgba(0,0,0,.06);
--shadow:0 2px 6px rgba(20,30,60,.05),0 18px 48px rgba(20,30,60,.10);--tint:rgba(255,149,0,.14);--tint-ink:#9A4B00;
--code:rgba(118,118,128,.12);--wash-1:rgba(0,122,255,.13);--wash-2:rgba(52,199,89,.09);--wash-3:rgba(175,82,222,.06);
--font:"SF Pro Text",-apple-system,BlinkMacSystemFont,"Segoe UI Variable Text","Segoe UI","PingFang SC","Microsoft YaHei UI","Noto Sans CJK SC",sans-serif;
--mono:"SF Mono",ui-monospace,"Cascadia Mono",Consolas,"Liberation Mono",monospace}
@media (prefers-color-scheme:dark){:root{--bg:#0B0D12;--label:#F5F5F7;--label-2:#A1A4AD;--sep:rgba(255,255,255,.12);
--glass:rgba(44,47,58,.62);--solid:#1C1E25;--hl:inset 0 1px 0 rgba(255,255,255,.08),0 0 0 .5px rgba(255,255,255,.08);
--shadow:0 18px 48px rgba(0,0,0,.45);--tint:rgba(255,159,10,.18);--tint-ink:#FFB340;--code:rgba(118,118,128,.24);
--wash-1:rgba(10,132,255,.16);--wash-2:rgba(48,176,199,.08);--wash-3:rgba(191,90,242,.06)}}
html,body{margin:0}
body{min-height:100vh;box-sizing:border-box;display:grid;place-items:center;padding:24px;font-family:var(--font);
color:var(--label);-webkit-font-smoothing:antialiased;background:radial-gradient(55% 45% at 10% 6%,var(--wash-1),transparent 70%),
radial-gradient(50% 45% at 85% 95%,var(--wash-2),transparent 70%),radial-gradient(45% 40% at 25% 100%,var(--wash-3),transparent 70%),var(--bg)}
main{width:min(420px,100%);box-sizing:border-box;padding:32px 28px 26px;border-radius:28px;text-align:center;
background:var(--glass);-webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);box-shadow:var(--hl),var(--shadow)}
.icon{width:56px;height:56px;margin:0 auto 16px;border-radius:16px;display:grid;place-items:center;background:var(--tint);color:var(--tint-ink)}
h1,h2,p{margin:0}
h1{font-size:22px;line-height:28px;font-weight:600;letter-spacing:-.01em}
h2{font-size:15px;line-height:20px;font-weight:600}
p{margin-top:6px;font-size:15px;line-height:21px;color:var(--label-2);text-wrap:balance}
.alt{margin-top:20px;padding-top:16px;border-top:1px solid var(--sep)}
.alt p{margin-top:4px;font-size:13px;line-height:18px}
code{font-family:var(--mono);font-size:.9em;padding:1px 6px;border-radius:6px;background:var(--code);color:var(--label);white-space:nowrap}
@media (prefers-reduced-transparency:reduce){main{background:var(--solid);-webkit-backdrop-filter:none;backdrop-filter:none}}
@media (forced-colors:active){main{border:1px solid CanvasText}}
`;
const LAUNCH_TEXT = {
  'zh-CN': { title: '链接已失效', body: ['在终端按回车获取新链接，或重新运行 ', 'bunshin ui', '。'] },
  en: { title: 'This link has expired', body: ['Press Enter in the terminal for a new one, or run ', 'bunshin ui', ' again.'] },
};
const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/**
 * The browser's preferred language of the two the page has.
 * @param {string|undefined} header Accept-Language
 * @returns {'zh-CN'|'en'}
 */
export function launchLang(header) {
  let best = null;
  for (const part of String(header || '').split(',')) {
    const [tag, ...params] = part.trim().toLowerCase().split(';');
    const q = Number((params.find((x) => x.trim().startsWith('q=')) || 'q=1').trim().slice(2));
    const lang = tag.startsWith('zh') ? 'zh-CN' : tag.startsWith('en') ? 'en' : null;
    if (lang && Number.isFinite(q) && q > 0 && (!best || q > best.q)) best = { lang, q };
  }
  return best ? best.lang : 'en'; // like the app: zh* is Chinese, anything else English
}

/**
 * HTML of the expired-link page (static text only, nothing from the request but the language).
 * @param {'zh-CN'|'en'} lang
 * @returns {string}
 */
export function launchExpiredHtml(lang) {
  const order = lang === 'en' ? ['en', 'zh-CN'] : ['zh-CN', 'en'];
  const block = (l, i) => {
    const x = LAUNCH_TEXT[l];
    const head = i === 0 ? 'h1' : 'h2';
    const [a, cmd, b] = x.body;
    return `<section lang="${l}"${i ? ' class="alt"' : ''}><${head}>${esc(x.title)}</${head}><p>${esc(a)}<code>${esc(cmd)}</code>${esc(b)}</p></section>`;
  };
  // A clock with a slash: "expired". Presentation attributes only (no style attribute).
  const icon = '<div class="icon" aria-hidden="true"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l2.5 2"/>'
    + '<path d="M4 4l16 16"/></svg></div>';
  return '<!DOCTYPE html>\n'
    + `<html lang="${order[0]}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + '<meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark">'
    + `<title>${esc(LAUNCH_TEXT[order[0]].title)} · bunshin</title><link rel="stylesheet" href="/launch.css"></head>`
    + `<body><main>${icon}${order.map(block).join('')}</main></body></html>\n`;
}

function sendLaunchExpired(req, res) {
  const lang = launchLang(req.headers['accept-language']);
  const body = Buffer.from(launchExpiredHtml(lang), 'utf8');
  res.writeHead(401, {
    ...COMMON_HEADERS,
    'Content-Type': STATIC_TYPES['.html'],
    'Content-Length': body.length,
    'Content-Language': lang,
    'Content-Security-Policy': CSP,
    Vary: 'Accept-Language',
  });
  res.end(body);
}

function serveLaunchCss(req, res) {
  if (req.url !== '/launch.css' || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  const body = Buffer.from(LAUNCH_CSS, 'utf8');
  res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': STATIC_TYPES['.css'], 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

/**
 * GET /launch?code=…: trade a one-time launch code for the session token, which goes to the page
 * in the redirect's fragment (never in a URL the server logs or a command line). A used, expired
 * or unknown code gets a short page that says how to open the console again.
 */
function redeemLaunch(req, res, url, api, token) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { code: 'bad_method', error: 'Use GET' });
    return;
  }
  const ticket = api.takeLaunch(url.searchParams.get('code'));
  if (!ticket) {
    sendLaunchExpired(req, res);
    return;
  }
  res.writeHead(303, { Location: '/#t=' + encodeURIComponent(token) + (ticket.page ? '&p=' + ticket.page : ''), 'Cache-Control': 'no-store' });
  res.end();
}

/**
 * Start the UI server on 127.0.0.1.
 * @param {{port?:number, token?:string, idleMs?:number, lockMs?:number, staticDir?:string,
 *          onIdle?:()=>void, log?:(msg:string)=>void, overviewTimeoutMs?:number,
 *          launchTtlMs?:number, now?:()=>number}} [opts]
 *   port 0 = ephemeral. onIdle runs after the server closed itself for inactivity.
 *   overviewTimeoutMs: per-machine limit of GET /api/overview (default 8 s; tests shorten it).
 *   launchTtlMs / now: launch-code lifetime (default 30 s) and its clock (tests).
 * @returns {Promise<{server:http.Server, port:number, token:string, url:string,
 *          api:object, close:()=>Promise<void>, closed:Promise<void>}>}
 */
export async function startUiServer(opts = {}) {
  const token = opts.token || crypto.randomBytes(32).toString('hex');
  const idleMs = opts.idleMs ?? IDLE_MS;
  const lockMs = opts.lockMs ?? LOCK_MS;
  const staticDir = opts.staticDir || STATIC_DIR;
  const log = opts.log || (() => {});
  let port = 0;
  let lastActivity = Date.now();
  let inflight = 0;

  const api = createApi({
    lockMs, idleMs, log,
    ...(opts.overviewTimeoutMs ? { overviewTimeoutMs: opts.overviewTimeoutMs } : {}),
    ...(opts.launchTtlMs ? { launchTtlMs: opts.launchTtlMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(COMMON_HEADERS)) res.setHeader(k, v);
    const verdict = checkRequest(req, { port, token });
    if (!verdict.ok) {
      sendJson(res, verdict.status, { error: verdict.error, code: verdict.code });
      req.resume();
      return;
    }
    lastActivity = Date.now();
    inflight++;
    res.once('close', () => {
      inflight--;
      lastActivity = Date.now();
    });
    const url = new URL(String(req.url || '/'), `http://127.0.0.1:${port}`);
    const pathname = url.pathname;
    try {
      if (pathname === '/launch') {
        redeemLaunch(req, res, url, api, token);
        return;
      }
      if (pathname === '/launch.css' && serveLaunchCss(req, res)) return;
      if (isApiPath(pathname)) {
        await api.handle(req, res, url);
        return;
      }
      if (serveStatic(req, res, pathname, staticDir)) return;
      sendJson(res, 404, { error: 'Not found', code: 'not_found' });
    } catch (err) {
      log(`ui: ${err?.message || err}`);
      if (!res.headersSent) sendJson(res, 500, { error: String(err?.message || err), code: 'internal' });
      else res.end();
    }
  });
  server.headersTimeout = 30000;
  server.requestTimeout = 0; // push streams can run for minutes

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port || 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = server.address().port;

  let closing = null;
  let resolveClosed;
  const closed = new Promise((r) => { resolveClosed = r; });
  const close = () => {
    if (closing) return closing;
    clearInterval(timer);
    closing = (async () => {
      await api.close().catch(() => {});
      await new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      });
      resolveClosed();
    })();
    return closing;
  };

  const tick = Math.max(20, Math.min(30000, Math.floor(Math.min(idleMs, lockMs) / 4)));
  const timer = setInterval(() => {
    api.checkAutoLock();
    if (inflight === 0 && Date.now() - lastActivity >= idleMs) {
      log('ui: idle, shutting down');
      close().then(() => opts.onIdle?.());
    }
  }, tick);
  timer.unref();

  return { server, port, token, url: `http://127.0.0.1:${port}/`, api, close, closed };
}
