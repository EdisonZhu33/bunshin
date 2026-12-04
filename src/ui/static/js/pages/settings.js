import { cmdBox } from '../components/clipboard.js';
import { errText, vague } from '../components/errors.js';
import { loadingNote } from '../components/feedback.js';
import { openUnlockPop } from '../components/header.js';
import { deviceTile, masterMini } from '../components/identity.js';
import { group, groupRow, seg } from '../components/inputs.js';
import { ask, closeDialog, guardLeave, openDialog, renderLayer } from '../components/layers.js';
import { offlineText, refreshOne, versionText } from '../components/machine-status.js';
import { openSettingsSheet } from '../components/settings-dialog.js';
import { toast, toastErr } from '../components/toast.js';
import { api, apiStream, failure, rawFetch } from '../core/api.js';
import { enc } from '../core/constants.js';
import { loadOverview, loadState, markLocked, refreshMachines } from '../core/data.js';
import { h } from '../core/dom.js';
import { changes, dropDrafts } from '../core/drafts.js';
import { I, fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { lockNow, needUnlock } from '../core/lock.js';
import { allMachines, isOff, machine, master, ts } from '../core/model.js';
import { go, render, scheduleRender } from '../core/router.js';
import { S, feature, locked, resolveTheme, selfId, setLang, setTheme, ui, viewOnly } from '../core/state.js';
import { lockLeft } from '../core/timers.js';

/* ---------- Settings (SPEC 6.5): inset grouped lists, short words, one sheet shell ---------- */
/** A strong text button at the end of a row (解锁 / 立即锁定 / 检查更新 …). */
const textBtn = (label, onClick, focusKey, o = {}) => h('button.textbtn.strong' + (o.danger ? '.is-danger' : ''), { type: 'button', disabled: o.disabled || o.busy || null,
  'aria-busy': o.busy ? 'true' : null, data: { focusKey: focusKey || null }, on: { click: onClick } }, o.busy ? h('i.spin') : null, h('span', { text: label }));
/** Rows that need the key wear a small lock instead of the chevron while locked (one glyph, no extra words). */
const keyed = (o) => (locked() && !viewOnly() ? { ...o, chevron: false, value: icon('lock', 13, 'set-lock') } : o);

let registration = null;
let registrationBusy = false;
async function registerKey(passphrase) {
  if (registrationBusy) return;
  registrationBusy = true;
  try {
    registration = await api('POST', passphrase ? '/api/setup/passphrase' : '/api/admin-key', passphrase ? { passphrase } : {});
  } finally {
    // Setup can create the key even if registration or the response is interrupted.
    await loadState().catch(() => {});
    registrationBusy = false;
    refreshMachines();
    if (!locked()) loadOverview();
    render();
  }
}
function setupKey() {
  openSettingsSheet('setupKey', async (d) => {
    if (!d.pass) throw new Error(t('settings.passEmpty'));
    if (d.pass !== d.again) throw new Error(t('settings.mismatch'));
    await registerKey(d.pass);
  });
}
function keyResults(showRetry = true) {
  if (!registration || locked()) return null;
  const rows = [registration.self && { ...registration.self, id: selfId() }, ...(registration.results || [])].filter(Boolean);
  const good = (r) => ['present', 'updated', 'set'].includes(r.state);
  return h('div.settings-results', { role: 'status' }, rows.map((r) => h('div.set-res' + (good(r) ? '' : '.is-bad'), {},
    icon(good(r) ? 'check' : 'warn', 13), h('b', { text: machine(r.id)?.name || r.id }), h('span', { text: I.has('settings.key.' + r.state) ? t('settings.key.' + r.state) : r.state }),
    r.error ? h('p', { text: r.error }) : null, r.command ? cmdBox(r.command) : null)),
    showRetry && rows.some((r) => !good(r)) ? textBtn(t('settings.retryKeys'), () => registerKey().catch(toastErr), 'set-retry-keys', { busy: registrationBusy }) : null);
}
function backupForm() {
  openSettingsSheet('backup', async (d) => {
    if (d.keys && !d.pass) throw new Error(t('settings.passEmpty'));
    await downloadBackup(d.keys ? { withKeys: true, passphrase: d.pass } : { withKeys: false });
  });
}
function SettingsGeneral() {
  const m = master();
  const isLocked = locked();
  const ro = viewOnly();
  const st = S.state || {};
  const noKey = st.initialized && st.hasAdminKey === false;
  const importInput = h('input.vh', { type: 'file', accept: '.gz,.json.gz,application/gzip', tabindex: '-1', 'aria-hidden': 'true',
    on: { change: (e) => { importFile(e.target.files[0]); e.target.value = ''; } } });
  const restoreAllowed = feature('restore') && !ro;
  const restoreEvents = {
    click: () => needUnlock(() => document.querySelector('.settings-page input[type=file]')?.click()),
    dragover: (e) => { e.preventDefault(); if (restoreAllowed) e.currentTarget.classList.add('is-over'); },
    dragleave: (e) => e.currentTarget.classList.remove('is-over'),
    drop: (e) => { e.preventDefault(); e.currentTarget.classList.remove('is-over'); if (restoreAllowed) importFile(e.dataTransfer.files[0]); },
  };
  const passSub = noKey ? t('settings.noKey') : ro ? t('lock.viewOnly') : isLocked ? t('set.pass.locked')
    : h('span', { data: { lockleft: 'set.pass.unlocked' }, text: t('set.pass.unlocked', { t: lockLeft() }) });
  const passAct = noKey ? textBtn(t('settings.setup'), setupKey, 'set-setup')
    : ro ? null : isLocked ? textBtn(t('btn.unlock'), (e) => openUnlockPop(e.currentTarget), 'set-unlock')
    : textBtn(t('set.pass.lockNow'), () => guardLeave(lockNow), 'set-lock');
  const upd = S.update?.latest;
  return [
    group([
      groupRow({ icon: 'globe', label: t('set.lang'), control: seg([{ value: 'zh-CN', label: t('set.lang.zh'), lang: 'zh-CN' }, { value: 'en', label: t('set.lang.en'), lang: 'en' }], I.getLang(), setLang, 'seg-sm', t('set.lang')) }),
      groupRow({ icon: resolveTheme() === 'dark' ? 'moon' : 'sun', label: t('set.theme'), control: seg(['light', 'dark', 'system'].map((value) => ({ value, label: t('set.theme.' + value) })), ui.theme, setTheme, 'seg-sm', t('set.theme')) }),
    ], { head: t('set.nav.general') }),
    group([
      groupRow({ icon: isLocked || noKey ? 'lock' : 'unlock', iconCls: isLocked || noKey ? null : 'is-accent', label: t('set.pass'), sub: passSub, control: passAct }),
      keyResults(),
    ], { head: t('settings.security') }),
    group([
      groupRow({ icon: 'cap-forward', label: t('btn.forward'), value: S.forwards.length ? String(S.forwards.length) : null, onClick: () => openDialog({ type: 'fwd' }), focusKey: 'set-fwd' }),
      groupRow(keyed({ icon: 'plus', label: t('btn.addDevice'), onClick: () => needUnlock(() => openDialog({ type: 'add', tab: 'push' })), disabled: ro, focusKey: 'set-add' })),
    ], { head: t('settings.connections') }),
    group([
      groupRow({ icon: 'refresh', label: t('set.upd'), sub: [st.version && 'v' + st.version, upd?.same && t('set.upd.latest')].filter(Boolean).join(' · ') || null,
        control: textBtn(t('set.upd.check'), () => needUnlock(() => { go('#settings/maintenance'); loadUpdate(true); }), 'set-check',
          { disabled: ro || !feature('update'), busy: S.updateLoading }) }),
      groupRow(keyed({ icon: 'download', label: t('set.backup'), onClick: () => needUnlock(backupForm), disabled: ro, focusKey: 'set-backup' })),
      groupRow(keyed({ icon: 'upload', label: t('settings.restore'), onClick: restoreEvents.click, disabled: !restoreAllowed, focusKey: 'set-restore', attrs: { on: restoreEvents } })),
      importInput,
    ], { head: t('settings.maintenance'), side: h('a.settings-maint-link', { href: '#settings/maintenance', 'aria-label': t('settings.more') }, t('settings.options'), icon('chevron-right', 12)) }),
    group([
      groupRow({ icon: 'info', label: t('fact.version'), value: st.version ? 'v' + st.version : '—' }),
      groupRow({ icon: 'crown', label: t('role.master'), value: m.name, onClick: () => go('#machines/' + enc(m.id)), focusKey: 'set-master' }),
    ], { head: t('settings.about') }),
  ];
}
// Older consumers import these hooks. Device feature edits now live in their own sheets.
const featDrafts = new Map();
const settingsDirty = () => 0;
const saveSettingsShortcut = () => false;
const allEdits = () => changes();
function dropAllEdits() { dropDrafts(); featDrafts.clear(); }
function enterSettings() {
  if (feature('update') && !S.update && !S.updateLoading) loadUpdate(false);
}

async function loadUpdate(check) {
  S.updateLoading = true; scheduleRender();
  try {
    const r = await api('GET', '/api/update' + (check ? '?check=1' : ''));
    const keep = !check && S.update && S.update.latest ? S.update.latest : null;
    S.update = Object.assign(r, { latest: r.latest || keep });
    S.updateError = null;
  } catch (err) {
    // The result (or the error) shows once, in the Updates group: no toast on top of it (review r2 design.problems[14]).
    if (err.status === 404 || err.code === 'unavailable') S.state.features = Object.assign({}, S.state.features, { update: false });
    else if (!['locked', 'cancelled'].includes(err.code)) S.updateError = err;
  }
  S.updateLoading = false; scheduleRender();
}
/** What the Updates list says about one machine: [state text, tone, can it be updated from here, longer reason]. */
function updateState(m) {
  const mine = S.state && S.state.version;
  const latest = S.update && S.update.latest;
  if (m.self) {
    if (latest && latest.version && !latest.same) return [t('set.upd.available'), '.is-new', true];
    return [latest && latest.same ? t('set.upd.latest') : t('set.upd.unchecked'), '', false];
  }
  if (m.checking) return [t('status.checking'), '', false];
  if (isOff(m)) return [offlineText(m), '.is-off', false];
  if (m.os === 'windows' && m.selfCaps && (m.selfCaps.admin || 'deny') === 'deny') return [t('settings.upd.needAdmin'), '', false, t('settings.updateAdmin')];
  if (m.selfCaps && ['transfer', 'write', 'run'].some((c) => (m.selfCaps[c] || 'deny') === 'deny')) return [t('settings.upd.noAccess'), '', false, t('set.upd.noperm')];
  if (m.version && mine && m.version !== mine) return [t('settings.upd.differs'), '.is-new', true, t('set.upd.differs', { v: mine })];
  return [t('set.upd.same'), '', false];
}
const startUpdate = (ids) => needUnlock(() => ask({ type: 'confirmUpdate', ids }).then((ok) => { if (ok) runUpdates(ids); }));
/** Run the updates one after another in a progress dialog: devices first, the master last (it needs a reopen). */
async function runUpdates(ids) {
  const order = ids.slice().sort((a, b) => (a === selfId()) - (b === selfId()));
  const d = openDialog({ type: 'updating', ids: order, at: 0, results: {}, log: '', running: true, sticky: true });
  const write = (line) => { d.log += line + '\n'; const pre = document.querySelector('[data-update-log]'); if (pre) { pre.textContent = d.log; pre.scrollTop = pre.scrollHeight; } };
  for (let i = 0; i < order.length; i++) {
    const id = order[i]; const m = machine(id);
    d.at = i; renderLayer();
    if (order.length > 1) write(`== ${m ? m.name : id} ==`);
    try {
      const r = await apiStream(id === selfId() ? '/api/update' : `/api/machines/${enc(id)}/update`, {}, write);
      d.results[id] = { ok: true };
      if (id === selfId()) ui.banner = t('banner.updated', { v: r.version || '' });
    } catch (err) {
      d.results[id] = { ok: false, text: errText(err, m ? m.name : id), raw: vague(err) ? err.message : null };
      if (err.code === 'locked' || err.code === 'bad_token' || err.code === 'network') break;
    }
  }
  d.running = false; d.sticky = false; d.at = order.length;
  for (const id of order) if (id !== selfId() && d.results[id]) refreshOne(id);
  loadUpdate(false);
  render();
}
async function doRollback() {
  if (!(await ask({ type: 'rollback' }))) return;
  try {
    const r = await api('POST', '/api/update/rollback', {});
    ui.banner = t('banner.updated', { v: r.version || '' });
    toast(t('toast.rolledBack', { v: r.version || '' }));
    S.update = null; loadUpdate(false);
  } catch (err) { toastErr(err); }
  render();
}
async function downloadBackup(options) {
  try {
    const res = await rawFetch('POST', '/api/backup', options);
    if (!res.ok) throw await failure(res);
    const blob = await res.blob();
    const name = /filename="?([^";]+)"?/.exec(res.headers.get('Content-Disposition') || '');
    const url = URL.createObjectURL(blob);
    const a = h('a.vh', { href: url, download: name ? name[1] : 'bunshin-backup.json.gz' });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(t('toast.backup'));
  } catch (err) { if (err.status === 423) markLocked(); throw err; }
}
/** Read a chosen backup file and ask the server what importing it would change (nothing is written yet). */
function importFile(file) {
  if (!file) return;
  if (file.size > 16 * 1024 * 1024) { toast(t('err.too_large'), 'error'); return; }
  needUnlock(async () => {
    let data;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      data = btoa(bin);
    } catch (e) { toast(t('err.bad_backup'), 'error'); return; }
    const d = { type: 'restore', name: file.name, data, plan: null, pass: '', busy: true, error: null };
    openDialog(d);
    planRestore(d);
  });
}
async function planRestore(d) {
  d.busy = true; d.error = null; renderLayer();
  try {
    d.plan = await api('POST', '/api/restore', { data: d.data, dryRun: true, passphrase: d.pass || undefined });
  } catch (err) {
    if (err.code === 'cancelled') { closeDialog(false, d); return; }
    d.error = errText(err);
    if (!d.plan && err.code !== 'bad_passphrase') { closeDialog(false, d); toast(d.error, 'error'); return; }
  }
  d.busy = false; renderLayer();
}
async function runRestore(d) {
  d.busy = true; d.error = null; renderLayer();
  try {
    const r = await api('POST', '/api/restore', { data: d.data, dryRun: false, overwrite: true, passphrase: d.pass || undefined });
    closeDialog(true, d);
    toast(t('toast.imported', { n: (r.written || []).length }));
    S.ov = null; S.policy.clear(); featDrafts.clear();
    await loadState().catch(() => {});
    refreshMachines(); if (!locked()) loadOverview();
    render();
  } catch (err) {
    d.busy = false;
    if (err.code !== 'cancelled') d.error = errText(err);
    renderLayer();
  }
}
function SettingsMaintenance() {
  const canUpdate = feature('update');
  const ro = viewOnly();
  const ms = allMachines().filter((m) => m.self || !m.virtual);
  const able = canUpdate && !ro ? ms.filter((m) => updateState(m)[2]) : [];
  const latest = S.update && S.update.latest;
  const checking = Boolean(S.updateLoading);
  const canRollback = Boolean(S.update && S.update.canRollback);
  const rows = ms.map((m) => {
    const [state, tone, can, why] = updateState(m);
    return h('div.grow.has-ic.upd-row', {}, deviceTile(m, 28),
      h('span.glab', {}, h('span.upd-name', {}, h('span', { text: m.name }), m.self ? masterMini() : null), h('span.sub.tnum', { text: versionText(m) })),
      h('span.upd-state' + tone, { title: why || null }, tone === '.is-off' ? icon('link-off', 13) : tone === '.is-new' ? icon('download', 13) : null, h('span', { text: state })),
      can && canUpdate && !ro ? textBtn(t('set.upd.one'), () => startUpdate([m.id]), 'upd-' + m.id) : null);
  });
  const checked = latest?.checkedAt ? t('set.upd.last', { t: fmt.stamp(ts(latest.checkedAt)) })
    : S.update?.lastAutoCheck ? t('set.upd.last', { t: fmt.stamp(ts(S.update.lastAutoCheck)) }) : null;
  const problem = latest?.error ? t('set.upd.noGithub') : S.updateError ? errText(S.updateError) : null;
  return [
    canUpdate ? group([
      problem ? h('div.staterow.is-warn.upd-err', { role: 'status' }, icon('warn', 15, 'staterow-ic'), h('span.staterow-t', { text: problem })) : null,
      ...rows,
      able.length > 1 ? groupRow({ icon: 'download', iconCls: 'is-accent', label: t('set.upd.all'), link: true, onClick: () => startUpdate(able.map((m) => m.id)), focusKey: 'upd-all' }) : null,
      canRollback && !ro ? groupRow({ icon: 'history', label: t('set.upd.rollback'), link: true, onClick: () => needUnlock(doRollback), focusKey: 'upd-back' }) : null,
    ], { head: t('set.upd'), foot: checked, side: textBtn(t('set.upd.check'), () => needUnlock(() => loadUpdate(true)), 'upd-check', { disabled: ro, busy: checking }) })
      : group([h('div.set-cli', {}, cmdBox('bunshin update'), cmdBox('bunshin update --machine <ID>'))], { head: t('set.upd.cli') }),
    !feature('restore') && !ro ? group([h('div.set-cli', {}, cmdBox(t('set.import.cmd')))], { head: t('set.import.cli') }) : null,
    group([
      groupRow(keyed({ icon: 'key', label: t('settings.retryKeys'), onClick: () => needUnlock(() => registerKey().catch(toastErr)), disabled: registrationBusy || ro, focusKey: 'set-sync' })),
      keyResults(false),
    ], { head: t('settings.security') }),
    group([
      groupRow(keyed({ danger: true, label: t('settings.uninstall'), onClick: () => needUnlock(uninstallForm), disabled: ro, focusKey: 'set-uninstall' })),
      uninstallReport ? h('div.settings-results', { role: 'status' }, ['kept', 'removed', 'warnings'].map((k) =>
        h('div', {}, h('b', { text: t('settings.' + k) }), h('ul', {}, (uninstallReport[k]?.length ? uninstallReport[k] : ['—']).map((v) => h('li', { text: v })))))) : null,
    ], { head: t('set.danger') }),
  ];
}
let uninstallReport = null;
function uninstallForm() {
  openSettingsSheet('uninstall', async (d) => {
    try { uninstallReport = await api('POST', '/api/uninstall', { keepData: d.keep }, { noUnlock: true }); }
    finally { markLocked(); await loadState().catch(() => {}); render(); }
  });
}

function SettingsPage() {
  const section = ['devices', 'maintenance'].includes(ui.args[0]) ? ui.args[0] : 'general';
  const subpage = section !== 'general';
  if (section === 'devices') {
    const target = ui.args[1] || selfId();
    queueMicrotask(() => go(target ? '#machines/' + enc(target) : '#machines'));
    return h('section.page', {}, loadingNote());
  }
  const content = section === 'maintenance' ? SettingsMaintenance() : SettingsGeneral();
  return h('section.page.settings-page' + (subpage ? '.settings-subpage' : ''), {},
    subpage ? h('a.settings-back', { href: '#settings' }, icon('chevron-left', 14), t('set.title')) : null,
    h('div.page-head', {}, h('h1', { text: t(subpage ? 'settings.maintenance' : 'set.title') })), content);
}

export { SettingsPage, allEdits, dropAllEdits, enterSettings, featDrafts, planRestore, runRestore, saveSettingsShortcut, settingsDirty };
