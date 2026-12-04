import { bind, dlgError, field, sheet } from './dialog-shell.js';
import { errText, vague } from './errors.js';
import { group, switchRow } from './inputs.js';
import { closeDialog, openDialog, renderLayer } from './layers.js';
import { requireUnlock } from '../core/lock.js';
import { t } from '../core/i18n.js';
import { ui } from '../core/state.js';

/* ---------- Settings sheets: set the passphrase, download a backup, uninstall (review r2 design.problems[1]) ----------
   THE sheet shell (Cancel · title · action, no x, no footer buttons) with switch rows instead of native checkboxes.
   The form state lives in `d`, so a background re-render loses nothing. Dialog type 'settingsSheet' (dialogs.js). */

/** Open one of the settings sheets. kind: 'setupKey' | 'backup' | 'uninstall'. submit(d) does the work (async);
    the sheet stays, busy, until it ends, closes on success and shows the error otherwise. */
function openSettingsSheet(kind, submit, extra = {}) {
  return openDialog(Object.assign({ type: 'settingsSheet', sheet: kind, submit, busy: false, error: null, raw: null,
    pass: '', again: '', keys: false, keep: true }, extra));
}

async function run(d) {
  if (d.busy) return;
  d.busy = true; d.sticky = true; d.error = null; d.raw = null; renderLayer();
  try {
    try { await d.submit(d); }
    catch (err) {
      if (err.status !== 423 && err.code !== 'locked') throw err;
      // The key locked while the sheet was open: ask for the passphrase (stacked above), then try once more.
      await requireUnlock();
      await d.submit(d);
    }
    d.busy = false; d.sticky = false;
    closeDialog(true, d);
  } catch (err) {
    d.busy = false; d.sticky = false;
    if (err.code !== 'cancelled') { d.error = err.code ? errText(err) : err.message; d.raw = err.code && vague(err) ? err.message : null; }
    if (ui.dialogs.includes(d)) renderLayer();
  }
}

const pass = (d, key, label, o = {}) => field(label, bind(d, key, { type: 'password', autocomplete: o.auto || 'new-password',
  'aria-label': label, placeholder: o.ph || null, data: { focusKey: 'set-' + key, autofocus: o.focus ? '1' : null } }));

function SettingsSheet(d) {
  const go = () => run(d);
  if (d.sheet === 'setupKey') {
    return sheet(d, { cls: 'w480', title: t('settings.setup'), onSubmit: go,
      action: { label: t('settings.setup.ok'), busy: d.busy },
      body: [pass(d, 'pass', t('set.pass'), { focus: true }), pass(d, 'again', t('settings.repeat')), dlgError(d)] });
  }
  if (d.sheet === 'backup') {
    return sheet(d, { cls: 'w480', title: t('set.backup'), onSubmit: go,
      action: { label: t('settings.backup.ok'), busy: d.busy },
      body: [group([switchRow({ icon: 'key', label: t('settings.keys'), on: d.keys, focusKey: 'set-keys',
        onChange: (v) => { d.keys = v; if (!v) d.pass = ''; renderLayer(); if (v) document.querySelector('[data-focus-key="set-pass"]')?.focus(); } })]),
      d.keys ? pass(d, 'pass', t('set.pass'), { auto: 'current-password', focus: true, ph: t('dlg.unlock.ph') }) : null, dlgError(d)] });
  }
  if (d.sheet === 'uninstall') {
    return sheet(d, { cls: 'w480', title: t('settings.uninstall'), onSubmit: go,
      action: { label: t('settings.uninstall.ok'), busy: d.busy, danger: true },
      body: [group([switchRow({ icon: 'folder', label: t('settings.keep'), sub: t(d.keep ? 'settings.keepHint' : 'settings.removeHint'), on: d.keep, focusKey: 'set-keep',
        onChange: (v) => { d.keep = v; renderLayer(); } })]), dlgError(d)] });
  }
  return null;
}

export { SettingsSheet, openSettingsSheet };
