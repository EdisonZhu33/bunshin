import { h } from '../core/dom.js';
import { icon } from '../core/icons.js';

function btn(cls, label, onClick, ic, attrs) {
  return h('button.btn' + (cls ? '.' + cls.split(' ').join('.') : ''), Object.assign({ type: 'button', on: onClick ? { click: onClick } : null }, attrs || {}), ic ? icon(ic, 15) : null, label ? h('span', { text: label }) : null);
}
function iconBtn(ic, label, onClick, cls, attrs) {
  return h('button.ibtn' + (cls ? '.' + cls.split(' ').join('.') : ''), Object.assign({ type: 'button', title: label, 'aria-label': label, on: { click: onClick } }, attrs || {}), icon(ic, 16));
}
/** Show a button as busy: a spinner takes the icon's place and it can't be pressed again. */
function busy(button, on) {
  if (!button) return;
  button.disabled = on;
  const old = button.querySelector('.spin');
  if (old) old.remove();
  button.classList.toggle('is-busy', on);
  if (on) button.insertBefore(h('i.spin'), button.firstChild);
}

/** iOS text button: accent words, no box ("完成", "解锁"). cls: 'strong', 'sm', 'is-danger'. */
function textBtn(label, onClick, cls, attrs) {
  return h('button.textbtn' + (cls ? '.' + cls.split(' ').join('.') : ''), Object.assign({ type: 'button', on: onClick ? { click: onClick } : null }, attrs || {}), label);
}

export { btn, busy, iconBtn, textBtn };
