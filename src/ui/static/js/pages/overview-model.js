import { openEdge } from '../components/edge-link.js';
import { accessWords, byName, columns, deviceIdent, dur, identName, levelRank, nodeOf, stableDevices, unknownWords } from '../components/overview-access.js';
import { DAY, SELF, now } from '../core/constants.js';
import { t } from '../core/i18n.js';
import { entriesOf, identOf, isOff, master, noOthers, ovPending, selfPeer, summarize, warningsOf } from '../core/model.js';
import { render } from '../core/router.js';
import { locked, ui } from '../core/state.js';
import { ls } from '../core/storage.js';

/* ---------- Overview: who can use what, as rows (SPEC rev 3, 5.3 and 5.4) ---------- */
const noneWords = () => ({ word: t('acc.none'), tone: 'none', caps: [], level: 'none' });
const fullManage = (p, m, w) => w.level === 'full' && summarize(p, m).manage;

/** The master's entry on a machine: from its list, or (always readable) from the machine's own hello. */
function masterEntry(m) {
  if (m.peers) return m.peers.find((p) => p.who === SELF) || null;
  if (m.online && m.selfCaps && !m.self) return selfPeer(m);
  return null;
}
/** Words for the master's access to `m`: none when its list has no entry, unknown when nothing is known. */
function masterWords(m) {
  const p = masterEntry(m);
  if (p) return { p, w: accessWords(p, m) };
  return { p: null, w: m.peers ? noneWords() : unknownWords(m) };
}

/** "Who can use it": one row per entry on `m`, except the machine itself, and except the master when it
    has full control with manage (the hero says that once; `o.all` keeps it). state: ok | pending | unknown | locked. */
function incoming(m, o = {}) {
  if (!m.peers) {
    if (locked()) return { rows: [], state: 'locked' };
    if (!isOff(m) && (ovPending() || m.checking)) return { rows: [], state: 'pending' };
    return { rows: [], state: 'unknown', w: unknownWords(m) };
  }
  const self = 'm:' + m.id;
  const order = stableDevices().map((d) => 'm:' + d.id);
  const rows = [];
  for (const p of m.peers) {
    const i = identOf(p);
    const node = nodeOf(i);
    if (node === self) continue;
    const w = accessWords(p, m);
    if (p.who === SELF) {
      if (fullManage(p, m, w)) { if (!o.all) continue; } else Object.assign(w, { note: t('attn.noManage'), noteWarn: true, noteTone: 'warn', noteGlyph: null, noteSoon: false });
      rows.push({ i, p, m, w, node, kind: 0 });
    } else rows.push({ i, p, m, w, node, kind: i.kind === 'device' ? 1 : 2 });
  }
  rows.sort((a, b) => (a.kind - b.kind) || (a.kind === 1 ? order.indexOf(a.node) - order.indexOf(b.node) : (levelRank(a.w) - levelRank(b.w)) || byName(identName(a.i), identName(b.i))));
  return { rows, state: 'ok' };
}
/** "Can use": the grants machine `m` holds on other machines (registered devices only; the master's are in the hero). */
function outgoing(m) {
  const me = deviceIdent(m);
  if (!me || m.self) return [];
  const order = columns().map((x) => x.id);
  return entriesOf(me.key).filter((e) => e.m.id !== m.id)
    .map((e) => ({ i: me, target: e.m, p: e.p, m: e.m, w: accessWords(e.p, e.m), node: 'm:' + e.m.id }))
    .sort((a, b) => order.indexOf(a.target.id) - order.indexOf(b.target.id));
}
/* ---------- focus (SPEC 5.4): pinned on one node, shared by cards and table ---------- */
function setFocus(node) {
  ui.focus = node && ui.focus !== node ? node : null;
  if (ui.focus) ls.set('bunshin.hint.focus', '1');
  render();
}
/* ---------- attention (SPEC 5.7) ---------- */
const join = (c) => t('cap.' + c + '.join');
function attentionItems() {
  const out = [];
  const toMachine = (m) => () => { location.hash = '#machines/' + m.id; };
  for (const m of columns()) for (const w of warningsOf(m)) out.push({ ic: 'warn', subject: m.name, reason: w.short, go: toMachine(m), rank: w.tone === 'danger' ? 0 : 2, key: 'w-' + m.id + '-' + w.code });
  if (!noOthers()) {
    for (const m of columns()) for (const p of m.peers || []) {
      const i = identOf(p);
      if (nodeOf(i) === 'm:' + m.id) continue;
      const sum = summarize(p, m);
      const subject = identName(i) + ' → ' + m.name;
      const key = m.id + '-' + (p.id || p.who);
      if (sum.soonest && sum.soonest.at - now() < DAY) {
        const left = dur(sum.soonest.at - now());
        out.push({ ic: 'clock', subject, reason: sum.soonest.cap ? t('attn.capEnds', { cap: join(sum.soonest.cap), t: left }) : t('attn.ends', { t: left }), go: () => openEdge(m.id, p), rank: 1, at: sum.soonest.at, key: 'e-' + key });
      }
      if (sum.askUseless && m.os === 'windows') out.push({ ic: 'warn', subject, reason: t('attn.helperAsk', { cap: join(sum.askCaps[0]) }), go: () => openEdge(m.id, p), rank: 2, key: 'a-' + key });
    }
  }
  for (const d of stableDevices()) {
    const p = masterEntry(d);
    if (!p && !d.peers) continue;
    const w = p ? accessWords(p, d) : noneWords();
    if (!p || !fullManage(p, d, w)) out.push({ ic: 'warn', subject: master().name + ' → ' + d.name, reason: t('attn.noManage'), go: toMachine(d), rank: 2, key: 'm-' + d.id });
  }
  if (!locked()) for (const m of columns()) if (m.online && m.ovError) out.push({ ic: 'question', subject: m.name, reason: t('note.unread'), go: toMachine(m), rank: 3, key: 'u-' + m.id });
  return out.sort((a, b) => (a.rank - b.rank) || ((a.at || 0) - (b.at || 0)));
}

export { attentionItems, incoming, masterEntry, masterWords, noneWords, outgoing, setFocus };
