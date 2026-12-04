import { btn, iconBtn } from './buttons.js';
import { errText, techDetails, vague } from './errors.js';
import { note } from './feedback.js';
import { seg } from './inputs.js';
import { closeDialog, renderLayer } from './layers.js';
import { h } from '../core/dom.js';
import { keepFocus } from '../core/focus.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';

/* ---------- dialogs: shared pieces (SPEC 8) ---------- */
function modal(d, cls, title, body, foot) {
  return h('div.modal' + (cls ? '.' + cls : ''), { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dlg-title', tabindex: '-1' },
    h('div.modal-head', {}, h('h2', { id: 'dlg-title' }, title), iconBtn('close', t('a11y.close'), () => closeDialog(false, d), null, { data: { focusKey: 'dlg-x' } })),
    h('div.modal-body', { data: { scrollKey: 'dlg-' + d.type } }, body), foot ? h('div.modal-foot', {}, foot) : null);
}
const dlgError = (d) => (d.error ? note('danger', 'error', h('span', { text: d.error }), d.raw ? techDetails(d.raw) : null) : null);
/** A confirm. `o.run` (async) does the work when confirmed: the dialog stays, busy, until it ends, and shows its error. */
function confirmDialog(d, o) {
  const run = async () => {
    if (!o.run) { closeDialog(true, d); return; }
    d.busy = true; d.sticky = true; d.error = null; d.raw = null; renderLayer();
    try {
      await o.run();
      d.sticky = false;
      closeDialog(true, d);
    } catch (err) {
      d.busy = false; d.sticky = false;
      if (err.code !== 'cancelled') { d.error = errText(err, o.machine); d.raw = vague(err) ? err.message : null; }
      renderLayer();
    }
  };
  return h('div.modal.modal-confirm', { role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'dlg-title', 'aria-describedby': 'dlg-text', tabindex: '-1' },
    iconBtn('close', t('a11y.close'), () => closeDialog(false, d), 'modal-x', { disabled: d.busy || null, data: { focusKey: 'dlg-x' } }),
    h('span.confirm-ic' + (o.plain ? '' : '.is-danger'), {}, icon(o.icon || 'warn', 22)),
    h('h2', { id: 'dlg-title', text: o.title }), h('p.modal-text', { id: 'dlg-text', text: o.text }), o.extra || null, dlgError(d),
    h('div.modal-foot', {}, btn('', o.cancel || t('btn.cancel'), () => closeDialog(false, d), null, { disabled: d.busy || null, data: { autofocus: '1', focusKey: 'dlg-cancel' } }),
      h('button.btn.' + (o.plain ? 'primary' : 'danger') + (d.busy ? '.is-busy' : ''), { type: 'button', disabled: d.busy || null, data: { act: 'confirm', focusKey: 'dlg-ok' }, on: { click: run } }, d.busy ? h('i.spin') : null, h('span', { text: o.ok }))));
}
const field = (label, control, o = {}) => h('label.field' + (o.cls ? '.' + o.cls : ''), {}, h('span.field-label', {}, h('span', { text: label }), o.req ? h('span.req', { 'aria-hidden': 'true', text: '*' }) : null, o.opt ? h('span.opt', { text: t('dlg.add.optional') }) : null), control, o.hint ? h('span.hint', { text: o.hint }) : null, o.err ? h('span.field-err', { role: 'alert' }, icon('error', 13), h('span', { text: o.err })) : null);
/** A text field bound to obj[key]: what is typed is kept there, so a re-render (language switch, data refresh) loses nothing. */
function bind(obj, key, attrs = {}) {
  const { mono, err, area, ...rest } = attrs;
  return h((area ? 'textarea' : 'input') + '.input' + (mono ? '.mono' : '') + (err ? '.is-err' : ''), Object.assign(area ? { spellcheck: 'false' } : { type: 'text', spellcheck: 'false', autocomplete: 'off' }, rest, {
    value: obj[key] || '', 'aria-invalid': err ? 'true' : null, data: Object.assign({ focusKey: 'f-' + key }, rest.data || {}), on: { input: (e) => { obj[key] = e.target.value; e.target.classList.remove('is-err'); } },
  }));
}
/** Tabs inside a sheet: a full-width segmented control. list: [[id, label, icon?], …] (icons: 'terminal', 'key', …). */
function tabs(list, cur, onPick) {
  const keys = (e) => {
    const i = list.findIndex(([id]) => id === cur);
    const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: list.length - 1 }[e.key];
    if (j === undefined || !list[j] || j === i) return;
    e.preventDefault(); keepFocus(e.currentTarget, '[aria-selected="true"]'); onPick(list[j][0]);
  };
  return h('div.tabs', { role: 'tablist', on: { keydown: keys } }, list.map(([id, label, ic]) => h('button.tab' + (id === cur ? '.is-on' : ''), { type: 'button', role: 'tab', 'aria-selected': String(id === cur), tabindex: id === cur ? '0' : '-1', data: { focusKey: 'tab-' + id }, on: { click: () => onPick(id) } }, ic ? icon(ic, 14) : null, h('span', { text: label }))));
}
const levelSeg = (value, onPick, cls, label) => seg([{ value: 'full', label: t('level.full') }, { value: 'readonly', label: t('level.readonly') }, { value: 'none', label: t('dlg.add.grant.none') }], value, onPick, cls || 'seg-sm', label);

/* ---------- THE sheet shell (one pattern for every sheet; review r2 design.problems[1]) ----------
   56 px header: a text button at the left (取消 / Cancel), the centred title, one strong text action at the right.
   No x, no footer buttons. The sheet hangs from a fixed top edge; when its content changes (tabs, steps) only
   its height animates (renderLayer). */
/** A header slot. a: a node (used as is), false/null (empty), or { label, onClick, strong, danger, disabled, busy,
    focusKey, act, type ('submit' inside a form sheet), form (id of a form elsewhere) }. */
function sheetAct(a, side) {
  if (!a) return h('span.shd-' + side);
  if (a instanceof Node) return h('span.shd-' + side, {}, a);
  return h('span.shd-' + side, {}, h('button.textbtn' + (a.strong || side === 'r' ? '.strong' : '') + (a.danger ? '.is-danger' : '') + (a.busy ? '.is-busy' : ''), {
    type: a.type || 'button', form: a.form || null, disabled: a.disabled || a.busy || null, 'aria-busy': a.busy ? 'true' : null,
    data: { focusKey: a.focusKey || 'sheet-' + side, act: a.act || null, autofocus: a.autofocus ? '1' : null },
    on: a.onClick ? { click: a.onClick } : null,
  }, a.busy ? h('i.spin') : null, h('span', { text: a.label })));
}
/** The sheet header on its own (for drawers shown as sheets, or a sheet built by hand).
    o: { title, titleNode, titleId ('dlg-title'), cancel (label | false; default 取消 / Cancel), onCancel, left (overrides cancel),
         action (right: { label, onClick, … } | node; alias right) } */
function sheetHead(o = {}) {
  const left = o.left !== undefined ? o.left
    : o.cancel === false || !o.onCancel ? null
    : { label: o.cancel || t('btn.cancel'), onClick: o.onCancel, focusKey: 'sheet-cancel', strong: false };
  const right = o.action || o.right || null;
  return h('div.shd', {}, sheetAct(left, 'l'),
    o.titleNode || h('h2.stitle', { id: o.titleId || 'dlg-title', text: o.title || '' }),
    sheetAct(right, 'r'));
}
/** A sheet dialog. d: the dialog state (ui.dialogs entry). o: { cls ('w360' | 'w480' | 'w520' | 'w560' | 'w860' | own),
    title, titleNode, label (aria when there is no title), cancel (label | false), onCancel (default: close the dialog),
    left, action / right ({ label, onClick, disabled, busy, danger } | node), onSubmit (wraps the sheet in a <form>:
    Enter submits and the action becomes its submit button), body (nodes), note (one quiet line under the body) }
    Round-1 option o.foot is still drawn (text only, please: no buttons in sheet footers). */
function sheet(d, o) {
  const form = typeof o.onSubmit === 'function';
  let action = o.action || o.right || null;
  if (form && action && !(action instanceof Node)) action = Object.assign({ type: 'submit' }, action, { onClick: action.type === 'button' ? action.onClick : null });
  const head = sheetHead({ title: o.title, titleNode: o.titleNode, cancel: o.cancel, left: o.left,
    onCancel: o.onCancel || (() => closeDialog(false, d)), action });
  const kids = [head,
    h('div.sbody', { data: { scrollKey: 'dlg-' + (d.type || 'sheet') } }, o.body, o.note ? h('p.snote', {}, o.note) : null),
    o.foot ? h('div.sfoot', {}, o.foot) : null];
  const attrs = { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': o.title ? 'dlg-title' : null, 'aria-label': o.title ? null : (o.label || null), tabindex: '-1' };
  if (!form) return h('div.sheet' + (o.cls ? '.' + o.cls : ''), attrs, kids);
  return h('div.sheet' + (o.cls ? '.' + o.cls : ''), attrs,
    h('form.sform', { novalidate: true, on: { submit: (e) => { e.preventDefault(); if (!(action && (action.disabled || action.busy))) o.onSubmit(e); } } }, kids));
}

export { bind, confirmDialog, dlgError, field, levelSeg, modal, sheet, sheetAct, sheetHead, tabs };
