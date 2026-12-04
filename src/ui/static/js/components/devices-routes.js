import { bind, dlgError, field, sheet } from './dialog-shell.js';
import { errText } from './errors.js';
import { group, groupRow, select } from './inputs.js';
import { closeDialog, renderLayer } from './layers.js';
import { toast } from './toast.js';
import { api } from '../core/api.js';
import { enc } from '../core/constants.js';
import { refreshMachines } from '../core/data.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { machine } from '../core/model.js';
import { S } from '../core/state.js';

const row = (label, control) => field(label, control, { cls: 'dv-form-row' });
const routeMode = (r) => r.via ? 'via' : r.jump ? 'jump' : 'direct';
function routeFields(r, id, pick, prefix = '') {
  const mode = r.mode || routeMode(r);
  const opts = ['direct', 'jump', 'via'].map((v) => ({ value: v, label: t('dv.' + v) }));
  const relays = S.machines.filter((m) => m.id !== id && !m.routes?.some((route) => route.via))
    .map((m) => ({ value: m.id, label: m.name || m.id, disabled: machine(m.id)?.selfCaps?.relay === 'deny' }));
  return [row(t('dv.route'), select(mode, opts, (v) => { r.mode = v; pick(); }, t('dv.route'), false, { data: { focusKey: prefix + 'mode' } })),
    mode === 'jump' && row(t('dlg.add.jump'), bind(r, 'jump', { placeholder: 'user@host', data: { focusKey: prefix + 'jump' } })),
    mode === 'via' && row(t('dv.relay'), select(r.via || '', [{ value: '', label: t('dv.pickRelay') }, ...relays], (v) => { r.via = v; pick(); }, t('dv.relay'), false, { data: { focusKey: prefix + 'via' } }))];
}
function routeBody(r) {
  const mode = r.mode || routeMode(r);
  if (mode === 'via' && !r.via) throw new Error(t('dv.pickRelay'));
  if (mode === 'jump' && !r.jump?.trim()) throw new Error(t('dlg.add.jump'));
  return { host: r.host.trim(), port: Number(r.port || 22), user: r.user?.trim() || undefined,
    jump: mode === 'jump' ? r.jump.trim() : undefined, via: mode === 'via' ? r.via : undefined };
}
function RoutesDialog(d, m) {
  const raw = S.machines.find((r) => r.id === m.id);
  if (!d.routes) d.routes = (raw.routes || []).map((r) => ({ ...r, mode: routeMode(r) }));
  const save = async () => {
    d.error = null; d.busy = true; renderLayer();
    try {
      const routes = d.routes.map(routeBody);
      await api('PUT', '/api/machines/' + enc(m.id) + '/routes', { routes });
      toast(t('toast.saved', { machine: m.name })); closeDialog(true, d); await refreshMachines();
    } catch (e) { d.error = e.code ? errText(e) : e.message; d.raw = e.code ? e.message : null; }
    finally { d.busy = false; renderLayer(); }
  };
  // one inset group per route (host, user, port, connection); Remove only when there is more than one
  const rows = d.routes.map((r, i) => h('div.dv-form-group', {},
    [['host', 'dv.host', '192.0.2.10'], ['user', 'dv.user', 'alice'], ['port', 'dlg.add.port', '22']].map(([k, key, ph]) =>
      row(t(key), bind(r, k, { mono: true, placeholder: ph, inputmode: k === 'port' ? 'numeric' : null, data: { focusKey: 'route-' + i + k, autofocus: i === 0 && k === 'host' ? '1' : null } }))),
    routeFields(r, m.id, renderLayer, 'route-' + i),
    d.routes.length > 1 && groupRow({ danger: true, label: t('btn.remove'), focusKey: 'route-rm-' + i, onClick: () => { d.routes.splice(i, 1); renderLayer(); } })));
  return sheet(d, { cls: 'w520.dv-sheet', title: t('dv.routes'), onSubmit: save,
    action: { label: t('btn.done'), busy: d.busy, disabled: !d.routes.length, focusKey: 'routes-done' },
    body: [rows, group([groupRow({ icon: 'plus', link: true, label: t('dv.addRoute'), focusKey: 'route-add', onClick: () => { d.routes.push({ host: '', port: 22 }); renderLayer(); } })]), dlgError(d)] });
}
export { routeBody, routeFields, RoutesDialog, row };
