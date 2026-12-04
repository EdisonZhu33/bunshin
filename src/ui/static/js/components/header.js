import { btn } from './buttons.js';
import { guardLeave } from './layers.js';
import { closeMenu, openPopover } from './menu.js';
import { boot } from '../core/boot.js';
import { NAV_PAGES } from '../core/constants.js';
import { h } from '../core/dom.js';
import { I, t } from '../core/i18n.js';
import { icon, logo } from '../core/icons.js';
import { doUnlock, lockNow, needUnlock } from '../core/lock.js';
import { S, locked, resolveTheme, setLang, setTheme, ui, viewOnly } from '../core/state.js';
import { heartbeat, lockLeft } from '../core/timers.js';

/* ---------- shell: the floating glass top bar and the banners (SPEC rev 3, 4.1 and 4.4) ---------- */
const NAV_ICON = { overview: 'grid-cards', machines: 'dev-desktop', perms: 'shield', logs: 'logs', settings: 'settings' };
/** The unlock popover's content (SPEC 9.1): lock in a round tint, title, passphrase, Unlock. */
function unlockPop(focusKey = 'unlock-pop') {
  const input = h('input.input', { type: 'password', autocomplete: 'current-password', placeholder: t('unlock.ph'), 'aria-label': t('unlock.ph'), data: { autofocus: '1', focusKey } });
  const err = h('span.field-err', { role: 'alert' });
  const go = btn('primary block', t('btn.unlock'), null, null, { type: 'submit', data: { focusKey: focusKey + '-go' } });
  return h('div.pop.lockpop', { role: 'dialog', 'aria-label': t('unlock.title') },
    h('div.lockpop-hd', {}, h('span.lockpop-ic', {}, icon('lock', 18)), h('div', {}, h('div.lockpop-t', { text: t('unlock.title') }))),
    h('form', { on: { submit: (e) => { e.preventDefault(); doUnlock(input, err, go); } } }, input, err, go));
}
/** "Locks in 12 min" + Lock now. */
function lockPop() {
  return h('div.pop.lockpop', { role: 'dialog', 'aria-label': t('lock.unlocked') },
    h('div.lockpop-hd', {}, h('span.lockpop-ic', {}, icon('unlock', 18)),
      h('div', {}, h('div.lockpop-t', { text: t('lock.unlocked') }), h('div.lockpop-s', { data: { lockleft: 'lock.in' }, text: t('lock.in', { t: lockLeft() }) }))),
    btn('block', t('btn.lockNow'), () => { closeMenu(true); guardLeave(lockNow); }, 'lock', { data: { act: 'lock', focusKey: 'lock-now', autofocus: '1' } }));
}
/** Open the unlock popover at any anchor (lock pill, locked rows and pills). Falls back to the unlock sheet. */
function openUnlockPop(anchor) {
  if (viewOnly() || !S.state) return;
  if (!anchor || !document.body.contains(anchor)) { needUnlock(() => {}); return; }
  openPopover(anchor, () => (locked() ? unlockPop() : lockPop()), 'below-end');
  if (ui.menu) ui.menu.unlock = true;
}
/** The pill's popover follows the lock state on every rebuild: a re-render after unlocking never shows the passphrase form again. */
const pillPop = () => (locked() ? unlockPop() : lockPop());
function lockPill() {
  if (!S.state) return null;
  if (viewOnly()) return h('span.lockpill.is-ro', { title: t('lock.viewOnly.tip'), tabindex: '0' }, icon('lock', 15), h('span', { text: t('lock.viewOnly') }));
  const isLocked = locked();
  const open = ui.menu && ui.menu.key === 'lockpill';
  const pill = h('button.lockpill' + (isLocked ? '.is-locked' : ''), {
    type: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': String(Boolean(open)), data: { focusKey: 'lockpill', act: isLocked ? 'unlock' : 'lock-menu' },
    title: isLocked ? null : t('lock.in', { t: lockLeft() }),
    on: { click: (e) => { if (ui.menu && ui.menu.key === 'lockpill') { closeMenu(); return; } openPopover(e.currentTarget, pillPop, 'below-end'); if (ui.menu) ui.menu.unlock = true; } },
  }, icon(isLocked ? 'lock' : 'unlock', 15), h('span', { text: isLocked ? t('lock.locked') : t('lock.unlocked') }));
  return pill;
}
/** The top bar: brand, page tabs (segmented, centred), language, theme and lock at the right. */
function Header() {
  const lang = I.getLang();
  const dark = resolveTheme() === 'dark';
  const other = lang === 'en' ? 'zh-CN' : 'en';
  return h('header.topbar.glass', {},
    h('a.skip', { href: '#main', on: { click: (e) => { e.preventDefault(); const el = document.getElementById('main'); if (el) el.focus(); } }, text: t('a11y.skip') }),
    h('a.brand', { href: '#overview' }, logo(24), h('span.brand-name', { text: t('app.name') })),
    h('nav.navtabs.seg.round', { 'aria-label': t('a11y.nav') }, NAV_PAGES.map((id) => h('a.seg-item' + (ui.page === id ? '.is-on' : ''), {
      href: '#' + id, 'aria-current': ui.page === id ? 'page' : null, data: { nav: id },
    }, icon(NAV_ICON[id] || 'info', 16), h('span', { text: t('nav.' + id) })))),
    h('div.tb-right', {},
      h('button.iconbtn.lang-btn', { type: 'button', lang: other, 'aria-label': t('hdr.lang') + ' · ' + t('hdr.lang.switch'), title: t('hdr.lang.switch'), data: { focusKey: 'hdr-lang' }, on: { click: () => setLang(other) } }, lang === 'en' ? t('hdr.lang.toZh') : t('hdr.lang.toEn')),
      h('button.iconbtn', { type: 'button', 'aria-label': dark ? t('hdr.theme.toLight') : t('hdr.theme.toDark'), title: dark ? t('hdr.theme.toLight') : t('hdr.theme.toDark'), data: { focusKey: 'hdr-theme' }, on: { click: () => setTheme(dark ? 'light' : 'dark') } }, icon(dark ? 'sun' : 'moon', 16)),
      lockPill()));
}
/** Banners: capsules centred under the top bar. Returns [] or one wrapper element (spread by the router). */
function Banners() {
  const b = (tone, ic, text, action) => h('div.banner.banner-' + tone, { role: tone === 'ok' ? 'status' : 'alert' }, icon(ic, 16), h('span', { text }), action || null);
  const out = [];
  if (S.badToken) out.push(b('danger', 'error', t('banner.badToken')));
  else if (S.gone) out.push(b('danger', 'link-off', t('banner.gone'), btn('sm', t('btn.retry'), () => { heartbeat().then(() => { if (!S.gone) boot(true); }); }, 'refresh')));
  if (S.state && S.state.gateAccess === 'denied' && !S.state.gateViaSelf) out.push(b('warn', 'shield', t('banner.gateDenied')));
  else if (S.state && (S.state.setupRequired || (S.state.setupRequired === undefined && !S.state.initialized))) out.push(b('warn', 'warn', t('banner.noInit')));
  if (ui.banner) out.push(b('ok', 'check', ui.banner));
  document.documentElement.classList.toggle('has-banner', out.length === 1);
  document.documentElement.classList.toggle('has-banner-2', out.length > 1);
  return out.length ? [h('div.banners', {}, out)] : [];
}

export { Banners, Header, openUnlockPop };
