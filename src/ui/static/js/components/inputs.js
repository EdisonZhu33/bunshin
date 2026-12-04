import { h } from '../core/dom.js';
import { keepFocus } from '../core/focus.js';
import { icon } from '../core/icons.js';

/** Segmented control = radiogroup with roving tabindex; arrows, Home and End move and select. */
function seg(options, value, onPick, cls, label) {
  const move = (e) => {
    const i = options.findIndex((o) => o.value === value);
    const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    let j = i;
    if (d) { do { j = (j + d + options.length) % options.length; } while (options[j].disabled && j !== i); }
    else if (e.key === 'Home') j = options.findIndex((o) => !o.disabled);
    else if (e.key === 'End') j = options.length - 1 - options.slice().reverse().findIndex((o) => !o.disabled);
    else return;
    e.preventDefault();
    if (j !== i && j >= 0 && j < options.length) { keepFocus(e.currentTarget, '[aria-checked="true"]'); onPick(options[j].value); }
  };
  return h('div.seg' + (cls ? '.' + cls : ''), { role: 'radiogroup', 'aria-label': label || null, on: { keydown: move } }, options.map((o) => h('button.seg-item' + (o.value === value ? '.is-on' : '') + (o.cls ? '.' + o.cls : ''), {
    type: 'button', role: 'radio', disabled: o.disabled || null, title: o.title || null, 'aria-checked': String(o.value === value), tabindex: o.value === value ? '0' : '-1', lang: o.lang || null, on: { click: () => { if (o.value !== value) onPick(o.value); } },
  }, o.icon ? icon(o.icon, 14) : null, o.label ? h('span', { text: o.label }) : null)));
}
/** iOS switch (51 x 31, green when on): button[role=switch]. Use it for every yes/no option, never a native checkbox. */
function toggle(on, onChange, label, attrs) {
  return h('button.switch' + (on ? '.is-on' : ''), Object.assign({ type: 'button', role: 'switch', 'aria-checked': String(on), 'aria-label': label || null, on: { click: () => onChange(!on) } }, attrs || {}), h('i'));
}
function select(value, options, onChange, label, disabled, attrs) {
  return h('span.select', {}, h('select.input', Object.assign({ 'aria-label': label, disabled: disabled || null, on: { change: (e) => onChange(e.target.value) } }, attrs || {}),
    options.map((o) => h('option', { value: o.value, selected: o.value === value || null, disabled: o.disabled || null, text: o.label }))), icon('chevron-down', 14));
}

/* ---------- inset grouped list (SPEC rev 3, 11.4) ---------- */
/** A group: optional header text above, rows inside, optional footer line below. */
function group(rows, o = {}) {
  return h('div.ggroup' + (o.cls ? '.' + o.cls : ''), {},
    o.head ? h('div.ghead', {}, h('span', { text: o.head }), o.side ? h('span.ghead-side', {}, o.side) : null) : null,
    h('div.group', { role: o.role || null }, rows.filter(Boolean)),
    o.foot ? h('div.gfoot', { text: o.foot }) : null);
}
/** One row of a group. o: { icon, iconCls ('is-accent' | 'is-red'), label, sub, subWarn, value (string or node), ph (placeholder value),
    control (switch, select, seg), chevron, onClick, danger, link, href, focusKey, disabled, attrs }.
    With onClick/href the row is a button/link; otherwise a plain div. */
function groupRow(o) {
  const tag = o.href ? 'a' : o.onClick ? 'button' : 'div';
  const kids = [];
  if (o.icon) kids.push(h('span.gic' + (o.iconCls ? '.' + o.iconCls : ''), {}, typeof o.icon === 'string' ? icon(o.icon, 16) : o.icon));
  if (o.danger) kids.push(h('span', { text: o.label }));
  else kids.push(h('span.glab', {}, h('span', { text: o.label }), o.sub ? h('span.sub' + (o.subWarn ? '.warn' : ''), {}, o.sub) : null));
  if (o.value !== undefined && o.value !== null) kids.push(h('span.gval' + (o.ph ? '.ph' : ''), {}, o.value));
  if (o.control) kids.push(o.control);
  if (o.chevron || ((o.onClick || o.href) && o.chevron !== false && !o.danger && !o.control && !o.link)) kids.push(icon('chevron-right', 13, 'chev'));
  return h(tag + '.grow' + (o.icon ? '.has-ic' : '') + (o.danger ? '.danger' : '') + (o.link ? '.link' : '') + (o.cls ? '.' + o.cls : ''), Object.assign({
    type: tag === 'button' ? 'button' : null, href: o.href || null, disabled: o.disabled || null,
    data: o.focusKey ? { focusKey: o.focusKey } : null, on: o.onClick ? { click: o.onClick } : null,
  }, o.attrs || {}), kids);
}
/** A switch row for an inset group (sheets, Settings): [icon] label (+ grey sub line) ……… (switch).
    o: { label, sub, on, onChange(next), icon, disabled, focusKey, cls }. Put rows in group([...]). */
function switchRow(o) {
  return groupRow({ icon: o.icon, label: o.label, sub: o.sub, cls: 'is-switch' + (o.cls ? '.' + o.cls : ''),
    control: toggle(Boolean(o.on), o.onChange, o.label, { disabled: o.disabled || null, data: o.focusKey ? { focusKey: o.focusKey } : null }) });
}

export { group, groupRow, seg, select, switchRow, toggle };
