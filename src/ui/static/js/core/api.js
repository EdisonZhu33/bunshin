import { markLocked } from './data.js';
import { requireUnlock } from './lock.js';
import { scheduleRender } from './router.js';
import { S } from './state.js';
import { stopTimers } from './timers.js';

/* ---------- API client (SPEC 13.2) ---------- */
class ApiError extends Error {
  constructor(o) {
    super(o.message || '');
    this.status = o.status || 0; this.code = o.code || 'failed'; this.reason = o.reason || null; this.detail = o.detail || null;
  }
}
const cancelled = () => new ApiError({ code: 'cancelled' });
function setGone(flag) { if (S.gone !== flag) { S.gone = flag; if (!flag) S.hbFails = 0; scheduleRender(); } }
async function rawFetch(method, path, body, signal) {
  const headers = { 'X-Bunshin-Token': S.token };
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  let res;
  try {
    res = await fetch(path, { method, headers, body: payload, cache: 'no-store', credentials: 'omit', signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw cancelled();
    setGone(true);
    throw new ApiError({ code: 'network' });
  }
  setGone(false);
  if (res.status === 401) {
    if (!S.badToken) { S.badToken = true; stopTimers(); scheduleRender(); }
    throw new ApiError({ status: 401, code: 'bad_token' });
  }
  return res;
}
async function failure(res) {
  const data = await res.json().catch(() => ({}));
  return new ApiError({ status: res.status, code: data.code || 'failed', reason: data.reason, detail: data.detail, message: data.error });
}
/** Call the API. A 423 marks the UI locked; unless the call is passive (not started by a click)
    it then asks for the passphrase and retries once. */
async function api(method, path, body, opt = {}) {
  const url = opt.passive ? path + (path.includes('?') ? '&' : '?') + 'passive=1' : path;
  for (let attempt = 0; ; attempt++) {
    let res;
    try { res = await rawFetch(method, url, body, opt.signal); } finally { noteWrite(method, path); }
    if (res.ok) return res.json().catch(() => ({}));
    const err = await failure(res);
    if (res.status !== 423) throw err;
    markLocked();
    if (opt.passive || opt.noUnlock || attempt > 0) throw err;
    await requireUnlock();
  }
}
/** Count a finished write (it may have changed something even when it failed). */
function noteWrite(method, path) {
  if (method === 'GET') return;
  const m = /^\/api\/machines\/([^/?]+)\/(peers\/|suspend-all|features|notes|remove|update)/.exec(path);
  if (m) { const id = decodeURIComponent(m[1]); S.wseq.set(id, (S.wseq.get(id) || 0) + 1); } else if (/^\/api\/(push|restore|update)/.test(path)) S.wseqAll++;
}
const writeGen = (id) => S.wseqAll + (S.wseq.get(id) || 0);
/** Read a streamed answer (push, update): plain lines, then one `@@done {...}` or `@@error {...}` line. */
async function apiStream(path, body, onLine) {
  try { return await apiStreamRaw(path, body, onLine); } finally { noteWrite('POST', path); }
}
async function apiStreamRaw(path, body, onLine) {
  const res = await rawFetch('POST', path, body);
  if (!res.ok) { const err = await failure(res); if (res.status === 423) markLocked(); throw err; }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = ''; let result = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      const m = /^@@(done|error) (.*)$/.exec(line);
      if (m) { try { result = JSON.parse(m[2]); } catch (e) { result = { ok: false }; } } else onLine(line);
    }
    if (done) break;
  }
  if (!result) throw new ApiError({ code: 'network' });
  if (result.ok === false) throw new ApiError({ code: result.code || 'failed', reason: result.reason, message: result.error, detail: Object.assign({ step: result.step }, result.detail || {}) });
  return result;
}

export { api, apiStream, cancelled, failure, rawFetch, writeGen };
