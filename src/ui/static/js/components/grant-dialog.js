import { bind, dlgError, sheet, tabs } from './dialog-shell.js';
import { openEdge } from './edge-link.js';
import { errText, vague } from './errors.js';
import { loadingNote, sk } from './feedback.js';
import { avatar, osTile } from './identity.js';
import { seg, select } from './inputs.js';
import { closeDialog, renderLayer } from './layers.js';
import { toast } from './toast.js';
import { api } from '../core/api.js';
import { DAY, HOUR, ID_RE, SELF, enc, now } from '../core/constants.js';
import { loadOverview } from '../core/data.js';
import { h } from '../core/dom.js';
import { iso, savedPeer } from '../core/drafts.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { VM, allMachines, editable, machine, master } from '../core/model.js';
import { keysText } from '../core/permission-actions.js';
import { render } from '../core/router.js';
import { ui } from '../core/state.js';

/* ---------- grant access (SPEC 8.4) ---------- */
const ENDS = { none: 0, '1h': HOUR, '1d': DAY, '7d': 7 * DAY, '30d': 30 * DAY };
async function loadKnown(d) {
  d.known = null; d.knownErr = null;
  try {
    const r = await api('GET', '/api/known-peers');
    d.known = r.peers || [];
  } catch (err) {
    if (err.code === 'cancelled') { closeDialog(false, d); return; }
    d.known = []; d.knownErr = errText(err);
  }
  if (!ui.dialogs.includes(d)) return;
  // the list arrives after the sheet opened: if the first focus is still on Cancel, move it to the picked row
  const wasCancel = document.activeElement && document.activeElement.closest('.shd-l');
  renderLayer();
  if (wasCancel) { const row = document.querySelector('#layer .gd-pick.is-on'); if (row) row.focus({ preventScroll: true }); }
}
const knownKey = (k) => (k.kind === 'master' || k.self ? SELF : k.identity || 'id:' + k.id);
async function submitGrant(d, m, known) {
  let id; let body; let name;
  d.errors = {}; d.error = null; d.raw = null;
  const ends = ENDS[d.ends || 'none'];
  if (d.tab === 'known') {
    const k = known.find((x) => knownKey(x) === d.pick);
    if (!k) return;
    id = k.id; name = k.kind === 'master' ? master().name : k.name || k.id;
    body = { name: k.name || k.id, keys: { ai: (k.keys && k.keys.ai) || undefined, admin: (k.keys && k.keys.admin) || undefined } };
  } else {
    id = d.id.trim(); name = d.name.trim() || id;
    const key = (v) => /^(ssh-|ecdsa-)\S+\s+\S+/.test(v.trim());
    if (!ID_RE.test(id)) d.errors.id = t('dlg.add.err.id');
    if (!key(d.ai)) d.errors.ai = t('err.reason.bad_key');
    if (d.admin.trim() && !key(d.admin)) d.errors.admin = t('err.reason.bad_key');
    body = { name, keys: { ai: d.ai.trim(), admin: d.admin.trim() || undefined } };
  }
  if (!d.errors.id && savedPeer(m.id, id)) d.errors.id = t('dlg.grant.exists', { id });
  if (Object.keys(d.errors).length) { if (d.tab === 'known') d.error = d.errors.id; renderLayer(); return; }
  body.caps = d.level;
  if (ends) body.expires = iso(now() + ends);
  d.busy = true; renderLayer();
  try {
    await api('PUT', `/api/machines/${enc(m.id)}/peers/${enc(id)}`, body);
    closeDialog(true, d);
    toast(t('toast.granted', { who: name, machine: m.name }));
    await loadOverview({ id: m.id }).catch(() => {});
    const p = savedPeer(m.id, id);
    if (p) openEdge(m.id, p); else render();
  } catch (err) {
    d.busy = false;
    if (err.code !== 'cancelled') { d.error = errText(err, m.name); d.raw = vague(err) ? err.message : null; }
    renderLayer();
  }
}
const plain = (el) => { el.classList.add('is-plain'); return el; };
/** A row of the inset form: label left, control right. */
const formRow = (label, control, o = {}) => h('label.gd-row' + (o.top ? '.is-top' : ''), {}, h('span.gd-lab', {}, h('span', { text: label }), o.opt ? h('span.gd-opt', { text: t('dlg.add.optional') }) : null), h('span.gd-ctl', {}, control, o.err ? h('span.gd-err', { role: 'alert' }, icon('error', 12), h('span', { text: o.err })) : null));
function GrantDialog(d) {
  // access: Full control or Read + transfer only, as in add-device (custom settings belong to the permission sheet)
  d.tab = d.tab || 'known'; d.level = d.level === 'full' ? 'full' : 'readonly'; d.ends = d.ends || 'none'; d.errors = d.errors || {};
  for (const k of ['id', 'name', 'ai', 'admin']) if (d[k] === undefined) d[k] = '';
  if (d.known === undefined) loadKnown(d);
  const reachable = allMachines().filter(editable);
  const onMachine = (m, key) => (m.peers || []).some((p) => p.who === key);
  // A visitor passed in by the caller (Relationships, identity sheet, "Use another machine") is FIXED: never swap in
  // another identity; offer only machines where it has no entry yet (and never its own machine).
  if (d.fixedPick === undefined) d.fixedPick = d.pick || null;
  const fp = d.fixedPick;
  const own = (x, key) => (key === SELF ? x.self : VM.identities.some((i) => i.key === key && i.kind === 'device' && i.machineId === x.id));
  const choices = fp ? reachable.filter((x) => !onMachine(x, fp) && !own(x, fp)) : reachable;
  if (!d.machine || !machine(d.machine) || (fp && choices.length && !choices.some((x) => x.id === d.machine))) {
    d.needMachine = true; d.machine = (choices[0] || reachable[0] || master()).id;
  }
  const m = machine(d.machine);
  const free = (d.known || []).filter((k) => !onMachine(m, knownKey(k)) && !(k.kind === 'device' && k.machineId === m.id) && !(knownKey(k) === SELF && m.self));
  // A fixed visitor: show just that one (no list to pick a wrong one from, no New-visitor tab).
  const only = fp ? free.filter((k) => knownKey(k) === fp) : [];
  const known = only.length ? only : free;
  if (only.length) { d.tab = 'known'; d.pick = fp; }
  if (d.known && !fp && !known.some((k) => knownKey(k) === d.pick)) d.pick = known.length ? knownKey(known[0]) : null;
  if (fp && !choices.length) {
    // Nothing left to grant: say so, no action.
    return sheet(d, { cls: 'w520.gd-sheet', title: t('dlg.grant.titleAny'), body: h('div.gd', {}, h('div.gd-group', {}, h('div.gd-empty', { role: 'status' }, h('span', { text: t('gd.allOn') })))) });
  }
  const seen = (k) => (k.seenOn || []).map((id) => machine(id)).filter(Boolean).map((x) => x.name);
  const e = d.errors;
  const pickRow = (k) => {
    const key = knownKey(k); const on = d.pick === key;
    const dev = k.kind === 'master' ? master() : k.kind === 'device' ? machine(k.machineId) : null;
    const label = dev ? dev.name : k.name || k.id;
    const where = seen(k);
    return h('button.gd-pick' + (on ? '.is-on' : ''), { type: 'button', role: 'radio', 'aria-checked': String(on), tabindex: on ? '0' : '-1', data: { focusKey: 'pick-' + key, autofocus: on ? '1' : null }, on: { click: () => { d.pick = key; d.error = null; renderLayer(); } } },
      dev ? osTile(dev, 28) : avatar({ kind: 'outside', id: k.id, key, name: label }, 28),
      h('span.gd-pick-main', {}, h('span.gd-pick-name', {}, h('span', { text: label }), k.kind === 'master' ? h('span.gd-tag', { text: t('role.master') }) : k.kind === 'device' ? h('span.gd-tag', { text: t('role.device') }) : null),
        h('span.gd-pick-sub', { text: where.length ? t('dlg.grant.known.on', { list: fmt.list(where) }) : `${k.id} · ${keysText({ ai: Boolean(k.keys && k.keys.ai), admin: Boolean(k.keys && k.keys.admin) })}` })),
      h('span.gd-check', { 'aria-hidden': 'true' }, on ? icon('check', 16) : null));
  };
  const pickKeys = (ev) => {
    const i = known.findIndex((k) => knownKey(k) === d.pick);
    const j = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: known.length - 1 }[ev.key];
    if (j === undefined || !known[j]) return;
    ev.preventDefault(); d.pick = knownKey(known[j]); renderLayer();
    const el = document.querySelector(`[data-focus-key="${CSS.escape('pick-' + d.pick)}"]`); if (el) el.focus();
  };
  const body = h('div.gd', {},
    d.needMachine ? h('div.gd-group', {}, formRow(t('dlg.grant.machine'), select(d.machine, choices.map((x) => ({ value: x.id, label: x.name + (x.self ? ` (${t('role.master')})` : '') })), (v) => { d.machine = v; d.error = null; renderLayer(); }, t('dlg.grant.machine'), false, { data: { focusKey: 'grant-machine' } }))) : null,
    only.length ? null : tabs([['known', t('gd.tab.known'), 'user'], ['key', t('gd.tab.new'), 'key']], d.tab, (v) => { d.tab = v; d.error = null; renderLayer(); }),
    d.tab === 'known'
      ? (d.known === null || d.known === undefined
        ? h('div.gd-group', { 'aria-busy': 'true' }, [0, 1, 2].map(() => h('div.gd-pick.is-sk', { 'aria-hidden': 'true' }, sk(28, 28), h('span.gd-pick-main', {}, sk(120, 13), sk(160, 11)))), loadingNote())
        : known.length
          ? h('div.gd-group.gd-picks', { role: 'radiogroup', 'aria-label': t('gd.who'), data: { scrollKey: 'grant-known' }, on: { keydown: pickKeys } }, known.map(pickRow))
          : h('div.gd-group', {}, h('div.gd-empty', {}, h('span', { text: d.knownErr || t('gd.known.empty') }), h('button.gd-link', { type: 'button', on: { click: () => { d.tab = 'key'; renderLayer(); } } }, t('gd.tab.new')))))
      : [h('div.gd-group', {},
        formRow(t('dlg.grant.id'), bind(d, 'id', { mono: true, placeholder: t('dlg.grant.id.ph'), maxlength: '32', err: e.id, data: { autofocus: '1' } }), { err: e.id }),
        formRow(t('dlg.grant.name'), bind(d, 'name', { maxlength: '64', placeholder: t('gd.name.ph') }), { opt: true }),
        formRow(t('dlg.grant.ai'), bind(d, 'ai', { area: true, mono: true, rows: '2', placeholder: 'ssh-ed25519 AAAA…', err: e.ai }), { top: true, err: e.ai }),
        formRow(t('dlg.grant.admin'), bind(d, 'admin', { area: true, mono: true, rows: '2', placeholder: 'ssh-ed25519 AAAA…', err: e.admin }), { top: true, opt: true, err: e.admin })),
      h('div.gd-foot', { title: t('dlg.grant.key.hint') }, icon('key', 12), h('span', { text: t('gd.key.hint') }))],
    h('div.gd-group', {},
      formRow(t('dlg.grant.give'), seg([{ value: 'full', label: t('ps.preset.full') }, { value: 'readonly', label: t('ps.preset.readonly') }], d.level, (v) => { d.level = v; renderLayer(); }, 'gd-level', t('dlg.grant.give'))),
      formRow(t('ps.expires'), plain(select(d.ends, Object.keys(ENDS).map((k) => ({ value: k, label: k === 'none' ? t('ps.never') : t('dlg.expiry.' + k) })), (v) => { d.ends = v; }, t('ps.expires'), false, { data: { focusKey: 'grant-ends' } })))),
    d.level === 'full' ? h('div.gd-foot.is-warn', { title: t('ps.run.warn') }, icon('warn', 12), h('span', { text: t('gd.full.warn') })) : null,
    dlgError(d));
  const cant = !editable(m) || (d.tab === 'known' && !d.pick);
  return sheet(d, {
    cls: 'w520.gd-sheet', title: d.needMachine ? t('dlg.grant.titleAny') : t('dlg.grant.title', { machine: m.name }),
    action: { label: t('dlg.grant.submit'), busy: d.busy, disabled: cant, act: 'grant-submit', focusKey: 'grant-submit' },
    onSubmit: () => submitGrant(d, m, known),
    body,
  });
}

export { GrantDialog };
