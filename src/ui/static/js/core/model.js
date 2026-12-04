import { netLine } from '../components/errors.js';
import { CAPS, SELF, WIN_ONLY, allCaps, now } from './constants.js';
import { rebaseDrafts } from './drafts.js';
import { I, fmt, t } from './i18n.js';
import { S, locked, selfId } from './state.js';

/* ---------- model (SPEC 5.1) ---------- */
/** The view model: machines and identities in the shape the components read. Rebuilt from S by rebuild(). */
let VM = { machines: [], byId: new Map(), identities: [], idents: new Map() };
const OSES = new Set(['windows', 'linux', 'macos']);
const osOf = (v) => (OSES.has(v) ? v : 'unknown');
const ts = (v) => (v === null || v === undefined || v === '' ? null : typeof v === 'number' ? v : Date.parse(v));
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const routeLabel = (raw) => { const r = raw.routes && raw.routes[0]; return r ? `${r.user ? r.user + '@' : ''}${r.host}${r.port ? ':' + r.port : ''}` : raw.transport === 'local' ? 'local' : ''; };
function normPeer(p, selfPeers) {
  const until = {};
  for (const [c, v] of Object.entries(p.until || {})) if (v) until[c] = ts(v);
  return {
    id: p.id, who: p.kind === 'master' || (selfPeers || []).includes(p.id) ? SELF : p.identity || 'id:' + p.id, name: p.name || p.id, note: p.note || '',
    keys: { ai: Boolean(p.keys && p.keys.ai), admin: Boolean(p.keys && p.keys.admin) },
    caps: Object.assign(allCaps('deny'), p.caps || {}), until, expires: ts(p.expires),
    paths: { read: ((p.paths && p.paths.read) || []).slice(), write: ((p.paths && p.paths.write) || []).slice() },
    suspended: Boolean(p.suspended), added: ts(p.added), lastActive: ts(p.lastActive),
  };
}
function buildMachine(raw, sid, o) {
  const live = raw.live || null;
  const hello = (live && live.hello) || null;
  const st = (live && live.status) || null;
  const online = Boolean(live && live.online && live.ok);
  const m = {
    id: raw.id, name: raw.name || raw.id, os: osOf((hello && hello.os) || raw.os), self: raw.id === sid,
    checking: !live, online, ms: live ? live.ms : null, route: (live && live.route) || routeLabel(raw), lastSeen: live ? ts(live.lastSeen) : null,
    version: hello ? hello.version : null, engine: hello ? hello.engineVersion : null,
    uptimeSec: st && Number.isFinite(st.uptimeSec) ? st.uptimeSec : null,
    cpu: (st && st.cpu) || null,
    mem: st && st.mem && st.mem.totalMB ? { totalGB: st.mem.totalMB / 1024, usedGB: (st.mem.totalMB - (st.mem.freeMB || 0)) / 1024 } : null,
    disks: (st && st.disks) || [], gpus: (st && st.gpus) || [],
    desktop: { available: Boolean(hello && hello.desktop && hello.desktop.available), user: (hello && hello.desktop && hello.desktop.user) || null, hint: (hello && hello.desktop && hello.desktop.hint) || null },
    selfCaps: (hello && hello.caps) || null, notes: hello && typeof hello.notes === 'string' ? hello.notes : null,
    noStatus: online && !st,
    error: live && !online ? { net: live.errorCode || (live.online ? 'refused_by_gate' : 'unknown'), host: live.errorHost || null, raw: live.error || '' } : null,
    notices: ((st && st.warnings) || []).filter((w) => typeof w === 'string' && !/^disk .* almost full/i.test(w)),
    peers: null, selfPeers: [], stale: false, staleAt: null, ovError: null, features: null,
  };
  const src = o && o.ok ? o : o && o.stale ? o.stale : null;
  if (src) {
    m.selfPeers = src.selfPeers || [];
    m.peers = (src.peers || []).map((p) => normPeer(p, m.selfPeers));
    m.features = (src.info && src.info.features) || null;
    if (!hello && src.info && src.info.desktop) m.desktop = { available: Boolean(src.info.desktop.available), user: src.info.desktop.user || null, hint: src.info.desktop.hint || null };
    m.stale = !o.ok; m.staleAt = ts(src.fetchedAt);
  }
  if (o && !o.ok) m.ovError = o.error || { code: 'error' };
  return m;
}
/** When this computer is not in its own machine list, it still is the master of the picture. */
function virtualMaster(sid) {
  const st = S.state || {};
  return { id: sid || '', name: st.name || sid || t('role.master'), os: osOf(st.os), self: true, virtual: true, checking: false, online: true, ms: null, route: '', lastSeen: null,
    version: st.version || null, engine: null, uptimeSec: null, cpu: null, mem: null, disks: [], gpus: [], desktop: { available: false, user: null }, selfCaps: null, notes: null,
    noStatus: false, error: null, notices: [], peers: null, selfPeers: [], stale: false, staleAt: null, ovError: null, features: null };
}
function rebuild() {
  const sid = selfId();
  const ov = S.ov;
  const machines = S.machines.map((raw) => buildMachine(raw, sid, ov ? ov.machines.get(raw.id) : null));
  if (!machines.some((m) => m.self)) machines.unshift(virtualMaster(sid));
  const byId = new Map(machines.map((m) => [m.id, m]));
  const me = machines.find((m) => m.self);
  const self = { key: SELF, id: me.id, ids: [me.id], name: me.name, kind: 'master', kindBy: 'key', machineId: me.id, os: me.os, keys: { ai: true, admin: true }, seenOn: [], lastActive: null };
  const identities = [self];
  for (const i of (ov ? ov.identities : [])) {
    if (i.kind === 'master') { self.ids = i.ids || self.ids; self.seenOn = i.seenOn || []; self.lastActive = ts(i.lastActive); continue; }
    const dev = i.kind === 'device' ? byId.get(i.machineId) : null;
    identities.push({ key: i.identity, id: i.id, ids: i.ids || [i.id], name: dev ? dev.name : i.name || i.id, kind: dev ? 'device' : 'outside', kindBy: i.kindBy || null, machineId: dev ? dev.id : null, os: dev ? dev.os : null,
      keys: { ai: Boolean(i.keys && i.keys.ai), admin: Boolean(i.keys && i.keys.admin) }, seenOn: i.seenOn || [], lastActive: ts(i.lastActive) });
  }
  VM = { machines, byId, identities, idents: new Map(identities.map((i) => [i.key, i])) };
  rebaseDrafts();
}
const machine = (id) => VM.byId.get(id) || null;
const master = () => VM.machines.find((m) => m.self);
const isOff = (m) => !m.online && !m.checking;
/** Registered devices: online first, then offline; natural order by name inside each group (SPEC 9.3). */
const devices = () => VM.machines.filter((m) => !m.self).sort((a, b) => (isOff(a) - isOff(b)) || collator.compare(a.name, b.name));
const allMachines = () => [master(), ...devices()];
function identity(key) {
  return VM.idents.get(key) || { key, id: String(key).replace(/^id:/, ''), ids: [], name: String(key).replace(/^id:/, ''), kind: 'outside', kindBy: null, machineId: null, os: null, keys: { ai: true, admin: false }, seenOn: [], lastActive: null };
}
/** The identity behind one entry of a machine's list. An entry the lists don't explain shows under its own name. */
function identOf(p) {
  const i = identity(p.who);
  return VM.idents.has(p.who) ? i : Object.assign(i, { id: p.id || i.id, name: p.name || p.id || i.name, keys: p.keys || i.keys });
}
const whoName = (i) => (i.kind === 'master' ? t('role.master') : i.name);
/** Every {m, p} where this identity has an entry. */
const entriesOf = (key) => VM.machines.flatMap((m) => (m.peers || []).filter((p) => p.who === key).map((p) => ({ m, p })));
const DEAD = new Set(['none', 'paused', 'expired']);
const reachOf = (key) => entriesOf(key).filter(({ m, p }) => !DEAD.has(summarize(p, m).level)).length;
/** Outside visitors with at least one entry: widest reach first, then by name; those without usable access last. */
function outsiders() {
  return VM.identities.filter((i) => i.kind === 'outside' && entriesOf(i.key).length).map((i) => Object.assign(i, { reach: reachOf(i.key) }))
    .sort((a, b) => ((b.reach > 0) - (a.reach > 0)) || (b.reach - a.reach) || collator.compare(a.name, b.name));
}
const applies = (cap, os) => !WIN_ONLY.has(cap) || os === 'windows';
const osCaps = (os) => CAPS.filter((c) => applies(c, os));
/** A time limit that has passed. A value that can't be read counts as passed. */
const expired = (v) => v !== null && v !== undefined && !(now() < v);
function eff(p, cap, os) {
  if (!applies(cap, os)) return 'na';
  if (p.suspended || expired(p.expires) || expired(p.until && p.until[cap])) return 'deny';
  return p.caps[cap] || 'deny';
}
/** What one visitor may do on one machine, boiled down for chips, tiles and lines. */
function summarize(p, m) {
  const core = osCaps(m.os).filter((c) => c !== 'manage');
  const A = core.filter((c) => eff(p, c, m.os) !== 'deny');
  const askCaps = osCaps(m.os).filter((c) => eff(p, c, m.os) === 'confirm');
  let level = 'limited';
  if (p.suspended) level = 'paused';
  else if (expired(p.expires)) level = 'expired';
  else if (!A.length) level = 'none';
  else if (A.length === core.length) level = 'full';
  else if (A.every((c) => c === 'read' || c === 'transfer') && A.includes('read')) level = 'readonly';
  let soonest = p.expires && !expired(p.expires) ? { cap: null, at: p.expires } : null;
  for (const c of osCaps(m.os)) {
    const u = p.until && p.until[c];
    if (u && u > now() && eff(p, c, m.os) !== 'deny' && (!soonest || u < soonest.at)) soonest = { cap: c, at: u };
  }
  const live = level !== 'paused' && level !== 'expired';
  const pathCount = p.paths ? p.paths.read.length + p.paths.write.length : 0;
  return {
    level, allowed: A.length, of: core.length, canRun: live && eff(p, 'run', m.os) !== 'deny',
    manage: live && eff(p, 'manage', m.os) !== 'deny' && Boolean(p.keys && p.keys.admin),
    ask: live ? askCaps.length : 0, askCaps, askUseless: live && askCaps.length > 0 && !m.desktop.available,
    soonest: live ? soonest : null, pathCount, paths: pathCount > 0,
  };
}
/** The master's own access as the machine itself reports it (hello): visible without unlocking, no limits or folders. */
const selfPeer = (m) => ({ id: null, who: SELF, pseudo: true, name: master().name, caps: Object.assign(allCaps('deny'), m.selfCaps || {}), until: {}, expires: null, paths: { read: [], write: [] }, keys: { ai: true, admin: true }, suspended: false });
/** Warnings are computed here from status, never taken as English sentences from the server (SPEC 5.9). */
function warningsOf(m) {
  if (!m.online) return [];
  const out = [];
  for (const d of m.disks) if (d.usedPct >= 95 || d.freeGB < 20) out.push({ code: 'disk', tone: 'danger', text: t('warn.disk', { mount: d.mount, free: fmt.gb(d.freeGB) }), short: t('warn.disk.short', { pct: fmt.pct(d.usedPct) }) });
  if (m.version && S.state && S.state.version && m.version !== S.state.version) out.push({ code: 'version', tone: 'warn', text: t('warn.version', { v: m.version, mv: S.state.version }), short: t('warn.version.short') });
  if (m.noStatus) out.push({ code: 'status', tone: 'warn', text: t('warn.status'), short: t('warn.status.short') });
  if (m.os === 'windows' && !m.desktop.available && !m.virtual) out.push({ code: 'helper', tone: 'warn', text: t('warn.helper'), short: t('warn.helper.short') });
  return out;
}
/** Why a machine can't be reached, in words. */
const netText = (m) => (m.error ? netLine(m.error.net, m.error.host) : '');
const lastSeenText = (m) => (m.lastSeen ? t('status.lastSeen', { t: fmt.rel(m.lastSeen) }) : t('status.never'));
/** Text for a machine whose access list could not be read (overview error codes, SPEC 14.2). */
function ovErrText(m) {
  const e = m.ovError || {};
  if (e.code === 'no_manage') return t('err.reason.no_manage');
  if (e.code === 'unreachable') return t('err.unreachable', { machine: m.name, net: netLine(e.net || 'unknown', e.host) });
  if (e.code === 'timeout') return t('err.timeout', { machine: m.name });
  if (e.code === 'rejected') return t('err.rejected', { machine: m.name, reason: '' }).trim();
  return t('err.failed');
}
/** True when this machine's access list is fresh enough to edit. */
const editable = (m) => Boolean(m && m.peers && !m.stale && m.online);


/* ---------- access in words (SPEC rev 3, 2.2): one function for every access phrase ---------- */
const WEEK = 7 * 24 * 3600000; const SOON = 24 * 3600000;
/** Short capability name used in joins: 读 / Read, 跑命令 / Run... */
const capWord = (c) => t('cap.' + c + '.join');
/** {word, tone, glyph, time, note, noteTone, caps, level, allowed}. tone: full | soft | grey | unknown | none.
    time: {at, text, soon} when the whole grant ends within 7 days. note: one short grey line (or null). */
function accessWords(p, m) {
  const os = m.os;
  const all = osCaps(os);
  const core = all.filter((c) => c !== 'manage');
  const caps = all.map((c) => ({ cap: c, mode: eff(p, c, os), until: (p.until && p.until[c]) || null }));
  const base = { glyph: null, time: null, note: null, noteTone: null, caps, allowed: [] };
  if (!m.online || (!p.pseudo && !m.peers)) {
    const note = m.checking ? t('status.checking') : isOff(m) ? t('note.offline') : m.ovError && m.ovError.code === 'unreachable' ? t('note.unreach') : t('note.unread');
    return Object.assign(base, { word: t('acc.unknown'), tone: 'unknown', glyph: 'question', level: 'unknown', note });
  }
  if (p.suspended) return Object.assign(base, { word: t('acc.paused'), tone: 'grey', glyph: 'pause', level: 'paused' });
  if (expired(p.expires)) return Object.assign(base, { word: t('acc.expired'), tone: 'grey', glyph: 'clock', level: 'expired' });
  const A = core.filter((c) => eff(p, c, os) !== 'deny');
  base.allowed = A;
  if (p.expires && p.expires - now() < WEEK) base.time = { at: p.expires, text: fmt.left(p.expires), soon: p.expires - now() < SOON };
  let word; let tone = 'soft'; let level = 'limited';
  if (!A.length) { word = t('acc.none'); tone = 'none'; level = 'none'; }
  else if (A.length === core.length) { word = t('acc.full'); tone = 'full'; level = 'full'; }
  else if (A.length === 1 && A[0] === 'read') { word = t('acc.readonly'); level = 'readonly'; }
  else if (A.length === 1) { word = t('acc.only', { cap: capWord(A[0]) }); level = 'named'; }
  else if (A.length === 2) {
    const b = capWord(A[1]);
    word = t('acc.pair', { a: capWord(A[0]), b: I.getLang() === 'en' ? b.toLowerCase() : b }); level = 'named';
  } else word = t('acc.limited');
  // the note: at most one, first that applies
  let note = null; let noteTone = null;
  const capSoon = all.map((c) => ({ c, u: p.until && p.until[c] })).filter((x) => x.u && x.u > now() && x.u - now() < WEEK && eff(p, x.c, os) !== 'deny').sort((a, b) => a.u - b.u)[0];
  const run = eff(p, 'run', os);
  const named = level === 'named' && A.includes('run');
  const manage = eff(p, 'manage', os) !== 'deny' && Boolean(p.keys && p.keys.admin);
  const ask = all.filter((c) => c !== 'run' && eff(p, c, os) === 'confirm');
  const lim = p.paths && (p.paths.read.length || p.paths.write.length);
  if (tone !== 'none') {
    if (capSoon) { note = t('note.capTime', { cap: capWord(capSoon.c), t: fmt.left(capSoon.u) }); noteTone = capSoon.u - now() < SOON ? 'soon' : null; }
    else if (run !== 'deny' && tone !== 'full' && !named) note = run === 'confirm' ? t('note.runAsk') : t('note.run');
    else if (manage) note = t('note.manage');
    else if (ask.length === 1) note = t('note.ask1', { cap: capWord(ask[0]) });
    else if (ask.length > 1) note = t('note.askN', { n: ask.length });
    else if (lim) note = t('note.paths');
  }
  return Object.assign(base, { word, tone, level, note, noteTone, glyph: null, capGlyphs: level === 'named' || level === 'readonly' ? A.map((c) => 'cap-' + c) : [] });
}
/** Word, time and note joined by " · " (aria labels, tooltips, the attention list). */
function summaryText(p, m) {
  const w = accessWords(p, m);
  return [w.word, w.time ? w.time.text : null, w.note].filter(Boolean).join(' · ');
}
/** Registered devices in stable name order (never re-sorted by status): Overview, table, Devices list, Activity filter. */
const stableDevices = () => VM.machines.filter((m) => !m.self).sort((a, b) => collator.compare(a.name, b.name));

/* ---------- Overview: head (SPEC 6.1.1) ---------- */
/** True while other visitors can't be shown: locked, or the whole access request failed with nothing to fall back on. */
const noOthers = () => locked() || (Boolean(S.ovError) && !S.ov);
/** True while the access lists are on their way for the first time. */
const ovPending = () => !locked() && !S.ov && !S.ovError;

export { VM, accessWords, allMachines, applies, capWord, collator, devices, stableDevices, summaryText, editable, eff, entriesOf, expired, identOf, identity, isOff, lastSeenText, machine, master, netText, noOthers, osCaps, outsiders, ovErrText, ovPending, reachOf, rebuild, selfPeer, summarize, ts, warningsOf, whoName };
