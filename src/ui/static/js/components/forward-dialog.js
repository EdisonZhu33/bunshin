import { bind, dlgError, field, sheet } from './dialog-shell.js';
import { errText, vague } from './errors.js';
import { note } from './feedback.js';
import { osTile } from './identity.js';
import { group, groupRow, select } from './inputs.js';
import { closeDialog, renderLayer } from './layers.js';
import { toast, toastErr } from './toast.js';
import { api } from '../core/api.js';
import { enc } from '../core/constants.js';
import { loadForwards } from '../core/data.js';
import { h } from '../core/dom.js';
import { parts, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { allMachines, machine } from '../core/model.js';
import { S, locked, selfId, ui } from '../core/state.js';

/* ---------- port forwarding (SPEC 8.3) ---------- */
async function startForward(d) {
  if (d.busy) return;
  const remote = Number(d.remote); const local = String(d.local || '').trim();
  const okPort = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;
  d.errors = {};
  if (!okPort(remote)) d.errors.remote = t('dlg.add.err.port');
  if (local && !okPort(Number(local))) d.errors.local = t('dlg.add.err.port');
  if (d.errors.remote || d.errors.local) { renderLayer(); return; }
  d.busy = true; d.error = null; d.raw = null; renderLayer();
  try {
    const r = await api('POST', '/api/forwards', { machine: d.machine, remotePort: remote, localPort: local ? Number(local) : undefined });
    toast(t('toast.fwdStarted', { port: String(r.localPort || local) }));
    d.remote = ''; d.local = ''; d.adding = false;
    await loadForwards();
  } catch (err) { if (err.code !== 'cancelled') { d.error = errText(err, (machine(d.machine) || {}).name); d.raw = vague(err) ? err.message : null; } }
  d.busy = false; renderLayer();
}
async function stopForward(f) {
  try { await api('DELETE', '/api/forwards/' + enc(f.localPort)); toast(t('toast.fwdStopped')); } catch (err) { toastErr(err); }
  await loadForwards();
  renderLayer();
}
/** One running forward: 127.0.0.1:port here ← port on machine, Open and Stop at the right. */
function fwdRow(f) {
  const m = machine(f.machine);
  return h('div.grow.has-ic.dv-fwdrow', {},
    m ? h('span.gic.dv-fwdtile', {}, osTile(m, 28)) : h('span.gic', {}, icon('cap-forward', 16)),
    h('span.glab', {}, h('span.mono', { text: '127.0.0.1:' + f.localPort }),
      h('span.sub', {}, parts('dlg.fwd.from', { machine: h('span', { text: m ? m.name : String(f.machine) }), port: h('span.mono', { text: String(f.remotePort) }) }))),
    h('a.ibtn.dv-fwdopen', { href: `http://127.0.0.1:${Number(f.localPort)}/`, target: '_blank', rel: 'noopener noreferrer', title: t('dlg.fwd.open'), 'aria-label': t('dlg.fwd.open'), data: { focusKey: 'fwd-open-' + f.localPort } }, icon('external', 15)),
    h('button.textbtn.is-danger', { type: 'button', data: { focusKey: 'fwd-stop-' + f.localPort }, on: { click: () => stopForward(f) } }, locked() ? icon('lock', 12) : null, t('dlg.fwd.stop')));
}
function FwdDialog(d) {
  if (d.adding === undefined) d.adding = Boolean(d.machine); // opened from a device's menu: straight to the form
  const noFwd = (m) => Boolean(m.selfCaps) && (m.selfCaps.forward || 'deny') === 'deny';
  const ms = allMachines().filter((m) => !m.virtual);
  const opts = ms.map((m) => ({ value: m.id, disabled: !m.online || noFwd(m), label: m.name + (m.checking ? ` (${t('status.checking')})` : !m.online ? ` (${t('dlg.fwd.opt.offline')})` : noFwd(m) ? ` (${t('dlg.fwd.opt.noperm')})` : '') }));
  if (d.machine && !opts.some((o) => o.value === d.machine)) opts.unshift({ value: d.machine, label: d.machine, disabled: true });
  const usable = (id) => opts.some((o) => o.value === id && !o.disabled);
  if (!d.machine) d.machine = (opts.find((o) => !o.disabled && o.value !== selfId()) || opts.find((o) => !o.disabled) || { value: d.machine || '' }).value;
  d.errors = d.errors || {};
  if (!d.loaded) { d.loaded = true; loadForwards().then(() => { if (ui.dialogs.includes(d)) renderLayer(); }); }
  const list = S.forwards;
  const adding = d.adding && S.fwdAvailable;
  const row = (label, control, err) => field(label, control, { cls: 'dv-form-row', err });
  const form = adding ? h('div.dv-form-group', {},
    row(t('dlg.fwd.machine'), select(d.machine, opts, (v) => { d.machine = v; renderLayer(); }, t('dlg.fwd.machine'), false, { data: { focusKey: 'fwd-machine' } })),
    row(t('dlg.fwd.remote'), bind(d, 'remote', { mono: true, placeholder: '8888', inputmode: 'numeric', maxlength: '5', err: d.errors.remote, data: { autofocus: '1' } }), d.errors.remote),
    row(t('dlg.fwd.local'), bind(d, 'local', { mono: true, placeholder: t('dlg.fwd.local.ph'), inputmode: 'numeric', maxlength: '5', err: d.errors.local }), d.errors.local)) : null;
  const rows = list.length ? list.map(fwdRow) : [h('div.dv-empty', { text: t('dlg.fwd.empty') })];
  if (!adding && S.fwdAvailable) rows.push(groupRow({ icon: 'plus', link: true, label: t('dv.addForward'), focusKey: 'fwd-add', onClick: () => { d.adding = true; renderLayer(); } }));
  const body = [
    !S.fwdAvailable ? note('info', 'info', h('span', { text: t('err.unavailable') })) : null,
    group(rows, { head: t('dv.fwd.active'), side: list.length ? String(list.length) : null }),
    form, dlgError(d)];
  if (!adding) return sheet(d, { cls: 'w520.dv-sheet.dv-forwards', title: t('dlg.fwd.title'), cancel: false, left: null,
    action: { label: t('btn.done'), onClick: () => closeDialog(false, d), focusKey: 'fwd-done' }, body, note: t('dlg.fwd.note') });
  return sheet(d, { cls: 'w520.dv-sheet.dv-forwards', title: t('dlg.fwd.title'),
    onCancel: () => { d.adding = false; d.errors = {}; d.error = null; renderLayer(); },
    onSubmit: () => startForward(d),
    action: { label: t('dv.fwd.start'), busy: d.busy, disabled: !usable(d.machine), act: 'fwd-start', focusKey: 'fwd-start' },
    body, note: t('dlg.fwd.note') });
}

export { FwdDialog };
