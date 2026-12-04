import { btn } from './buttons.js';
import { closeMenu, openMenu, renderMenu } from './menu.js';
import { DAY, HOUR, MIN, now } from '../core/constants.js';
import { h } from '../core/dom.js';
import { editPeer, peerOf } from '../core/drafts.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { render } from '../core/router.js';
import { ui } from '../core/state.js';

/* ---------- time limits: the choices and the popover behind a clock (SPEC 8.8) ---------- */
function expiryOptions() {
  const n = now();
  const eod = new Date(n); eod.setHours(23, 59, 0, 0);
  return [['none', null], ['1h', n + HOUR], ['4h', n + 4 * HOUR], ['eod', eod.getTime()], ['1d', n + DAY], ['7d', n + 7 * DAY], ['30d', n + 30 * DAY]];
}
/** datetime-local wants local "YYYY-MM-DDTHH:mm". */
function localStamp(ms) { const d = new Date(ms); const p2 = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}`; }
/** "Pick a time": a date-and-time field; only a time in the future is accepted. */
function customTime(current, onPick, focusKey) {
  const input = h('input.input.until-input', { type: 'datetime-local', min: localStamp(now() + MIN), value: localStamp(current && current > now() ? current : now() + 3 * DAY), 'aria-label': t('dlg.expiry.pick'), data: { focusKey: focusKey || 'until-custom', autofocus: '1' } });
  const submit = (e) => { e.preventDefault(); const v = Date.parse(input.value); if (Number.isFinite(v) && v > now()) onPick(v); else { input.classList.add('is-err'); input.focus(); } };
  return h('form.until-custom', { on: { submit } }, input, btn('primary sm', t('btn.ok'), null, 'check', { type: 'submit' }));
}
function setUntil(mid, pid, cap, v) {
  editPeer(mid, pid, (d) => {
    if (cap) { if (v) d.until[cap] = v; else delete d.until[cap]; } else d.expires = v || null;
  });
}
/** The popover behind a clock: one click sets a limit for that capability (cap null: for the whole entry). */
function openExpiry(anchor, mid, pid, cap) {
  const st = { custom: false };
  const pick = (v) => { setUntil(mid, pid, cap, v); const key = anchor.dataset.focusKey; closeMenu(true); render(); const back = key && document.querySelector(`[data-focus-key="${CSS.escape(key.replace(/-clock$/, ''))}"]`); if (back) back.focus(); };
  openMenu(anchor, () => {
    const p = peerOf(mid, pid);
    if (!p) return h('div.menu');
    const raw = cap ? p.until[cap] : p.expires;
    const cur = raw && raw > now() ? raw : null;
    const opts = expiryOptions();
    const near = (v) => Boolean(cur) && Boolean(v) && Math.abs(cur - v) < 20 * MIN;
    return h('div.menu.menu-expiry', { role: 'dialog', 'aria-label': t('dlg.expiry.title') },
      h('div.menu-title', {}, icon('clock', 13), h('span', { text: cap ? `${t('cap.' + cap + '.name')} · ${t('dlg.expiry.title')}` : t('ps.expires.all') })),
      cur && !opts.some(([, v]) => near(v)) ? h('div.menu-item.menu-radio.is-on.is-current', {}, h('i.radio'), h('span', { text: t('dlg.expiry.current', { t: fmt.left(cur) }) }), h('span.menu-end', { text: fmt.date(cur) })) : null,
      opts.map(([k, v]) => { const on = v === null ? !cur : near(v); return h('button.menu-item.menu-radio' + (on ? '.is-on' : ''), { type: 'button', role: 'menuitemradio', 'aria-checked': String(on), on: { click: () => pick(v) } }, h('i.radio'), h('span', { text: t('dlg.expiry.' + k) }), v ? h('span.menu-end', { text: fmt.date(v) }) : null); }),
      st.custom ? customTime(cur, pick) : h('button.menu-item.menu-radio', { type: 'button', role: 'menuitemradio', 'aria-checked': 'false', on: { click: () => { st.custom = true; ui.menu.fresh = true; renderMenu(); } } }, h('i.radio'), h('span', { text: t('dlg.expiry.pick') })),
      h('div.menu-foot', { text: cap ? t('dlg.expiry.foot') : t('ps.expires.foot') }));
  });
}
export { openExpiry, setUntil };
