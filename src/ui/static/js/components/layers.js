import { bindPops, hidePop } from './capability-popover.js';
import { Dialog } from './dialogs.js';
import { WhoDrawer } from './identity-drawer.js';
import { MachineDrawer } from './machine-drawer.js';
import { closeMenu, keepFloat, renderMenu } from './menu.js';
import { EdgeDrawer } from './permission-editor.js';
import { toast } from './toast.js';
import { reloadAccess } from '../core/data.js';
import { h } from '../core/dom.js';
import { changes, dropDrafts } from '../core/drafts.js';
import { $, focusBack, focusMark, focusables, scrollBack, scrollMarks, takeFocusNext } from '../core/focus.js';
import { t } from '../core/i18n.js';
import { rejectUnlockWaiters } from '../core/lock.js';
import { machine } from '../core/model.js';
import { render } from '../core/router.js';
import { locked, ui, viewOnly } from '../core/state.js';
import { allEdits, dropAllEdits } from '../pages/settings.js';

/* ---------- dialogs, drawers, menus: opening and closing (SPEC 4.4) ---------- */
/** Open a dialog above whatever is open. `d` holds the dialog's own form state, so a re-render loses nothing. */
function openDialog(d) {
  if (d.type === 'unlock' && viewOnly()) { toast(t('lock.viewOnly.tip'), 'info'); return d; }
  hidePop(); closeMenu(true);
  d.fresh = true; d.opener = focusMark();
  ui.dialogs.push(d);
  renderLayer();
  return d;
}
/** Close the top dialog (or `d`). `result` true = confirmed. */
function closeDialog(result, d) {
  d = d || ui.dialogs[ui.dialogs.length - 1];
  if (!d || !ui.dialogs.includes(d)) return;
  ui.dialogs = ui.dialogs.filter((x) => x !== d);
  closeMenu(true);
  if (d.type === 'unlock') rejectUnlockWaiters();
  if (d.onClose) d.onClose();
  if (d.resolve) d.resolve(result === true);
  renderLayer();
  focusBack(d.opener);
}
/** A confirm dialog as a promise: true when confirmed, false when cancelled or closed. */
const ask = (d) => new Promise((resolve) => {
  // one discard confirm at a time: a second attempt (e.g. Back pressed again) takes over the open one,
  // so the latest target wins and the earlier waiter just gets "no"
  const open = d.type === 'discard' && ui.dialogs.find((x) => x.type === 'discard' && x.resolve);
  if (open) {
    const prev = open.resolve;
    open.resolve = (ok) => { prev(false); resolve(ok); };
    if (open.n !== d.n) { open.n = d.n; renderLayer(); }
    return;
  }
  openDialog(Object.assign(d, { resolve }));
});
/** Staged permission edits would be lost: ask first (SPEC 8.9 c). */
function guardLeave(fn) {
  const n = allEdits();
  if (!n) { fn(); return; }
  ask({ type: 'discard', n }).then((ok) => { if (ok) { dropAllEdits(); fn(); } });
}
/** True when the open editor drawer holds edits that the page behind it does not show. */
function drawerEdits() {
  const d = ui.drawer;
  if (!d || d.type !== 'edge' || !d.peer) return 0;
  return changes(d.machine, d.peer);
}
function openDrawer(d) {
  const open = () => {
    hidePop(); closeMenu(true);
    d.opener = ui.drawer ? ui.drawer.opener : focusMark();
    ui.drawer = d; ui.drawerFresh = true;
    if (d.type === 'edge' && !locked() && machine(d.machine) && machine(d.machine).online) reloadAccess(d.machine);
    render();
  };
  const n = drawerEdits();
  if (n && !(ui.drawer.machine === d.machine && ui.drawer.peer === d.peer)) ask({ type: 'discard', n }).then((ok) => { if (ok) { dropDrafts(ui.drawer.machine, ui.drawer.peer); open(); } });
  else open();
}
function closeDrawer(force) {
  const d = ui.drawer;
  if (!d) return;
  const n = force ? 0 : drawerEdits();
  if (n) { ask({ type: 'discard', n }).then((ok) => { if (ok) { dropDrafts(d.machine, d.peer); closeDrawer(true); } }); return; }
  ui.drawer = null;
  closeMenu(true);
  render();
  focusBack(d.opener);
}

/* ---------- the layer: drawer, dialogs, menu ---------- */
/** Sheets keep their top edge when their content changes (tabs, steps): only the height animates. */
const SHEETS = ':scope > .drawer[data-layer-key], :scope > .scrim-modal > [data-layer-key]';
function layerHeights(layer) {
  const out = new Map();
  for (const el of layer.querySelectorAll(SHEETS)) out.set(el.dataset.layerKey, el.getBoundingClientRect().height);
  return out;
}
function growHeights(layer, before) {
  if (!before.size || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const el of layer.querySelectorAll(SHEETS)) {
    const from = before.get(el.dataset.layerKey);
    if (!from || el.classList.contains('is-enter')) continue;
    const to = el.getBoundingClientRect().height;
    if (Math.abs(to - from) < 4 || typeof el.animate !== 'function') continue;
    el.animate([{ height: from + 'px', overflow: 'hidden' }, { height: to + 'px', overflow: 'hidden' }], { duration: 240, easing: 'cubic-bezier(.32,.72,0,1)' });
  }
}
function renderLayer() {
  const layer = $('layer');
  const app = $('app');
  const mark = layer.contains(document.activeElement) ? focusMark() : null;
  const scrolls = scrollMarks(layer);
  const heights = layerHeights(layer);
  const kids = [];
  const d = ui.drawer;
  const stack = ui.dialogs;
  let drawerEl = null;
  if (d) {
    drawerEl = d.type === 'edge' ? EdgeDrawer(d) : d.type === 'machine' ? MachineDrawer(d) : WhoDrawer(d);
    if (!drawerEl) ui.drawer = null;
    else {
      if (ui.drawerFresh) drawerEl.classList.add('is-enter');
      drawerEl.dataset.layerKey = 'drawer-' + (d.type || '');
      drawerEl.inert = stack.length > 0;
      kids.push(h('div.scrim.scrim-drawer' + (ui.drawerFresh ? '.is-enter' : ''), { on: { click: () => closeDrawer() } }), drawerEl);
    }
  }
  let topEl = drawerEl; let fresh = Boolean(drawerEl && ui.drawerFresh);
  stack.forEach((dlg, i) => {
    const el = Dialog(dlg);
    if (!el) return;
    if (!dlg.fresh) el.classList.add('no-anim');
    el.dataset.layerKey = 'dlg-' + i + '-' + (dlg.type || '');
    const top = i === stack.length - 1;
    const scrim = h('div.scrim.scrim-modal' + (dlg.fresh ? '' : '.no-anim') + (i || drawerEl ? '.is-stacked' : ''), { on: { mousedown: (e) => { if (e.target === e.currentTarget && !dlg.sticky) closeDialog(false, dlg); } } }, el);
    scrim.inert = !top;
    kids.push(scrim);
    if (top) { topEl = el; fresh = Boolean(dlg.fresh); }
    dlg.fresh = false;
  });
  ui.drawerFresh = false;
  keepFloat();
  layer.replaceChildren(...kids);
  app.inert = Boolean(topEl);
  document.documentElement.classList.toggle('has-layer', Boolean(topEl));
  scrollBack(layer, scrolls);
  growHeights(layer, heights);
  bindPops(layer);
  renderMenu();
  if (takeFocusNext()) return;
  if (topEl && fresh) { const f = topEl.querySelector('[data-autofocus]') || focusables(topEl)[0] || topEl; f.focus({ preventScroll: true }); if (f.select && f.type !== 'password' && f.dataset.select) f.select(); return; }
  if (mark && !focusBack(mark) && topEl) { const f = focusables(topEl)[0] || topEl; f.focus({ preventScroll: true }); }
}

export { ask, closeDialog, closeDrawer, guardLeave, openDialog, openDrawer, renderLayer };
