import { openUnlockPop } from './header.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { ui, viewOnly } from '../core/state.js';

function note(tone, ic, ...kids) { return h('div.note.note-' + tone, { role: tone === 'danger' ? 'alert' : null }, icon(ic, 15), h('div.note-body', {}, kids)); }
function emptyBlock(ic, title, lines, action, tone) {
  return h('div.eblock', {}, h('span.eblock-ic' + (tone ? '.is-' + tone : ''), {}, icon(ic, 22)), h('h2', { text: title }), [].concat(lines).filter(Boolean).map((x) => (typeof x === 'string' ? h('p', { text: x }) : h('div.eblock-extra', {}, x))), action || null);
}
const lockRowText = () => (viewOnly() ? t('lock.viewOnly.row') : t('lock.see'));
const sk = (w, hh) => h('i.sk', { 'aria-hidden': 'true', css: { '--w': typeof w === 'number' ? w + 'px' : w, '--h': (hh || 12) + 'px' } });
const loadingNote = () => h('span.vh', { text: t('a11y.loading') });

/* ---------- THE locked row (review r2 design.problems[4]) ----------
   🔒 解锁后可见 / Unlock to see ……… 解锁 / Unlock. One per panel (never one per row), no explanation sentences.
   The button opens the header lock popover (anchored to the pill; inside an open sheet, to the button itself).
   Inside a .group it is a plain row; elsewhere it carries the inset-group background. View only: no button. */
/** o: { text (other words, rarely needed), focusKey ('lockrow' default; give each panel its own), cls } */
function lockedRow(o = {}) {
  const open = (e) => {
    const pill = document.querySelector('#app [data-focus-key="lockpill"]');
    openUnlockPop(ui.dialogs.length || ui.drawer || !pill ? e.currentTarget : pill);
  };
  return h('div.staterow.is-locked' + (o.cls ? '.' + o.cls : ''), {},
    icon('lock', 15, 'staterow-ic'), h('span.staterow-t', { text: o.text || lockRowText() }),
    viewOnly() ? null : h('button.textbtn.strong.staterow-act', { type: 'button', 'aria-haspopup': 'dialog', data: { focusKey: o.focusKey || 'lockrow', act: 'unlock' }, on: { click: open } }, t('btn.unlock')));
}

export { emptyBlock, loadingNote, lockRowText, lockedRow, note, sk };
