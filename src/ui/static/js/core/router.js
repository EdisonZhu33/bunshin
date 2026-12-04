import { btn } from '../components/buttons.js';
import { bindPops, hidePop } from '../components/capability-popover.js';
import { errNode } from '../components/errors.js';
import { emptyBlock } from '../components/feedback.js';
import { Banners, Header } from '../components/header.js';
import { ask, closeDialog, closeDrawer, renderLayer } from '../components/layers.js';
import { closeMenu, renderMenu } from '../components/menu.js';
import { boot } from './boot.js';
import { MACHINES_EVERY, OVERVIEW_MAX_AGE, now } from './constants.js';
import { loadOverview, refreshMachines, reloadAccess } from './data.js';
import { h } from './dom.js';
import { changes } from './drafts.js';
import { $, focusBack, focusMark, focusables, scrollBack, scrollMarks, takeFocusNext } from './focus.js';
import { I, t } from './i18n.js';
import { machine, master } from './model.js';
import { saveShortcut } from './permission-actions.js';
import { S, locked, resolveTheme, ui } from './state.js';
import { heartbeat } from './timers.js';
import { DevicesPage } from '../pages/devices.js';
import { LogsPage, loadLogs } from '../pages/logs.js';
import { OverviewPage } from '../pages/overview.js';
import { drawEdges, redraw } from '../pages/overview-lines.js';
import { PermsPage } from '../pages/perms.js';
import { SettingsPage, allEdits, dropAllEdits, enterSettings } from '../pages/settings.js';

/* ---------- data loading (SPEC 3.4) ---------- */
let renderQueued = 0;
/** Coalesce re-renders caused by data arriving. */
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = requestAnimationFrame(() => {
    renderQueued = 0;
    if (selectBusy()) setTimeout(scheduleRender, 400); else render();
  });
}

/* ---------- router and render ---------- */
const PAGE_FN = { overview: OverviewPage, machines: DevicesPage, perms: PermsPage, logs: LogsPage, settings: SettingsPage };
function route() {
  curHash = location.hash;
  let raw = location.hash.replace(/^#/, '');
  try { raw = decodeURIComponent(raw); } catch (e) { /* keep as typed */ }
  const q = raw.indexOf('?');
  ui.query = q < 0 ? {} : Object.fromEntries(new URLSearchParams(raw.slice(q + 1)));
  if (q >= 0) raw = raw.slice(0, q);
  const [page, ...args] = raw.split('/');
  ui.page = PAGE_FN[page] ? page : 'overview';
  ui.args = args;
}
const go = (hash) => { if (location.hash === hash) { route(); enterPage(); render(); } else location.hash = hash; };
let composing = false; let renderHeld = false; let selectOpen = 0;
/** True while a native dropdown is probably open: a background re-render would close it under the pointer. */
const selectBusy = () => selectOpen && now() - selectOpen < 15000 && document.activeElement && document.activeElement.tagName === 'SELECT';
function bootBlock() {
  if (S.badToken) return h('div.card', {}, emptyBlock('lock', t('boot.badToken.title'), [t('boot.badToken.body')], null, 'warn'));
  if (S.bootError) return h('div.card', {}, emptyBlock('link-off', t('boot.failed'), [errNode(S.bootError)], btn('', t('btn.retry'), () => boot(true), 'refresh'), 'off'));
  return h('div.card', { 'aria-busy': 'true' }, h('div.eblock', {}, h('i.spin.spin-lg'), h('p', { text: t('a11y.loading') })));
}
function render() {
  if (composing) { renderHeld = true; return; }
  document.documentElement.dataset.theme = resolveTheme();
  I.apply();
  hidePop();
  const app = $('app');
  const mark = app.contains(document.activeElement) ? focusMark() : null;
  const scrolls = scrollMarks(app);
  const ready = S.state && !S.badToken;
  const page = ready ? PAGE_FN[ui.page]() : h('section.page', {}, bootBlock());
  app.replaceChildren(Header(), ...Banners(), h('main.main' + (ui.page === 'overview' && ready ? '.is-wide' : ''), { id: 'main', tabindex: '-1' }, page));
  scrollBack(app, scrolls);
  bindPops(app);
  renderLayer();
  if (mark && !app.inert && !takeFocusNext()) focusBack(mark);
  drawEdges();
}
/** What a page needs when it is opened (and again after unlocking). */
function enterPage() {
  if (!S.state) return;
  const p = ui.page;
  if ((p === 'overview' || p === 'machines') && S.machinesAt && now() - S.machinesAt >= MACHINES_EVERY) refreshMachines();
  if (locked()) return;
  if (!S.ov || (p !== 'settings' && now() - S.ov.at > OVERVIEW_MAX_AGE)) loadOverview();
  else if (p === 'perms') { const m = machine(ui.args[0]) || machine(ui.permMachine) || master(); if (m.online && !changes(m.id)) reloadAccess(m.id); }
  if (p === 'logs') loadLogs();
  if (p === 'settings') enterSettings();
}
let curHash = null;
function onHashChange() {
  const next = location.hash;
  if (next === curHash) return;
  const n = allEdits();
  if (n) {
    // stay where the edits are until the user decided what to do with them
    history.replaceState(null, '', curHash || '#overview');
    ask({ type: 'discard', n }).then((ok) => { if (ok) { dropAllEdits(); ui.drawer = null; location.hash = next; } });
    return;
  }
  curHash = next;
  ui.menu = null; ui.drawer = null;
  for (const d of ui.dialogs.slice()) closeDialog(false, d);
  route(); enterPage(); render();
  window.scrollTo(0, 0);
}
function onKeyDown(e) {
  const top = ui.dialogs.length ? document.querySelector('#layer > .scrim-modal:last-of-type > :is(.modal, .sheet)') : ui.drawer ? document.querySelector('#layer > .drawer') : null;
  if (e.key === 'Escape') {
    selectOpen = 0;
    if (document.getElementById('cap-pop') || document.getElementById('ui-tip')) { hidePop(); return; }
    if (ui.menu) { closeMenu(); e.preventDefault(); return; }
    const dlg = ui.dialogs[ui.dialogs.length - 1];
    if (dlg) { if (!dlg.sticky) closeDialog(false, dlg); return; }
    if (ui.drawer) closeDrawer();
    return;
  }
  if (e.key === 'Tab' && top && !ui.menu) {
    const list = focusables(top);
    if (!list.length) { e.preventDefault(); return; }
    const first = list[0]; const lastEl = list[list.length - 1];
    if (!top.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); lastEl.focus(); }
    else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); first.focus(); }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') { if (saveShortcut()) e.preventDefault(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const typing = e.target.matches && e.target.matches('input, textarea, select, [contenteditable]');
  if (e.key === '/' && !typing && !top && ui.page === 'logs') { const q = document.querySelector('[data-focus-key="log-q"]'); if (q && !q.disabled) { e.preventDefault(); q.focus(); } }
}
function bindGlobal() {
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('resize', () => { hidePop(); if (ui.menu) renderMenu(); redraw(); });
  window.addEventListener('scroll', () => { hidePop(); }, { passive: true });
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('mousedown', (e) => {
    if (e.target.tagName === 'SELECT') selectOpen = now();
    if (ui.menu && !e.target.closest('.is-float') && !(ui.menu.anchor && ui.menu.anchor.contains(e.target))) closeMenu(true);
  });
  document.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT') selectOpen = 0; }, true);
  document.addEventListener('focusout', (e) => { if (e.target.tagName === 'SELECT') selectOpen = 0; });
  document.addEventListener('compositionstart', () => { composing = true; });
  document.addEventListener('compositionend', () => { composing = false; if (renderHeld) { renderHeld = false; scheduleRender(); } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.state) heartbeat(); });
  window.addEventListener('beforeunload', (e) => { if (allEdits()) { e.preventDefault(); e.returnValue = ''; } });
  I.onChange(() => render());
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (ui.theme === 'system') render(); });
  if (window.ResizeObserver) new ResizeObserver(redraw).observe($('app'));
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(redraw);
}

export { PAGE_FN, bindGlobal, enterPage, go, render, route, scheduleRender };
