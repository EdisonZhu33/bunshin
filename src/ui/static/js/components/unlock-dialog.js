import { btn, iconBtn } from './buttons.js';
import { closeDialog } from './layers.js';
import { MIN } from '../core/constants.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { doUnlock } from '../core/lock.js';
import { S } from '../core/state.js';

/* ---------- unlock (SPEC 8.1) ---------- */
function UnlockDialog(d) {
  const input = h('input.input.input-lg', { type: 'password', autocomplete: 'current-password', placeholder: t('dlg.unlock.ph'), 'aria-label': t('dlg.unlock.ph'), data: { autofocus: '1', focusKey: 'unlock-dlg' } });
  // the typed passphrase lives only in the field: carry it over when the dialog is redrawn (language switch)
  const old = document.querySelector('#layer [data-focus-key="unlock-dlg"]');
  if (old) input.value = old.value;
  const err = h('span.field-err', { role: 'alert' });
  const go2 = btn('primary lg block', t('btn.unlock'), null, 'unlock', { type: 'submit' });
  return h('form.modal.modal-unlock', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dlg-title', on: { submit: (e) => { e.preventDefault(); doUnlock(input, err, go2); } } },
    iconBtn('close', t('a11y.close'), () => closeDialog(false, d), 'modal-x', { data: { focusKey: 'dlg-x' } }),
    h('span.unlock-ic', {}, icon('lock', 22)), h('h2', { id: 'dlg-title', text: t('dlg.unlock.title') }),
    h('p.modal-text', { text: t('dlg.unlock.text', { n: Math.round(((S.state && S.state.lockMs) || 15 * MIN) / MIN) }) }),
    input, err, go2);
}

export { UnlockDialog };
