import { errText } from './errors.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { ui } from '../core/state.js';

/* ---------- toasts (SPEC 4.3) ---------- */
let toastTimer = 0;
function toast(text, kind = 'ok') {
  ui.toast = { text, kind };
  renderToast();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { ui.toast = null; renderToast(); }, kind === 'error' ? 8000 : 4000);
}
function renderToast() {
  const x = ui.toast;
  document.getElementById('toasts').replaceChildren(...(x ? [h('div.toast.toast-' + x.kind, { role: x.kind === 'error' ? 'alert' : 'status' },
    icon(x.kind === 'error' ? 'error' : x.kind === 'info' ? 'info' : 'check', 15), h('span', { text: x.text }),
    x.kind === 'error' ? h('button.toast-x', { type: 'button', 'aria-label': t('a11y.close'), title: t('a11y.close'), on: { click: () => { ui.toast = null; renderToast(); } } }, icon('close', 13)) : null)] : []));
}
const toastErr = (err, mname) => { if (err && err.code !== 'cancelled' && err.code !== 'locked') toast(errText(err, mname), 'error'); };

export { toast, toastErr };
