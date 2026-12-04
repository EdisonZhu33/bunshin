import { h } from '../core/dom.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { accessWords, identOf, summaryText, whoName } from '../core/model.js';

/* ---------- THE access capsule (SPEC rev 3, 2.3; review r2 design.problems[2]) ----------
   One look on every page: a calm tinted capsule with the access word ("完全控制", "读 + 传文件"), the time left
   inside when the whole grant ends within a week, and at most one short grey note to its right ("可管理",
   "跑命令需确认"). No capability icons. The note sits inline to the right and wraps under the capsule only when
   the row is too narrow. Tones: full (accent), soft (light accent), grey (paused / expired), unknown (dashed),
   none (plain text). Only a paused grant carries a glyph (pause). */
/** The capsule alone. w: accessWords(p, m). o: { tag ('button' makes it focusable), attrs (data-pop for the hover
    popover), wrap (let a long word wrap), cls }. Round-1 o.icons is accepted and ignored. */
function capsule(w, o = {}) {
  const glyph = w.glyph === 'pause' ? icon('pause', 11) : null;
  return h((o.tag || 'span') + '.cap.t-' + w.tone + (o.wrap ? '.is-wrap' : '') + (o.cls ? '.' + o.cls : ''), Object.assign({ type: o.tag === 'button' ? 'button' : null }, o.attrs || {}),
    glyph, h('span.cap-w', { text: w.word }),
    w.time ? h('span.time' + (w.time.soon ? '.soon' : ''), { title: fmt.full(w.time.at) }, h('span', { text: w.time.text })) : null);
}
/** The one short note (orange when something ends within 24 h). Null when there is none. */
function capNote(w) {
  if (!w.note) return null;
  return h('span.capnote' + (w.noteTone ? '.' + w.noteTone : ''), {}, w.noteTone === 'soon' ? icon('clock', 11) : null, h('span', { text: w.note }));
}
/** Capsule + note: the note inline to the right, wrapping under only when narrow.
    o: capsule options plus align ('end' default: right-aligned in rows; 'start'; 'center'). */
function capsuleBox(w, o = {}) {
  return h('span.capbox' + (o.align === 'start' ? '.is-left' : o.align === 'center' ? '.is-center' : ''), {}, capsule(w, o), capNote(w));
}
/** Shortcut: the capsule box for grant p on machine m. */
const accessCapsule = (p, m, o) => capsuleBox(accessWords(p, m), o);
/** "{who} 能用 {machine}：{summary}" for aria labels. */
const accessAria = (p, m) => t('acc.aria', { who: whoName(identOf(p)), m: m.name, s: summaryText(p, m) });

export { accessAria, accessCapsule, capNote, capsule, capsuleBox };
