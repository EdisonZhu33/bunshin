import { avatar } from './identity.js';
import { SELF, now } from '../core/constants.js';
import { h } from '../core/dom.js';
import { savedPeer } from '../core/drafts.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { eff, expired, identOf, machine, master, osCaps, selfPeer, whoName } from '../core/model.js';

/* ---------- capability popover (SPEC rev 3, 5.6) and tooltips (9.3) ---------- */
let popTimer = 0;
const SOON = 24 * 3600000;
/** The compact capability list behind a capsule: one 24 px row per capability of this OS, manage last. */
function capList(p, m) {
  const dead = p.suspended || expired(p.expires);
  const row = (c) => {
    const mode = dead ? 'deny' : eff(p, c, m.os);
    const u = p.until && p.until[c];
    const lim = mode !== 'deny' && u && u > now();
    return h('div.capline' + (mode === 'deny' ? '.deny' : ''), {}, icon('cap-' + c, 14), h('span', { text: t('cap.' + c + '.name') }),
      h('span.m' + (mode === 'confirm' ? '.ask' : ''), {}, lim ? icon('clock', 12) : null, lim ? h('span', { text: fmt.left(u) }) : null, h('span', { text: t('mode.' + mode) })));
  };
  const caps = osCaps(m.os);
  return [caps.filter((c) => c !== 'manage').map(row), h('div.capsep'), row('manage')];
}
/** The popover content: "who → machine", the capability list, and a footer when it applies. */
function capPopover(p, m) {
  const who = identOf(p);
  const extra = [];
  if (p.suspended) extra.push(h('div.pop-extra', {}, icon('pause', 12), h('span', { text: t('acc.paused') })));
  if (p.expires) extra.push(h('div.pop-extra' + (p.expires - now() < SOON ? '.soon' : ''), {}, icon('clock', 12), h('span', { text: expired(p.expires) ? t('acc.expired') : t('pop.ends', { date: fmt.date(p.expires) }) })));
  if (p.paths && (p.paths.read.length || p.paths.write.length)) extra.push(h('div.pop-extra', {}, icon('folder', 12), h('span', { text: t('pop.paths', { r: p.paths.read.length, w: p.paths.write.length }) })));
  if (m.stale && m.staleAt) extra.push(h('div.pop-extra', {}, icon('clock', 12), h('span', { text: t('status.asOf', { t: fmt.rel(m.staleAt) }) })));
  return h('div.pop.w260.cappop.is-tip', { role: 'tooltip', id: 'cap-pop' },
    h('div.pop-head', {}, avatar(who, 18), h('b', { text: who && (who.kind === 'master' || who.key === SELF) && master() ? master().name : whoName(who) }), icon('arrow-right', 12), h('b', { text: m.name })),
    h('div.pop-lines', {}, capList(p, m)), extra.length ? h('div.pop-extras', {}, extra) : null);
}
/** Put a floating element next to its anchor and keep it inside the window.
    prefer: 'below' (default; left-aligned), 'below-end' (right-aligned), 'top' (centred above), 'side' (left or right). */
function place(el, anchor, prefer) {
  document.getElementById('layer').appendChild(el);
  const a = anchor.getBoundingClientRect();
  const w = el.offsetWidth; const hh = el.offsetHeight;
  const W = window.innerWidth; const H = window.innerHeight;
  let x; let y;
  if (prefer === 'side') { x = a.left - w - 10; if (x < 8) x = Math.min(W - w - 8, a.right + 10); y = a.top + a.height / 2 - hh / 2; }
  else if (prefer === 'top') { x = a.left + a.width / 2 - w / 2; y = a.top - hh - 8; if (y < 8) y = a.bottom + 8; }
  else if (prefer === 'center') { x = a.left + a.width / 2 - w / 2; y = a.bottom + 8; if (y + hh > H - 8) y = a.top - hh - 8; }
  else if (prefer === 'below-end') { x = a.right - w; y = a.bottom + 8; if (y + hh > H - 8) y = a.top - hh - 8; }
  else { x = a.left; y = a.bottom + 6; if (y + hh > H - 8) y = a.top - hh - 6; }
  el.style.left = Math.round(Math.max(8, Math.min(W - w - 8, x))) + 'px';
  el.style.top = Math.round(Math.max(8, Math.min(H - hh - 8, y))) + 'px';
}
function hidePop() {
  clearTimeout(popTimer);
  for (const id of ['cap-pop', 'ui-tip']) { const el = document.getElementById(id); if (el) el.remove(); }
  for (const a of document.querySelectorAll('[aria-describedby="cap-pop"], [aria-describedby="ui-tip"]')) a.removeAttribute('aria-describedby');
}
function showPop(anchor) {
  hidePop();
  if (!document.body.contains(anchor)) return;
  const m = machine(anchor.dataset.edgeMachine || anchor.dataset.machine);
  const pid = anchor.dataset.edgePeer || anchor.dataset.peer;
  const who = anchor.dataset.edgeWho || anchor.dataset.who;
  if (!m) return;
  const p = (pid && savedPeer(m.id, pid)) || (who === SELF && m.selfCaps ? selfPeer(m) : null);
  if (!p) return;
  place(capPopover(p, m), anchor, 'center');
  anchor.setAttribute('aria-describedby', 'cap-pop');
}
/** A glass tooltip for anything with data-tip (gauges, truncated names, icon buttons). */
function showTip(anchor) {
  hidePop();
  if (!document.body.contains(anchor) || !anchor.dataset.tip) return;
  place(h('div.tip', { role: 'tooltip', id: 'ui-tip', text: anchor.dataset.tip }), anchor, 'center');
  anchor.setAttribute('aria-describedby', 'ui-tip');
}
/** Hover (400 ms) or keyboard focus (at once) on anything with data-pop opens the capability popover;
    data-tip opens a tooltip the same way. */
function bindPops(root) {
  for (const el of root.querySelectorAll('[data-pop], [data-tip]')) {
    const show = el.hasAttribute('data-pop') ? showPop : showTip;
    el.addEventListener('mouseenter', () => { clearTimeout(popTimer); popTimer = setTimeout(() => show(el), 400); });
    el.addEventListener('mouseleave', hidePop);
    el.addEventListener('focus', () => { if (el.matches(':focus-visible')) show(el); });
    el.addEventListener('blur', hidePop);
    el.addEventListener('click', hidePop);
  }
}

export { bindPops, capList, capPopover, hidePop, place, showPop, showTip };
