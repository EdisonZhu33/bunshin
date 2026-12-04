import { errText } from '../components/errors.js';
import { ask } from '../components/layers.js';
import { toast } from '../components/toast.js';
import { api, cancelled } from './api.js';
import { enc } from './constants.js';
import { reloadAccess } from './data.js';
import { changes, drafts, dropDrafts, patchOf, rowErrors, wirePatch } from './drafts.js';
import { t } from './i18n.js';
import { requireUnlock } from './lock.js';
import { identOf, machine, rebuild } from './model.js';
import { render } from './router.js';
import { S, ui } from './state.js';
import { saveSettingsShortcut, settingsDirty } from '../pages/settings.js';

/* ---------- saving permission changes (SPEC 6.3 step 5) ---------- */
/** The name shown for an entry: the machine's own name for the master and devices, the stored name for outside visitors. */
const peerLabel = (p) => { const i = identOf(p); return i.kind === 'outside' ? (p.name || i.name) : i.name; };
const keysText = (k) => t(k.ai && k.admin ? 'key.both' : k.admin ? 'key.admin' : k.ai ? 'key.ai' : 'key.none');
/** Write a saved change into the access list we hold, so the page is right before the reload lands. */
function patchRaw(mid, pid, wire) {
  const e = S.ov && S.ov.machines.get(mid);
  const p = e && e.ok && e.peers.find((x) => x.id === pid);
  if (!p) return;
  if (wire.caps) p.caps = Object.assign({}, p.caps, wire.caps);
  if (wire.until) { p.until = Object.assign({}, p.until); for (const [c, v] of Object.entries(wire.until)) { if (v) p.until[c] = v; else delete p.until[c]; } }
  if ('expires' in wire) p.expires = wire.expires;
  if (wire.paths) p.paths = Object.assign({ read: [], write: [] }, p.paths, wire.paths);
  if ('suspended' in wire) p.suspended = wire.suspended;
  rebuild();
}
/** One PUT for one visitor. A machine that would be left with nobody able to manage it asks first, then is forced. */
async function putPeer(mid, pid, body) {
  const path = `/api/machines/${enc(mid)}/peers/${enc(pid)}`;
  try {
    return await api('PUT', path, body);
  } catch (err) {
    if (!(err.code === 'rejected' && err.reason === 'last_manager')) throw err;
    if (!(await ask({ type: 'lastManager', machine: mid }))) throw cancelled();
    return api('PUT', path, Object.assign({}, body, { force: true }));
  }
}
let saving = false;
/** Save the staged changes of one machine (or of one visitor on it), one request after another. */
async function saveDrafts(mid, pid) {
  if (saving) return;
  const m = machine(mid);
  const keys = [...drafts.keys()].filter((k) => { const [a, b] = k.split('|'); return a === mid && (!pid || b === pid); });
  if (!m || !keys.length) return;
  const losesManage = keys.some((k) => { const e = drafts.get(k); return m.selfPeers.includes(e.orig.id) && e.orig.caps.manage !== 'deny' && (e.d.caps.manage === 'deny' || (e.d.suspended && !e.orig.suspended)); });
  if (losesManage && !(await ask({ type: 'selfManage', machine: mid }))) return;
  saving = true; render();
  let ok = 0; let failed = 0;
  try {
    await requireUnlock();
    for (const k of keys) {
      const e = drafts.get(k);
      if (!e) continue;
      const peerId = k.split('|')[1];
      const wire = wirePatch(patchOf(e.d, e.orig));
      try {
        await putPeer(mid, peerId, wire);
        drafts.delete(k); rowErrors.delete(k); ok++;
        patchRaw(mid, peerId, wire);
      } catch (err) {
        if (err.code === 'cancelled') continue;          // the user backed out of a confirm: the change stays staged
        if (err.code === 'locked' || err.code === 'bad_token' || err.code === 'network') break;
        rowErrors.set(k, errText(err, m.name)); failed++;
      }
    }
  } catch (err) { /* unlock dialog closed: everything stays staged */ }
  saving = false;
  if (failed) toast(t('toast.rowsFailed', { n: failed }), 'error'); else if (ok) toast(t('toast.saved', { machine: m.name }));
  render();
  if (ok) reloadAccess(mid);
}
async function setSuspended(mid, p, flag) {
  const m = machine(mid);
  await putPeer(mid, p.id, { suspended: flag });
  dropDrafts(mid, p.id);
  patchRaw(mid, p.id, { suspended: flag });
  toast(t(flag ? 'toast.paused' : 'toast.resumed', { who: peerLabel(p) }));
  render();
  reloadAccess(m.id);
}
/** Ctrl/Cmd+S: save whatever is staged where the user is looking. True when there was something to save. */
function saveShortcut() {
  if (ui.dialogs.length) return false;
  const d = ui.drawer;
  if (d && d.type === 'edge' && d.peer && changes(d.machine, d.peer)) { saveDrafts(d.machine, d.peer); return true; }
  if (d) return false;
  if (ui.page === 'settings' && settingsDirty()) { saveSettingsShortcut(); return true; }
  return false;
}

export { keysText, peerLabel, saveDrafts, saveShortcut, saving, setSuspended };
