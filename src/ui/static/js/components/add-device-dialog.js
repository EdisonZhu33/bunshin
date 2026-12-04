import { btn } from './buttons.js';
import { cmdBox, copyText, midCut } from './clipboard.js';
import { bind, dlgError, field, levelSeg, sheet, tabs } from './dialog-shell.js';
import { errText, netLine, techDetails, vague } from './errors.js';
import { avatar } from './identity.js';
import { routeBody, routeFields, row } from './devices-routes.js';
import { group, groupRow, seg, select } from './inputs.js';
import { ask, closeDialog, renderLayer } from './layers.js';
import { toast, toastErr } from './toast.js';
import { api, apiStream } from '../core/api.js';
import { ID_RE, MIN, SELF, enc, now } from '../core/constants.js';
import { loadOverview, refreshMachines } from '../core/data.js';
import { h } from '../core/dom.js';
import { I, fmt, parts, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { needUnlock, requireUnlock } from '../core/lock.js';
import { identOf, machine, master, ts } from '../core/model.js';
import { peerLabel } from '../core/permission-actions.js';
import { go } from '../core/router.js';
import { S, locked, ui } from '../core/state.js';

/* ---------- add a device: push from the master, or a pairing code (SPEC 8.2) ---------- */
const TTLS = [['10m', 'unit.min', 10, 600], ['30m', 'unit.min', 30, 1800], ['1h', 'unit.hour', 1, 3600], ['8h', 'unit.hour', 8, 28800], ['24h', 'unit.hour', 24, 86400]];
function pushSteps(d) {
  const at = d.stage === 'done' ? 7 : d.step || 1;
  const step = (n) => {
    const st = n < at ? 'done' : n === at ? (d.stage === 'failed' ? 'failed' : 'running') : 'pending';
    return h('li.step.is-' + st, {}, h('span.step-mark', {}, st === 'done' ? icon('check', 13) : st === 'failed' ? icon('close', 13) : st === 'running' ? h('i.spin') : h('span', { text: String(n) })),
      h('div.step-main', {}, h('span.step-t', { text: t('push.step.' + n) }), st === 'failed' ? [h('span.step-err', { role: 'alert', text: d.failText || t('err.failed') }),
        d.failReason === 'push_not_posix' ? btn('sm', t('dlg.add.usePair'), () => { Object.assign(d, { stage: 'form', tab: 'pair', error: null }); renderLayer(); }, 'key', { data: { focusKey: 'push-use-pair' } }) : null,
        d.raw ? techDetails(d.raw) : null] : null));
  };
  return [
    d.stage === 'done' ? h('div.push-done', { role: 'status' }, h('span.push-ok', {}, icon('check', 20)), h('b', { text: t('dlg.add.done', { name: d.doneName || d.id }) })) : h('p.modal-text', {}, parts('dlg.add.progress', { ssh: h('b.mono', { text: d.ssh.trim() }) })),
    h('ol.steps', {}, [1, 2, 3, 4, 5, 6].map(step)),
    h('details.rawlog', { open: d.logOpen || null, on: { toggle: (e) => { d.logOpen = e.target.open; } } }, h('summary', {}, icon('chevron-right', 13), h('span', { text: t('dlg.add.output') })), h('pre.mono', { data: { pushLog: '1', scrollKey: 'push-log' }, text: pushLog(d) })),
  ];
}
/* The installer's progress lines (src/ops/push.js prints them in Chinese): the known ones are
   rewritten through the dictionary so they follow the page language; anything else (the remote
   install script's own output, errors) is shown as it came. */
const PUSH_LINES = [
  [/^\[1\/6\] 探测 (.+?) …$/, 'push.log.probe', (m) => ({ target: m[1] })],
  [/^(\S+) (\S+)，用户 (\S+)，node (.+?)，可用 (.+)$/, 'push.log.facts', (m) => ({ os: m[1], arch: m[2], user: m[3], node: m[4] === '无（将自动下载）' ? t('push.log.nodeAuto') : m[4], free: m[5] })],
  [/^\[2\/6\] 上传安装包（(\d+) KB）…$/, 'push.log.upload', (m) => ({ kb: Number(m[1]) })],
  [/^\[3\/6\] 在目标机器上安装（Node、引擎、守门程序）…$/, 'push.log.install'],
  [/^\[4\/6\] 授权本机 (\S+)（([^）]+)）及 (.+?) …$/, 'push.log.grantMore', (m) => ({ id: m[1], caps: m[2], more: m[3] })],
  [/^\[4\/6\] 授权本机 (\S+)（([^）]+)） …$/, 'push.log.grant', (m) => ({ id: m[1], caps: m[2] })],
  [/^\[5\/6\] 读取并固定目标的 SSH 主机密钥 …$/, 'push.log.hostkey'],
  [/^\[6\/6\] 用 bunshin 密钥验证连接 …$/, 'push.log.verify'],
  [/^完成：(\S+)（(.+)，(\S+)，bunshin (\S+)）$/, 'push.log.done', (m) => ({ id: m[1], name: m[2], os: m[3], version: m[4] })],
  [/^注意：No management key yet/, 'push.log.noAdmin'],
];
function pushLine(line) {
  const lead = /^\s*/.exec(line)[0]; const text = line.trim();
  const step = /^\[\d\/6\] /.exec(text);
  for (const [re, key, params] of PUSH_LINES) {
    const m = re.exec(text);
    if (m) return lead + (step ? step[0] : '') + t(key, params ? params(m) : undefined);
  }
  return line;
}
const pushLog = (d) => (d.lines || []).map(pushLine).join('\n') + ((d.lines || []).length ? '\n' : '');
function checkPush(d) {
  const e = {};
  const ssh = d.host.trim(); const port = Number(d.port || 22); const id = d.id.trim();
  if (!ssh || /\s/.test(ssh)) e.host = t('dlg.add.err.ssh');
  if (!Number.isInteger(port) || port < 1 || port > 65535) e.port = t('dlg.add.err.port');
  if (!ID_RE.test(id)) e.id = t('dlg.add.err.id'); else if (machine(id)) e.id = t('err.exists');
  return e;
}
async function runPush(d) {
  d.errors = checkPush(d);
  if (Object.keys(d.errors).length) { renderLayer(); const bad = document.querySelector('#layer .is-err'); if (bad) bad.focus(); return; }
  let route;
  try { route = routeBody(d); } catch (err) { d.error = err.message; renderLayer(); return; }
  try { await requireUnlock(); } catch (e) { return; }
  if (d.mode === 'via') {
    d.busy = true; d.error = null; renderLayer();
    try {
      await api('POST', '/api/machines', { id: d.id.trim(), name: d.name.trim() || undefined, hostKey: d.hostKey?.trim() || undefined, routes: [route] });
      await refreshMachines(); if (!locked()) loadOverview();
      if (ui.dialogs.includes(d)) { closeDialog(true, d); go('#machines/' + d.id.trim()); }
    } catch (err) { d.error = errText(err); d.raw = err.message; }
    finally { d.busy = false; renderLayer(); }
    return;
  }
  d.ssh = route.user ? route.user + '@' + route.host : route.host;
  const grants = Object.entries(d.grants).filter(([, v]) => v === 'full' || v === 'readonly').map(([peer, v]) => `${peer}:${v}`);
  const body = { id: d.id.trim(), ssh: d.ssh.trim(), port: Number(d.port || 22), jump: route.jump, caps: d.caps || 'full+manage', name: d.name.trim() || undefined, grants };
  Object.assign(d, { stage: 'progress', step: 1, lines: [], failText: null, failReason: null, raw: null, sticky: false });
  renderLayer();
  const onLine = (line) => {
    d.lines.push(line);
    const m = /^\s*\[(\d)\/6\]/.exec(line);
    const pre = document.querySelector('[data-push-log]');
    if (m && Number(m[1]) !== d.step) { d.step = Number(m[1]); if (ui.dialogs.includes(d)) renderLayer(); } else if (pre) { pre.textContent = pushLog(d); pre.scrollTop = pre.scrollHeight; }
  };
  try {
    const r = await apiStream('/api/push', body, onLine);
    d.stage = 'done'; d.doneName = (r.machine && (r.machine.name || r.machine.id)) || body.name || body.id;
    if (!ui.dialogs.includes(d)) toast(t('dlg.add.done', { name: d.doneName }));
    refreshMachines(); if (!locked()) loadOverview();
  } catch (err) {
    d.stage = 'failed';
    if (err.detail && err.detail.step) d.step = err.detail.step;
    const host = body.ssh.slice(body.ssh.lastIndexOf('@') + 1) + (body.port !== 22 ? ':' + body.port : '');
    d.failText = I.has('err.net.' + err.code) ? netLine(err.code, host) : errText(err);
    d.failReason = err.reason || null;
    d.raw = vague(err) ? err.message : null;
    // the reason is said once, in the failed step; the raw message goes to the (collapsed) installer output
    // unless Technical details under the step already carries it
    if (err.message && !d.raw && err.message !== d.failText) d.lines.push('✗ ' + err.message);
    if (!ui.dialogs.includes(d)) toast(d.failText, 'error');
  }
  if (ui.dialogs.includes(d)) renderLayer();
}
/* ---------- pairing codes: create, list, revoke (review r2 code.problems[1]) ---------- */
const tsOf = (v) => (typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : ts(v));
/** The record id (token) inside a code: bunshin1.<base64url JSON with t>. Null when unreadable. */
function tokenOf(code) {
  try {
    const b = String(code).replace(/^bunshin1\./, '').replace(/-/g, '+').replace(/_/g, '/');
    const m = /"t"\s*:\s*"([0-9a-f]{32})"/.exec(atob(b + '='.repeat((4 - (b.length % 4)) % 4)));
    return m ? m[1] : null;
  } catch (e) { return null; }
}
/** Pairing errors name this computer (the master) and start with what failed. */
function pairErr(err) {
  const name = master().name;
  if (err.code === 'rejected' && err.reason === 'too_old') return t('dv.pair.tooOld', { machine: name });
  return t('dv.pair.err', { why: errText(err, name) });
}
async function createPair(d) {
  const ttl = TTLS.find(([v]) => v === d.ttl) || TTLS[0];
  d.pairBusy = true; d.error = null; d.raw = null; renderLayer();
  try {
    const r = await api('POST', '/api/pair', { ttlSec: ttl[3], kind: d.kind || 'join', caps: d.kind === 'accessor' ? d.accessCaps || 'readonly' : undefined });
    let at = tsOf(r.expires);
    if (!Number.isFinite(at) || !at) at = now() + ttl[3] * 1000;
    d.pair = { ...r.commands, code: r.code, kind: r.kind || d.kind || 'join', at, token: tokenOf(r.code) };
    d.knownIds = S.machines.map((m) => m.id);
    loadPairs(d);
  } catch (err) { if (err.code !== 'cancelled') { d.error = pairErr(err); d.raw = vague(err) ? err.message : null; } }
  d.pairBusy = false; renderLayer();
}
/** The codes still waiting on this computer (GET /api/pair). Quietly absent when locked or unsupported. */
function loadPairs(d) {
  if (locked() || d.pairsLoading) return;
  d.pairsLoading = true;
  api('GET', '/api/pair', undefined, { passive: true })
    .then((r) => { d.pairs = Array.isArray(r.pairs) ? r.pairs : []; d.pairsError = null; })
    .catch((err) => { d.pairs = null; d.pairsError = err.code === 'rejected' || err.code === 'locked' || err.code === 'gate_denied' ? null : errText(err, master().name); })
    .finally(() => { d.pairsLoading = false; d.pairsAt = now(); if (ui.dialogs.includes(d)) renderLayer(); });
}
async function revokePair(d, token) {
  if (!token || !(await ask({ type: 'cancelPair' }))) return;
  try {
    await api('DELETE', '/api/pair/' + enc(token));
    toast(t('dv.pair.revoked'));
    if (d.pair && d.pair.token === token) d.pair = null;
  } catch (err) { toastErr(err, master().name); }
  d.pairs = (d.pairs || []).filter((p) => p.token !== token);
  loadPairs(d);
  if (ui.dialogs.includes(d)) renderLayer();
}
const capsText = (c) => (c === 'readonly' ? t('dv.readTransfer') : c === 'full' ? t('level.full') : c && typeof c === 'object' ? t('dv.code.custom') : null);
/** One waiting code: key glyph, what it is for, time left, Revoke. */
function pairRow(d, p) {
  const at = tsOf(p.expires);
  const what = [t('dv.code.' + (p.kind === 'accessor' ? 'accessor' : 'join')), p.kind === 'accessor' ? capsText(p.caps) : null].filter(Boolean).join(' · ');
  return h('div.grow.has-ic.dv-coderow', {},
    h('span.gic', {}, icon('key', 15)),
    h('span.glab', {}, h('span', { text: what }), h('span.sub', { data: { countdown: String(at) }, text: countdownText(at) })),
    h('button.textbtn.is-danger', { type: 'button', data: { focusKey: 'pair-revoke-' + p.token }, on: { click: () => revokePair(d, p.token) } }, t('dv.pair.revoke')));
}
function pairList(d) {
  const shown = d.pair && d.pair.token;
  const list = (d.pairs || []).filter((p) => !p.used && p.token !== shown && tsOf(p.expires) > now())
    .sort((a, b) => tsOf(a.expires) - tsOf(b.expires));
  if (d.pairsError) return h('p.dv-footnote', { text: d.pairsError });
  if (!list.length) return null;
  return group(list.map((p) => pairRow(d, p)), { head: t(shown ? 'dv.pair.others' : 'dv.pair.active'), side: String(list.length), cls: 'dv-codes' });
}
/** The code on screen: big mono code + copy, then its time left, New code and Revoke on one line. */
function pairCard(d, pr) {
  return h('div.dv-code', {},
    h('div.paircode', {}, h('div', {}, h('div.paircode-k', { text: t('dlg.pair.code') }), h('div.paircode-v.mono' + (pr.code.length > 24 ? '.is-long' : ''), { title: pr.code, text: midCut(pr.code) })),
      btn('sm', t('btn.copy'), () => copyText(pr.code), 'copy', { data: { focusKey: 'pair-copy' } })),
    h('div.dv-code-meta', {}, icon('clock', 13), h('span', { data: { countdown: String(pr.at) }, text: countdownText(pr.at) }),
      h('button.textbtn', { type: 'button', disabled: d.pairBusy || null, data: { act: 'pair-again', focusKey: 'pair-again' }, on: { click: () => needUnlock(() => createPair(d)) } }, icon('refresh', 13), h('span', { text: t('dv.pair.new') })),
      pr.token && h('button.textbtn.is-danger', { type: 'button', data: { focusKey: 'pair-revoke' }, on: { click: () => revokePair(d, pr.token) } }, t('dv.pair.revoke'))));
}
/** Seconds in the last minute, whole units before: what a counting-down chip shows. */
function countdownText(at) {
  const left = at - now();
  if (left <= 0) return t('dlg.pair.expired');
  return t('dlg.pair.expires', { t: left < MIN ? t('unit.sec', { n: Math.ceil(left / 1000) }) : fmt.span(left) });
}
/** While a pairing code is on screen: look for a machine that joined, every 5 s. */
function pairPoll(n) {
  const d = ui.dialogs.find((x) => x.type === 'add' && x.pair);
  if (!d || d.tab !== 'pair' || d.pair.kind === 'accessor' || n >= d.pair.at || d.polling || n - (d.polledAt || 0) < 5000) return;
  d.polling = true; d.polledAt = n;
  api('GET', '/api/machines?live=0', undefined, { passive: true }).then((r) => {
    const fresh = (r.machines || []).filter((m) => !d.knownIds.includes(m.id));
    if (!fresh.length) return;
    d.knownIds.push(...fresh.map((m) => m.id));
    toast(t('toast.joined', { name: fresh[0].name || fresh[0].id }));
    refreshMachines().then(() => { if (!locked()) loadOverview(); });
    loadPairs(d);
  }).catch(() => {}).finally(() => { d.polling = false; });
}
const TAB_LIST = () => [['push', t('dlg.add.tab.push'), 'terminal'], ['pair', t('dlg.add.tab.pair'), 'key']];
/** Install progress (push): the step list; Back / Close / Done in the header, never in a footer. */
function progressSheet(d) {
  const done = d.stage === 'done'; const failed = d.stage === 'failed';
  const close = () => closeDialog(done, d);
  return sheet(d, { cls: 'w560.dv-sheet', title: t('dlg.add.title'),
    left: failed ? { label: t('dv.back'), onClick: () => { d.stage = 'form'; renderLayer(); }, focusKey: 'add-back', autofocus: true } : null,
    action: { label: t(done ? 'btn.done' : 'btn.close'), onClick: close, focusKey: 'add-close', autofocus: done },
    body: [pushSteps(d), done ? group([groupRow({ icon: 'perms', iconCls: 'is-accent', label: t('dlg.add.openPerms'), onClick: () => { closeDialog(true, d); go('#perms/' + d.id.trim()); }, focusKey: 'add-perms' })]) : null],
    note: d.stage === 'progress' ? t('dlg.add.running') : null });
}
function pushBody(d) {
  const e = d.errors; const via = d.mode === 'via';
  const others = (master().peers || []).filter((p) => p.who !== SELF);
  const granted = Object.values(d.grants).filter((v) => v === 'full' || v === 'readonly').length;
  const input = (k, key, attrs = {}) => field(t(key), bind(d, k, { ...attrs, err: e[k] }), { cls: 'dv-form-row', err: e[k] });
  return [
    h('div.dv-form-group', {},
      input('host', 'dv.host', { placeholder: '192.0.2.10', mono: true, data: { autofocus: '1' } }),
      input('user', 'dv.user', { placeholder: 'alice', mono: true }), input('port', 'dlg.add.port', { inputmode: 'numeric', maxlength: '5' }),
      input('name', 'dlg.add.name', { placeholder: t('dv.namePh'), maxlength: '64' }), input('id', 'dlg.add.id', { placeholder: t('dv.idPh'), maxlength: '32' }),
      routeFields(d, d.id, renderLayer), via && input('hostKey', 'dv.hostKey', { mono: true, placeholder: 'ssh-ed25519 …' })),
    via ? h('p.dv-footnote', { text: t('dv.viaHint') }) : [
      h('div.dv-form-group', {}, row(t('dv.masterAccess'), seg(['full+manage', 'readonly'].map((v) => ({ value: v, label: t(v === 'readonly' ? 'dv.readTransfer' : 'level.full') })),
        d.caps || 'full+manage', (v) => { d.caps = v; renderLayer(); }, 'seg-sm', t('dv.masterAccess')))),
      others.length ? h('div.group.dv-extra', {},
        groupRow({ label: t('dlg.add.grants'), value: granted && !d.grantsOpen ? String(granted) : null,
          onClick: () => { d.grantsOpen = !d.grantsOpen; renderLayer(); }, focusKey: 'add-grants',
          attrs: { 'aria-expanded': String(Boolean(d.grantsOpen)) }, cls: 'dv-disclose' + (d.grantsOpen ? '.is-open' : '') }),
        d.grantsOpen ? others.map((p) => h('div.grantitem', {}, avatar(identOf(p), 22), h('span.grantitem-name', { text: peerLabel(p) }), levelSeg(d.grants[p.id] || 'none', (v) => { d.grants[p.id] = v; renderLayer(); }, null, peerLabel(p)))) : null) : null,
      h('p.dv-footnote', { text: t('dv.pushHint') })],
    dlgError(d)];
}
function pairBody(d) {
  const pr = d.pair;
  return [h('div.dv-form-group', {}, row(t('dv.purpose'), select(d.kind || 'join', ['join', 'accessor'].map((v) => ({ value: v, label: t('dv.kind.' + v) })),
    (v) => { d.kind = v; d.pair = null; d.error = null; renderLayer(); }, t('dv.purpose'), d.pairBusy)),
  d.kind === 'accessor' && row(t('dv.access'), select(d.accessCaps || 'readonly', ['readonly', 'full'].map((v) => ({ value: v, label: t(v === 'readonly' ? 'dv.readTransfer' : 'level.full') })),
    (v) => { d.accessCaps = v; d.pair = null; renderLayer(); }, t('dv.access'), d.pairBusy)),
  row(t('dlg.pair.ttl'), seg(TTLS.map(([v, k, n]) => ({ value: v, label: t(k, { n }) })), d.ttl, (v) => { d.ttl = v; renderLayer(); }, 'seg-sm', t('dlg.pair.ttl')))),
  dlgError(d),
  pr ? [pairCard(d, pr),
    pr.linux ? h('div.cmd', {}, h('span.cmd-k', { text: t('dlg.pair.linux') }), cmdBox(pr.linux, pr.linux.length > 160)) : null,
    pr.windows ? h('div.cmd', {}, h('span.cmd-k', { text: t('dlg.pair.windows') }), cmdBox(pr.windows, pr.windows.length > 160)) : null,
    ['join', 'offline'].map((k) => pr[k] && h('div.cmd', {}, h('span.cmd-k', { text: t('dv.cmd.' + k) }), cmdBox(pr[k], false))),
    h('p.dv-footnote', { text: t(pr.kind === 'accessor' ? 'dv.accessorNote' : 'dlg.pair.note') })] : null,
  pairList(d)];
}
function AddDialog(d) {
  for (const k of ['ssh', 'host', 'user', 'id', 'name', 'jump']) if (d[k] === undefined) d[k] = '';
  if (d.port === undefined) d.port = '22';
  d.grants = d.grants || {}; d.errors = d.errors || {}; d.ttl = d.ttl || '10m';
  if (d.stage && d.stage !== 'form') return progressSheet(d);
  const setTab = (tab) => { d.tab = tab; d.error = null; d.raw = null; renderLayer(); };
  const head = { cls: 'w560.dv-sheet', title: t('dlg.add.title') };
  const tabEl = tabs(TAB_LIST(), d.tab, setTab);
  if (d.tab === 'push') {
    return sheet(d, { ...head, onSubmit: () => { if (!d.busy) runPush(d); },
      action: { label: t(d.mode === 'via' ? 'dv.act.add' : 'dlg.add.install'), busy: d.busy, act: 'install', focusKey: 'add-go' },
      body: [tabEl, pushBody(d)] });
  }
  // the pairing tab has no text field: the first focus goes to its selected tab, not to Cancel
  const onTab = tabEl.querySelector('.tab.is-on');
  if (onTab) onTab.dataset.autofocus = '1';
  if (!d.pairs && !d.pairsAt && !d.pairsLoading) queueMicrotask(() => { if (ui.dialogs.includes(d) && d.tab === 'pair') loadPairs(d); });
  return sheet(d, { ...head,
    action: d.pair ? { label: t('btn.done'), onClick: () => closeDialog(true, d), focusKey: 'pair-done' }
      : { label: t('dv.act.create'), busy: d.pairBusy, act: 'pair', focusKey: 'pair-create', onClick: () => needUnlock(() => createPair(d)) },
    body: [tabEl, pairBody(d)] });
}

export { AddDialog, countdownText, pairPoll };
