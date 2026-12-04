import { h } from '../core/dom.js';
import { fmt, t } from '../core/i18n.js';
import { VISITOR_GLYPHS, crownIcon, devGlyph, icon } from '../core/icons.js';
import { isOff, lastSeenText } from '../core/model.js';
import { ls } from '../core/storage.js';

/* ---------- identity marks (SPEC rev 3, 2.1 and 3) ----------
   Shape encodes the role: rounded square = a machine this master manages (accent + crown for the master),
   circle = an outside visitor (pastel tint with a glyph or the initial). */
const TINTS = ['blue', 'mint', 'peach', 'lilac', 'sand', 'rose'];
const SIZES = [20, 24, 28, 32, 36, 40, 48, 56];
const sizeCls = (size) => (SIZES.includes(size) ? '.s' + size : '');
const glyphSize = (size) => (size <= 20 ? 12 : size <= 24 ? 14 : size <= 28 ? 16 : size <= 40 ? 20 : size <= 48 ? 22 : 28);
function initial(name) { return (Array.from(String(name).trim())[0] || '?').toUpperCase(); }
const hashOf = (str) => { let x = 0; for (const ch of String(str)) x = (x * 31 + ch.codePointAt(0)) >>> 0; return x; };
/** Stable pastel for an identity (hash of its key). */
const tintOf = (key) => TINTS[hashOf(key) % TINTS.length];

/* Visitor glyphs (review r2 design.problems[12]): a visitor wears a glyph, not a letter, by default.
   A device word in its name picks that device (笔记本 / laptop → laptop, 手机 / phone → phone, 服务器 / server →
   server, 电脑 / PC / desktop → monitor); any other outside visitor holds an AI key only, so it is an AI host
   (sparkle). A choice made in the visitor popover wins: localStorage['bunshin.visitor.glyph'] = { [identityKey]: name }
   ('letter' = the initial). */
const AUTO_GLYPHS = [
  [/笔记本|laptop|notebook|macbook/i, 'vis-laptop'],
  [/手机|平板|phone|android|ipad|tablet/i, 'vis-phone'],
  [/服务器|server|\bnas\b|\bsrv\b/i, 'vis-server'],
  [/电脑|台式|主机|desktop|\bpc\b|workstation|imac/i, 'vis-desktop'],
];
/** The automatic glyph for a visitor name. */
const autoGlyph = (name) => { for (const [re, g] of AUTO_GLYPHS) if (re.test(String(name || ''))) return g; return 'vis-ai'; };
function glyphMap() { try { return JSON.parse(ls.get('bunshin.visitor.glyph') || '{}') || {}; } catch (e) { return {}; } }
/** The glyph a visitor wears: its stored choice, else autoGlyph(name). */
const visitorGlyph = (key, name) => { const g = glyphMap()[key]; return VISITOR_GLYPHS.includes(g) ? g : autoGlyph(name); };
/** Store a visitor's glyph choice (name from VISITOR_GLYPHS, 'letter' included); null / 'auto' forgets it. */
function setVisitorGlyph(key, name) {
  const map = glyphMap();
  if (!name || name === 'auto') delete map[key]; else map[key] = name;
  ls.set('bunshin.visitor.glyph', JSON.stringify(map));
}

/** A machine's icon tile: device glyph, crown badge on the master, status dot (o.dot) at the bottom-right.
    o: { dot: true|false, master: bool (defaults to m.self), cls } */
function deviceTile(m, size = 36, o = {}) {
  const master = o.master === undefined ? Boolean(m.self) : o.master;
  const off = isOff(m);
  const dot = o.dot ? h('i.tdot' + (m.checking ? '.wait' : off ? '.off' : ''), { 'aria-hidden': 'true' }) : null;
  return h('span.itile' + sizeCls(size) + (master ? '.is-master' : '') + (off && !master ? '.is-off' : '') + (o.cls ? '.' + o.cls : ''), {
    css: SIZES.includes(size) ? null : { width: size + 'px', height: size + 'px' }, title: o.title === false ? null : t('os.' + m.os),
  }, icon(devGlyph(m.os), glyphSize(size)), master ? h('span.crown', { 'aria-hidden': 'true' }, crownIcon(size >= 36 ? 11 : 9)) : null, dot);
}
/** Round-1 signature kept: osTile(m, size). Now the same tile as deviceTile (crown on the master, no dot). */
function osTile(m, size = 32, o) { return deviceTile(m, size, o || {}); }
/** An identity's mark: THE avatar for every page. master = accent tile with crown; device = grey tile with its OS
    glyph; outside visitor = pastel circle (tintOf(key), the same tint everywhere) with its glyph (visitorGlyph) or
    initial. o: { paused (grey + pause badge), glyph (force one) }. Sizes 20 24 28 32 36 40 48 56. */
function avatar(ident, size = 18, o = {}) {
  if (ident.kind === 'master' || ident.kind === 'device') {
    const m = { os: ident.os || 'unknown', self: ident.kind === 'master', online: true, checking: false };
    return deviceTile(m, size, { title: false });
  }
  const g = o.glyph || visitorGlyph(ident.key || ident.id, ident.name);
  const css = SIZES.includes(size) ? null : { '--av': size + 'px' };
  return h('span.av' + sizeCls(size) + (o.paused ? '.is-paused' : '.tint-' + tintOf(ident.key || ident.id)), { css, 'aria-hidden': 'true' },
    g === 'letter' ? h('span', { text: initial(ident.name) }) : icon(g, glyphSize(size)),
    o.paused ? h('span.pbadge', {}, icon('pause', 9)) : null);
}
/** Dot plus word, never colour alone (SPEC 2.4): "● 在线 · 12 ms", "○ 离线 · 3 天前", "○ 检查中…". */
function statusPill(m, withMs, o = {}) {
  const pill = o.pill ? '.is-pill' : '';
  if (m.checking) return h('span.st.st-wait' + pill, {}, h('i.dot'), h('span', { text: t('status.checking') }));
  if (m.online) return h('span.st.st-on' + pill, {}, h('i.dot'), h('span', { text: t('status.online') }), withMs && m.ms ? h('span.st-ms', { text: '· ' + fmt.num(m.ms) + ' ms' }) : null);
  return h('span.st.st-off' + pill, { title: lastSeenText(m) }, h('i.dot'), h('span', { text: t('status.offline') }));
}
/** The master badge: "主控 · 本机" / "Master · This computer" (the one wording, role.masterThis). */
const masterTag = () => h('span.badge', {}, h('span', { text: t('role.masterThis') }));
const masterMini = () => h('span.badge', { text: t('role.master') });

export { autoGlyph, avatar, deviceTile, initial, masterMini, masterTag, osTile, setVisitorGlyph, statusPill, tintOf, visitorGlyph };
