import { iconBtn } from './buttons.js';
import { drawerSheet } from './drawer-shell.js';
import { openExpiry } from './expiry-picker.js';
import { emptyBlock, loadingNote, lockedRow, sk } from './feedback.js';
import { avatar, deviceTile } from './identity.js';
import { seg, toggle } from './inputs.js';
import { closeDrawer, openDialog, renderLayer } from './layers.js';
import { offlineRow, refreshOne } from './machine-status.js';
import { relTime } from './meta.js';
import { shownMode } from './permission-modes.js';
import { foldersView } from './perms-folders.js';
import { leftShort } from './perms-words.js';
import { PRESETS, now } from '../core/constants.js';
import { h } from '../core/dom.js';
import { changes, dkey, editPeer, peerOf, presetOf, rowErrors, savedPeer } from '../core/drafts.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { editable, expired, identOf, identity, isOff, machine, osCaps, selfPeer } from '../core/model.js';
import { keysText, peerLabel, saveDrafts, saving } from '../core/permission-actions.js';
import { S, locked } from '../core/state.js';

/* ---------- permission sheet: one direction, who -> machine (SPEC 6) ---------- */
const MODES = ['auto', 'confirm', 'deny'];

/** The pair in the header: who -> machine (THE sheet header's title). */
function pairHead(who, name, m, o = {}) {
  const dev = (who.kind === 'device' || who.kind === 'master') && machine(who.machineId);
  const lead = dev ? deviceTile(dev, 28, { title: false }) : avatar(who, 28, { paused: Boolean(o.paused) });
  return h('div.pair.ps-pair', { id: 'drawer-title' },
    lead, h('span.ps-pair-name', { text: name, title: name }),
    icon('arrow-right', 16, 'ar'),
    deviceTile(m, 28, { title: false }), h('span.ps-pair-name', { text: m.name, title: m.name }));
}
/** THE sheet (foundation drawerSheet): Cancel · pair · Done. Done saves the staged changes, or just closes. */
function shell(key, pair, body, o = {}) {
  const action = o.readOnly ? { label: t('ps.done'), onClick: () => closeDrawer(true), focusKey: 'ps-done' }
    : { label: t('ps.done'), busy: saving, act: 'save', focusKey: 'ps-done', onClick: async () => { if (!o.n || !o.save) { closeDrawer(true); return; } await o.save(); } };
  return drawerSheet({ key: 'psheet-' + key, cls: 'psheet' + (o.narrow ? '.is-narrow' : ''), titleNode: o.title ? null : pair, title: o.title, left: o.left, cancel: o.readOnly ? false : undefined, action, body });
}

/** One capability row: icon tile, name with at most one short sub-line, clock, Allow / Ask / Deny.
    The one-line warnings sit right under the capability they are about (run = full control; write alone). */
function capRow(m, p, p0, c, frozen) {
  const mode = shownMode(p, c);
  const helper = m.desktop.available;
  const noKey = c === 'manage' && !p0.keys.admin;
  const until = mode !== 'deny' && p.until[c] && p.until[c] > now() ? p.until[c] : null;
  const fk = 'ps-cap-' + c;
  const set = (v) => { editPeer(m.id, p0.id, (d) => { d.caps[c] = v; if (v === 'deny' || (d.until[c] && d.until[c] <= now())) delete d.until[c]; }); renderLayer(); };
  let sub = null;
  if (until) {
    sub = h('button.ps-sub.is-link' + (until - now() < 864e5 ? '.is-soon' : ''), { type: 'button', title: fmt.date(until), disabled: frozen || null, data: { focusKey: fk + '-until' }, on: { click: (e) => openExpiry(e.currentTarget, m.id, p0.id, c) } },
      icon('clock', 12), h('span', { text: t('ps.endsIn', { t: leftShort(until) }) }));
  } else if (noKey) sub = h('span.ps-sub', { text: t('ps.noAdminKey') });
  else if (c === 'run') {
    sub = mode === 'deny' ? h('span.ps-sub', { text: t('ps.runFull') })
      : h('span.ps-sub.is-warn', { title: t('ps.run.warn') }, icon('warn', 11), h('span', { text: t('ps.run.short') }));
  } else if (c === 'write' && mode !== 'deny' && shownMode(p, 'run') === 'deny' && !p.paths.write.length) {
    sub = h('span.ps-sub', { title: t('ps.write.warn') }, h('span', { text: t('ps.write.short') }));
  }
  const dirty = (p.caps[c] || 'deny') !== (p0.caps[c] || 'deny') || (p.until[c] || null) !== (p0.until[c] || null);
  const opts = MODES.map((v) => ({
    value: v, label: t('mode.' + v), cls: 'm-' + v,
    disabled: noKey || frozen || (v === 'confirm' && !helper && mode !== 'confirm'),
    title: v === 'confirm' ? (helper ? t('ps.ask.tip') : m.os === 'windows' ? t('ps.askDead') : t('ps.askDead.other')) : null,
  }));
  return h('div.ps-row.ps-caprow' + (mode === 'deny' ? '.is-deny' : '') + (dirty ? '.is-dirty' : '') + (until ? '.is-timed' : ''), { title: noKey ? t('perm.noAdminKey.tip') : null },
    h('span.ps-ic', {}, icon('cap-' + c, 16)),
    h('span.ps-lab', {}, h('span.ps-name', { text: t('cap.' + c + '.name'), title: t('cap.' + c + '.desc') }), sub),
    mode !== 'deny' && !noKey ? iconBtn('clock', t('perm.cell.limit'), (e) => openExpiry(e.currentTarget, m.id, p0.id, c), 'ps-clock' + (until ? ' is-set' : ''), { disabled: frozen || null, data: { focusKey: fk + '-clock' } }) : h('span.ps-clock-gap'),
    seg(opts, mode, set, 'seg-mode.ps-mode', t('cap.' + c + '.name')));
}
/** At most one short line under Limits (above the fold on the wide sheet), only about Ask (the other warnings sit on their own rows). */
function capFoot(m, p) {
  const asks = osCaps(m.os).some((c) => shownMode(p, c) === 'confirm');
  if (!asks) return null;
  if (!m.desktop.available) return h('div.ps-foot.is-warn', {}, icon('warn', 13), h('span', { text: m.os === 'windows' ? t('ps.askDead') : t('ps.askDead.other') }));
  return h('div.ps-foot', { title: t('ps.ask.tip') }, icon('info', 13), h('span', { text: t('ps.ask.help') }));
}
/** Read-only capability rows (the master's own access while locked). */
function staticRows(sp, m) {
  return osCaps(m.os).map((c) => {
    const mode = sp.caps[c] || 'deny';
    return h('div.ps-row.ps-caprow.is-static' + (mode === 'deny' ? '.is-deny' : ''), {},
      h('span.ps-ic', {}, icon('cap-' + c, 16)),
      h('span.ps-lab', {}, h('span.ps-name', { text: t('cap.' + c + '.name') }), c === 'run' ? h('span.ps-sub', { text: t('ps.runFull') }) : null),
      h('span.ps-modeword.m-' + mode, { text: t('mode.' + mode) }));
  });
}
function limitsGroup(d, m, p, p0, frozen) {
  const ended = p.expires && expired(p.expires);
  const nPaths = p.paths.read.length + p.paths.write.length;
  const pausedNow = Boolean(p.suspended) && !p0.suspended;
  return h('div.ps-group', {},
    h('button.ps-row.has-ic.is-btn', { type: 'button', disabled: frozen || null, data: { focusKey: 'ps-expires' }, on: { click: (e) => openExpiry(e.currentTarget, m.id, p0.id, null) } },
      h('span.ps-ic', {}, icon('clock', 16)), h('span.ps-lab', {}, h('span.ps-name', { text: t('ps.expires') })),
      h('span.ps-val' + (p.expires && !ended && p.expires - now() < 864e5 ? '.is-soon' : ''), { title: p.expires ? fmt.date(p.expires) : null, text: ended ? t('acc.expired') : p.expires ? t('time.in', { t: leftShort(p.expires) }) : t('ps.never') }),
      icon('chevron-right', 13, 'ps-chev')),
    h('button.ps-row.has-ic.is-btn', { type: 'button', data: { focusKey: 'ps-folders' }, on: { click: () => { d.view = 'folders'; renderLayer(); } } },
      h('span.ps-ic', {}, icon('folder', 16)), h('span.ps-lab', {}, h('span.ps-name', { text: t('ps.folders') })),
      h('span.ps-val', { text: nPaths ? t('ps.folders.n', { n: nPaths }) : t('ps.any') }), icon('chevron-right', 13, 'ps-chev')),
    h('div.ps-row.has-ic', {},
      h('span.ps-ic', {}, icon('pause', 16)),
      h('span.ps-lab', {}, h('span.ps-name', { text: t('ps.pause') }), pausedNow ? h('span.ps-sub', { title: t('ps.pause.tip'), text: t('ps.pause.ends') }) : null),
      toggle(Boolean(p.suspended), (v) => { editPeer(m.id, p0.id, (x) => { x.suspended = v; }); renderLayer(); }, t('ps.pause'), { disabled: frozen || null, data: { focusKey: 'ps-pause' } })));
}
/** Quiet facts, two short lines: keys · added, then last active (no raw id; never a dot at a line end). */
function factsLine(p0) {
  const first = [keysText(p0.keys), p0.added ? t('ed.added', { date: fmt.date(p0.added) }) : null].filter(Boolean).join(' · ');
  return h('div.ps-facts', { title: p0.id }, h('span', { text: first }),
    p0.lastActive ? h('span', {}, t('who.lastActive'), ' ', relTime(p0.lastActive)) : null);
}
/** A neutral row at the top of the sheet: the machine is offline or its list is stale, so nothing can change now. */
function frozenRow(m) {
  if (isOff(m)) return offlineRow(m, { reason: false, focusKey: 'ps-retry', cls: 'ps-state' });
  const busy = S.probing.has(m.id);
  return h('div.staterow.is-off.ps-state', { role: 'status' }, icon('link-off', 15, 'staterow-ic'),
    h('span.staterow-main', {}, h('span.staterow-t', { text: t('ps.stale.short') })),
    h('button.textbtn.strong.staterow-act', { type: 'button', disabled: busy || null, data: { focusKey: 'ps-retry' }, on: { click: () => refreshOne(m.id) } }, busy ? h('i.spin') : null, h('span', { text: t('btn.retry') })));
}

function PermSheet(d) {
  const m = machine(d.machine);
  if (!m) return null;
  const p0 = d.peer ? savedPeer(m.id, d.peer) : (m.peers || []).find((x) => x.who === d.who) || null;
  if (p0 && !d.peer) d.peer = p0.id;
  const who = p0 ? identOf(p0) : identity(d.who);
  const name = p0 ? peerLabel(p0) : who.name;
  const key = `${m.id}-${d.who}`;
  const pair = pairHead(who, name, m, { paused: Boolean(p0 && p0.suspended) });

  if (locked()) {
    // Others' entries can't be read while locked; the master's own access (from hello) is shown read-only.
    const sp = who.kind === 'master' && !m.self && m.selfCaps ? selfPeer(m) : null;
    return shell(key, pair, [
      sp ? h('div', {}, h('div.ps-ghead', { text: t('ps.caps') }), h('div.ps-group', {}, staticRows(sp, m))) : null,
      h('div.group', {}, !sp && isOff(m) ? offlineRow(m, { reason: false, focusKey: 'ps-retry' }) : null, lockedRow({ focusKey: 'unlock-psheet' }))], { readOnly: true, narrow: true });
  }
  if (!p0) {
    let block;
    if (!m.peers && !isOff(m) && !m.ovError) {
      block = h('div.ps-group', { 'aria-busy': 'true' }, [0, 1, 2, 3, 4].map(() => h('div.ps-row.ps-caprow', { 'aria-hidden': 'true' }, sk(28, 28), h('span.ps-lab', {}, sk(110, 13)), sk(156, 26))), loadingNote());
    } else if (!m.peers && isOff(m)) block = h('div.group', {}, offlineRow(m, { focusKey: 'ps-retry' }));
    else if (!m.peers) block = h('div.group', {}, frozenRow(m));
    else block = emptyBlock('user', t('ed.gone'), [], null, 'off');
    return shell(key, pair, block, { readOnly: true, narrow: true });
  }
  const p = peerOf(m.id, p0.id);
  const n = changes(m.id, p0.id);
  const err = rowErrors.get(dkey(m.id, p0.id));
  const can = editable(m);
  const frozen = !can || saving;
  const save = async () => {
    await saveDrafts(m.id, p0.id);
    if (!changes(m.id, p0.id) && !rowErrors.get(dkey(m.id, p0.id))) closeDrawer(true);
  };
  const o = { n, save };
  if (d.view === 'folders') {
    // A pushed page (iOS): ‹ Back · Folders · Done in THE sheet header, no second header row.
    const back = () => { d.view = null; renderLayer(); };
    const left = h('button.textbtn.ps-back', { type: 'button', data: { focusKey: 'ps-back', autofocus: '1' }, on: { click: back } }, icon('chevron-right', 15, 'ps-back-ic'), h('span', { text: t('ps.back') }));
    return shell(key + '-folders', pair, foldersView(m, p, p0, frozen), Object.assign({ title: t('ps.folders'), left }, o));
  }

  const preset = presetOf(p, m);
  const applyPreset = (v) => {
    if (v === 'custom') return;
    const want = PRESETS[v]();
    editPeer(m.id, p0.id, (x) => { for (const c of osCaps(m.os)) if (c !== 'manage') { x.caps[c] = want[c]; delete x.until[c]; } });
    renderLayer();
  };
  const presets = seg([
    { value: 'full', label: t('ps.preset.full') },
    { value: 'readonly', label: t('ps.preset.readonly') },
    { value: 'none', label: t('ps.preset.none') },
    { value: 'custom', label: t('ps.preset.custom'), disabled: preset !== 'custom' },
  ].map((x) => Object.assign(x, { disabled: x.disabled || frozen })), preset, applyPreset, 'ps-presets', t('ps.presets'));

  return shell(key, pair, [
    can ? null : frozenRow(m),
    err ? h('div.ps-err', { role: 'alert' }, icon('error', 14), h('span', { text: err })) : null,
    h('div.ps-presetbar', {}, presets),
    h('div.ps-grid', {},
      h('div.ps-col', {},
        h('div.ps-ghead', { text: t('ps.caps') }),
        h('div.ps-group', {}, osCaps(m.os).map((c) => capRow(m, p, p0, c, frozen)))),
      h('div.ps-col', {},
        h('div.ps-ghead', { text: t('ps.limits') }),
        limitsGroup(d, m, p, p0, frozen),
        capFoot(m, p),
        who.kind === 'master' ? h('div.ps-foot', {}, icon('info', 13), h('span', { text: t('ps.selfNote') })) : null,
        // No Remove on the master's own entry on itself: it would lock the user out of this machine.
        who.kind === 'master' && m.self ? null : h('div.ps-group.ps-danger', {}, h('button.ps-row.is-btn.is-danger', { type: 'button', disabled: frozen || null, data: { focusKey: 'ps-remove' }, on: { click: () => openDialog({ type: 'removeVisitor', machine: m.id, peer: p0.id }) } }, t('ps.remove', { machine: m.name }))),
        factsLine(p0)))], o);
}
/** The name the layer stack uses (layers.js renders it for drawer type 'edge'). */
const EdgeDrawer = PermSheet;

export { EdgeDrawer };
