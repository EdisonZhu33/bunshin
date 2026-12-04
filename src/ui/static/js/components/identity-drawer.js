import { lockedRow } from './feedback.js';
import { openDialog } from './layers.js';
import { accRow, group, ghead, kvRow, linkRow, sheet } from './machine-drawer.js';
import { GLYPHS, accessWords, allPaused, columns, freeFor, glyphLabel, glyphOf, machineTile, setGlyph, visitorAvatar } from './overview-access.js';
import { h } from '../core/dom.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { entriesOf, identity, machine } from '../core/model.js';
import { go, render } from '../core/router.js';
import { locked, ui, viewOnly } from '../core/state.js';

/** The visitor's mark, chosen here (moved out of the glance popover: review r2 design[17](2)). A row of glyph
    avatars; the chosen one is ringed. The choice is stored per browser (identity.js setVisitorGlyph). */
function glyphPicker(i) {
  const cur = glyphOf(i.key, i.name);
  const pick = (g) => { setGlyph(i.key, g); render(); };
  return h('div.ovs-glyphs', { role: 'radiogroup', 'aria-label': t('vis.icon') },
    GLYPHS.map((g) => h('button.ovs-glyph' + (g === cur ? '.is-on' : ''), { type: 'button', role: 'radio', 'aria-checked': String(g === cur), title: glyphLabel(g), 'aria-label': glyphLabel(g), data: { focusKey: 'who-glyph-' + g }, on: { click: () => pick(g) } },
      visitorAvatar(i, 32, { glyph: g }))));
}

/* ---------- the identity sheet (SPEC rev 3, 9.2 shell): who someone is, and what they can use ---------- */
function WhoDrawer(d) {
  const i = identity(d.id);
  const order = columns().map((m) => m.id);
  const entries = entriesOf(i.key).sort((a, b) => order.indexOf(a.m.id) - order.indexOf(b.m.id));
  const rest = freeFor(i); // machines it could still be added to (reachable, no entry yet, not its own)
  const ids = i.ids && i.ids.length ? i.ids : [i.id];
  const own = i.kind === 'device' ? machine(i.machineId) : null;
  const seeLogs = () => { ui.log.who = i.key; ui.log.machine = 'all'; ui.drawer = null; go('#logs'); };
  const keyRow = (label, has) => h('div.ovs-row', {}, h('span.ovs-k', { text: label }), has ? h('span.ovs-v.ovs-ok', {}, icon('check', 15)) : h('span.ovs-v', { text: t('key.none') }));
  const hero = h('div.ovs-hero', {}, own ? machineTile(own, 56) : visitorAvatar(i, 56, { paused: allPaused(i.key) }),
    h('div.ovs-name', { text: i.name }),
    h('div.ovs-sub', {}, h('span', { text: i.kind === 'device' ? t('role.device') : t('rel.role.visitor') })));
  let access;
  if (locked()) {
    access = group(lockedRow({ focusKey: 'unlock-drawer' }));
  } else {
    const rows = entries.map(({ m, p }) => accRow({ lead: machineTile(m, 24, { dot: false }), name: m.name, who: i.name, on: m, p, w: accessWords(p, m), fk: 'who-on-' + m.id }));
    access = group(...(rows.length ? rows : [h('div.ovs-row', {}, h('span.ovs-k.is-dim', { text: t('mx.visitor.none', { id: i.id }) }))]),
      rest.length && !viewOnly() ? h('button.ovs-row.has-lead.is-link', { type: 'button', data: { focusKey: 'who-more' }, on: { click: () => openDialog({ type: 'grant', pick: i.key, machine: rest[0].id, needMachine: true }) } }, h('span.ovs-ic.is-link', {}, icon('plus', 16)), h('span.ovs-k', { text: t('who.giveMore') })) : null);
  }
  return sheet({ key: 'who-' + i.key, cls: 'drawer-who.ov-sheet', title: i.name, body: [
    hero,
    ghead(t('rel.canUse')), access,
    own ? null : [ghead(t('vis.icon')), group(glyphPicker(i))],
    ghead(t('sheet.keys')),
    group(kvRow(t('who.id'), ids.join(' · '), true), kvRow(t('who.lastActive'), i.lastActive ? fmt.rel(i.lastActive) : t('who.never')), keyRow(t('key.ai'), i.keys.ai), keyRow(t('key.admin'), i.keys.admin)),
    h('div.ovs-note', { text: i.kind === 'device' ? (i.kindBy === 'id' ? t('who.byId', { name: i.name }) : '') : t('who.note') }),
    locked() ? null : [h('div.ovs-gap'), group(linkRow('logs', t('who.seeLogs'), seeLogs, { fk: 'who-logs' }))],
  ] });
}

export { WhoDrawer };
