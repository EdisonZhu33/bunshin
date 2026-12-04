import { api, writeGen } from './api.js';
import { enc, now } from './constants.js';
import { rebuild } from './model.js';
import { scheduleRender } from './router.js';
import { S, feature, locked, selfId, ui } from './state.js';
import { LOG, loadLogs } from '../pages/logs.js';

async function loadState() { S.state = await api('GET', '/api/state'); return S.state; }
/** Names only (no network to the machines): instant first paint, and how new or removed machines are noticed. */
async function loadMachineList() {
  const r = await api('GET', '/api/machines?live=0');
  const prev = new Map(S.machines.map((m) => [m.id, m]));
  S.machines = (r.machines || []).map((m) => Object.assign(m, { live: prev.has(m.id) ? prev.get(m.id).live : undefined }));
  if (r.selfId) S.selfId = r.selfId;
  rebuild();
}
async function probeMachine(id) {
  S.probing.add(id); scheduleRender();
  try {
    const r = await api('GET', '/api/machines?id=' + enc(id));
    const got = (r.machines || [])[0];
    const i = S.machines.findIndex((m) => m.id === id);
    if (got && i >= 0) S.machines[i] = got;
  } catch (err) {
    const m = S.machines.find((x) => x.id === id);
    if (m && !m.live && err.code !== 'cancelled') m.live = { online: false, ok: false, error: err.message || '', errorCode: 'unknown', ms: 0, route: null, lastSeen: null, hello: null, status: null };
  } finally { S.probing.delete(id); rebuild(); scheduleRender(); }
}
/** Names first, then one status probe per machine, so each card fills in as soon as its own answer arrives. */
function refreshMachines() {
  if (S.machinesLoading) return S.machinesLoading;
  S.machinesLoading = (async () => {
    try {
      await loadMachineList();
      S.machinesError = null;
      // The first list also unblocks what waited for it: Activity cannot ask any machine before it knows them.
      if (!S.listLoaded) { S.listLoaded = true; if (ui.page === 'logs' && !locked()) loadLogs(); }
      scheduleRender();
      await Promise.all(S.machines.map((m) => probeMachine(m.id)));
      S.machinesAt = now();
    } catch (err) {
      if (err.code !== 'cancelled') S.machinesError = err;
    } finally { S.machinesLoading = null; scheduleRender(); }
  })();
  return S.machinesLoading;
}
async function loadForwards() {
  try {
    const r = await api('GET', '/api/forwards');
    S.fwdAvailable = r.available !== false;
    S.forwards = (r.forwards || []).map((f) => ({ machine: (f.machine && f.machine.id) || f.machineId || f.machine || '', remotePort: f.remotePort || f.port, localPort: f.localPort }));
  } catch (err) { /* the badge just stays as it was */ }
  scheduleRender();
}
const keyBody = (line) => String(line || '').trim().split(/\s+/)[1] || '';
/** Older servers have no /api/overview: build the same answer from one /policy call per machine. */
async function composeOverview(only) {
  const list = S.machines.filter((m) => !only || m.id === only);
  const entries = await Promise.all(list.map(async (m) => {
    const t0 = now();
    const base = { id: m.id, name: m.name, os: m.os, self: m.id === selfId() };
    try {
      const r = await api('GET', `/api/machines/${enc(m.id)}/policy`, undefined, { noUnlock: true });
      return Object.assign(base, { ok: true, ms: now() - t0, fetchedAt: new Date().toISOString(), info: r.info || {}, selfPeers: r.selfPeers || [], peers: r.peers || [] });
    } catch (err) {
      if (err.code === 'locked' || err.code === 'bad_token' || err.code === 'network') throw err;
      const code = err.code === 'rejected' ? (err.reason === 'no_manage' ? 'no_manage' : 'rejected') : ['timeout', 'unreachable'].includes(err.code) ? err.code : 'error';
      return Object.assign(base, { ok: false, ms: now() - t0, error: { code, net: (err.detail && err.detail.net) || null, host: (err.detail && err.detail.host) || null, message: err.message }, info: null, selfPeers: [], peers: null });
    }
  }));
  const all = new Map(S.ov && only ? S.ov.machines : []);
  for (const e of entries) all.set(e.id, e);
  // Same identity = a shared key body. Entries that already carry booleans (kept from before) keep their identity.
  const byBody = new Map(); const identities = new Map();
  const devIds = new Set(S.machines.filter((m) => m.id !== selfId()).map((m) => m.id));
  for (const e of all.values()) {
    for (const p of (e.ok ? e.peers : []) || []) {
      if (!p.identity) {
        const bodies = [keyBody(p.keys && p.keys.ai), keyBody(p.keys && p.keys.admin)].filter(Boolean);
        p.identity = bodies.map((b) => byBody.get(b)).find(Boolean) || 'k_' + (bodies.slice().sort()[0] || p.id).slice(-16);
        for (const b of bodies) byBody.set(b, p.identity);
        p.kind = (e.selfPeers || []).includes(p.id) ? 'master' : devIds.has(p.id) ? 'device' : 'outside';
        p.machineId = p.kind === 'master' ? selfId() : p.kind === 'device' ? p.id : null;
        p.keys = { ai: Boolean(p.keys && p.keys.ai), admin: Boolean(p.keys && p.keys.admin) };
      }
      const i = identities.get(p.identity) || { identity: p.identity, id: p.id, ids: [], name: p.name || p.id, kind: p.kind, kindBy: p.kind === 'master' ? 'key' : p.kind === 'device' ? 'id' : null, machineId: p.machineId, keys: { ai: false, admin: false }, seenOn: [], lastActive: null };
      if (!i.ids.includes(p.id)) i.ids.push(p.id);
      if (!i.seenOn.includes(e.id)) i.seenOn.push(e.id);
      i.keys.ai = i.keys.ai || p.keys.ai; i.keys.admin = i.keys.admin || p.keys.admin;
      identities.set(p.identity, i);
    }
  }
  return { generatedAt: new Date().toISOString(), selfId: selfId(), partial: entries.some((e) => !e.ok), machines: entries, identities: [...identities.values()] };
}
let ovRun = null;
/** Who has access to what, for every machine (or one, after a change). Needs the admin key. */
async function loadOverview(opt = {}) {
  if (locked()) return;
  if (!opt.id && ovRun) return ovRun;
  const run = (async () => {
    if (!opt.id) { S.ovLoading = true; scheduleRender(); }
    // what was written before this request left; a machine written to since keeps what we hold
    const w0 = new Map(S.wseq); const all0 = S.wseqAll;
    const moved = (id) => writeGen(id) !== all0 + (w0.get(id) || 0);
    const redo = [];
    try {
      let r;
      const q = [opt.id ? 'id=' + enc(opt.id) : '', opt.id ? 'activity=0' : ''].filter(Boolean).join('&');
      if (feature('overview') || S.state.features === undefined) {
        try {
          r = await api('GET', '/api/overview' + (q ? '?' + q : ''), undefined, { passive: opt.passive, noUnlock: true });
        } catch (err) {
          if (!(err.status === 404 && !feature('overview'))) throw err;
          S.state.features = Object.assign({}, S.state.features, { overview: false });
        }
      }
      if (!r) r = await composeOverview(opt.id);
      const old = S.ov ? S.ov.machines : new Map();
      const map = opt.id ? new Map(old) : new Map();
      for (const e of r.machines || []) {
        const before = old.get(e.id);
        if (moved(e.id)) { redo.push(e.id); if (before) { map.set(e.id, before); continue; } }
        // activity=0 answers carry no "last active": keep what an earlier full answer said
        if (opt.id && before && before.ok && e.ok) for (const p of e.peers) if (!p.lastActive) { const o = before.peers.find((x) => x.id === p.id); if (o) p.lastActive = o.lastActive; }
        map.set(e.id, e);
      }
      const idents = r.identities || [];
      if (opt.id && S.ov) for (const i of idents) if (!i.lastActive) { const o = S.ov.identities.find((x) => x.identity === i.identity); if (o) i.lastActive = o.lastActive; }
      S.ov = { machines: map, identities: idents, at: opt.id && S.ov ? S.ov.at : now() };
      S.ovError = null;
    } catch (err) {
      if (!['locked', 'cancelled', 'bad_token'].includes(err.code) && !opt.id) S.ovError = err;
      if (opt.id && !['locked', 'cancelled'].includes(err.code)) throw err;
    } finally {
      if (!opt.id) { S.ovLoading = false; ovRun = null; }
      rebuild(); scheduleRender();
    }
    // read before a write landed: ask again for those machines
    for (const id of redo) reloadAccess(id);
  })();
  if (!opt.id) ovRun = run;
  return run;
}
/** Reload one machine's access list after a change (errors are shown by the caller's page, not thrown). */
const reloadAccess = (mid) => loadOverview({ id: mid }).catch(() => {});
/** Features and notes of one machine (Settings > Device settings). */
async function loadPolicy(mid) {
  const cur = S.policy.get(mid) || {};
  S.policy.set(mid, Object.assign(cur, { loading: true, error: null }));
  scheduleRender();
  try {
    const r = await api('GET', `/api/machines/${enc(mid)}/policy`, undefined, { noUnlock: true });
    S.policy.set(mid, { loading: false, error: null, features: (r.info && r.info.features) || {}, info: r.info || {}, notes: typeof r.notes === 'string' ? r.notes : '', at: now() });
  } catch (err) {
    S.policy.set(mid, { loading: false, error: err.code === 'locked' ? null : err, features: null, notes: null });
  }
  scheduleRender();
}
/** The key got locked (by hand, by the timer, or noticed through a 423): drop what needed it. */
function markLocked() {
  if (!S.state || S.state.locked) return;
  S.state.locked = true; S.state.lockAt = null;
  S.ov = null; S.ovError = null; S.policy.clear();
  LOG.rows = []; LOG.key = '';
  rebuild(); scheduleRender();
}

export { loadForwards, loadOverview, loadPolicy, loadState, markLocked, probeMachine, refreshMachines, reloadAccess };
