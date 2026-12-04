import { loadForwards, loadState, refreshMachines } from './data.js';
import { I } from './i18n.js';
import { rebuild } from './model.js';
import { PAGE_FN, bindGlobal, enterPage, render, route } from './router.js';
import { S, ui } from './state.js';
import { ls, ss } from './storage.js';
import { startTimers, stopTimers } from './timers.js';

/* ---------- boot ---------- */
/** `#t=<token>&p=<page>&lang=..&theme=..`: take what it carries, then leave a plain `#<page>` in the address bar. */
function readBootFragment() {
  const raw = location.hash.replace(/^#/, '');
  if (!/(^|&)t=/.test(raw)) return;
  const q = new URLSearchParams(raw);
  if (q.get('t')) ss.set('bunshin.token', q.get('t'));
  if (I.langs.includes(q.get('lang'))) I.setLang(q.get('lang'));
  if (['light', 'dark', 'system'].includes(q.get('theme'))) { ui.theme = q.get('theme'); ls.set('bunshin.theme', ui.theme); }
  // `p` is a page, optionally with the rest of its address ("settings/maintenance", "perms/3090").
  const [first, ...rest] = String(q.get('p') || '').split('/');
  const page = { permissions: 'perms', devices: 'machines' }[first] || first;
  history.replaceState(null, '', location.pathname + location.search + '#' + (PAGE_FN[page] ? [page, ...rest.map(encodeURIComponent)].join('/') : 'overview'));
}
let bound = false;
async function boot(again) {
  if (!bound) { bound = true; readBootFragment(); bindGlobal(); }
  S.token = ss.get('bunshin.token') || '';
  S.bootError = null; S.badToken = !S.token;
  route(); rebuild(); render();
  if (S.badToken) return;
  try { await loadState(); } catch (err) { if (err.code !== 'bad_token') S.bootError = err; render(); return; }
  if (again) stopTimers();
  startTimers();
  rebuild(); render();
  refreshMachines(); loadForwards();
  enterPage();
}

export { boot };
