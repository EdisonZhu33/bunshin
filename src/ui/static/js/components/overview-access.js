import { DAY, SELF, now } from '../core/constants.js';
import { h, s } from '../core/dom.js';
import { fmt, t } from '../core/i18n.js';
import { VISITOR_GLYPHS, crownIcon, devGlyph, icon } from '../core/icons.js';
import { VM, accessWords as coreWords, allMachines, editable, entriesOf, expired, isOff, machine, master, stableDevices, whoName } from '../core/model.js';
import { metricsOf } from './machine-status.js';
import { avatar, setVisitorGlyph, visitorGlyph } from './identity.js';

/* ---------- Overview building blocks (SPEC rev 3, sections 2 and 3) ----------
   The words come from the shared accessWords() in core/model.js; this module adds what the Overview
   needs around them: machine tiles, visitor avatars and node ids. */

/* Overview-only glyphs, same family (24 grid, 1.5 stroke): 'ov-rel' = a hub with one link in and two out. */
const OV_ICONS = {
  'ov-rel': [['rect', { x: 9, y: 9, width: 6, height: 6, rx: 1.5 }], ['circle', { cx: 4, cy: 12, r: 2 }], ['circle', { cx: 20, cy: 5.5, r: 2 }], ['circle', { cx: 20, cy: 18.5, r: 2 }],
    ['path', { d: 'M6 12h3M15 11c2 0 2.2-5.5 3-5.5M15 13c2 0 2.2 5.5 3 5.5' }]],
};
function ovIcon(name, size = 16, cls) {
  if (!OV_ICONS[name]) return icon(name, size, cls);
  const el = icon('info', size, cls);
  el.replaceChildren(...OV_ICONS[name].map(([tag, at]) => s(tag, at)));
  return el;
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byName = (a, b) => collator.compare(a, b);
/** Machines in table / card order: the master, then registered devices by name (SPEC 5.3.1). */
const columns = () => [master(), ...stableDevices()];

/* ---------- nodes: one id per thing that can be focused ---------- */
/** "m:<machine id>" for machines (the master and registered devices), "w:<identity key>" for outside visitors. */
function nodeOf(i) {
  if (!i) return null;
  if (i.kind === 'master' || i.key === SELF) return 'm:' + master().id;
  if (i.kind === 'device' && i.machineId) return 'm:' + i.machineId;
  return 'w:' + i.key;
}
/** The identity a machine uses when it acts on other machines (null when it has none yet). */
const deviceIdent = (m) => (m.self ? VM.idents.get(SELF) : VM.identities.find((i) => i.kind === 'device' && i.machineId === m.id) || null);

/* ---------- words (SPEC 2.2) ---------- */
/** "5 小时" / "3 天": how long from now. */
const dur = (ms) => fmt.span(Math.max(60000, ms));
/** Words for an access that can't be read: offline, unreachable or not readable. */
function unknownWords(m) {
  const why = m.checking ? 'status.checking' : isOff(m) ? 'note.offline' : m.ovError && m.ovError.code === 'unreachable' ? 'note.unreach' : 'note.unread';
  return { word: t('acc.unknown'), tone: 'unknown', glyph: 'question', note: t(why), caps: [], level: 'unknown', unknown: true };
}
/** The shared words for entry `p` on machine `m` (null p: unknown). A cached list of an offline machine
    still shows its words (SPEC 5.5.2 "stale"). */
function accessWords(p, m) {
  if (!p) return unknownWords(m);
  const w = coreWords(p, m.online || !m.peers ? m : Object.assign({}, m, { online: true }));
  if (w.tone === 'unknown') w.unknown = true;
  w.noteSoon = w.noteTone === 'soon';
  w.named = (w.capGlyphs || []).map((g) => g.replace(/^cap-/, ''));
  // the note is a capability's own expiry: show it with a clock
  if (w.note && w.caps.some((c) => c.until && c.until > now() && c.until - now() < 7 * DAY && c.mode !== 'deny')) w.noteGlyph = 'clock';
  return w;
}
/** word · time · note, for aria labels, tooltips and lists. */
const summaryText = (w) => [w.word, w.time && w.time.text, w.note].filter(Boolean).join(' · ');
const RANK = { full: 0, limited: 1, named: 2, readonly: 2, paused: 3, expired: 4, none: 5, unknown: 6 };
const levelRank = (w) => RANK[w.level] ?? 2;

/* ---------- labelled micro-gauges: the relationship hero and the machine sheet ---------- */
const GAUGE_LABEL = { cpu: 'rel.g.cpu', mem: 'rel.g.mem', disk: 'rel.g.disk', gpu: 'rel.g.gpu' };
/** Up to 4 bars with a one-word caption under each; the value is in the tooltip. Null when offline or no data. */
function labelGauges(m) {
  if (!m.online) return null;
  const list = metricsOf(m);
  if (!list.length) return null;
  return h('div.ov-rgauges', {}, list.map((x) => h('span.ov-rg' + (x.hot ? '.is-hot' : ''), { role: 'img', 'aria-label': x.tip, data: { tip: x.tip } },
    h('span.ov-rg-bar', {}, h('i', { css: { '--w': x.pct + '%' } })), h('span.ov-rg-l', { text: t(GAUGE_LABEL[x.key]) }))));
}

/* ---------- tiles and avatars (SPEC 2.1, 3) ---------- */
const GLYPH_SIZE = { 20: 12, 24: 14, 28: 16, 32: 18, 36: 20, 40: 20, 48: 24, 56: 28 };
/** Rounded square = a machine of this master. The master: accent tile with a crown. `o.dot`: status dot. */
function machineTile(m, size = 36, o = {}) {
  const dot = o.dot !== false && size >= 24;
  const state = m.checking ? '.is-wait' : isOff(m) ? '.is-off' : '';
  return h('span.ov-tile.s' + size + (m.self ? '.is-master' : '') + (isOff(m) ? '.is-off' : ''), { title: o.title || null },
    icon(devGlyph(m.os), GLYPH_SIZE[size] || 20),
    m.self ? h('span.ov-crown', {}, crownIcon(size >= 40 ? 11 : 8)) : null,
    dot ? h('i.ov-dot' + state) : null);
}
/** Glyph names a visitor can wear (shared with the icon table): 'letter', 'vis-ai', ..., 'user'. */
const GLYPHS = VISITOR_GLYPHS;
const GLYPH_LABEL = { letter: 'letter', 'vis-ai': 'ai', 'vis-laptop': 'laptop', 'vis-desktop': 'desktop', 'vis-server': 'server', 'vis-phone': 'phone', user: 'person' };
const glyphLabel = (g) => t('vis.glyph.' + (GLYPH_LABEL[g] || 'letter'));
/* The glyph, its store and the tint are foundation's (identity.js: visitorGlyph / setVisitorGlyph / tintOf), so every
   page shows the same mark: a glyph by default (sparkle for an AI host), the letter only when chosen. */
/** The glyph a visitor wears. Pass the name too: without a stored choice the glyph comes from it. */
const glyphOf = (key, name) => visitorGlyph(key, name === undefined ? (VM.idents.get(key) || {}).name : name);
const setGlyph = (key, g) => setVisitorGlyph(key, g);
/** Circle = outside: foundation's avatar() (pastel tint + glyph; paused: grey plus a pause badge). */
function visitorAvatar(i, size = 28, o = {}) {
  return avatar({ kind: 'visitor', key: i.key, id: i.id, name: i.name }, size, { paused: o.paused, glyph: o.glyph });
}
/** Every entry of this outside identity is paused (or expired). */
const allPaused = (key) => { const e = entriesOf(key); return e.length > 0 && e.every(({ p }) => p.suspended || expired(p.expires)); };
/** The leading mark of a row: machine tile for the master and registered devices, avatar for visitors. */
function leadOf(i, size = 20) {
  if (i.kind === 'master' || i.key === SELF) return machineTile(master(), size, { dot: false });
  if (i.kind === 'device') { const m = machine(i.machineId); if (m) return machineTile(m, size, { dot: false }); }
  return visitorAvatar(i, size, { paused: allPaused(i.key) });
}
/** Machines this identity could still be added to: reachable (editable), no entry for it yet, not its own machine.
    Empty: the "Add to another device" links are hidden (nothing left to add; review r2 QA). */
const freeFor = (i) => allMachines().filter((m) => editable(m) && !(m.peers || []).some((p) => p.who === i.key) && m.id !== i.machineId);
const identName = (i) => (i.kind === 'master' || i.key === SELF ? master().name : whoName(i));

export {
  GLYPHS, accessWords, allPaused, byName, columns, deviceIdent, dur, freeFor, glyphLabel, glyphOf, identName, labelGauges, leadOf, levelRank,
  machineTile, nodeOf, ovIcon, setGlyph, stableDevices, summaryText, unknownWords, visitorAvatar,
};
