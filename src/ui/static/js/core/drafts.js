import { CAPS, PRESETS, clone } from './constants.js';
import { machine, osCaps } from './model.js';

/* ---------- staged edits ---------- */
/** "machine|peer" -> { orig, d }: the entry as it was when editing started, and the edited copy.
    Kept across re-renders, data refreshes and a lock, so nothing typed is lost. */
const drafts = new Map();
const rowErrors = new Map();   // "machine|peer" -> localized text of a failed save
const dkey = (mid, pid) => `${mid}|${pid}`;
const savedPeer = (mid, pid) => { const m = machine(mid); return (m && m.peers && m.peers.find((p) => p.id === pid)) || null; };
const peerOf = (mid, pid) => { const e = drafts.get(dkey(mid, pid)); return e ? e.d : savedPeer(mid, pid); };
function diffCount(a, b) {
  let n = 0;
  for (const c of CAPS) {
    if ((a.caps[c] || 'deny') !== (b.caps[c] || 'deny')) n++;
    if ((a.until[c] || null) !== (b.until[c] || null)) n++;
  }
  if ((a.expires || null) !== (b.expires || null)) n++;
  if (Boolean(a.suspended) !== Boolean(b.suspended)) n++;
  if (JSON.stringify(a.paths) !== JSON.stringify(b.paths)) n++;
  return n;
}
/** Only what changed (SPEC D6): the machine merges it, so edits made elsewhere to other fields are not overwritten. */
function patchOf(d, o) {
  const p = {};
  for (const c of CAPS) {
    if ((d.caps[c] || 'deny') !== (o.caps[c] || 'deny')) (p.caps = p.caps || {})[c] = d.caps[c] || 'deny';
    if ((d.until[c] || null) !== (o.until[c] || null)) (p.until = p.until || {})[c] = d.until[c] || null;
  }
  if ((d.expires || null) !== (o.expires || null)) p.expires = d.expires || null;
  for (const k of ['read', 'write']) if (JSON.stringify(d.paths[k]) !== JSON.stringify(o.paths[k])) (p.paths = p.paths || {})[k] = d.paths[k].slice();
  if (Boolean(d.suspended) !== Boolean(o.suspended)) p.suspended = Boolean(d.suspended);
  return p;
}
function applyPatch(x, p) {
  Object.assign(x.caps, p.caps || {});
  for (const [c, v] of Object.entries(p.until || {})) { if (v) x.until[c] = v; else delete x.until[c]; }
  if ('expires' in p) x.expires = p.expires;
  Object.assign(x.paths, p.paths || {});
  if ('suspended' in p) x.suspended = p.suspended;
  return x;
}
const iso = (ms) => new Date(ms).toISOString();
/** The patch as the API wants it: times as ISO strings, null to clear. */
function wirePatch(p) {
  const out = {};
  if (p.caps) out.caps = p.caps;
  if (p.until) out.until = Object.fromEntries(Object.entries(p.until).map(([c, v]) => [c, v ? iso(v) : null]));
  if ('expires' in p) out.expires = p.expires ? iso(p.expires) : null;
  if (p.paths) out.paths = p.paths;
  if ('suspended' in p) out.suspended = p.suspended;
  return out;
}
function editPeer(mid, pid, fn) {
  const k = dkey(mid, pid);
  let e = drafts.get(k);
  if (!e) { const orig = savedPeer(mid, pid); if (!orig) return; e = { orig: clone(orig), d: clone(orig) }; }
  fn(e.d);
  if (diffCount(e.d, e.orig)) drafts.set(k, e); else drafts.delete(k);
  rowErrors.delete(k);
}
/** Fresh data arrived: carry each staged change over to the new base, drop what no longer differs or exists. */
function rebaseDrafts() {
  for (const [k, e] of [...drafts]) {
    const [mid, pid] = k.split('|');
    const m = machine(mid);
    if (!m || !m.peers || m.stale) continue;
    const saved = m.peers.find((p) => p.id === pid);
    if (!saved) { drafts.delete(k); continue; }
    const d = applyPatch(clone(saved), patchOf(e.d, e.orig));
    if (diffCount(d, saved)) drafts.set(k, { orig: clone(saved), d }); else drafts.delete(k);
  }
}
function changes(mid, pid) {
  let n = 0;
  for (const [k, e] of drafts) { const [m, p] = k.split('|'); if ((!mid || m === mid) && (!pid || p === pid)) n += diffCount(e.d, e.orig); }
  return n;
}
function dropDrafts(mid, pid) {
  for (const k of [...drafts.keys()]) { const [m, p] = k.split('|'); if ((!mid || m === mid) && (!pid || p === pid)) { drafts.delete(k); rowErrors.delete(k); } }
}
function presetOf(p, m) {
  const caps = osCaps(m.os).filter((c) => c !== 'manage');
  const is = (name) => { const want = PRESETS[name](); return caps.every((c) => (p.caps[c] || 'deny') === want[c]) && !caps.some((c) => p.until[c]); };
  return ['full', 'readonly', 'none'].find(is) || 'custom';
}

export { changes, dkey, drafts, dropDrafts, editPeer, iso, patchOf, peerOf, presetOf, rebaseDrafts, rowErrors, savedPeer, wirePatch };
