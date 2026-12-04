import { countdownText, pairPoll } from '../components/add-device-dialog.js';
import { rawFetch } from './api.js';
import { HEARTBEAT_EVERY, LOGS_EVERY, MACHINES_EVERY, MIN, now } from './constants.js';
import { markLocked, refreshMachines } from './data.js';
import { fmt, t } from './i18n.js';
import { S, locked, ui } from './state.js';
import { scheduleRender } from './router.js';
import { LOG, loadLogs } from '../pages/logs.js';

/* ---------- timers: heartbeat, countdowns, relative times, background refresh ---------- */
let tickTimer = 0;
const last = { hb: 0, rel: 0 };
async function heartbeat() {
  last.hb = now();
  try {
    const res = await rawFetch('POST', '/api/heartbeat');
    const data = await res.json().catch(() => ({}));
    if (!S.state || typeof data.locked !== 'boolean') return;
    if (data.locked) markLocked();
    else if (S.state.locked === true) { S.state.locked = false; S.state.lockAt = data.lockAt; scheduleRender(); } // unlocked elsewhere (another window)
    else S.state.lockAt = data.lockAt;
  } catch (err) { /* rawFetch already raised the banner */ }
}
const lockLeft = () => (S.state && S.state.lockAt ? fmt.span(Math.max(MIN, S.state.lockAt - now())) : '');
function tick() {
  const n = now();
  for (const el of document.querySelectorAll('[data-lockleft]')) el.textContent = t(el.dataset.lockleft, { t: lockLeft() });
  for (const el of document.querySelectorAll('[data-countdown]')) el.textContent = countdownText(Number(el.dataset.countdown));
  if (n - last.hb >= HEARTBEAT_EVERY || (!locked() && S.state.lockAt && n > S.state.lockAt + 1500 && n - last.hb > 5000)) heartbeat();
  if (n - last.rel >= 30000) { last.rel = n; for (const el of document.querySelectorAll('[data-rel]')) el.textContent = fmt.rel(Number(el.dataset.rel)); }
  if (document.hidden) return;
  if ((ui.page === 'overview' || ui.page === 'machines') && S.machinesAt && n - S.machinesAt >= MACHINES_EVERY && !S.machinesLoading) refreshMachines();
  if (ui.page === 'logs' && ui.log.auto && !locked() && LOG.at && n - LOG.at >= LOGS_EVERY && !LOG.loading) loadLogs({ passive: true });
  pairPoll(n);
}
function startTimers() { last.hb = last.rel = now(); tickTimer = setInterval(tick, 1000); }
function stopTimers() { clearInterval(tickTimer); tickTimer = 0; }

export { heartbeat, lockLeft, startTimers, stopTimers };
