import { drawerSheet } from './drawer-shell.js';
import { openEdge } from './edge-link.js';
import { lockedRow, sk } from './feedback.js';
import { openDialog, renderLayer } from './layers.js';
import { offlineRow, refreshOne, versionText } from './machine-status.js';
import { accessWords, allPaused, labelGauges, machineTile, unknownWords, visitorAvatar } from './overview-access.js';
import { isDefaultNotes, plainNotes } from './devices-notes.js';
import { accessRow } from './relationship-row.js';
import { incoming } from '../pages/overview-model.js';
import { SELF } from '../core/constants.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { needUnlock } from '../core/lock.js';
import { VM, devices, editable, entriesOf, identOf, identity, isOff, machine, master, ovErrText, selfPeer, warningsOf } from '../core/model.js';
import { peerLabel } from '../core/permission-actions.js';
import { go } from '../core/router.js';
import { S, locked, ui, viewOnly } from '../core/state.js';

/* notes for the AI: the same plain-text rules as the Devices page (devices-notes.js), so the two never drift */

/* ---------- the machine sheet (SPEC rev 3, 9.2 shell): header with a centred title, a hero, inset groups ---------- */
const ghead = (text) => h('div.ovs-ghead', { text });
/** The access lanes' heading, as on Devices, Permissions and Relationships: icon chip plus indigo (in) / blue (out). */
const laneHead = (dir, text) => h('div.ovs-ghead.pp-ghead.is-' + dir, {}, h('span.pp-ghead-ic', {}, icon(dir === 'in' ? 'arrow-in' : 'arrow-out', 13)), h('span', { text }));
/* .group too, so foundation rows (accessRow, lockedRow, offlineRow) sit in it plainly */
const group = (...rows) => h('div.ovs-group.group', {}, rows);
const kvRow = (k, v, mono) => h('div.ovs-row', {}, h('span.ovs-k', { text: k }), h('span.ovs-v' + (mono ? '.mono' : ''), { text: v, title: v }));
/** A tappable row: icon, label, optional value, chevron. */
function linkRow(ic, label, onClick, o = {}) {
  return h('button.ovs-row.has-lead' + (o.danger ? '.is-danger-l' : ''), { type: 'button', disabled: o.disabled || null, title: o.title || null, data: { focusKey: o.fk || null }, on: { click: onClick } },
    h('span.ovs-ic' + (o.danger ? '.is-danger' : ''), {}, icon(ic, 16)), h('span.ovs-k', { text: label }), o.value ? h('span.ovs-v', { text: o.value }) : null, o.danger ? null : icon('chevron-right', 13, 'ov-chev'));
}
/** THE sheet (foundation drawerSheet): left action · centred name · 完成 / Done. The name takes the first focus. */
function sheet(o) {
  return drawerSheet({ key: o.key, cls: o.cls, left: o.left || null, done: true, body: o.body,
    titleNode: h('h2.stitle', { id: 'drawer-title', tabindex: '-1', data: { autofocus: '1' }, text: o.title, title: o.title }) });
}
/** One access row in a sheet: THE access row (relationship-row.js) with a 24 px mark; opens exactly that direction. */
function accRow(o) {
  const w = o.w;
  return accessRow({ lead: o.lead, name: o.name, words: w, chevron: Boolean(o.p), fk: o.fk,
    aria: t('rel.aria', { who: o.who, machine: o.on.name, s: [w.word, w.time && w.time.text, w.note].filter(Boolean).join(' · ') }),
    onClick: o.p ? () => openEdge(o.on.id, o.p) : null });
}
const leadOf = (i, size = 24) => (i.kind === 'master' || i.key === SELF ? machineTile(master(), size, { dot: false })
  : i.kind === 'device' && machine(i.machineId) ? machineTile(machine(i.machineId), size, { dot: false }) : visitorAvatar(i, size, { paused: allPaused(i.key) }));

function MachineDrawer(d) {
  const m = machine(d.id);
  if (!m) return null;
  const leave = (hash) => { ui.drawer = null; go(hash); };
  const on = m.online;
  const key = 'machine-' + m.id;
  const refresh = m.virtual ? null : { label: S.probing.has(m.id) ? t('status.checking') : t('btn.refresh'), busy: S.probing.has(m.id), onClick: () => refreshOne(m.id), focusKey: 'drawer-refresh' };
  const off = isOff(m) && !m.virtual && !m.checking;
  const status = m.checking ? t('status.checking') : off ? null : t('status.online');
  const hero = h('div.ovs-hero', {}, machineTile(m, 56),
    h('div.ovs-name', { text: m.name }),
    h('div.ovs-sub', {}, h('span', { text: [m.self ? t('role.masterThis') : t('role.device'), t('os.' + m.os), status].filter(Boolean).join(' · ') })),
    labelGauges(m));

  // problems first: THE offline row (grey, with Retry; never red), then warnings as rows with a tinted icon
  const warns = warningsOf(m);
  const problems = [];
  if (off) problems.push(offlineRow(m, { retry: false, focusKey: 'dd-retry' }));
  for (const w of warns) problems.push(h('div.ovs-row.has-lead', {}, h('span.ovs-ic.is-warn', {}, icon('warn', 16)), h('span.ovs-k', { text: w.text })));

  const helper = m.os !== 'windows' ? t('fact.helper.na') : m.desktop.available ? (m.desktop.user ? t('fact.helper.on', { user: m.desktop.user }) : t('fact.helper.running')) : t('fact.helper.off');
  const conn = [m.id ? kvRow(t('sheet.id'), m.id, true) : null, m.route ? kvRow(t('fact.conn'), m.route, true) : null, m.version ? kvRow(t('fact.version'), versionText(m), true) : null, on ? kvRow(t('fact.helper'), helper) : null].filter(Boolean);

  // who can use it (each row opens exactly that direction)
  const rowOf = (p, fk) => { const i = identOf(p); const name = p.who === SELF ? master().name : peerLabel(p); return accRow({ lead: leadOf(i), name, who: name, on: m, p, w: accessWords(p, m), fk }); };
  let who;
  if (m.virtual) who = null;
  else if (!on && !m.peers) {
    // offline: the master's access is unknown (dotted 未知 in the Relationships view); the row above says why
    who = m.self ? [] : [accRow({ lead: leadOf(identity(SELF)), name: master().name, who: master().name, on: m, p: null, w: unknownWords(m), fk: 'dd-self' })];
    if (locked()) who.push(lockedRow({ focusKey: 'dd-unlock' }));
  } else if (locked()) {
    who = [m.self || !m.selfCaps ? null : rowOf(selfPeer(m), 'dd-self'), lockedRow({ focusKey: 'dd-unlock' })];
  } else if (!m.peers) {
    who = [m.ovError ? h('div.ovs-row.has-lead', {}, h('span.ovs-ic.is-warn', {}, icon('warn', 16)), h('span.ovs-k', { text: ovErrText(m) }))
      : h('div.ovs-busy', { 'aria-busy': 'true' }, sk('70%', 14), sk('50%', 14))];
  } else {
    // the same order and words as Relationships and Devices: the master, devices, then visitors (overview-model incoming())
    who = incoming(m, { all: true }).rows.map((r) => { const name = r.p.who === SELF ? master().name : peerLabel(r.p); return accRow({ lead: leadOf(r.i), name, who: name, on: m, p: r.p, w: r.w, fk: 'dd-who-' + r.p.id }); });
    if (!who.length) who = [h('div.ovs-row', {}, h('span.ovs-k.is-dim', { text: t('rel.emptyIn') }))];
  }
  const grant = !m.virtual && !locked() && editable(m) && !viewOnly()
    ? h('button.ovs-row.has-lead.is-link', { type: 'button', data: { focusKey: 'dd-grant' }, on: { click: () => openDialog({ type: 'grant', machine: m.id }) } }, h('span.ovs-ic.is-link', {}, icon('plus', 16)), h('span.ovs-k', { text: t('btn.grant') }))
    : null;

  // what this machine itself can use elsewhere: for the master, known even while locked (from each device's hello)
  const me = m.self ? identity(SELF) : VM.identities.find((i) => i.kind === 'device' && i.machineId === m.id);
  let reach = [];
  if (m.self && locked()) reach = devices().filter((x) => x.online && x.selfCaps).map((x) => ({ m: x, p: selfPeer(x) }));
  else if (me && !locked()) reach = entriesOf(me.key).filter((e) => e.m.id !== m.id);
  const reachRows = reach.map((e) => accRow({ lead: machineTile(e.m, 24, { dot: false }), name: e.m.name, who: m.name, on: e.m, p: e.p, w: accessWords(e.p, e.m), fk: 'dd-reach-' + e.m.id }));

  const notes = plainNotes(m.notes || '');
  const lines = notes.split('\n');
  const isDefault = isDefaultNotes(m.notes || '');
  const open = () => { ui.notesOpen = true; renderLayer(); };
  // plain text, no Markdown syntax; the gate's default (English, for the AI) is one short row until asked for (QA r2, review [17](5))
  const notesBox = m.notes === null ? null : [
    ghead(t('set.notes')),
    group(!notes ? h('div.ovs-row', {}, h('span.ovs-k.is-dim', { text: t('set.notes.empty') }))
      : isDefault && !ui.notesOpen ? h('button.ovs-row', { 'aria-expanded': 'false', type: 'button', data: { focusKey: 'dd-notes-all' }, on: { click: open } }, h('span.ovs-k', { text: t('dd.notes.default') }), h('span.ovs-v', { text: t('btn.showAll') }), icon('chevron-down', 13, 'ov-chev'))
        : h('div.ovs-notes', { lang: isDefault ? 'en' : null, text: ui.notesOpen ? notes : lines.slice(0, 12).join('\n') }),
      notes && !isDefault && lines.length > 12 && !ui.notesOpen ? h('button.ovs-row.is-link', { type: 'button', data: { focusKey: 'dd-notes-all' }, on: { click: open } }, h('span.ovs-k', { text: t('btn.showAll') })) : null,
      linkRow('pencil', t('btn.edit'), () => leave('#machines/' + encodeURIComponent(m.id)), { fk: 'dd-notes-edit' }))];

  const actions = m.virtual ? null : [
    ghead(t('sheet.more')),
    group(linkRow('perms', t('btn.perms'), () => leave('#perms/' + encodeURIComponent(m.id)), { disabled: !on, fk: 'dd-perms' }),
      linkRow('logs', t('btn.logs'), () => leave('#logs/' + encodeURIComponent(m.id)), { disabled: !on, fk: 'dd-logs' }),
      S.fwdAvailable ? linkRow('cap-forward', t('dev.fwd'), () => openDialog({ type: 'fwd', machine: m.id }), { disabled: !on, fk: 'dd-fwd' }) : null,
      linkRow('external', t('sheet.openDevice'), () => leave('#machines/' + encodeURIComponent(m.id)), { fk: 'dd-open' })),
    h('div.ovs-gap'),
    group(h('button.ovs-row.is-danger', { type: 'button', disabled: !on || viewOnly() || null, title: on ? t('btn.disconnect') : t('dd.cantDisconnect'), data: { focusKey: 'dd-disc' }, on: { click: () => needUnlock(() => openDialog({ type: 'disconnect', machine: m.id })) } }, t('dd.disconnect')),
      m.self ? null : h('button.ovs-row.is-danger', { type: 'button', title: t('btn.removeFromList'), data: { focusKey: 'dd-rm' }, on: { click: () => openDialog({ type: 'removeDevice', machine: m.id }) } }, t('btn.remove')))];

  return sheet({ key, cls: 'drawer-machine.ov-sheet', title: m.name, left: refresh, body: [
    hero,
    problems.length ? group(...problems) : null,
    who ? [laneHead('in', t('rel.usedBy')), group(...who, grant)] : null,
    reachRows.length ? [laneHead('out', t('rel.canUse')), group(...reachRows)] : null,
    conn.length ? [ghead(t('sheet.conn')), group(...conn)] : null,
    notesBox,
    actions,
  ] });
}

export { MachineDrawer, accRow, group, ghead, kvRow, leadOf, linkRow, sheet };
