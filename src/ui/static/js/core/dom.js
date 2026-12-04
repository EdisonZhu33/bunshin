import { SVGNS } from './constants.js';

/* ---------- DOM helpers ---------- */
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false || k === '') continue;
    el.appendChild(typeof k === 'string' || typeof k === 'number' ? document.createTextNode(String(k)) : k);
  }
  return el;
}
/** h('button.btn.primary', {type: 'button', on: {click}}, ...children).
    Special keys: text, class, on {event: fn}, data {k: v}, css {--var: value}, value.
    There is no HTML-string path and no style attribute (the CSP forbids both). */
function h(spec, attrs, ...kids) {
  const [tag, ...cls] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') el.textContent = v;
    else if (k === 'class') el.className += (el.className ? ' ' : '') + v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'data') { for (const [dk, dv] of Object.entries(v)) if (dv !== null && dv !== undefined) el.dataset[dk] = dv; }
    else if (k === 'css') for (const [ck, cv] of Object.entries(v)) el.style.setProperty(ck, cv);
    else if (k === 'value') el.value = v;
    else if (k === 'style') throw new Error('h(): no style attribute, use css {--var}');
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  return append(el, kids);
}
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined) el.setAttribute(k, v);
  return append(el, kids);
}

export { append, h, s };
