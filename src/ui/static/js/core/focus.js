/* ---------- focus and scroll survive a re-render (SPEC 13.1) ---------- */
const $ = (id) => document.getElementById(id);
const pathIn = (root, el) => { const path = []; for (let n = el; n && n !== root; n = n.parentNode) path.unshift([...n.parentNode.children].indexOf(n)); return path; };
const byPath = (root, path) => { let el = root; for (const i of path) el = el && el.children[i]; return el || null; };
const labelOf = (el) => el.getAttribute('aria-label') || el.textContent.trim().slice(0, 40);
const baseClass = (el) => String(el.className).replace(/\s(is|m)-[\w-]+/g, '');
/** Where the focus is: the element's data-focus-key when it has one, else its place in the tree. */
function focusMark() {
  const el = document.activeElement;
  const root = el && el !== document.body ? el.closest('#app, #layer') : null;
  if (!root) return null;
  let sel = null;
  try { if (typeof el.selectionStart === 'number') sel = [el.selectionStart, el.selectionEnd]; } catch (e) { /* not a text field */ }
  return { root: root.id, key: el.dataset.focusKey || null, path: pathIn(root, el), tag: el.tagName, cls: baseClass(el), label: labelOf(el), sel };
}
/** Put the focus back after the DOM was rebuilt. Without a key, the element at the same place is
    taken only when it is clearly the same control. */
function focusBack(mark) {
  if (!mark) return false;
  const root = $(mark.root);
  let el = mark.key ? root.querySelector(`[data-focus-key="${CSS.escape(mark.key)}"]`) : null;
  if (!el && !mark.key) {
    el = byPath(root, mark.path);
    if (el && (el.tagName !== mark.tag || (baseClass(el) !== mark.cls && labelOf(el) !== mark.label))) el = null;
  }
  if (!el || el.disabled || el.closest('[inert]')) return false;
  el.focus({ preventScroll: true });
  if (mark.sel && typeof el.setSelectionRange === 'function') { try { el.setSelectionRange(mark.sel[0], mark.sel[1]); } catch (e) { /* type without a caret */ } }
  return true;
}
let focusNext = null;
/** After the next render, focus what `selector` finds inside the element now at `container`'s place
    (a segmented control moves the focus to the newly chosen item). */
function keepFocus(container, selector) {
  const root = container.closest('#app, #layer');
  if (root) focusNext = { root: root.id, path: pathIn(root, container), selector };
}
function takeFocusNext() {
  const f = focusNext; focusNext = null;
  if (!f) return false;
  const box = byPath($(f.root), f.path);
  const el = box && (box.matches(f.selector) ? box : box.querySelector(f.selector));
  if (el) el.focus({ preventScroll: true });
  return Boolean(el);
}
function scrollMarks(root) { const out = new Map(); for (const el of root.querySelectorAll('[data-scroll-key]')) out.set(el.dataset.scrollKey, [el.scrollTop, el.scrollLeft]); return out; }
function scrollBack(root, marks) { for (const el of root.querySelectorAll('[data-scroll-key]')) { const v = marks.get(el.dataset.scrollKey); if (v) { el.scrollTop = v[0]; el.scrollLeft = v[1]; } } }
const focusables = (el) => [...el.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')].filter((x) => !x.disabled && x.tabIndex >= 0 && x.offsetParent !== null);

export { $, byPath, focusBack, focusMark, focusables, keepFocus, pathIn, scrollBack, scrollMarks, takeFocusNext };
