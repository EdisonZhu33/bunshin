import { btn } from './buttons.js';
import { plainNotes, isDefaultNotes } from './devices-notes.js';
import { bind, dlgError, sheet } from './dialog-shell.js';
import { errText } from './errors.js';
import { group as igroup, toggle } from './inputs.js';
import { ask, closeDialog, openDialog, renderLayer } from './layers.js';
import { toast, toastErr } from './toast.js';
import { api } from '../core/api.js';
import { enc } from '../core/constants.js';
import { loadPolicy, reloadAccess } from '../core/data.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { needUnlock } from '../core/lock.js';
import { render } from '../core/router.js';
import { S, locked, viewOnly } from '../core/state.js';

const switches = [['protect', 'shield'], ['auditLog', 'logs'], ['autoUpdate', 'refresh'], ['notify', 'info'], ['trayActivity', 'activity'], ['desktopElevated', 'cap-admin']];
const fields = [['auditRetentionDays','clock','unit.days'], ['confirmTimeoutSec','clock','unit.seconds'], ['protectExtra','shield'], ['protectAllow','shield']];
const busy = new Map();
const label = (k) => t(k === 'notes' ? 'set.notes' : 'set.feat.' + k);
const group = (key, ...rows) => h('section.dv-section', {}, h('h3.dv-caption', { text: t(key) }), h('div.dv-group', {}, rows));
const glyph = (ic) => h('span.dv-glyph', {}, icon(ic, 16));

async function write(m, k, v) {
  const notes = k === 'notes';
  const result = await api('PUT', '/api/machines/' + enc(m.id) + (notes ? '/notes' : '/features'), notes ? { content: v } : { features: { [k]: v } });
  if (locked()) return;
  const pol = S.policy.get(m.id);
  if (pol && notes) pol.notes = v;
  else if (pol?.features) pol.features[k] = result.features?.[k] ?? v;
  toast(result.applied?.[k] ? t('dv.applied', { v: String(result.applied[k]) }) : t('toast.saved', { machine: m.name }));
  reloadAccess(m.id);
}
async function flip(m, k, v) {
  if (busy.has(m.id)) return;
  if (k === 'protect' && !v && !await ask({ type: 'protect', machine: m.id })) return;
  busy.set(m.id, k); render();
  try { await write(m, k, v); }
  catch (err) {
    if (err.message && ['E_APPLY', 'bad_request', 'rejected'].includes(err.code)) toast(t('dv.applyFailed', { v: err.message }), 'error');
    else toastErr(err, m.name);
  }
  finally { busy.delete(m.id); render(); }
}
/** The notes row's text: the first line as plain text (no Markdown marks), or 默认说明 / Default notes for the gate's own. */
const notesLine = (text) => (isDefaultNotes(text) ? t('dv.notes.default') : plainNotes(text).split('\n')[0]);
function deviceFeatures(m) {
  const pol = S.policy.get(m.id);
  const isLocked = locked();
  if (!pol && !isLocked) queueMicrotask(() => { if (!locked() && !S.policy.has(m.id)) loadPolicy(m.id); });
  const f = isLocked ? {} : pol?.features || m.features || {};
  const info = isLocked ? {} : pol?.info || S.ov?.machines.get(m.id)?.info || {};
  const lock = () => icon('lock', 13);
  const open = (k) => needUnlock(async () => {
    if (!S.policy.get(m.id)?.features) await loadPolicy(m.id);
    const latest = S.policy.get(m.id);
    if (!latest?.features) { if (latest?.error) toastErr(latest.error, m.name); return; }
    const current = k === 'notes' ? latest.notes : latest.features[k];
    const value = Array.isArray(current) ? current.join('\n') : String(current ?? '');
    const fixed = (latest.info || S.ov?.machines.get(m.id)?.info)?.fixedPaths;
    openDialog({ type: 'deviceValue', machine: m.id, key: k, value, fixed });
  });
  const valueRow = (k, ic, value) => h('button.dv-feat', { type: 'button', disabled: viewOnly() || (!isLocked && !pol?.features), on: { click: () => open(k) } },
    glyph(ic), h('span.dv-label', { text: k === 'notes' ? (value || t('dv.addNotes')) : label(k), title: k === 'notes' ? value : null }), k !== 'notes' && h('small', { text: value }),
    icon(isLocked ? 'lock' : 'chevron-right', 13));
  const rows = switches.filter(([k]) => m.os === 'windows' || !['notify','trayActivity','desktopElevated'].includes(k)).map(([k, ic]) => {
    const unsupported = info.featureSupport?.[k] === false || (k === 'autoUpdate' && m.os === 'windows' && info.featureSupport?.autoUpdate !== true);
    const hint = k === 'autoUpdate' && unsupported ? t('dv.manualUpdate') : k === 'notify' ? t('dv.notify') : k === 'desktopElevated' ? t('dv.elevated') : t('set.feat.' + k + '.hint');
    return h('div.dv-feat', { title: hint }, glyph(ic), h('span.dv-label', {}, label(k),
      unsupported && h('small', { text: k === 'autoUpdate' ? hint : t('err.unavailable') }),
      !unsupported && k === 'desktopElevated' && h('small', { text: hint }),
      k === 'autoUpdate' && info.lastAutoCheck && h('small', { text: t('dv.lastCheck', { v: new Date(info.lastAutoCheck).toLocaleString(document.documentElement.lang) }) })),
    busy.get(m.id) === k && h('i.spin'), isLocked ? lock() : toggle(Boolean(f[k]), (v) => flip(m, k, v), label(k), { disabled: unsupported || !pol?.features || pol.loading || busy.has(m.id), 'aria-busy': String(busy.has(m.id)) }));
  });
  return [group('dv.features', rows, pol?.error && btn('ghost', t('btn.retry'), () => loadPolicy(m.id), 'refresh', { title: errText(pol.error) }),
    fields.map(([k, ic, unit]) => valueRow(k, ic, isLocked || f[k] == null ? '—' : unit ? f[k] + ' ' + t(unit) : String(f[k].length)))),
    group('set.notes', valueRow('notes', 'book', isLocked ? t('set.notes') : notesLine(pol?.notes ?? m.notes ?? '')))];
}
function DeviceValueDialog(d, m) {
  const k = d.key;
  const paths = k === 'protectExtra' || k === 'protectAllow';
  const notes = k === 'notes';
  const save = async () => {
    let value = d.value;
    if (paths) value = value.split('\n').map((p) => p.trim()).filter(Boolean);
    else if (!notes) {
      value = Number(value);
      if (!Number.isSafeInteger(value) || value < 1) { d.error = t('set.feat.badNumber', { name: label(k) }); renderLayer(); return; }
    }
    if (k === 'protectAllow' && value.some((p) => !S.policy.get(m.id)?.features?.protectAllow?.includes(p))
        && !await ask({ type: 'protect', machine: m.id, allow: true })) return;
    d.busy = true; d.sticky = true; renderLayer();
    try { await write(m, k, value); d.sticky = false; closeDialog(true, d); render(); }
    catch (err) { d.error = errText(err, m.name); d.raw = err.message; d.busy = false; d.sticky = false; renderLayer(); }
  };
  // the value in one inset group row (no label repeating the title), the hint as the group's footer
  const unit = fields.find(([f]) => f === k)?.[2];
  const input = bind(d, 'value', { area: paths || notes, rows: notes ? 8 : 4, mono: paths, inputmode: paths || notes ? null : 'numeric', 'aria-label': label(k), data: { autofocus: '1' } });
  const valueGroup = igroup([h('div.dv-valrow' + (paths || notes ? '.is-area' : ''), {}, input, unit && h('span.dv-unit', { text: t(unit) }))],
    { foot: t(notes ? 'set.notes.hint' : 'set.feat.' + k + '.hint') });
  const fixed = (key, values) => igroup([values?.length ? h('pre.dv-fixed', { text: values.join('\n') }) : h('div.dv-empty', { text: t('dv.pathsUnreported') })], { head: t(key) });
  const action = { label: t('btn.done'), busy: d.busy, focusKey: 'value-done' };
  return sheet(d, { cls: 'w520.dv-sheet', title: label(k),
    // number fields: Enter saves; the text boxes need Enter for new lines
    ...(paths || notes ? { action: { ...action, onClick: save } } : { action, onSubmit: save }),
    onCancel: d.busy ? () => {} : undefined,
    body: [valueGroup,
      paths && fixed('dv.fixedCore', [...new Set([...(d.fixed?.core?.read || []), ...(d.fixed?.core?.write || [])])]),
      paths && fixed('dv.fixedStartup', d.fixed?.startup), dlgError(d)] });
}

export { deviceFeatures, DeviceValueDialog };
