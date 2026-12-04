import { AddDialog } from './add-device-dialog.js';
import { DeviceValueDialog } from './devices-features.js';
import { RoutesDialog } from './devices-routes.js';
import { group, groupRow, select } from './inputs.js';
import { confirmDialog, dlgError, sheet } from './dialog-shell.js';
import { note } from './feedback.js';
import { FwdDialog } from './forward-dialog.js';
import { GrantDialog } from './grant-dialog.js';
import { ask, closeDialog, renderLayer } from './layers.js';
import { RestoreDialog } from './restore-dialog.js';
import { SettingsSheet } from './settings-dialog.js';
import { toast } from './toast.js';
import { UnlockDialog } from './unlock-dialog.js';
import { UpdatingDialog } from './update-dialog.js';
import { api, cancelled } from '../core/api.js';
import { SELF, enc } from '../core/constants.js';
import { loadOverview } from '../core/data.js';
import { h } from '../core/dom.js';
import { dropDrafts, savedPeer } from '../core/drafts.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { machine, rebuild } from '../core/model.js';
import { peerLabel, setSuspended } from '../core/permission-actions.js';
import { go, render } from '../core/router.js';
import { S, locked, selfId, ui } from '../core/state.js';
import { featDrafts } from '../pages/settings.js';

/* ---------- confirms and the dialog switch ---------- */
async function removeVisitor(m, p) {
  const path = `/api/machines/${enc(m.id)}/peers/${enc(p.id)}`;
  try {
    await api('DELETE', path);
  } catch (err) {
    if (!(err.code === 'rejected' && err.reason === 'last_manager')) throw err;
    if (!(await ask({ type: 'lastManager', machine: m.id }))) throw cancelled();
    await api('DELETE', path + '?force=1');
  }
  dropDrafts(m.id, p.id);
  if (ui.drawer && ui.drawer.type === 'edge' && ui.drawer.machine === m.id && ui.drawer.peer === p.id) ui.drawer = null;
  toast(t('toast.removedVisitor', { who: peerLabel(p), machine: m.name }));
  await loadOverview({ id: m.id }).catch(() => {});
  render();
}
async function removeDevice(m) {
  await api('POST', `/api/machines/${enc(m.id)}/remove`, {});
  S.machines = S.machines.filter((x) => x.id !== m.id);
  if (S.ov) S.ov.machines.delete(m.id);
  dropDrafts(m.id); featDrafts.delete(m.id); S.policy.delete(m.id);
  if (ui.drawer && (ui.drawer.id === m.id || ui.drawer.machine === m.id)) ui.drawer = null;
  if (ui.permMachine === m.id) ui.permMachine = null;
  if (ui.setMachine === m.id) ui.setMachine = null;
  if (ui.log.machine === m.id) ui.log.machine = 'all';
  rebuild();
  toast(t('toast.removedDevice', { machine: m.name }));
  if (ui.args.includes(m.id)) go('#' + [ui.page, ...ui.args.filter((a) => a !== m.id)].join('/')); else render();
  if (!locked()) loadOverview();
}
async function disconnectAll(m, d) {
  const r = await api('POST', `/api/machines/${enc(m.id)}/suspend-all`, d.scope === 'all' ? { includeSelf: true } : { includeSelfAi: d.scope === 'ai' });
  dropDrafts(m.id);
  toast([t('toast.disconnected', { machine: m.name, n: r.count || 0 }), r.kept?.length && t('dv.kept', { peers: r.kept.join(', ') })].filter(Boolean).join(' · '));
  await loadOverview({ id: m.id }).catch(() => {});
  render();
}
function jobList(d, m) {
  if (!d.loading && !d.result && !d.error) {
    d.loading = true;
    api('GET', '/api/machines/' + enc(m.id) + '/jobs').then((r) => { d.result = r; })
      .catch((e) => { d.error = t('dv.jobs.err', { machine: m.name }); d.raw = e.message; })
      .finally(() => { d.loading = false; if (ui.dialogs.includes(d)) renderLayer(); });
  }
  const r = d.result;
  return sheet(d, { cls: 'w480.dv-sheet', title: t('dv.jobs'),
    left: { label: t('btn.refresh'), disabled: d.loading, focusKey: 'jobs-refresh', onClick: () => { d.result = null; d.error = null; renderLayer(); } },
    action: { label: t('btn.done'), onClick: () => closeDialog(false, d), focusKey: 'jobs-done' },
    body: [d.loading && h('i.spin'), dlgError(d),
      r && group([...(r.jobs || []).map((j) => groupRow({ icon: j.state === 'running' ? 'activity' : 'history', label: j.name || j.id,
        value: t('dv.job.' + (['running', 'finished', 'stopped'].includes(j.state) ? j.state : 'unknown')), attrs: { title: j.id } })),
      !r.jobs?.length && h('div.dv-empty', { text: t('dv.noJobs') })]),
      r?.text && h('details.rawlog', {}, h('summary', {}, icon('chevron-right', 13), h('span', { text: t('dlg.add.output') })), h('pre.mono', { text: r.text }))],
    note: r ? t('dv.retention', { n: r.defaultRetentionDays ?? 14 }) : null });
}
function Dialog(d) {
  const m = d.machine ? machine(d.machine) : null;
  const p = m && d.peer ? savedPeer(m.id, d.peer) : null;
  const gone = () => { queueMicrotask(() => closeDialog(false, d)); return null; };
  switch (d.type) {
    case 'unlock': return UnlockDialog(d);
    case 'add': return AddDialog(d);
    case 'fwd': return FwdDialog(d);
    case 'grant': return GrantDialog(d);
    case 'restore': return RestoreDialog(d);
    case 'settingsSheet': return SettingsSheet(d);
    case 'updating': return UpdatingDialog(d);
    case 'deviceValue': return m ? DeviceValueDialog(d, m) : gone();
    case 'deviceRoutes': return m ? RoutesDialog(d, m) : gone();
    case 'deviceJobs': return m ? jobList(d, m) : gone();
    case 'disconnect':
      if (!m) return gone();
      return confirmDialog(d, { icon: 'link-off', machine: m.name, title: t('dlg.disconnect.title', { machine: m.name }), text: t('dlg.disconnect.text'),
        extra: h('div.dv-disc-scope', {}, select(d.scope || 'keep', (m.self ? ['keep','all'] : ['keep','ai','all']).map((v) => ({ value: v, label: t('dv.disc.' + v) })),
          (v) => { d.scope = v; renderLayer(); }, t('dv.scope'), d.busy, { data: { focusKey: 'disc-self' } }),
          d.scope === 'all' && note('warn','warn', t('dv.selfWarning')), d.scope === 'ai' && note('info', 'info', t('dv.aiCut'))),
        ok: t('btn.disconnect'), run: () => disconnectAll(m, d) });
    case 'removeDevice':
      if (!m) return gone();
      return confirmDialog(d, { icon: 'trash', machine: m.name, title: t('dlg.removeDevice.title', { machine: m.name }), text: t('dlg.removeDevice.text'), ok: t('dlg.removeDevice.ok'), run: () => removeDevice(m) });
    case 'removeVisitor':
      if (!m || !p) return gone();
      return confirmDialog(d, { icon: 'trash', machine: m.name, title: t('dlg.removeVisitor.title', { who: peerLabel(p), machine: m.name }), text: t('dlg.removeVisitor.text'),
        extra: p.who === SELF ? note('warn', 'warn', h('span', { text: t('dlg.selfManage.text', { machine: m.name }) })) : null, ok: t('dlg.removeVisitor.ok'), run: () => removeVisitor(m, p) });
    case 'pause':
      if (!m || !p) return gone();
      return confirmDialog(d, { icon: 'pause', plain: true, machine: m.name, title: `${t('perm.row.pause')} · ${peerLabel(p)}`, text: t('perm.pause.confirm', { who: peerLabel(p) }),
        extra: p.who === SELF ? note('warn', 'warn', h('span', { text: t('dlg.selfManage.text', { machine: m.name }) })) : null, ok: t('perm.row.pause'), run: () => setSuspended(m.id, p, true) });
    case 'cancelPair': return confirmDialog(d, { icon: 'key', title: t('dv.pair.revokeTitle'), text: t('dv.pair.revokeText'), ok: t('dv.pair.revoke') });
    case 'selfManage': return confirmDialog(d, { title: t('dlg.selfManage.title'), text: t('dlg.selfManage.text', { machine: m ? m.name : '' }), ok: t('dlg.selfManage.ok') });
    case 'lastManager': return confirmDialog(d, { title: t('dlg.lastManager.title'), text: t('dlg.lastManager.text'), ok: t('dlg.lastManager.ok') });
    case 'discard': return confirmDialog(d, { title: t('sheet.discard', { n: d.n }), cancel: t('btn.keepEditing'), ok: t('btn.discard') });
    case 'protect': return confirmDialog(d, { icon: 'shield', title: t('dlg.protect.title'), text: d.allow ? t('dlg.protect.allow') : t('dlg.protect.text'), ok: d.allow ? t('btn.continue') : t('dlg.protect.ok') });
    case 'rollback': { const v = (S.update && S.update.previousVersion) || ''; return confirmDialog(d, { title: t('dlg.rollback.title'), text: t('dlg.rollback.text', { v }), ok: t('dlg.rollback.ok', { v }) }); }
    case 'confirmUpdate': {
      const ids = d.ids || [];
      const one = ids.length === 1 ? machine(ids[0]) : null;
      const v = (S.state && S.state.version) || '';
      const text = one ? (one.self ? t('dlg.update.master') : t('dlg.update.device', { v, machine: one.name })) : t('dlg.update.many', { n: ids.length, v }) + (ids.includes(selfId()) ? ' ' + t('dlg.update.master') : '');
      return confirmDialog(d, { icon: 'download', plain: true, title: one ? t('dlg.update.title', { machine: one.name }) : t('set.upd.all'), text, ok: one ? t('set.upd.one') : t('set.upd.all') });
    }
    default: return null;
  }
}

export { Dialog };
