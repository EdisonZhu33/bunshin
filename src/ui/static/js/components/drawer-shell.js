import { sheetHead } from './dialog-shell.js';
import { closeDrawer } from './layers.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';

/** Round-1 drawer frame (head, body, foot as given). Prefer drawerSheet(). */
function drawerShell(cls, head, body, foot, key) {
  return h('aside.drawer' + (cls ? '.' + cls : ''), { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'drawer-title', tabindex: '-1' }, head,
    h('div.drawer-body', { data: { scrollKey: 'drawer-' + key } }, body), foot);
}
/** A drawer shown as THE sheet: same 56 px header (Cancel · title · strong action), same glass, same fixed top
    edge as sheet() dialogs; no x, no footer.
    o: { key (scroll memory), cls, title, titleNode, cancel (label | false), onCancel (default closeDrawer()),
         left (node or action, overrides cancel), action ({ label, onClick, busy, disabled, danger } | node),
         done (true: the action is 完成 / Done and closes), body } */
function drawerSheet(o) {
  const action = o.action || (o.done ? { label: t('btn.done'), onClick: () => closeDrawer(), focusKey: 'drawer-close' } : null);
  return h('aside.drawer.is-sheet' + (o.cls ? '.' + o.cls : ''), { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'drawer-title', tabindex: '-1' },
    sheetHead({ titleId: 'drawer-title', title: o.title, titleNode: o.titleNode, left: o.left, cancel: o.cancel, onCancel: o.onCancel || (() => closeDrawer()), action }),
    h('div.sbody', { data: { scrollKey: 'drawer-' + (o.key || 'sheet') } }, o.body));
}

export { drawerSheet, drawerShell };
