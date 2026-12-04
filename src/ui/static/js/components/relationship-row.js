import { accessAria, capsuleBox } from './capabilities.js';
import { lockedRow } from './feedback.js';
import { h } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { accessWords } from '../core/model.js';

/* ---------- access rows (SPEC rev 3, 5.3.4) ----------
   One relationship, one row: leading mark (20 px avatar or tile), name, capsule (+ note inline), optional chevron.
   The whole row is a button that opens the permission sheet for exactly this direction. */
/** accessRow({ lead, name, p, m, onClick, chevron, lit, dim, wrap, fk, aria, pop, words, cls })
    lead: avatar()/deviceTile() node; p/m: the grant and the machine it is on (words via accessWords);
    words: precomputed accessWords result (instead of p/m); pop: true adds data-pop for the capsule popover. */
function accessRow(o) {
  const w = o.words || accessWords(o.p, o.m);
  const capAttrs = o.pop && o.p && o.m ? { data: { pop: '1', machine: o.m.id, peer: o.p.id || null, who: o.p.who || null } } : null;
  return h('button.relrow' + (o.chevron ? '.withchev' : '') + (o.lit ? '.lit' : '') + (o.dim ? '.dim' : '') + (o.wrap ? '.wrap' : '') + (o.cls ? '.' + o.cls : ''), {
    type: 'button', 'aria-label': o.aria || (o.p && o.m ? accessAria(o.p, o.m) : null), data: { focusKey: o.fk || null }, on: o.onClick ? { click: o.onClick } : null,
  }, o.lead || h('span'), h('span.nm', { text: o.name, title: o.name }), h('span.trail', {}, capsuleBox(w, { attrs: capAttrs })),
  o.chevron ? icon('chevron-right', 13, 'chev') : null);
}
/** Round-1 name kept (Devices): THE locked row. */
const lockRowLink = () => lockedRow({ focusKey: 'dd-unlock' });

export { accessRow, lockRowLink };
