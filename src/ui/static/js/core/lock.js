import { busy } from '../components/buttons.js';
import { errText } from '../components/errors.js';
import { lockedRow } from '../components/feedback.js';
import { openDialog } from '../components/layers.js';
import { closeMenu } from '../components/menu.js';
import { toast, toastErr } from '../components/toast.js';
import { api, cancelled, failure, rawFetch } from './api.js';
import { loadOverview, markLocked } from './data.js';
import { h } from './dom.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { enterPage, render } from './router.js';
import { S, locked, ui, viewOnly } from './state.js';

/* ---------- unlock and lock (SPEC 4.5) ---------- */
let unlockWaiters = [];
/** Resolves once the admin key is unlocked: at once when it already is, else after the unlock dialog succeeded.
    Rejects (code "cancelled") when the dialog is closed, or when this computer has no admin key. */
function requireUnlock() {
  if (!locked()) return Promise.resolve();
  if (viewOnly() || !S.state) { toast(t('lock.viewOnly.tip'), 'info'); return Promise.reject(cancelled()); }
  return new Promise((resolve, reject) => {
    unlockWaiters.push({ resolve, reject });
    if (!ui.dialogs.some((d) => d.type === 'unlock')) openDialog({ type: 'unlock' });
  });
}
/** Run fn once unlocked; do nothing when the user backs out. */
const needUnlock = (fn) => requireUnlock().then(fn, () => {});
function rejectUnlockWaiters() { for (const w of unlockWaiters.splice(0)) w.reject(cancelled()); }
/** POST the passphrase from an unlock form. Errors are written next to the field without a re-render,
    so the typed text stays selected; the value is not kept anywhere else. */
async function doUnlock(input, errEl, button) {
  if (!input.value) { input.focus(); return; }
  busy(button, true);
  errEl.replaceChildren(); input.classList.remove('is-err');
  try {
    const res = await rawFetch('POST', '/api/unlock', { passphrase: input.value });
    if (!res.ok) throw await failure(res);
    const st = await res.json();
    input.value = '';
    S.state = Object.assign({}, S.state, st);
    onUnlocked();
  } catch (err) {
    busy(button, false);
    if (err.code === 'cancelled') return;
    input.classList.add('is-err');
    errEl.replaceChildren(icon('error', 13), h('span', { text: errText(err) }));
    input.focus(); input.select();
  }
}
function onUnlocked() {
  // An unlock popover (header pill or a locked row) is done: close it, and give the focus to the pill
  // (now "Unlocked"), never leave a fresh passphrase form on screen.
  const pop = Boolean(ui.menu && (ui.menu.unlock || ui.menu.key === 'lockpill'));
  if (pop) closeMenu(true);
  const waiters = unlockWaiters.splice(0);
  ui.dialogs = ui.dialogs.filter((d) => d.type !== 'unlock');
  for (const w of waiters) w.resolve();
  toast(t('toast.unlocked'));
  loadOverview();
  enterPage();
  render();
  if (pop && !ui.dialogs.length) { const pill = document.querySelector('#app [data-focus-key="lockpill"]'); if (pill) pill.focus({ preventScroll: true }); }
}
/** Round-1 signature kept (Permissions, Activity, the permission sheet): now THE compact locked row
    (lock glyph, 解锁后可见 / Unlock to see, Unlock). Title and body are no longer shown. */
function unlockBlock(title, body, focusKey) { return lockedRow({ focusKey: focusKey || 'unlock-inline' }); }
async function lockNow() {
  try {
    const st = await api('POST', '/api/lock');
    S.state = Object.assign({}, S.state, st, { locked: false });
    markLocked();
    toast(t('toast.locked'));
  } catch (err) { toastErr(err); }
}

export { doUnlock, lockNow, needUnlock, rejectUnlockWaiters, requireUnlock, unlockBlock };
