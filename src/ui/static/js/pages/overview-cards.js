import { openEdge } from '../components/edge-link.js';
import { lockedRow, sk } from '../components/feedback.js';
import { capNote, capsule } from '../components/capabilities.js';
import { openDialog, openDrawer } from '../components/layers.js';
import { closeMenu, openMenu } from '../components/menu.js';
import {
  accessWords, allPaused, columns, freeFor, identName, leadOf, machineTile, ovIcon, stableDevices, summaryText, visitorAvatar,
} from '../components/overview-access.js';
import { accessRow } from '../components/relationship-row.js';
import { DAY, SELF, now } from '../core/constants.js';
import { loadOverview } from '../core/data.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { needUnlock } from '../core/lock.js';
import { entriesOf, identity, isOff, master, noOthers, outsiders, ovPending, summarize, warningsOf } from '../core/model.js';
import { go } from '../core/router.js';
import { S, locked, viewOnly } from '../core/state.js';
import { relHash } from './overview-relations.js';
import { incoming, masterWords, outgoing } from './overview-model.js';

/* ---------- Overview, cards view (SPEC rev 3, 5.2 to 5.4) ---------- */
const MAX_PEERS = 4;
const stop = (fn) => (e) => { e.stopPropagation(); fn(e); };

/** The one access row (foundation accessRow: lead, name, THE capsule + note). A click opens exactly this direction. */
function relRow(r, o = {}) {
  const who = o.who || identName(r.i);
  const click = o.onClick || (r.p ? () => { closeMenu(true); openEdge(r.m.id, r.p); } : null);
  return accessRow({ lead: o.lead || leadOf(r.i, 20), name: o.name, words: r.w, chevron: Boolean(click), fk: o.fk || null, pop: Boolean(r.p), p: r.p, m: r.m,
    aria: t('rel.aria', { who, machine: o.on || r.m.name, s: summaryText(r.w) }), onClick: click ? stop(click) : null, cls: click ? null : 'is-static' });
}
const skRow = () => h('div.ov-skrow', { 'aria-hidden': 'true' }, sk(20, 20), sk('60%', 12));
const listPop = (title, rows) => h('div.menu.ov-pop.ov-listpop', { role: 'dialog', 'aria-label': title },
  h('div.ov-pop-title', { text: title }), h('div.ov-pop-list', {}, rows));

function cardPeer(r, dir, detail = false) {
  const out = dir === 'out';
  const name = out ? r.m.name : identName(r.i);
  const lead = out ? machineTile(r.m, 20, { dot: false }) : leadOf(r.i, 20);
  if (detail) return relRow(r, { name, lead });
  const { w } = r;
  const title = t('rel.aria', { who: identName(r.i), machine: r.m.name, s: summaryText(w) });
  const attrs = { title, 'aria-label': title };
  if (r.p) Object.assign(attrs, { type: 'button', data: { focusKey: 'ov-peer-' + dir + '-' + r.m.id + '-' + r.i.key },
    on: { click: stop(() => openEdge(r.m.id, r.p)) } });
  else attrs.role = 'group';
  // THE capsule (same words, time and note as Relationships and the sheets), small
  return h((r.p ? 'button' : 'span') + '.ov-peer', attrs, lead, h('span.ov-peer-name', { text: name }),
    h('span.ov-peer-access', {}, capsule(w), capNote(w)));
}

function lane(dir, rows, state, m) {
  const title = t(dir === 'out' ? 'rel.canUse' : 'rel.usedBy');
  let content;
  if (state === 'locked') content = lockedRow({ cls: 'is-plain.ov-lane-lock', focusKey: 'ov-unlock' });
  else if (state === 'pending') content = sk(70, 14);
  else if (state === 'unknown') content = h('span.ov-lane-empty', { text: t('acc.unknown') });
  else if (!rows.length) content = h('span.ov-lane-empty', { text: t('card.noKnown') });
  else {
    content = rows.slice(0, MAX_PEERS).map((r) => cardPeer(r, dir));
    if (rows.length > MAX_PEERS) content.push(h('button.ov-overflow', { type: 'button', 'aria-haspopup': 'dialog',
      'aria-label': title + ' · ' + t('rel.more', { n: rows.length - MAX_PEERS }), data: { focusKey: 'ov-more-' + m.id + '-' + dir },
      on: { click: stop((e) => openMenu(e.currentTarget, () => listPop(title, rows.map((r) => cardPeer(r, dir, true))))) } }, '+' + (rows.length - MAX_PEERS)));
  }
  return h('section.ov-lane.is-' + dir, { 'aria-label': title }, h('div.ov-lane-title', {}, ovIcon('arrow-' + dir, 16), title),
    h('div.ov-lane-peers', {}, content));
}

function MachineCard(m) {
  const href = relHash('m:' + m.id);
  const state = t(m.checking ? 'status.checking' : isOff(m) ? 'status.offline' : 'status.online');
  const warn = warningsOf(m)[0];
  let lanes;
  if (m.self || !locked()) {
    const inc = locked() ? { rows: [], state: 'locked' } : incoming(m, { all: true });
    const out = m.self ? stableDevices().map((d) => ({ m: d, i: identity(SELF), ...masterWords(d) })).filter((r) => r.w.tone !== 'none') : outgoing(m);
    let outState = 'ok';
    if (!m.self && ovPending()) outState = 'pending';
    if (!m.self && noOthers()) outState = 'unknown';
    lanes = h('div.ov-lanes', {}, lane('out', out, outState, m), lane('in', inc.rows, inc.state, m));
  }
  const label = t('rel.stage', { name: m.name }) + ' · ' + state;
  return h('article.' + (m.self ? 'ov-hero' : 'ov-card') + '.ov-machine' + (isOff(m) ? '.is-off' : ''), {
    data: { node: 'm:' + m.id }, on: { click: (e) => { if (!e.target.closest('button, a')) go(href); } } },
    h('div.ov-identity', {}, machineTile(m, m.self ? 48 : 36, { title: state }),
      h('div.ov-identity-text', {}, m.self ? h('div.ov-master-label', { text: t('role.masterThis') }) : null,
        h('a.ov-machine-name', { href, title: label, 'aria-label': label, data: { nav: m.self ? 'hero' : 'card', focusKey: 'ov-card-' + m.id }, on: { keydown: navKeys } }, m.name),
        isOff(m) || m.checking ? h('div.ov-machine-state', { text: state }) : null,
        warn ? h('span.ov-health', { title: warn.text }, icon('warn', 12), warn.short) : null),
      icon('chevron-right', 15, 'ov-card-arrow')),
    lanes);
}

const skCard = () => h('div.ov-card.is-sk', { 'aria-hidden': 'true' }, h('div.ov-card-head', {}, sk(40, 40), h('div.ov-card-id', {}, sk('50%', 16), sk('70%', 12))), h('div.ov-secs', {}, skRow(), skRow()));
const ghostAdd = () => h('button.ov-card.ov-card-add', { type: 'button', disabled: viewOnly() || null, on: { click: () => needUnlock(() => openDialog({ type: 'add', tab: 'push' })) } }, icon('plus', 18), h('span', { text: t('ov.onboard') }));

/* ---------- outside visitors (SPEC 5.3.5, 5.4.3) ---------- */
function visitorPop(i) {
  const order = columns().map((m) => m.id);
  const list = entriesOf(i.key).sort((a, b) => order.indexOf(a.m.id) - order.indexOf(b.m.id));
  const free = freeFor(i);
  return h('div.menu.ov-pop.ov-vispop', { role: 'dialog', 'aria-label': i.name },
    h('div.ov-pop-head', {}, visitorAvatar(i, 36, { paused: allPaused(i.key) }), h('div.ov-pop-id', {}, h('div.ov-pop-name', { text: i.name }), h('div.ov-pop-sub', { text: t('vis.kind') })),
      h('button.ov-x', { type: 'button', 'aria-label': t('a11y.close'), on: { click: () => closeMenu() } }, icon('close', 12))),
    h('div.ov-pop-list', {}, list.map(({ m, p }) => relRow({ i, p, m, w: accessWords(p, m) }, { name: m.name, lead: machineTile(m, 20, { dot: false }), fk: 'ov-vis-' + m.id }))),
    h('div.ov-group', {},
      // only where this visitor has no entry yet; the sheet keeps the visitor (review r2 QA)
      locked() || viewOnly() || !free.length ? null : h('button.ov-grow.is-link', { type: 'button', on: { click: () => { closeMenu(true); needUnlock(() => openDialog({ type: 'grant', pick: i.key, machine: free[0].id, needMachine: true })); } } }, h('span.ov-gic', {}, icon('plus', 16)), h('span.ov-glab', { text: t('vis.addTo') })),
      h('button.ov-grow', { type: 'button', on: { click: () => { closeMenu(true); openDrawer({ type: 'who', id: i.key }); } } }, h('span.ov-gic', {}, icon('user', 16)), h('span.ov-glab', { text: t('btn.details') }), h('span.ov-gval', {}, icon('chevron-right', 13, 'ov-chev')))));
}
function visitorPill(i, menuAnchor) {
  const paused = allPaused(i.key);
  const soon = !paused && entriesOf(i.key).some(({ p, m }) => {
    const end = summarize(p, m).soonest;
    return end && end.at - now() < DAY;
  });
  const status = paused ? t('acc.paused') : soon ? t('card.expiring') : '';
  const label = [t('rel.stage', { name: i.name }), status].filter(Boolean).join(' · ');
  return h('div.ov-pill.ov-visitor', {},
    h('a.ov-visitor-link', { href: relHash('w:' + i.key), 'aria-label': label, title: label,
      data: { focusKey: 'ov-pill-' + i.key, nav: 'pill' }, on: { keydown: navKeys } },
      visitorAvatar(i, 24, { paused }), h('span.ov-pill-name', { text: i.name }),
      soon ? h('span.ov-soon', { role: 'img', 'aria-label': t('card.expiring'), title: t('card.expiring') }, icon('clock', 12)) : null),
    h('button.ov-vis-actions', { type: 'button', 'aria-label': t('card.actions', { name: i.name }), 'aria-haspopup': 'dialog',
      data: { focusKey: 'ov-vis-actions-' + i.key }, on: { click: (e) => { openMenu(menuAnchor || e.currentTarget, () => visitorPop(i), 'top'); } } }, icon('more', 14)));
}
function VisitorRow() {
  // locked: the hero's "who can use it" lane already holds the one locked row (QA final: one message per spot)
  if (locked()) return null;
  if (noOthers()) {
    return h('div.ov-vrow', {}, h('div.ov-lockpill.is-err', {}, icon('warn', 16), h('span', { text: t('ov.err.pill') }),
      h('button.ov-lockpill-btn.is-quiet', { type: 'button', on: { click: stop(() => loadOverview()) } }, t('btn.retry'))));
  }
  const cap = (n) => h('div.ov-caption', {}, h('span', { text: t('ov.group.visitors') }), n === undefined ? null : h('span.ov-n', { text: String(n) }));
  if (ovPending()) return h('div.ov-vrow', { 'aria-busy': 'true' }, cap(), [0, 1].map(() => h('span.ov-pill.is-sk', { 'aria-hidden': 'true' }, sk(28, 28), sk(72, 14))));
  const outs = outsiders();
  if (!outs.length) return null;
  let shown = outs;
  let more = null;
  if (outs.length > 4) {
    shown = outs.slice(0, 3);
    const rest = outs.filter((i) => !shown.includes(i));
    const restPop = (anchor) => listPop(t('ov.group.visitors'), rest.map((i) => visitorPill(i, anchor)));
    more = h('button.ov-pill.ov-pill-more', { type: 'button', data: { focusKey: 'ov-pill-more' }, on: { click: stop((e) => {
      const anchor = e.currentTarget;
      openMenu(anchor, () => restPop(anchor), 'top');
    }) } }, h('span.ov-pill-name', { text: t('ov.visitors.more', { n: rest.length }) }));
  }
  return h('div.ov-vrow', {}, cap(outs.length), shown.map((i) => visitorPill(i)), more);
}

/* ---------- keyboard: arrows move between the hero, the cards and the pills (SPEC 5.4.1) ---------- */
function navKeys(e) {
  const d = { ArrowLeft: 'l', ArrowRight: 'r', ArrowUp: 'u', ArrowDown: 'd' }[e.key];
  if (!d) return;
  const all = [...document.querySelectorAll('[data-nav]')].filter((el) => el.offsetParent !== null);
  const me = e.currentTarget;
  const i = all.indexOf(me);
  let next = null;
  if (d === 'l' || d === 'r') next = all[i + (d === 'r' ? 1 : -1)] || null;
  else {
    const a = me.getBoundingClientRect();
    const cand = all.filter((el) => { const b = el.getBoundingClientRect(); return d === 'd' ? b.top > a.bottom - 2 : b.bottom < a.top + 2; });
    const rowTop = cand.length ? (d === 'd' ? Math.min(...cand.map((el) => el.getBoundingClientRect().top)) : Math.max(...cand.map((el) => el.getBoundingClientRect().top))) : null;
    const row = cand.filter((el) => Math.abs(el.getBoundingClientRect().top - rowTop) < 24);
    const cx = a.left + a.width / 2;
    next = row.sort((x, y) => Math.abs(x.getBoundingClientRect().left - cx) - Math.abs(y.getBoundingClientRect().left - cx))[0] || null;
  }
  if (next) { e.preventDefault(); next.focus(); }
}

function CardsView() {
  if (!S.machinesAt && !S.machinesError) {
    return h('div.ov-cards-view', { 'aria-busy': 'true' },
      h('section.ov-hero.is-sk', { 'aria-hidden': 'true' }, h('div.ov-hero-col.ov-hero-id', {}, sk(48, 48), h('div.ov-hero-text', {}, sk(140, 20), sk(110, 14))), h('div.ov-hero-col', {}, skRow(), skRow()), h('div.ov-hero-col', {}, skRow())),
      h('div.ov-caption.ov-gcap', {}, h('span', { text: t('ov.group.devices') })),
      h('div.ov-cards', {}, [0, 1, 2, 3].map(skCard)));
  }
  const devs = stableDevices();
  return h('div.ov-cards-view', {},
    MachineCard(master()),
    h('div.ov-caption.ov-gcap', {}, h('span', { text: t('ov.group.devices') }), h('span.ov-n', { text: String(devs.length) })),
    h('div.ov-cards', {}, devs.length ? devs.map(MachineCard) : ghostAdd()),
    VisitorRow());
}

export { CardsView };
