import { probeMachine, reloadAccess } from '../core/data.js';
import { h } from '../core/dom.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { netText, warningsOf } from '../core/model.js';
import { now } from '../core/constants.js';
import { S, locked } from '../core/state.js';

function helperText(m) {
  if (m.os !== 'windows') return t('fact.helper.na');
  return m.desktop.available ? (m.desktop.user ? t('fact.helper.on', { user: m.desktop.user }) : t('fact.helper.running')) : t('fact.helper.off');
}
/** 3 significant digits below 100, whole numbers from 100: the same rounding fmt.gb uses. */
const sig3 = (v) => fmt.num(v >= 100 ? Math.round(v) : Number(v.toPrecision(3)), { maximumFractionDigits: 2 });
/** GPU model without the vendor words everybody skips: "RTX 4090 D". */
const gpuName = (name) => String(name || '').replace(/^NVIDIA\s+(GeForce\s+)?/i, '').trim() || String(name || '');

/* ---------- status pieces shared by cards and drawers (SPEC 5.8) ---------- */
const diskTone = (d) => (d.usedPct >= 95 || d.freeGB < 20 ? '.is-danger' : d.usedPct >= 90 ? '.is-warn' : '');
function diskList(m, max) {
  if (!m.disks.length) return null;
  const list = max ? m.disks.slice(0, max) : m.disks;
  return h('div.sec', {}, h('div.sec-title', { text: t('fact.disks') }), h('div.disks', {}, list.map((d) => h('div.disk' + diskTone(d), {},
    h('span.disk-m.mono', { text: d.mount, title: d.mount }), h('div.bar', {}, h('i', { css: { '--w': d.usedPct + '%' } })),
    h('span.disk-v', {}, h('b', { text: fmt.pct(d.usedPct) }), h('span', { text: t('fact.free', { v: fmt.gb(d.freeGB) }) })))),
  max && m.disks.length > max ? h('div.hint', { text: t('n.more', { n: m.disks.length - max }) }) : null));
}
function gpuTiles(m, max = 16) {
  if (!m.gpus.length) return null;
  const model = m.gpus.length > 1 ? `${m.gpus.length} × ${gpuName(m.gpus[0].name)}` : gpuName(m.gpus[0].name);
  const gb = (mb) => fmt.num((mb || 0) / 1024);
  return h('div.sec', {}, h('div.sec-title', {}, h('span', { text: t('fact.gpu') }), h('span.sec-side', { text: model, title: model })),
    h('div.gpus', {}, m.gpus.slice(0, max).map((g) => {
      const util = Math.max(0, Math.min(100, Number(g.util) || 0));
      const hasT = Number.isFinite(g.tempC);
      return h('div.gpu' + (hasT && g.tempC >= 80 ? '.is-hot' : ''), { css: { '--tint': Math.round(4 + util * 0.24) + '%', '--w': util + '%' }, title: `${g.name} · ${gb(g.memUsedMB)} / ${gb(g.memTotalMB)} GB` },
        h('div.gpu-top', {}, h('span', { text: '#' + g.index }), hasT ? h('span.gpu-t', { text: g.tempC + '°C' }) : null),
        h('div.gpu-u', {}, h('b', { text: String(Math.round(util)) }), '%'), h('div.gpu-m', {}, h('i')));
    }),
    m.gpus.length > max ? h('div.gpu.is-more', { text: '+' + (m.gpus.length - max) }) : null));
}
/** Check one machine again: its status, and (unlocked) who has access to it. */
function refreshOne(id) { return probeMachine(id).then(() => { if (!locked()) reloadAccess(id); }); }

/* ---------- THE offline treatment (review r2 design.problems[7]) ----------
   Offline is a normal state, never red: a grey link-off glyph, "离线 · 3 天前 / Offline · 3 d ago", the reason as a
   quiet second line (optional), and a Retry text button. Inside a .group it is a plain row; elsewhere it carries the
   inset-group background. */
/** "离线 · 3 天前" (or just "离线" when never seen). */
const offlineText = (m) => (m.lastSeen ? t('status.offlineAgo', { t: fmt.rel(m.lastSeen) }) : t('status.offline'));
/** o: { name (true: lead with the machine's name), reason (default true: the network reason as a second line),
         retry (default true), cls, focusKey } */
function offlineRow(m, o = {}) {
  const busy = S.probing.has(m.id);
  const reason = o.reason === false ? '' : netText(m);
  // reason: false keeps the row to one line; the network detail stays on hover
  return h('div.staterow.is-off' + (o.cls ? '.' + o.cls : ''), { role: 'status', title: o.reason === false ? netText(m) || null : null },
    icon('link-off', 15, 'staterow-ic'),
    h('span.staterow-main', {}, h('span.staterow-t', {}, o.name ? h('b', { text: m.name + ' · ' }) : null, h('span', { text: offlineText(m) })),
      reason ? h('span.staterow-s', { text: reason }) : null),
    o.retry === false || m.virtual ? null : h('button.textbtn.strong.staterow-act', {
      type: 'button', disabled: busy || null, 'aria-busy': busy ? 'true' : null, data: { focusKey: o.focusKey || 'retry-' + m.id },
      on: { click: (e) => { e.stopPropagation(); refreshOne(m.id); } },
    }, busy ? h('i.spin') : null, h('span', { text: busy ? t('status.checking') : t('btn.retry') })));
}
/** Round-1 signature kept (Devices): now the neutral offline row. */
const offlineBlock = (m) => offlineRow(m);

/* ---------- rev 3: micro-gauges, metric tiles, the one-line status (SPEC 5.3.3, 7.2) ---------- */
const HOT = 90;
const clampPct = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
/** The values behind the gauges: CPU (load / cores), memory, the fullest disk, mean GPU utilisation. */
function metricsOf(m) {
  const out = [];
  if (m.cpu) {
    const load = m.cpu.load1;
    const pct = Number.isFinite(m.cpu.usedPct) ? m.cpu.usedPct : load !== null && load !== undefined && m.cpu.count ? (load / m.cpu.count) * 100 : null;
    if (pct !== null) out.push({ key: 'cpu', icon: 'cpu', pct: clampPct(pct), tip: t('gauge.cpu', { p: fmt.pct(clampPct(pct)) }) });
  }
  if (m.mem) {
    const pct = clampPct((m.mem.usedGB / m.mem.totalGB) * 100);
    out.push({ key: 'mem', icon: 'memory', pct, tip: t('gauge.mem', { u: sig3(m.mem.usedGB), t: fmt.gb(m.mem.totalGB) }) });
  }
  if (m.disks.length) {
    const d = m.disks.slice().sort((a, b) => b.usedPct - a.usedPct)[0];
    out.push({ key: 'disk', icon: 'disk', pct: clampPct(d.usedPct), tip: t('gauge.disk', { m: d.mount, p: fmt.pct(d.usedPct) }), hot: d.usedPct >= HOT || d.freeGB < 20 });
  }
  if (m.gpus.length) {
    const pct = clampPct(m.gpus.reduce((a, g) => a + (Number(g.util) || 0), 0) / m.gpus.length);
    out.push({ key: 'gpu', icon: 'gpu', pct, tip: t('gauge.gpu', { p: fmt.pct(pct), n: m.gpus.length }) });
  }
  for (const x of out) if (x.hot === undefined) x.hot = x.pct >= HOT;
  return out;
}
/** Up to 4 micro-gauges (icon + 4 px bar, no numbers; the tooltip says the value). Null when offline or no data.
    o.only: list of keys to show (e.g. ['cpu','mem','disk']). */
function gauges(m, o = {}) {
  if (!m.online) return null;
  let list = metricsOf(m);
  if (o.only) list = list.filter((x) => o.only.includes(x.key));
  if (!list.length) return null;
  return h('div.gauges', { css: { '--n': String(o.cols || list.length) } }, list.map((x) => h('span.gauge' + (x.hot ? '.hot' : ''), { role: 'img', 'aria-label': x.tip, data: { tip: x.tip } },
    icon(x.icon, 14), h('span.bar', {}, h('i', { css: { '--w': x.pct + '%' } })))));
}
/** A metric tile for the device panel: caption with icon, big value, bar. */
function metricTile(ic, label, value, sub, pct, hot) {
  return h('div.metric' + (hot ? '.hot' : ''), {}, h('div.mc', {}, icon(ic, 14), h('span', { text: label })),
    h('div.mv', {}, h('span', { text: value }), sub ? h('small', { text: ' ' + sub }) : null),
    pct === undefined || pct === null ? null : h('div.bar', {}, h('i', { css: { '--w': clampPct(pct) + '%' } })));
}
/** The one-line status under a machine's name: "Linux · 8 GPU · 9 ms", "⚠ 磁盘 97%", "○ 离线 · 3 天前", "检查中…". */
function statusLine(m, o = {}) {
  if (m.checking) return h('span.statusline', {}, h('i.sdot.wait'), h('span', { text: t('status.checking') }));
  if (!m.online) return h('span.statusline', { title: netText(m) || null }, h('i.sdot.off'), h('span', { text: m.lastSeen ? t('status.offlineAgo', { t: fmt.rel(m.lastSeen) }) : t('status.offline') }));
  const w = o.noWarn ? null : warningsOf(m)[0];
  if (w) return h('span.statusline.is-warn', { title: w.text }, icon('warn', 13), h('span', { text: w.short }));
  const bits = [t('os.' + m.os)];
  if (m.gpus.length) bits.push(m.gpus.length + ' GPU');
  if (m.ms !== null && m.ms !== undefined) bits.push(fmt.num(m.ms) + ' ms');
  return h('span.statusline', {}, h('span', { text: bits.join(' · ') }), m.stale && m.staleAt ? h('span.stale', { data: { tip: t('status.stale', { t: fmt.span(now() - m.staleAt) }) }, tabindex: '0' }, icon('clock', 12)) : null);
}

const versionText = (m) => (m.version ? (m.engine ? t('fact.versionLine', { v: m.version, e: m.engine }) : 'v' + m.version) : '—');

export { diskList, gauges, gpuTiles, helperText, metricTile, metricsOf, offlineBlock, offlineRow, offlineText, refreshOne, statusLine, versionText };
