import { openDialog } from './layers.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { needUnlock } from '../core/lock.js';
import { viewOnly } from '../core/state.js';

function onboardCard() {
  const opt = (ic, title, hint, tab) => h('button.onb-opt', { type: 'button', disabled: viewOnly() || null, on: { click: () => needUnlock(() => openDialog({ type: 'add', tab })) } }, h('span.onb-opt-ic', {}, icon(ic, 18)), h('span.onb-opt-main', {}, h('b', { text: title }), h('span', { text: hint })), icon('chevron-right', 16, 'onb-go'));
  return h('div.onb', {}, h('span.eblock-ic.is-accent', {}, icon('devices', 22)), h('h2', { text: t('ov.empty.title') }), h('p', { text: t('ov.empty.body') }),
    h('div.onb-opts', {}, opt('cap-transfer', t('ov.empty.push'), t('ov.empty.push.hint'), 'push'), opt('key', t('ov.empty.pair'), t('ov.empty.pair.hint'), 'pair')));
}

export { onboardCard };
