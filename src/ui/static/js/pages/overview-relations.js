import { capNote, capsule } from '../components/capabilities.js';
import { openEdge } from '../components/edge-link.js';
import { lockedRow, sk } from '../components/feedback.js';
import { openDialog, openDrawer } from '../components/layers.js';
import { offlineRow } from '../components/machine-status.js';
import { closeMenu, openMenu } from '../components/menu.js';
import { accessWords, allPaused, columns, freeFor, identName, labelGauges, machineTile, ovIcon, stableDevices, summaryText, visitorAvatar } from '../components/overview-access.js';
import { accessRow } from '../components/relationship-row.js';
import { SELF } from '../core/constants.js';
import { loadOverview } from '../core/data.js';
import { h, s } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { needUnlock } from '../core/lock.js';
import { editable, entriesOf, identity, isOff, machine, master, noOthers, outsiders, ovPending, warningsOf } from '../core/model.js';
import { go } from '../core/router.js';
import { locked, ui, viewOnly } from '../core/state.js';
import { drawEdges } from './overview-lines.js';
import { incoming, masterWords, outgoing } from './overview-model.js';

/* ---------- Overview, relationship view (SPEC addendum): one machine or visitor in the centre,
   who can use it on the left, what it can use on the right, one curve per relationship.
   The curve and its capsule carry the meaning; the words around them are kept to the names.
   States (locked, offline) are ONE row under the centre card, never one per column. ---------- */
const MAX_SIDE = 7;
const stop = (fn) => (e) => { e.stopPropagation(); fn(e); };

/* ---------- selection: kept in the hash, #overview/rel/<machine id> or #overview/rel/~<identity key> ---------- */
let lastSel = null;
const validSel = (n) => Boolean(n) && (n.startsWith('m:') ? Boolean(machine(n.slice(2))) : n.startsWith('w:') && !locked() && entriesOf(n.slice(2)).length > 0);
const relHash = (n) => '#overview/rel/' + (n.startsWith('w:') ? '~' + encodeURIComponent(n.slice(2)) : encodeURIComponent(n.slice(2)));
/** The selected node: from the hash, else the last one (or the Cards focus), else the master. */
function relSel() {
  const raw = ui.args[0] === 'rel' ? ui.args.slice(1).join('/') : '';
  let n = raw ? (raw.startsWith('~') ? 'w:' + raw.slice(1) : 'm:' + raw) : lastSel || ui.focus;
  if (!validSel(n)) n = 'm:' + master().id;
  lastSel = n;
  return n;
}
function select(n) { closeMenu(true); go(relHash(n)); }

/* ---------- the items on each side: {node, i, name, sub, w, p, on} ---------- */
const roleOf = (i) => (i.kind === 'master' || i.key === SELF ? t('rel.role.master') : i.kind === 'device' ? t('role.device') : t('rel.role.visitor'));
/** A machine card's second line: its role, or "Offline" when it is (the dotted curve says the rest). */
const machineSub = (d) => (isOff(d) && !d.checking ? t('status.offline') : d.self ? t('rel.role.master') : t('role.device'));
const leadOf = (i, node) => (node.startsWith('m:') ? machineTile(machine(node.slice(2)) || master(), 32, { dot: false }) : visitorAvatar(i, 32, { paused: allPaused(i.key) }));
/** The master's own access to `m` as a side item (known from the machine's hello even while locked; dotted
    "unknown" when the machine is offline). Null for the master itself and when the master has no entry. */
function masterItem(m) {
  if (m.self) return null;
  const { p, w } = masterWords(m);
  if (w.tone === 'none') return null;
  const me = identity(SELF);
  return { node: 'm:' + master().id, i: me, name: master().name, sub: machineSub(master()), p, w, on: m };
}
/** Who can use machine m. state: ok | pending | unknown | locked (locked and unknown still show the master's curve). */
function leftSide(m) {
  if (locked()) return { state: 'locked', items: [masterItem(m)].filter(Boolean) };
  const r = incoming(m, { all: true });
  if (r.state === 'pending') return { state: 'pending', items: [] };
  if (r.state !== 'ok') return { state: 'unknown', items: [masterItem(m)].filter(Boolean) };
  return {
    state: 'ok',
    items: r.rows.map((x) => {
      const d = x.node.startsWith('m:') ? machine(x.node.slice(2)) : null;
      return { node: x.node, i: x.i, name: identName(x.i), sub: d ? machineSub(d) : roleOf(x.i), p: x.p, w: x.w, on: m };
    }),
  };
}
/** What the selected node can use. For the master: every device (from each one's hello while locked). */
function rightSide(n) {
  const item = (d, p, w, i) => ({ node: 'm:' + d.id, i, name: d.name, sub: machineSub(d), p, w, on: d });
  if (n.startsWith('w:')) {
    const i = identity(n.slice(2));
    const order = columns().map((m) => m.id);
    return { state: 'ok', items: entriesOf(i.key).sort((a, b) => order.indexOf(a.m.id) - order.indexOf(b.m.id)).map((e) => item(e.m, e.p, accessWords(e.p, e.m), i)) };
  }
  const m = machine(n.slice(2));
  if (m.self) {
    return { state: 'ok', items: stableDevices().map((d) => ({ d, ...masterWords(d) })).filter((x) => x.w.tone !== 'none').map((x) => item(x.d, x.p, x.w, identity(SELF))) };
  }
  if (locked()) return { state: 'locked', items: [] };
  if (ovPending()) return { state: 'pending', items: [] };
  return { state: 'ok', items: outgoing(m).map((e) => item(e.target, e.p, e.w, e.i)) };
}

/* ---------- pieces ---------- */
/** The words on a curve: THE capsule (time left inside) and its one note on a short second line. An unknown
    access carries no note: the side card (Offline) or the state row under the centre card says why. */
function curveLabel(it, dir, selName) {
  const w = it.w;
  const aria = dir === 'in' ? t('rel.aria', { who: it.name, machine: it.on.name, s: summaryText(w) }) : t('rel.aria', { who: selName, machine: it.name, s: summaryText(w) });
  const open = it.p && !w.unknown;
  const data = { focusKey: `ov-rc-${dir}-${it.node}` };
  if (open) Object.assign(data, { pop: '1', edgeMachine: it.on.id, edgePeer: it.p.id || '', edgeWho: it.p.who });
  const cap = capsule(w, open
    ? { tag: 'button', attrs: { 'aria-label': aria, data, on: { click: stop(() => openEdge(it.on.id, it.p)) } } }
    : { attrs: { role: 'img', 'aria-label': aria } });
  return h('div.ov-rlab', {}, cap, w.unknown ? null : capNote(w));
}
/** One side card plus the label that sits on its curve. */
function sideItem(it, dir, selName) {
  // faint: a paused grant, or a card for a machine that is offline (not the master whose access is unknown)
  const d = it.node.startsWith('m:') ? machine(it.node.slice(2)) : null;
  const faint = it.w.tone === 'grey' || Boolean(d && isOff(d) && !d.checking);
  return h('div.ov-ritem', { data: { dir, tone: it.w.tone } },
    h('button.ov-rnode' + (faint ? '.is-faint' : ''), { type: 'button', title: it.name, data: { focusKey: `ov-rn-${dir}-${it.node}` }, on: { click: stop(() => select(it.node)) } },
      leadOf(it.i, it.node), h('span.ov-rnode-tx', {}, h('span.ov-rnode-name', { text: it.name }), h('span.ov-rnode-role', { text: it.sub }))),
    curveLabel(it, dir, selName));
}
const skItem = () => h('div.ov-rnode.is-sk', { 'aria-hidden': 'true' }, sk(32, 32), h('span.ov-rnode-tx', {}, sk(90, 13), sk(60, 11)));
/** An online machine whose list can't be read: one quiet row with Retry (same shape as the offline row). */
function unknownRow(m) {
  return h('div.staterow.ov-rstate', { role: 'status' }, icon('question', 15, 'staterow-ic'), h('span.staterow-t', { text: t('note.unread') }),
    m.ovError || noOthers() ? h('button.textbtn.strong.staterow-act', { type: 'button', data: { focusKey: 'ov-rel-retry' }, on: { click: stop(() => loadOverview()) } }, t('btn.retry')) : null);
}
/** A column: header, items (at most MAX_SIDE, then "+n"), its empty or pending state, and (left) the grant button. */
function column(dir, side, o) {
  const items = side.items;
  let shown = items;
  let more = null;
  if (items.length > MAX_SIDE) {
    shown = items.slice(0, MAX_SIDE - 1);
    const rest = items.slice(MAX_SIDE - 1);
    const row = (it) => accessRow({
      lead: dir === 'in' && !it.node.startsWith('m:') ? visitorAvatar(it.i, 20, { paused: allPaused(it.i.key) }) : machineTile(machine(it.node.slice(2)) || master(), 20, { dot: false }),
      name: it.name, words: it.w, chevron: Boolean(it.p), cls: 'is-list',
      aria: t('rel.aria', { who: dir === 'in' ? it.name : o.selName, machine: it.on.name, s: summaryText(it.w) }),
      onClick: it.p ? () => { closeMenu(true); openEdge(it.on.id, it.p); } : null,
    });
    more = h('button.ov-rmore', { type: 'button', data: { focusKey: 'ov-rmore-' + dir }, on: { click: stop((e) => openMenu(e.currentTarget, () => h('div.menu.ov-pop.ov-listpop', { role: 'dialog', 'aria-label': o.title }, h('div.ov-pop-title', { text: o.title }), h('div.ov-pop-list', {}, rest.map(row))))) } }, t('rel.more', { n: rest.length }));
  }
  const kids = [shown.map((it) => sideItem(it, dir, o.selName)), more];
  if (side.state === 'pending') kids.push(skItem(), skItem());
  else if (side.state === 'unknown' && !isOff(o.m)) kids.push(unknownRow(o.m));
  else if (side.state === 'ok' && !items.length) {
    // "it can't use other machines" only when the machine answered; offline or unread is "none known" (as the cards)
    const sure = dir === 'in' || !o.m || (!isOff(o.m) && Boolean(o.m.peers));
    kids.push(h('div.ov-rempty', { text: dir === 'in' ? t('rel.emptyIn') : sure ? t('rel.emptyOut') : t('card.noKnown') }));
  }
  if (o.add) kids.push(o.add);
  return h('div.ov-rcol.is-' + dir, {},
    h('div.ov-rcolh', {}, h('span.ov-rcolh-ic', {}, ovIcon(dir === 'in' ? 'arrow-in' : 'arrow-out', 13)), h('span', { text: o.title })),
    h('div.ov-rlist', { data: { scrollKey: 'ov-rlist-' + dir }, on: { scroll: drawEdges } }, kids));
}

/* ---------- the centre card ---------- */
function MachineHero(m) {
  const w = warningsOf(m)[0];
  const role = m.self ? t('role.masterThis') : t('role.device');
  // the tile's dot already says online / offline (and the offline row says when, with Retry): only "checking" is added.
  // Each segment stays on one line, so a wrap never leaves a dangling separator (QA r2, 1024 px EN).
  const segs = [...role.split(' · '), m.checking ? t('status.checking') : null].filter(Boolean);
  return h('div.ov-rhero' + (isOff(m) ? '.is-off' : ''), {},
    machineTile(m, 56),
    h('h2.ov-rhero-name', { text: m.name, title: m.name }),
    h('div.ov-rhero-role', {}, segs.map((x, k) => [k ? ' ' : null, h('span.ov-rrole-s', { text: (k ? '· ' : '') + x })])),
    w ? h('div.ov-rhero-warn', { title: w.text }, icon('warn', 13), h('span', { text: w.short })) : null,
    labelGauges(m),
    h('a.ov-rhero-link', { href: '#machines/' + encodeURIComponent(m.id), data: { focusKey: 'ov-rhero-open' } }, h('span', { text: t('card.open') }), icon('chevron-right', 12)));
}
/** Add this visitor to one more machine: the grant sheet opens on the first machine it is not on yet, with the
    visitor picked (the machine stays changeable). Never offered when there is no such machine (freeFor is empty). */
function grantTo(i) {
  const free = freeFor(i);
  if (free.length) openDialog({ type: 'grant', pick: i.key, machine: free[0].id, needMachine: true });
}
function VisitorHero(i) {
  // fewest words: name and role; the sheet (Details) holds the keys, the last activity, the icon and the activity link
  // "Add to another device" only while some reachable machine has no entry for it yet (QA r2: never a fallback pick)
  const free = freeFor(i);
  return h('div.ov-rhero.is-visitor', {},
    visitorAvatar(i, 56, { paused: allPaused(i.key) }),
    h('h2.ov-rhero-name', { text: i.name, title: i.name }),
    h('div.ov-rhero-role', { text: t('rel.role.visitor') }),
    h('div.ov-rhero-acts', {},
      viewOnly() || !free.length ? null : h('button.ov-rhero-link', { type: 'button', data: { focusKey: 'ov-rhero-add' }, on: { click: stop(() => needUnlock(() => grantTo(i))) } }, icon('plus', 12), h('span', { text: t('vis.addTo') })),
      h('button.ov-rhero-link', { type: 'button', data: { focusKey: 'ov-rhero-who' }, on: { click: stop(() => openDrawer({ type: 'who', id: i.key })) } }, h('span', { text: t('btn.details') }), icon('chevron-right', 12))));
}

/* ---------- the picker: machines first (master with its crown), then outside visitors ---------- */
function chipKeys(e) {
  const d = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[e.key];
  if (d === undefined) return;
  const all = [...e.currentTarget.parentElement.querySelectorAll('.ov-chip')];
  const k = all.indexOf(e.currentTarget);
  const to = all[Math.max(0, Math.min(all.length - 1, d === -Infinity ? 0 : d === Infinity ? all.length - 1 : k + d))];
  if (to) { e.preventDefault(); to.focus(); }
}
function Picker(sel) {
  const chip = (n, lead, name, cls) => h('button.ov-chip' + cls + (sel === n ? '.is-on' : ''), { type: 'button', 'aria-pressed': String(sel === n), title: name, data: { focusKey: 'ov-chip-' + n }, on: { click: () => { if (sel !== n) select(n); }, keydown: chipKeys } },
    lead, h('span.ov-chip-name', { text: name }));
  const vs = locked() || ovPending() ? [] : outsiders();
  return h('div.ov-rpick', { role: 'group', 'aria-label': t('rel.pick') },
    columns().map((m) => chip('m:' + m.id, machineTile(m, 28), m.name, '')),
    vs.length ? h('i.ov-rpick-div', { 'aria-hidden': 'true' }) : null,
    vs.map((i) => chip('w:' + i.key, visitorAvatar(i, 24, { paused: allPaused(i.key) }), i.name, '.is-vis')));
}

function RelView() {
  const n = relSel();
  const isM = n.startsWith('m:');
  const m = isM ? machine(n.slice(2)) : null;
  const i = isM ? null : identity(n.slice(2));
  const selName = isM ? m.name : i.name;
  const add = isM && !locked() && !viewOnly() && m.peers && editable(m)
    ? h('button.ov-radd', { type: 'button', data: { focusKey: 'ov-radd' }, on: { click: stop(() => needUnlock(() => openDialog({ type: 'grant', machine: m.id }))) } }, icon('plus', 14), h('span', { text: t('btn.grant') }))
    : null;
  const left = isM ? leftSide(m) : null;
  const right = rightSide(n);
  // the state rows sit under the centre card: offline (grey, with Retry), then one locked row for the whole panel
  const states = isM ? [
    isOff(m) && !m.virtual && !m.checking ? offlineRow(m, { cls: 'ov-rstate', reason: false, focusKey: 'ov-rel-retry-' + m.id }) : null,
    locked() && (left.state === 'locked' || right.state === 'locked') ? lockedRow({ cls: 'ov-rstate', focusKey: 'ov-rel-unlock' }) : null,
  ].filter(Boolean) : [];
  return h('section.ov-rel', {},
    Picker(n),
    h('div.ov-stage' + (isM ? '' : '.is-visitor'), { 'aria-label': t('rel.stage', { name: selName }), role: 'region' },
      s('svg', { class: 'ov-rsvg', 'aria-hidden': 'true', focusable: 'false' }),
      h('div.ov-rgrid', {},
        isM ? column('in', left, { title: t('rel.usedBy'), selName, m, add }) : null,
        h('div.ov-rmid', {}, isM ? MachineHero(m) : VisitorHero(i), states.length ? h('div.ov-rstates', {}, states) : null),
        column('out', right, { title: t('rel.canUse'), selName, m }))));
}

export { RelView, relHash, relSel };
