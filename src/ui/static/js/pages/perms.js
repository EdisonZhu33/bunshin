import { capsuleBox } from '../components/capabilities.js';
import { openEdge } from '../components/edge-link.js';
import { errText, techDetails } from '../components/errors.js';
import { loadingNote, lockedRow, sk } from '../components/feedback.js';
import { avatar, deviceTile, masterTag, statusPill } from '../components/identity.js';
import { openDialog } from '../components/layers.js';
import { machinePicker } from '../components/machine-picker.js';
import { offlineRow, offlineText, refreshOne } from '../components/machine-status.js';
import { refreshBtn } from '../components/page-actions.js';
import { SELF } from '../core/constants.js';
import { loadOverview, reloadAccess } from '../core/data.js';
import { h } from '../core/dom.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { VM, accessWords, allMachines, collator, editable, entriesOf, identOf, isOff, machine, master, ovErrText, ovPending, selfPeer, stableDevices, summaryText } from '../core/model.js';
import { peerLabel } from '../core/permission-actions.js';
import { go } from '../core/router.js';
import { S, locked, ui, viewOnly } from '../core/state.js';

/* ---------- Permissions: pick a machine, see who can use it and what it can use (one row per relationship) ---------- */
const KIND = { master: 0, device: 1, outside: 2 };
const LEVEL = { full: 0, limited: 1, named: 2, readonly: 2, paused: 3, expired: 4, none: 5, unknown: 6 };
let lastSel = null;

/** The identity key of a machine when it acts as a visitor elsewhere (master = SELF). */
function identKeyOf(m) {
  if (m.self) return SELF;
  const i = VM.identities.find((x) => x.kind === 'device' && x.machineId === m.id);
  return i ? i.key : null;
}
/** Leading mark: a machine tile for the master and devices, a visitor avatar (glyph) for outside visitors. */
function lead(i, p) {
  const dev = (i.kind === 'device' || i.kind === 'master') && machine(i.machineId);
  return dev ? deviceTile(dev, 28, { title: false }) : avatar(i, 28, { paused: Boolean(p && p.suspended) });
}
/** One relationship row: mark, name, the access capsule (+ its one note), chevron. who / on: the two ends. */
function relRow(markEl, name, w, o) {
  return h('button.pp-row', { type: 'button', 'aria-label': t('ps.aria.row', { who: o.who, machine: o.on.name, summary: o.summary }), data: { focusKey: o.fk }, on: { click: o.open } },
    markEl,
    h('span.pp-name', { text: name, title: name }),
    capsuleBox(w),
    icon('chevron-right', 13, 'pp-chev'));
}
const grantRow = (p, on, markEl, name, who, fk) => relRow(markEl, name, accessWords(p, on), { who, on, fk, summary: summaryText(p, on), open: () => openEdge(on.id, p) });

/** Who can use `m`: every entry except the machine itself and, on the master, the master's own entry (shown once below). */
function incoming(m) {
  return (m.peers || []).filter((p) => !(m.self && p.who === SELF))
    .map((p) => ({ p, i: identOf(p), w: accessWords(p, m) }))
    .filter(({ i }) => !(i.kind === 'device' && i.machineId === m.id))
    .sort((a, b) => (KIND[a.i.kind] - KIND[b.i.kind]) || (a.i.kind === 'outside' ? (LEVEL[a.w.level] ?? 2) - (LEVEL[b.w.level] ?? 2) : 0) || collator.compare(peerLabel(a.p), peerLabel(b.p)))
    .map(({ p, i }) => {
      const name = i.kind === 'outside' ? peerLabel(p) : i.name;
      return grantRow(p, m, lead(i, p), name, name, `pp-in-${m.id}-${p.id}`);
    });
}
/** The master's entry on device d: its list, else (always readable, also while locked) d's own hello. */
function masterOn(d) {
  if (d.peers) return d.peers.find((p) => p.who === SELF) || null;
  return d.online && d.selfCaps ? selfPeer(d) : null;
}
/** What `m` can use. The master: every device in stable order, unknown when it can't be read (like Overview).
    A device: the entries its identity holds elsewhere. */
function outgoing(m) {
  if (m.self) {
    return stableDevices().map((d) => {
      const p = masterOn(d);
      if (p) return grantRow(p, d, deviceTile(d, 28, { title: false }), d.name, m.name, `pp-out-${m.id}-${d.id}`);
      if (d.peers) return null; // read, and the master is not on its list
      // Not readable (offline, error, or locked without hello): the dashed 未知 capsule, locked or not (same list length).
      const w = accessWords(Object.assign(selfPeer(d), { pseudo: false }), d);
      return relRow(deviceTile(d, 28, { title: false }), d.name, w, { who: m.name, on: d, fk: `pp-out-${m.id}-${d.id}`, summary: [w.word, w.note].filter(Boolean).join(' · '), open: () => openEdge(d.id, { who: SELF }) });
    }).filter(Boolean);
  }
  const key = identKeyOf(m);
  if (!key || locked()) return [];
  const order = [master(), ...stableDevices()].map((x) => x.id);
  return entriesOf(key).filter(({ m: on }) => on.id !== m.id)
    .sort((a, b) => order.indexOf(a.m.id) - order.indexOf(b.m.id))
    .map(({ m: on, p }) => grantRow(p, on, deviceTile(on, 28, { title: false }), on.name, m.name, `pp-out-${m.id}-${on.id}`));
}
function skRows(n) {
  return h('div.group.pp-group', { 'aria-busy': 'true' }, Array.from({ length: n }, () => h('div.pp-row.is-sk', { 'aria-hidden': 'true' }, sk(28, 28), sk(110, 13), sk(84, 24))), loadingNote());
}
/** A list with its heading (glyph + short words, no count) and an optional add row. */
function section(title, glyph, body, o = {}) {
  return h('div.pp-sec', {},
    h('div.pp-ghead.is-' + (glyph === 'arrow-in' ? 'in' : 'out'), {}, h('span.pp-ghead-ic', {}, icon(glyph, 13)), h('span', { text: title })),
    Array.isArray(body) ? h('div.group.pp-group', {},
      body.length ? body : h('div.pp-empty', { text: o.empty }),
      o.add ? h('button.pp-row.pp-add', { type: 'button', data: { focusKey: o.addKey }, on: { click: o.add } }, icon('plus', 16), h('span', { text: o.addLabel })) : null) : body,
    o.after || null);
}
/** A quiet row in a group: glyph, words (+ second line), one text action. Same look as the offline row. */
function stateRow(cls, ic, text, sub, act) {
  return h('div.staterow' + cls, { role: 'status' }, icon(ic, 15, 'staterow-ic'),
    h('span.staterow-main', {}, h('span.staterow-t', { text }), sub ? h('span.staterow-s', {}, sub) : null), act);
}
const retryAct = (m, fn) => h('button.textbtn.strong.staterow-act', { type: 'button', disabled: S.probing.has(m.id) || null, data: { focusKey: 'pp-retry' }, on: { click: fn || (() => refreshOne(m.id)) } }, t('btn.retry'));

function machineHead(m) {
  const helperOff = m.os === 'windows' && !m.virtual && m.online && !m.desktop.available;
  return h('div.pp-head', {},
    deviceTile(m, 40, { dot: true }),
    h('div.pp-head-main', {},
      h('div.pp-title', {}, h('h2', { text: m.name, title: m.name }), m.self ? masterTag() : null),
      h('div.pp-meta', {}, statusPill(m, true),
        isOff(m) && m.lastSeen ? h('span', { text: '· ' + fmt.rel(m.lastSeen) }) : null,
        helperOff ? h('span.pp-warn', {}, icon('warn', 12), h('span', { text: t('ps.helper.off') })) : null)));
}
function panelBody(m) {
  if (locked()) {
    // Others' entries need the admin key: one locked row, in "who can use it". What is known stays visible: the
    // master's own access to a device and, on the master, its access to every device (both from hello).
    const own = !m.self && masterOn(m);
    const ins = [own ? grantRow(own, m, deviceTile(master(), 28, { title: false }), master().name, master().name, `pp-in-${m.id}-self`) : null,
      lockedRow({ focusKey: 'unlock-perms' })].filter(Boolean);
    const outs = outgoing(m);
    return h('div.pp-cols' + (outs.length ? '' : '.is-one'), {},
      section(t('ps.in'), 'arrow-in', h('div.group.pp-group', {}, ins)),
      outs.length ? section(t('ps.out'), 'arrow-out', outs) : null);
  }
  const can = editable(m) && !viewOnly();
  const key = identKeyOf(m);
  let inner = null;
  if (!m.peers && (m.checking || ovPending() || (S.ovLoading && !m.ovError))) inner = skRows(3);
  else if (!m.peers && isOff(m)) inner = h('div.group.pp-group', {}, offlineRow(m, { focusKey: 'pp-retry' }));
  else if (!m.peers) {
    const e = m.ovError || (S.ovError ? { code: S.ovError.code } : { code: 'error' });
    const raw = (m.ovError && m.ovError.message) || (S.ovError && S.ovError.message) || '';
    const text = m.ovError ? ovErrText(m) : S.ovError ? errText(S.ovError, m.name) : t('err.failed');
    inner = h('div.group.pp-group', {}, stateRow('.is-warn', 'warn', text, raw && !['no_manage', 'timeout', 'unreachable'].includes(e.code) ? techDetails(raw) : null,
      retryAct(m, () => (S.ov ? reloadAccess(m.id) : loadOverview()))));
  }
  const outs = outgoing(m);
  const stale = m.peers && !editable(m)
    ? stateRow('.is-off.pp-stale', 'link-off', isOff(m) ? offlineText(m) : t('ps.stale.short'), m.staleAt ? t('ps.staleAt', { t: fmt.rel(m.staleAt) }) : null, retryAct(m))
    : null;
  return [
    stale,
    h('div.pp-cols', {},
      section(t('ps.in'), 'arrow-in', inner || incoming(m), {
        empty: t('ps.in.empty'), add: can ? () => openDialog({ type: 'grant', machine: m.id }) : null, addLabel: t('btn.grant'), addKey: 'pp-grant' }),
      section(t('ps.out'), 'arrow-out', outs, {
        empty: t('ps.out.empty'), add: key && !m.self && !viewOnly() && allMachines().some((x) => x.id !== m.id && editable(x) && !(x.peers || []).some((p) => p.who === key)) ? () => openDialog({ type: 'grant', pick: key }) : null, addLabel: t('ps.addOut'), addKey: 'pp-grant-out' }))];
}
function PermsPage() {
  const m = machine(ui.args[0]) || machine(lastSel) || master();
  lastSel = m.id;
  const all = allMachines();
  const online = all.filter((x) => x.online).length;
  return h('section.page.pp', {},
    h('div.phead.pp-phead', {},
      h('div.ttl', {}, h('h1', { text: t('perm.title') }),
        S.machinesAt || S.machinesError ? h('div.page-sub.num', {}, h('i.pp-sdot' + (online ? '' : '.is-off')), h('span', { text: t('ps.onlineOf', { a: online, b: all.length }) })) : null),
      h('div.acts', {}, refreshBtn())),
    machinePicker(m.id, (id) => go('#perms/' + id)),
    h('div.pp-panel', { role: 'tabpanel', 'aria-label': m.name }, machineHead(m), panelBody(m)));
}

export { PermsPage };
