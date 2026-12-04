import { btn, iconBtn } from './buttons.js';
import { openDialog } from './layers.js';
import { toast } from './toast.js';
import { loadForwards, loadOverview, refreshMachines } from '../core/data.js';
import { fmt, t } from '../core/i18n.js';
import { needUnlock } from '../core/lock.js';
import { S, locked, viewOnly } from '../core/state.js';

/** "Refreshed" is only said when the refresh did go through. */
const refreshedToast = () => { if (!S.machinesError && !S.gone) toast(t('toast.refreshed')); };
function refreshAll() {
  refreshMachines().then(refreshedToast);
  loadForwards();
  if (!locked()) loadOverview();
}
const refreshing = () => Boolean(S.machinesLoading) || S.ovLoading;
function refreshBtn(cls) {
  const label = S.machinesAt ? t('btn.refreshed', { t: fmt.rel(S.machinesAt) }) : t('btn.refresh');
  return iconBtn('refresh', label, refreshAll, (cls || 'ibtn-box') + (refreshing() ? '.is-loading' : ''), { 'aria-busy': refreshing() ? 'true' : null });
}
const addDeviceBtn = () => btn('primary', t('btn.addDevice'), () => needUnlock(() => openDialog({ type: 'add', tab: 'push' })), 'plus', { data: { act: 'add' }, disabled: viewOnly() || null, title: viewOnly() ? t('lock.viewOnly.tip') : null });

export { addDeviceBtn, refreshAll, refreshBtn, refreshedToast, refreshing };
