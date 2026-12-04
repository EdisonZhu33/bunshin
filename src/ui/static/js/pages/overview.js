import { btn } from '../components/buttons.js';
import { errNode } from '../components/errors.js';
import { emptyBlock } from '../components/feedback.js';
import { closeMenu, openMenu } from '../components/menu.js';
import { ovIcon } from '../components/overview-access.js';
import { addDeviceBtn, refreshAll, refreshBtn } from '../components/page-actions.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { allMachines } from '../core/model.js';
import { go, render } from '../core/router.js';
import { S, ui } from '../core/state.js';
import { ls } from '../core/storage.js';
import { CardsView } from './overview-cards.js';
import { attentionItems, setFocus } from './overview-model.js';
import { RelView, relHash, relSel } from './overview-relations.js';

/* ---------- Overview (SPEC rev 3, section 5): head + Cards or Table ---------- */
/* Two views (SPEC addendum): Cards and Relationships. The stored choice survives reloads; 'table' (rev 3)
   and the hash #overview/table read as Relationships, 'map' (round 1) as Cards. */
const VIEW_KEY = 'bunshin.overview.view';
let viewRead = false;
function viewOf() {
  if (!viewRead) { viewRead = true; if (['rel', 'table'].includes(ls.get(VIEW_KEY))) ui.view = 'rel'; }
  const a = ui.args[0];
  if (a === 'rel' || a === 'table') return 'rel';
  if (a === 'cards') return 'cards';
  return ui.view === 'rel' ? 'rel' : 'cards';
}
function setView(v) {
  ui.view = v;
  ls.set(VIEW_KEY, v);
  if (v === 'rel') go(relHash(relSel()));
  else if (ui.args.length) go('#overview'); else render();
}
/** The view switch: two buttons with aria-pressed, Cards first. */
function viewSwitch() {
  const v = viewOf();
  const b = (value, ic, label) => h('button.ov-seg-b', { type: 'button', 'aria-pressed': String(v === value), data: { focusKey: 'ov-view-' + value }, on: { click: () => { if (v !== value) setView(value); } } }, ovIcon(ic, 14), h('span', { text: label }));
  return h('div.ov-seg', { role: 'group', 'aria-label': t('ov.view') }, b('cards', 'grid-cards', t('ov.view.cards')), b('rel', 'ov-rel', t('ov.view.rel')));
}

/* ---------- attention (SPEC 5.7) ---------- */
let attnAll = false;
function attentionPop() {
  const items = attentionItems();
  const shown = attnAll || items.length <= 6 ? items : items.slice(0, 6);
  return h('div.menu.ov-pop.ov-attnpop', { role: 'dialog', 'aria-label': t('ov.alerts.title') },
    h('div.ov-pop-title', { text: t('ov.alerts.title') }),
    shown.map((it) => h('button.ov-attn', { type: 'button', data: { focusKey: 'ov-attn-' + it.key }, on: { click: () => { closeMenu(true); it.go(); } } },
      h('span.ov-attn-ic' + (it.ic === 'question' ? '.is-plain' : ''), {}, icon(it.ic, 15)),
      h('span.ov-attn-tx', {}, h('b', { text: it.subject }), h('span', { text: ' · ' + it.reason })), icon('chevron-right', 13, 'ov-chev'))),
    shown.length < items.length ? h('button.ov-attn-more', { type: 'button', on: { click: () => { attnAll = true; openMenu(document.querySelector('[data-focus-key="ov-alerts"]'), attentionPop); } } }, t('ov.alerts.more', { n: items.length - shown.length })) : null);
}
function alertsPill() {
  const n = attentionItems().length;
  if (!n) return null;
  return h('button.ov-alerts', { type: 'button', 'aria-haspopup': 'dialog', data: { focusKey: 'ov-alerts' }, on: { click: (e) => { attnAll = false; openMenu(e.currentTarget, attentionPop); } } }, icon('warn', 15), h('span', { text: t('ov.alerts', { n }) }));
}

function OverviewHead(failed) {
  const ms = allMachines();
  const on = ms.filter((m) => m.online).length;
  return h('div.phead.ov-head', {},
    h('div.ttl', {}, h('h1', { text: t('ov.title') }),
      failed || (!S.machinesAt && !S.machinesError) ? null : h('div.page-sub.num', {}, h('i.ov-sdot' + (on ? '' : '.is-off')), h('span', { text: t('ov.stat.online', { a: on, b: ms.length }) }))),
    h('div.acts', {}, viewSwitch(), failed ? null : alertsPill(), refreshBtn(), addDeviceBtn()));
}

function OverviewPage() {
  if (ui.args[0] === 'rel' || ui.args[0] === 'table') { ui.view = 'rel'; ls.set(VIEW_KEY, 'rel'); }
  const failed = S.machinesError && !S.machines.length;
  const view = viewOf();
  return h('section.page.page-overview.ov-page', { data: { view }, on: { click: onPageClick } },
    OverviewHead(failed),
    failed ? h('div.ov-failed', {}, emptyBlock('warn', t('ov.err.devices'), [errNode(S.machinesError)], btn('', t('btn.retry'), refreshAll, 'refresh'), 'warn'))
      : view === 'rel' ? RelView() : CardsView());
}
/** A click on empty page clears the focus (SPEC 5.4.1). */
function onPageClick(e) {
  if (!ui.focus) return;
  if (e.target.closest('button, a, input, .ov-card, .ov-hero, .ov-pill, .ov-rel, .menu')) return;
  setFocus(null);
}
/** Esc clears the focus once nothing else is open (sheets, menus and popovers close first). */
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !ui.focus || ui.page !== 'overview') return;
  if (ui.menu || ui.drawer || (ui.dialogs && ui.dialogs.length) || document.getElementById('cap-pop')) return;
  setFocus(null);
});

export { OverviewPage };
