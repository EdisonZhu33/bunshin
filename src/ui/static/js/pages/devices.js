import { btn, iconBtn } from '../components/buttons.js';
import { deviceFeatures } from '../components/devices-features.js';
import { openEdge } from '../components/edge-link.js';
import { errNode } from '../components/errors.js';
import { emptyBlock, lockedRow, sk } from '../components/feedback.js';
import { avatar, deviceTile, osTile, masterTag, statusPill } from '../components/identity.js';
import { openDialog, openDrawer } from '../components/layers.js';
import { diskList, gpuTiles, helperText, metricsOf, metricTile, offlineBlock, refreshOne } from '../components/machine-status.js';
import { closeMenu, openMenu, openPopover } from '../components/menu.js';
import { onboardCard } from '../components/onboarding.js';
import { addDeviceBtn, refreshAll, refreshing } from '../components/page-actions.js';
import { capsuleBox } from '../components/capabilities.js';
import { levelRank } from '../components/overview-access.js';
import { masterWords, outgoing as outgoingOf } from './overview-model.js';
import { SELF } from '../core/constants.js';
import { loadPolicy } from '../core/data.js';
import { h } from '../core/dom.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { needUnlock } from '../core/lock.js';
import { accessWords, allMachines, collator, stableDevices, editable, identOf, isOff, machine, master, ovErrText, selfPeer, summaryText, warningsOf } from '../core/model.js';
import { go } from '../core/router.js';
import { S, locked, ui, viewOnly } from '../core/state.js';

const rawMachine = (m) => S.machines.find((r) => r.id === m.id);
const action = (m, type) => () => needUnlock(() => openDialog({ type, machine: m.id }));
const group = (label, ...rows) => h('section.dv-section', {}, h('h3.dv-caption', { text: label }), h('div.dv-group', {}, rows));
/** An access group: its caption carries the direction glyph (in: who can use it; out: what it can use). */
const accessGroup = (dir, label, rows) => h('section.dv-section.dv-acc-' + dir, {}, h('h3.dv-caption', {}, h('span.dv-capic', {}, icon(dir === 'in' ? 'arrow-in' : 'arrow-out', 13)), h('span', { text: label })), h('div.dv-group', {}, rows));
/** Locked: the panel's first locked group gets THE locked row (with Unlock); the others only a lock glyph. */
const lockQuiet = () => h('div.dv-empty.is-locked', {}, icon('lock', 15), h('span', { text: t('lock.see') }));
const emptyRow = (text) => h('div.dv-empty', { text });

function refreshDevice(m) {
  refreshOne(m.id);
  if (m.online && !locked()) loadPolicy(m.id);
}
function machineMenu(m, anchor) {
  const item = (ic, label, fn, disabled = false, danger = false) => h('button.menu-item' + (danger ? '.is-danger' : ''), {
    type: 'button', role: 'menuitem', disabled, on: { click: () => { closeMenu(); fn(); } } }, icon(ic, 15), label);
  openMenu(anchor, () => h('div.menu', { role: 'menu' },
    item('refresh', t('btn.refresh'), () => refreshDevice(m)),
    item('logs', t('btn.logs'), () => go('#logs/' + m.id)),
    item('perms', t('btn.perms'), () => go('#perms/' + m.id)),
    item('info', t('btn.details'), () => openDrawer({ type: 'machine', id: m.id })),
    item('activity', t('dv.jobs'), () => openDialog({ type: 'deviceJobs', machine: m.id }), !m.online),
    item('cap-forward', t('dev.fwd'), () => openDialog({ type: 'fwd', machine: m.id }), !m.online || !S.fwdAvailable || (m.selfCaps && m.selfCaps.forward === 'deny')),
    !m.self && item('route', t('dv.routes'), action(m, 'deviceRoutes'), viewOnly()),
    item('link-off', t('btn.disconnect'), action(m, 'disconnect'), !m.online || viewOnly(), true),
    !m.self && item('trash', t('btn.removeFromList'), () => openDialog({ type: 'removeDevice', machine: m.id }), false, true)));
}
function listRow(m, selected) {
  const warn = warningsOf(m)[0];
  const status = t(m.checking ? 'status.checking' : m.online ? 'status.online' : 'status.offline');
  // the master row needs no side word: the 主控 caption and the crown already say it (and 本机 truncated its name at 1024)
  const side = m.checking || !m.online ? status : m.self ? null : m.ms ? fmt.num(m.ms) + ' ms' : status;
  const sub = [t('os.' + m.os), m.gpus.length ? t('dv.gpuCount', { n: m.gpus.length }) : null].filter(Boolean).join(' · ');
  return h('button.dv-device', { type: 'button', 'aria-current': selected ? 'true' : null, 'aria-label': [m.name, m.self ? t('role.masterThis') : null, status, warn?.short].filter(Boolean).join(' · '),
    data: { focusKey: 'device-' + m.id }, on: { click: () => go('#machines/' + m.id) } },
  deviceTile(m, 32, { dot: true }), h('span.dv-listtext', {}, h('span.dv-name', { text: m.name, title: m.name }), h('small' + (warn ? '.warn' : ''), { text: warn?.short || sub })), side && h('small.dv-side', { text: side }));
}
function machineMetrics(m) {
  const readings = new Map(metricsOf(m).map((v) => [v.key, v]));
  const tile = (key, ic, caption, value, sub, details) => {
    const reading = readings.get(key);
    const label = t(caption);
    const el = metricTile(ic, label, value ?? (reading ? fmt.pct(reading.pct) : '—'), sub, reading?.pct, reading?.hot);
    if (key === 'cpu' && m.cpu && !Number.isFinite(m.cpu.usedPct)) el.title = t('dv.cpu.tip');
    else if (reading) el.title = reading.tip;
    if (!details || !reading) return el;
    const button = h('button.dv-metric-button', { type: 'button', 'aria-haspopup': 'dialog', data: { focusKey: 'metric-' + key },
      // closes on Esc or a click outside: no Close button
      on: { click: (e) => openPopover(e.currentTarget, () => h('div.menu.dv-metric-pop', { role: 'dialog', 'aria-label': label }, details(m))) } }, el);
    return button;
  };
  const useLoad = m.cpu && !Number.isFinite(m.cpu.usedPct);
  const hasLoad = useLoad && Number.isFinite(m.cpu.load1);
  return h('div.dv-metrics', {},
    tile('cpu', 'cpu', 'fact.cpu', useLoad && !hasLoad ? t('n.cores', { n: m.cpu.count }) : hasLoad ? fmt.num(m.cpu.load1) : null,
      hasLoad && '/ ' + t('n.cores', { n: m.cpu.count })),
    tile('mem', 'memory', 'fact.mem', m.mem && fmt.num(Math.round(m.mem.usedGB)), m.mem && '/ ' + fmt.gb(Math.round(m.mem.totalGB))),
    tile('disk', 'disk', 'dv.disk', null, null, diskList),
    tile('gpu', 'gpu', 'fact.gpu', null, m.gpus.length ? '× ' + m.gpus.length : null, gpuTiles));
}
/** One access row: who, THE capsule. An access nobody can read (p null: the target is offline or its list
    can't be read) shows the grey 未知 / Unknown capsule and opens nothing, as on Overview. */
function accessRow(lead, name, p, m, focusKey, w) {
  const words = w || accessWords(p, m);
  const aria = t('acc.aria', { who: name, m: m.name, s: p ? summaryText(p, m) : [words.word, words.note].filter(Boolean).join(' · ') });
  if (!p) return h('div.dv-access.is-unknown', { role: 'group', 'aria-label': aria }, lead, h('span.dv-label', { text: name, title: name }), capsuleBox(words));
  return h('button.dv-access', { type: 'button', 'aria-label': aria,
    data: { focusKey, pop: '1', machine: m.id, who: p.who, peer: p.id },
    on: { click: () => openEdge(m.id, p) } }, lead, h('span.dv-label', { text: name, title: name }),
    capsuleBox(words), icon('chevron-right', 13));
}
function accessSections(m) {
  const pairs = (m.peers || []).filter((p) => !(m.self && p.who === SELF));
  if (!m.self && m.selfCaps && !pairs.some((p) => p.who === SELF)) pairs.unshift(selfPeer(m));
  // one order everywhere (as on Overview): the master, devices by name, then visitors (widest access first, then by name)
  const rank = (p) => p.who === SELF ? 0 : identOf(p).kind === 'device' ? 1 : 2;
  const lvl = (p) => rank(p) === 2 ? levelRank(accessWords(p, m)) : 0;
  pairs.sort((a, b) => rank(a) - rank(b) || lvl(a) - lvl(b) || collator.compare(identOf(a).name, identOf(b).name));
  const incoming = pairs.map((p) => {
    const i = identOf(p);
    const name = p.who === SELF ? master().name : i.name;
    return accessRow(avatar(i, 28, { paused: p.suspended }), name, p, m, 'dv-in-' + (p.id || SELF));
  });
  if (locked()) incoming.push(lockedRow({ focusKey: 'dv-unlock' }));
  else if (!m.peers) incoming.push(emptyRow(m.ovError ? ovErrText(m) : S.ovError ? t('err.failed') : t('a11y.loading')));
  else if (!incoming.length) incoming.push(emptyRow(t('level.none')));
  if (editable(m) && !locked()) incoming.push(btn('ghost dv-grant', t('btn.grant'), action(m, 'grant'), 'plus'));
  // what it can use: the master reaches every device (known from each one's hello even while locked; 未知 / Unknown
  // when a device is offline), in name order, exactly as on Overview; a device lists its own grants elsewhere
  let outgoing;
  if (m.self) {
    outgoing = stableDevices().map((d) => ({ d, ...masterWords(d) })).filter((x) => x.w.tone !== 'none')
      .map((x) => accessRow(osTile(x.d, 28), x.d.name, x.p, x.d, 'dv-out-' + x.d.id, x.w));
  } else outgoing = locked() ? [] : outgoingOf(m).map((e) => accessRow(osTile(e.target, 28), e.target.name, e.p, e.target, 'dv-out-' + e.target.id + '-' + e.p.id, e.w));
  const outRows = outgoing.length ? outgoing : locked() ? (m.virtual ? lockedRow({ focusKey: 'dv-unlock' }) : lockQuiet()) : emptyRow(t('level.none'));
  return h('div.dv-column', {}, !m.virtual && accessGroup('in', t('dv.in'), incoming), accessGroup('out', t('dv.out'), outRows),
    m.stale && emptyRow(t('status.asOf', { t: fmt.rel(m.staleAt) })));
}
function detail(m) {
  const raw = rawMachine(m);
  const hint = raw?.live?.hello?.desktop?.hint || m.desktop.hint || S.ov?.machines.get(m.id)?.info?.desktop?.hint;
  const danger = h('div.dv-group.dv-danger', {}, m.online && btn('ghost', t('btn.disconnect'), action(m, 'disconnect'), null, { disabled: viewOnly() }),
    !m.self && btn('ghost', t('btn.removeFromList'), () => openDialog({ type: 'removeDevice', machine: m.id })));
  let virtualDetail;
  if (m.virtual) {
    if (!S.listLoaded) virtualDetail = sk('100%', 64);
    else if (stableDevices().length) virtualDetail = accessSections(m);
    else if (S.state?.gateAccess !== 'denied') virtualDetail = onboardCard();
  }
  const route = raw?.routes?.length === 1 ? raw.routes[0].host : m.route;
  return h('section.dv-panel', { 'aria-label': m.name, data: { scrollKey: 'dv-detail-' + m.id } },
    h('div.dv-heading', {}, deviceTile(m, 56, { dot: true }), h('div.dv-hname', {}, h('h2', { text: m.name }), m.self && masterTag(),
      h('div.dv-meta', {}, statusPill(m, true), h('span', { text: t('os.' + m.os) }), route && h('span', { text: route, title: m.route }))),
    !m.virtual && h('div.dv-tools', {}, iconBtn('refresh', t('btn.refresh'), () => refreshDevice(m), S.probing.has(m.id) ? 'is-loading' : '', { data: { focusKey: 'dv-refresh' } }),
      iconBtn('more', t('a11y.more'), (e) => machineMenu(m, e.currentTarget), '', { 'aria-haspopup': 'menu', data: { focusKey: 'dv-menu' } }))),
    m.checking ? h('div.dv-metrics', { 'aria-busy': 'true' }, [1,2,3,4].map(() => sk('100%', 80))) : isOff(m) ? [offlineBlock(m), danger] : m.virtual ? virtualDetail : [
      // who can use it / what it can use first (the user's priority), the machine's own state beside it
      h('div.dv-columns', {}, accessSections(m), h('div.dv-column', {},
        h('div.dv-state', {}, machineMetrics(m),
          m.os === 'windows' && h('div.dv-helper' + (!m.desktop.available ? '.warn' : ''), {}, icon('devices', 14), t('fact.helper') + ' · ' + helperText(m), !m.desktop.available && hint && h('span', { text: hint })),
          [...warningsOf(m).filter((w) => w.code !== 'helper').map((w) => w.text), ...m.notices].map((text) => h('div.dv-notice', {}, icon('warn', 14), text))),
        locked() ? group(t('dv.features'), lockQuiet()) : deviceFeatures(m), danger))]);
}
function DevicesPage() {
  const list = stableDevices();
  const sel = machine(ui.args[0]) || master();
  const all = allMachines();
  const head = h('div.page-head', {}, h('div.page-title', {}, h('h1', { text: t('dev.title') }),
    h('div.dv-total', {}, h('i'), t('ov.stat.online', { a: all.filter((m) => m.online).length, b: all.length }))), h('div.page-actions', {}, iconBtn('refresh', t('btn.refreshAll'), () => {
      refreshAll();
      if (sel.online && !sel.virtual && !locked()) loadPolicy(sel.id);
    }, 'ibtn-box' + (refreshing() ? ' is-loading' : ''), { data: { focusKey: 'refresh-all' } }), addDeviceBtn()));
  if (S.machinesError && !S.machines.length) return h('section.page', {}, head, emptyBlock('warn', t('dev.err.title'), [errNode(S.machinesError)], btn('', t('btn.retry'), refreshAll)));
  return h('section.page.dv-page', {}, head, h('div.dv-split', {}, h('aside.dv-list', {},
    h('h3.dv-caption', { text: t('role.master') }), listRow(master(), sel.self), h('h3.dv-caption', { text: t('role.devices') }), list.map((m) => listRow(m, m.id === sel.id)),
    !list.length && emptyRow(S.machinesLoading ? t('a11y.loading') : t('level.none')),
    h('div.dv-divider'), h('button.dv-device.dv-forward', { type: 'button', data: { act: 'fwd' }, on: { click: () => openDialog({ type: 'fwd' }) } },
      h('span.dv-glyph', {}, icon('cap-forward', 16)), h('span.dv-listtext', { text: t('dev.fwd') }), h('small', { text: String(S.forwards.length) }), icon('chevron-right', 13))), detail(sel)));
}

export { DevicesPage };
