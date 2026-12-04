import { hidePop, place } from './capability-popover.js';
import { $, byPath, focusables, pathIn } from '../core/focus.js';
import { ui } from '../core/state.js';

/** A menu or popover anchored to a button. `build()` returns its element; it is rebuilt on every render.
    prefer: 'below' (default, left-aligned), 'below-end' (right-aligned), 'top', 'side'. */
function openMenu(anchor, build, prefer) {
  hidePop();
  ui.menu = { anchor, key: anchor.dataset.focusKey || null, root: (anchor.closest('#app, #layer') || {}).id || 'app', path: null, build, prefer, fresh: true };
  ui.menu.path = pathIn($(ui.menu.root), anchor);
  renderMenu();
}
/** A popover with a form inside (unlock, pickers): like a menu, but Tab moves inside it instead of closing it. */
function openPopover(anchor, build, prefer) {
  openMenu(anchor, build, prefer || 'below');
  if (ui.menu) { ui.menu.trap = true; ui.menu.kind = 'popover'; }
}
function closeMenu(silent) {
  const m = ui.menu;
  if (!m) return;
  ui.menu = null;
  for (const el of document.querySelectorAll('#layer > .is-float')) el.remove();
  const a = menuAnchor(m);
  if (a && a.getAttribute('aria-expanded') === 'true') a.setAttribute('aria-expanded', 'false');
  if (!silent && a) a.focus({ preventScroll: true });
}
function menuAnchor(m) {
  if (m.anchor && document.body.contains(m.anchor)) return m.anchor;
  const root = $(m.root);
  const el = m.key ? root.querySelector(`[data-focus-key="${CSS.escape(m.key)}"]`) : byPath(root, m.path);
  if (el) m.anchor = el;
  return el;
}
/** Typed values of the last menu (by data-focus-key), so a rebuild while typing loses nothing.
    Only kept in the DOM of the element that is being replaced, never stored. */
function carryValues(from, to) {
  if (!from) return;
  for (const old of from.querySelectorAll('input[data-focus-key], textarea[data-focus-key]')) {
    const el = to.querySelector(`[data-focus-key="${CSS.escape(old.dataset.focusKey)}"]`);
    if (el && old.value && !el.value) el.value = old.value;
  }
}
let lastFloat = null;
function renderMenu() {
  const m = ui.menu;
  const prev = document.querySelector('#layer > .is-float') || lastFloat;
  for (const el of document.querySelectorAll('#layer > .is-float')) el.remove();
  lastFloat = null;
  if (!m) return;
  const anchor = menuAnchor(m);
  if (!anchor) { ui.menu = null; return; }
  const el = m.build();
  el.classList.add('is-float');
  if (!el.getAttribute('role')) el.setAttribute('role', m.kind === 'popover' ? 'dialog' : 'menu');
  el.addEventListener('keydown', menuKeys);
  carryValues(prev, el);
  place(el, anchor, m.prefer);
  lastFloat = el;
  if (anchor.hasAttribute('aria-expanded')) anchor.setAttribute('aria-expanded', 'true');
  if (m.fresh) { m.fresh = false; const first = el.querySelector('[data-autofocus]') || el.querySelector('.is-on:not(.is-current)') || focusables(el)[0]; if (first) first.focus({ preventScroll: true }); }
}
/** Remember the open float before the layer is cleared (renderLayer), so renderMenu can carry its typed values. */
function keepFloat() { lastFloat = document.querySelector('#layer > .is-float') || lastFloat; }
/** Up / Down / Home / End inside a menu; Tab leaves and closes it (a popover keeps Tab inside). */
function menuKeys(e) {
  const items = focusables(e.currentTarget);
  if (e.key === 'Tab' && ui.menu && ui.menu.trap) {
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    const j = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : (i === items.length - 1 ? 0 : i + 1);
    e.preventDefault(); items[j].focus();
    return;
  }
  if (e.target.matches('input, textarea, select') && e.key !== 'Tab') return;
  if (ui.menu && ui.menu.trap && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const i = items.indexOf(document.activeElement);
  let j = -1;
  if (e.key === 'ArrowDown') j = (i + 1) % items.length;
  else if (e.key === 'ArrowUp') j = (i - 1 + items.length) % items.length;
  else if (e.key === 'Home') j = 0;
  else if (e.key === 'End') j = items.length - 1;
  else if (e.key === 'Tab') { e.preventDefault(); closeMenu(); return; }
  if (j >= 0 && items[j]) { e.preventDefault(); items[j].focus(); }
}
export { closeMenu, keepFloat, openMenu, openPopover, renderMenu };
