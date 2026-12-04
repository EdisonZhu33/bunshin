import { cmdBox, copyText } from '../components/clipboard.js';
import { openEdge } from '../components/edge-link.js';
import { openMenu } from '../components/menu.js';
import { btn } from '../components/buttons.js';
import { errNode, errText } from '../components/errors.js';
import { emptyBlock, loadingNote, lockedRow } from '../components/feedback.js';
import { avatar } from '../components/identity.js';
import { seg, select, toggle } from '../components/inputs.js';
import { offlineRow } from '../components/machine-status.js';
import { relTime } from '../components/meta.js';
import { api } from '../core/api.js';
import { CAPS, DAY, HOUR, SELF, enc, now } from '../core/constants.js';
import { refreshMachines } from '../core/data.js';
import { h } from '../core/dom.js';
import { iso } from '../core/drafts.js';
import { I, fmt, parts, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { VM, allMachines, capWord, entriesOf, identOf, identity, isOff, machine, master, stableDevices, ts } from '../core/model.js';
import { render, scheduleRender } from '../core/router.js';
import { S, locked, ui } from '../core/state.js';
import { ls } from '../core/storage.js';

/* ---------- Activity page (SPEC 6.4) ---------- */
const RANGE = { '1h': HOUR, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, all: Infinity };
const CHECK_TOOLS = new Set(['hello', 'status', 'connect']);
/** What the Activity page shows: rows merged from every machine asked, and who could not be asked. */
const LOG = { rows: [], errors: [], key: '', at: 0, loading: false, run: 0 };
const logKey = () => { const L = ui.log; return JSON.stringify([L.machine, L.who, L.q.trim(), L.range, L.checks, Boolean(L.mine)]); };
/** The machines to ask, each with the id the chosen visitor uses there (one identity can have different ids). */
function logTargets() {
  const L = ui.log;
  const ms = (L.machine === 'all' ? allMachines() : [machine(L.machine)]).filter((m) => m && !m.virtual && !isOff(m));
  if (L.who === 'any') return ms.map((m) => ({ m, peer: null }));
  return ms.map((m) => ({ m, peer: ((m.peers || []).find((p) => p.who === L.who) || {}).id })).filter((x) => x.peer);
}
function syncLogRoute() {
  const id = ui.page === 'logs' && ui.args[0];
  if (id && machine(id)) { ui.log.machine = id; ui.args = []; }
}
/** Calls made FROM this computer through bunshin (GET /api/gateway-logs; review r2 code.problems[10]).
    A separate source, not merged with the machines' own records, so nothing shows twice. */
async function loadMine(opt, run, since, q) {
  const L = ui.log;
  const qs = ['limit=500', since ? 'since=' + enc(since) : '', L.machine !== 'all' ? 'machine=' + enc(L.machine) : '', opt.passive ? 'passive=1' : ''].filter(Boolean).join('&');
  let rows = []; let err = null;
  try {
    const r = await api('GET', '/api/gateway-logs?' + qs, undefined, { passive: opt.passive, noUnlock: true });
    const needle = q.toLowerCase();
    rows = (Array.isArray(r.entries) ? r.entries : []).filter((e) => e && typeof e === 'object')
      .filter((e) => !needle || [e.tool, e.summary, e.error, e.machine].some((v) => String(v || '').toLowerCase().includes(needle)))
      .map((e) => Object.assign({}, e, { mine: true, machine: e.machine || '', at: ts(e.ts) || 0 }));
  } catch (e) { err = e; }
  if (run !== LOG.run) return;
  LOG.loading = false; LOG.partial = false;
  if (locked()) { scheduleRender(); return; }
  LOG.rows = rows;
  LOG.errors = err && !['locked', 'cancelled'].includes(err.code) ? [{ m: master(), err }] : [];
  LOG.failedAll = Boolean(err);
  LOG.at = now();
  scheduleRender();
}
async function loadLogs(opt = {}) {
  if (locked()) return;
  const L = ui.log;
  syncLogRoute();
  const key = logKey();
  const run = ++LOG.run;
  if (key !== LOG.key) { LOG.key = key; LOG.rows = []; LOG.errors = []; LOG.at = 0; }
  LOG.loading = true; scheduleRender();
  if (!S.listLoaded && !S.machinesError) return; // right after start: the machine list is still on its way and calls back here
  const since = RANGE[L.range] === Infinity ? '' : iso(now() - RANGE[L.range]);
  const q = L.q.trim();
  if (L.mine) { await loadMine(opt, run, since, q); return; }
  // Connection checks arrive every minute from the master itself: when they are hidden, ask for more rows so real actions are not crowded out.
  const limit = L.checks ? 300 : 2000;
  const merge = (list) => {
    const rows = [];
    for (const g of list) for (const e of g.entries || []) if (e && typeof e === 'object' && (L.checks || !CHECK_TOOLS.has(e.tool))) rows.push(Object.assign({}, e, { machine: g.m.id, at: ts(e.ts) || 0 }));
    return rows.sort((x, y) => y.at - x.at).slice(0, 500);
  };
  // With nothing on screen yet, each machine's rows show as soon as they arrive (one slow or unreachable machine
  // must not hold back the others); a refresh swaps the whole list at the end, so rows do not jump around.
  const fresh = !LOG.at;
  LOG.partial = fresh;
  const early = [];
  const got = await Promise.all(logTargets().map(async ({ m, peer }) => {
    const qs = [`limit=${limit}`, since ? 'since=' + enc(since) : '', peer ? 'peer=' + enc(peer) : '', q ? 'q=' + enc(q) : ''].filter(Boolean).join('&');
    let g;
    try {
      const r = await api('GET', `/api/machines/${enc(m.id)}/logs?${qs}`, undefined, { passive: opt.passive, noUnlock: true });
      g = { m, entries: Array.isArray(r.entries) ? r.entries : [] };
      // The server's last known visitor names: a removed visitor is named even if Activity never saw it.
      if (r.names && typeof r.names === 'object') for (const [id, n] of Object.entries(r.names)) if (typeof n === 'string' && n) SEEN_NAMES.set(m.id + '/' + id, n);
    } catch (err) { g = { m, err }; }
    if (fresh && g.entries && run === LOG.run && !locked()) { early.push(g); LOG.rows = merge(early); LOG.at = now(); scheduleRender(); }
    return g;
  }));
  if (run !== LOG.run) return;
  LOG.loading = false; LOG.partial = false;
  if (locked()) { scheduleRender(); return; }
  LOG.rows = merge(got);
  LOG.errors = got.filter((g) => g.err && !['locked', 'cancelled'].includes(g.err.code)).map((g) => ({ m: g.m, err: g.err }));
  LOG.failedAll = got.length > 0 && got.every((g) => g.err);
  LOG.at = now();
  scheduleRender();
}
function logResult(e) {
  if (e.decision === 'deny') return ['deny', t('log.res.denied')];
  if (e.ok === false) return ['fail', t('log.res.failed')];
  if (e.decision === 'confirm') return ['ask', t('log.res.confirmed')];
  return ['ok', t('log.res.ok')];
}

/* ---------- Management entries in words (review r2 design.problems[6]) ----------
   '改了 alice 在 gpu1 上的权限' + '写 → 自动'. Internal op names (peers.upsert) and JSON never show in the row;
   the raw summary is only behind Copy in the expanded row. Two summary shapes are read: the gate's "upsert laptop"
   (plus optional "cap=mode" words) and a JSON parameter object. */
const MANAGE_OPS = new Set(['peers.upsert', 'peers.remove', 'peers.suspendAll', 'features.set', 'notes.set', 'pair.create', 'pair.cancel']);
const LEVEL_OF = { full: 'level.full', readonly: 'level.readonly', none: 'level.none' };
function jsonOf(text) { try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : null; } catch (e) { return null; } }
const modeWord = (v) => (I.has('mode.' + v) ? t('mode.' + v) : String(v));
const featWord = (k) => (I.has('log.feat.' + k) ? t('log.feat.' + k) : I.has('set.feat.' + k) ? t('set.feat.' + k) : k);
function featValue(v) {
  if (typeof v === 'boolean') return t(v ? 'log.m.on' : 'log.m.off');
  if (Array.isArray(v)) return v.length ? String(v.length) : t('log.m.none');
  return String(v);
}
/** Last known names of visitors ("machine/id" → name), kept on this computer, so a row about a removed visitor
    still shows 旧电脑, not old-pc. Small: the newest 300 entries. */
const NAMES_KEY = 'bunshin.logs.names';
const SEEN_NAMES = new Map((() => { try { return JSON.parse(ls.get(NAMES_KEY) || '[]'); } catch (e) { return []; } })());
function rememberNames() {
  let changed = false;
  for (const x of VM.machines) for (const q of x.peers || []) {
    const k = x.id + '/' + q.id; const n = identOf(q).name;
    if (n && n !== q.id && SEEN_NAMES.get(k) !== n) { SEEN_NAMES.delete(k); SEEN_NAMES.set(k, n); changed = true; }
  }
  if (changed) ls.set(NAMES_KEY, JSON.stringify([...SEEN_NAMES].slice(-300)));
}
function nameOfPeer(id, m) {
  if (!id) return '?';
  const p = (m?.peers || []).find((x) => x.id === id);
  if (p) return identOf(p).name;
  const i = VM.identities.find((x) => x.id === id || (x.ids || []).includes(id));
  if (i) return i.name;
  for (const x of VM.machines) { const q = (x.peers || []).find((y) => y.id === id); if (q) return identOf(q).name; }
  return SEEN_NAMES.get((m?.id || '') + '/' + id) || [...SEEN_NAMES].find(([k]) => k.endsWith('/' + id))?.[1] || id;
}
/** { title: nodes, detail: text } for a management entry, or null. */
function manageWords(e, m) {
  if (!MANAGE_OPS.has(e.tool)) return null;
  const mname = h('b', { text: m?.name || e.machine || '?' });
  const raw = String(e.summary || '');
  const j = jsonOf(raw);
  const words = raw.split(/\s+/).filter(Boolean);
  const peerName = (id) => h('b', { text: nameOfPeer(id, m) });
  const pairs = (list) => list.map(([k, v]) => `${k} → ${v}`).join(' · ');
  switch (e.tool) {
    case 'peers.upsert': {
      const peer = j?.peer && typeof j.peer === 'object' ? j.peer : {};
      // A JSON summary cut at the gate's length limit does not parse: take the id from the text, and say no detail
      // rather than a half-read one.
      const cut = !j && raw.startsWith('{');
      if (cut) {
        const id = (raw.match(/"id":"([^"]+)"/) || [])[1] || null;
        // The caps that made it whole into the cut text, then "…" for the rest.
        const got = [...raw.matchAll(/"(\w+)":"(\w+)"/g)].filter(([, c]) => CAPS.includes(c)).map(([, c, v]) => [capWord(c), modeWord(v)]);
        const detail = got.length ? pairs(got) + ' …' : '';
        return { title: id ? parts('log.m.peer', { who: peerName(id), machine: mname }) : parts('log.m.peerAnon', { machine: mname }), detail, peerId: id };
      }
      const id = peer.id || (words[0] === 'upsert' ? words[1] : null);
      // gate text form: "upsert laptop write=auto run=deny"
      const kv = Object.fromEntries(words.slice(2).map((w) => w.split('=')).filter((x) => x.length === 2));
      const caps = peer.caps ?? kv.caps ?? (Object.keys(kv).some((k) => CAPS.includes(k)) ? Object.fromEntries(Object.entries(kv).filter(([k]) => CAPS.includes(k))) : null);
      const out = [];
      if (typeof caps === 'string') out.push([t('log.m.access'), I.has(LEVEL_OF[caps.split('+')[0]] || '') ? t(LEVEL_OF[caps.split('+')[0]]) : caps]);
      else if (caps && typeof caps === 'object') for (const [c, v] of Object.entries(caps)) if (CAPS.includes(c)) out.push([capWord(c), modeWord(v)]);
      // until: { run: <time> } sets a time limit, { run: null } removes it. The text form lists only the set ones.
      const until = peer.until && typeof peer.until === 'object' ? Object.entries(peer.until) : kv.until ? kv.until.split(',').map((c) => [c, true]) : [];
      for (const [c, v] of until) if (CAPS.includes(c)) out.push([capWord(c), v ? t('mode.limited') : t('log.m.noLimit')]);
      if ('expires' in peer || kv.expires) out.push([t('log.m.expiry'), (peer.expires || kv.expires === 'set') ? t('mode.limited') : t('log.m.none')]);
      const sus = peer.suspended ?? (kv.suspended === 'true' ? true : kv.suspended === 'false' ? false : undefined);
      if (sus === true) return { title: parts('log.m.paused', { who: peerName(id), machine: mname }), detail: '', peerId: id };
      if (sus === false && !out.length) return { title: parts('log.m.resumed', { who: peerName(id), machine: mname }), detail: '', peerId: id };
      return { title: parts('log.m.peer', { who: peerName(id), machine: mname }), detail: pairs(out), peerId: id };
    }
    case 'peers.remove': {
      const id = typeof j?.id === 'string' ? j.id : words[0] === 'remove' ? words[1] : (raw.match(/"id":"([^"]+)"/) || [])[1] || null;
      return { title: id ? parts('log.m.remove', { who: peerName(id), machine: mname }) : parts('log.m.removeAnon', { machine: mname }), detail: '' };
    }
    case 'peers.suspendAll': return { title: parts('log.m.suspendAll', { machine: mname }), detail: '' };
    case 'features.set': {
      const f = j?.features && typeof j.features === 'object' ? j.features : null;
      const keys = f ? Object.keys(f) : words[0] === 'features' ? String(words[1] || '').split(',').filter(Boolean) : [];
      return { title: parts('log.m.features', { machine: mname }),
        detail: f ? pairs(keys.map((k) => [featWord(k), featValue(f[k])])) : keys.map(featWord).join(I.getLang() === 'en' ? ', ' : '、') };
    }
    case 'notes.set': return { title: parts('log.m.notes', { machine: mname }), detail: '' };
    case 'pair.create': return { title: parts('log.m.pair', { machine: mname }), detail: '' };
    case 'pair.cancel': return { title: parts('log.m.pairCancel', { machine: mname }), detail: '' };
    default: return null;
  }
}
/** Calls from this computer (gateway log): the tool's capability glyph. */
const GW_CAP = { run: 'run', run_output: 'run', job_start: 'run', read_file: 'read', read_multiple_files: 'read', list_directory: 'read', get_file_info: 'read', start_search: 'read',
  write_file: 'write', edit_block: 'write', create_directory: 'write', move_file: 'write', write_pdf: 'write', transfer: 'transfer', screenshot: 'screen', input: 'input', clipboard: 'input', forward: 'forward' };

let logTimer = 0;
function setLog(patch) { Object.assign(ui.log, patch); render(); loadLogs(); }
function searchBox(lockedNow) {
  const L = ui.log;
  const typed = (v) => { L.q = v; clearTimeout(logTimer); logTimer = setTimeout(() => loadLogs(), 300); };
  return h('label.logs-search' + (L.q ? '.has-q' : ''), {}, icon('search', 15),
    h('input', { type: 'search', value: L.q, disabled: lockedNow, placeholder: t('activity.search'), 'aria-label': t('activity.search'), data: { focusKey: 'log-q' },
      on: { input: (e) => { typed(e.target.value); e.currentTarget.parentNode.classList.toggle('has-q', Boolean(e.target.value)); },
        keydown: (e) => { if (e.key === 'Escape' && L.q) { e.preventDefault(); e.target.value = ''; typed(''); e.currentTarget.parentNode.classList.remove('has-q'); } } } }),
    h('button.logs-clear', { type: 'button', 'aria-label': t('log.clear'), tabindex: '-1',
      on: { click: (e) => { e.preventDefault(); clearTimeout(logTimer); L.q = ''; render(); loadLogs(); } } }, icon('close', 10)));
}
function LogsPage() {
  const L = ui.log;
  syncLogRoute();
  rememberNames();
  if (L.machine !== 'all' && !machine(L.machine)) L.machine = 'all';
  const lockedNow = locked();
  const sel = L.machine === 'all' ? null : machine(L.machine);
  const field = (label, control, cls) => h('label.field' + (cls ? '.' + cls : ''), {}, h('span.field-label', { text: label }), control);
  const filtered = L.machine !== 'all' || L.who !== 'any' || L.q.trim() || L.range !== '24h' || L.mine;
  const whoOpts = VM.identities.filter((i) => i.key === SELF || entriesOf(i.key).length).map((i) => ({ value: i.key, label: i.kind === 'master' ? `${i.name} (${t('role.master')})` : i.name }));
  if (L.who !== 'any' && !whoOpts.some((o) => o.value === L.who)) L.who = 'any';
  const busyNow = LOG.loading && !lockedNow;
  const ms = [master(), ...stableDevices()].filter((m) => !m.virtual);
  const options = [{ value: 'all', label: t('log.range.all') }, ...ms.map((m) => ({ value: m.id, label: m.name }))];
  const more = () => h('div.logs-pop', { role: 'group', 'aria-label': t('activity.filter') },
    L.mine ? null : field(t('log.f.who'), select(L.who, [{ value: 'any', label: t('log.f.anyone') }, ...whoOpts], (who) => setLog({ who }), t('log.f.who'))),
    field(t('log.f.range'), select(L.range, Object.keys(RANGE).map((v) => ({ value: v, label: t('log.range.' + v) })), (range) => setLog({ range }), t('log.f.range'))),
    h('div.logs-opt', {}, h('span', { text: t('log.f.mine') }), toggle(Boolean(L.mine), (mine) => setLog({ mine }), t('log.f.mine'))),
    L.mine ? null : h('div.logs-opt', {}, h('span', { text: t('log.f.checks') }), toggle(L.checks, (checks) => { ls.set('bunshin.logs.checks', checks ? '1' : '0'); setLog({ checks }); }, t('log.f.checks'))),
    h('div.logs-opt', {}, h('span', { text: t('log.f.auto') }), toggle(L.auto, (auto) => { L.auto = auto; render(); }, t('log.f.auto'))),
    btn('sm', t('btn.refresh'), () => loadLogs(), 'refresh', { disabled: busyNow }));
  const head = h('div.page-head', {}, h('h1', { text: t('log.title') }), lockedNow ? null : searchBox(lockedNow));
  if (lockedNow) return h('section.page.logs-page', {}, head, lockedRow({ focusKey: 'unlock-logs' }));
  const filters = h('div.logs-filters', {}, ms.length <= 6
    ? seg(options, L.machine, (machine) => setLog({ machine }), '', t('log.f.machine'))
    : select(L.machine, options, (machine) => setLog({ machine }), t('log.f.machine')),
    h('button.btn.sm', { type: 'button', data: { focusKey: 'log-filter' }, 'aria-haspopup': 'dialog',
      on: { click: (e) => openMenu(e.currentTarget, more) } }, icon('filter', 15), t('activity.filter'),
      L.checks || !L.auto || L.who !== 'any' || L.range !== '24h' || L.mine ? h('i.logs-dot') : icon('chevron-down', 13)),
    L.mine ? h('button.logs-chip', { type: 'button', data: { focusKey: 'log-mine' }, 'aria-label': t('log.mine.off'), on: { click: () => setLog({ mine: false }) } },
      icon('arrow-out', 13), h('span', { text: t('log.f.mine') }), icon('close', 10)) : null);
  let body;
  if (S.machinesError && !S.machines.length) body = h('div.card', {}, emptyBlock('warn', t('dev.err.title'), [errNode(S.machinesError)], btn('', t('btn.retry'), () => refreshMachines(), 'refresh', { data: { focusKey: 'log-retry' } }), 'warn'));
  else if (sel && isOff(sel) && !L.mine) body = offlineRow(sel, { name: true, focusKey: 'log-off-' + sel.id });
  else if (LOG.failedAll && !LOG.rows.length && LOG.errors.length) {
    const first = LOG.errors[0];
    body = h('div.card', {}, emptyBlock('warn', t('log.err.title'), [errNode(first.err, first.m.name)], btn('', t('btn.retry'), () => loadLogs(), 'refresh', { data: { focusKey: 'log-retry' } }), 'warn'));
  } else {
    const rows = LOG.rows;
    const first = !LOG.at || (LOG.partial && !rows.length); // still waiting for the first rows
    const groups = new Map();
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const dates = new Intl.DateTimeFormat(I.getLang(), { dateStyle: 'medium' });
    for (const e of rows) {
      const date = new Date(e.at);
      const key = !e.at ? '—' : date.toDateString() === today.toDateString() ? t('activity.today')
        : date.toDateString() === yesterday.toDateString() ? t('activity.yesterday') : dates.format(date);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    const errors = L.mine ? [] : LOG.errors.filter((x) => !isOff(machine(x.m.id) || x.m));
    const offline = sel || L.mine ? [] : ms.filter(isOff);
    const noRec = sel?.features?.auditLog === false;
    const notices = [...errors.map(({ m, err }) => h('div.staterow.is-warn.logs-unread', { role: 'status', title: errText(err, m.name) }, icon('warn', 15, 'staterow-ic'),
      h('span.staterow-t', {}, h('b', { text: m.name + ' · ' }), h('span', { text: t('activity.unreadable.short') })),
      h('button.textbtn.strong.staterow-act', { type: 'button', data: { focusKey: 'log-reread-' + m.id }, on: { click: () => loadLogs() } }, t('btn.retry')))),
    ...offline.map((m) => offlineRow(m, { name: true, reason: false, focusKey: 'log-off-' + m.id }))];
    body = [notices.length ? h('div.logs-notices', {}, notices) : null,
      first ? loadingNote() : !rows.length ? h('div.logs-empty', {}, emptyBlock(L.mine ? 'arrow-out' : 'search', t(L.mine ? 'log.mine.empty' : noRec ? 'log.empty.off' : 'log.empty'), [],
        filtered ? btn('', t('btn.clearFilter'), () => setLog({ machine: 'all', q: '', who: 'any', range: '24h', mine: false })) : null))
        : [...groups].map(([day, entries]) => h('section.logs-day', {}, h('h2', { text: day }),
          h('div.logs-list', {}, entries.map(logRow))))];
  }
  return h('section.page.logs-page', {}, head, filters, body);
}

let expanded = '';
function logRow(e, index) {
  const m = machine(e.machine);
  const p = e.mine ? null : m?.peers?.find((peer) => peer.id === e.peer);
  const who = e.mine ? identity(SELF) : p ? identOf(p) : { kind: 'outside', name: e.peer || '?', id: e.peer || '?' };
  const [status, result] = logResult(e);
  const words = e.mine ? null : manageWords(e, m);
  const cap = e.mine ? GW_CAP[e.tool] || null : CAPS.includes(e.cap) ? e.cap : null;
  const label = cap ? capWord(cap) : I.has('tool.' + e.tool) ? t('tool.' + e.tool) : e.tool;
  const reason = e.reasonCode && I.has('log.reason.' + e.reasonCode) ? t('log.reason.' + e.reasonCode) : e.error;
  const id = JSON.stringify([e.mine ? 'gw' : '', e.machine, e.ts, e.peer, e.tool, e.summary, index]);
  const open = id === expanded;
  const target = m?.name || e.machine || (e.mine ? '' : '?');
  // Line 1: who → where (or, for a management change, what changed in words). Line 2: what, quietly.
  const line1 = words ? h('span.logs-pair.is-words', {}, words.title)
    // Calls from this computer: the master's tile already says who, so the line is just the target.
    : e.mine ? h('span.logs-pair.is-mine', {}, icon('arrow-out', 13), h('b', { text: target || '?' }))
    : h('span.logs-pair', {}, h('b', { text: who.name }), target ? [icon('arrow-right', 13), h('span', { text: target })] : null);
  const what = words ? words.detail : e.summary || (status === 'ok' ? '' : reason) || '';
  const line2 = words ? (what ? h('span.logs-detail', {}, icon('cap-manage', 13), h('span.logs-words', { text: what })) : null)
    : h('span.logs-detail', {}, icon(cap ? 'cap-' + cap : 'route', 13, null), what ? h('code', { text: what }) : h('span.logs-words', { text: label }));
  const metaBits = [e.mine ? null : who.name, !words && !e.mine ? label : e.mine ? label : null, e.mine ? null : I.has('key.' + e.key) && t('key.' + e.key),
    result, Number.isFinite(e.ms) && fmt.ms(e.ms), e.at && fmt.stamp(e.at)].filter(Boolean);
  const copyRaw = () => copyText(String(e.summary || ''));
  // "View access" opens the relationship the row is about: for a permission change, the changed visitor's.
  const linkPeer = words ? (words.peerId ? (m?.peers || []).find((x) => x.id === words.peerId) : null) : p;
  return h('div.logs-item' + (open ? '.is-open' : ''), {}, h('button.logs-row', { type: 'button', 'aria-expanded': String(open), data: { focusKey: 'log-row-' + index },
    on: { click: () => { expanded = open ? '' : id; render(); } } }, avatar(who, 28),
    h('span.logs-content', {}, line1, line2),
    h('span.logs-meta', {}, status !== 'ok' ? h('span.logs-' + status, {}, status === 'ask' ? icon('check', 13) : null, result) : null, e.at ? relTime(e.at) : '—')),
    open ? h('div.logs-expanded', {},
      !words && (e.summary || reason) ? cmdBox([e.summary, status !== 'ok' ? reason : null].filter(Boolean).join(' · ')) : null,
      words && status !== 'ok' && reason ? h('p.logs-reason', { text: reason }) : null,
      h('span.logs-facts', { text: metaBits.join(' · ') }),
      h('span.logs-acts', {},
        words && e.summary ? h('button.textbtn.sm', { type: 'button', data: { focusKey: 'log-copy-' + index }, on: { click: copyRaw } }, icon('copy', 13), h('span', { text: t('log.copyRaw') })) : null,
        linkPeer ? h('button.textbtn.sm', { type: 'button', data: { focusKey: 'log-access-' + index }, on: { click: () => openEdge(m.id, linkPeer) } }, h('span', { text: t('activity.access') }), icon('chevron-right', 12)) : null)) : null);
}

export { LOG, LogsPage, loadLogs };
