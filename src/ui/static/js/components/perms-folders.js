import { renderLayer } from './layers.js';
import { api } from '../core/api.js';
import { enc } from '../core/constants.js';
import { h } from '../core/dom.js';
import { editPeer } from '../core/drafts.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';

/* ---------- folder limits inside the permission sheet (SPEC 6, ui-later: protected paths as fixed groups) ---------- */
const PATH_RE = /^(\/|~|[A-Za-z]:[\\/])/;
/** machine id -> { loading, data: { core: {read, write}, startup: [] } | null, error } from /api/machines/:id/policy (info.fixedPaths). */
const fixed = new Map();
async function loadFixed(mid) {
  fixed.set(mid, { loading: true, data: null, error: null });
  try {
    const r = await api('GET', `/api/machines/${enc(mid)}/policy`, undefined, { noUnlock: true });
    fixed.set(mid, { loading: false, data: (r.info && r.info.fixedPaths) || null, error: null });
  } catch (err) {
    fixed.set(mid, { loading: false, data: null, error: err });
  }
  renderLayer();
}
const ui = { open: {} };

function pathGroup(m, p, p0, kind, frozen) {
  const list = p.paths[kind];
  const add = (input) => {
    const v = input.value.trim();
    if (!v) return;
    if (!PATH_RE.test(v) || list.includes(v)) { input.classList.add('is-err'); input.setAttribute('aria-invalid', 'true'); input.title = t('ed.paths.bad'); return; }
    editPeer(m.id, p0.id, (d) => { d.paths[kind] = d.paths[kind].concat(v); });
    input.value = '';
    renderLayer();
  };
  const rows = list.map((x, i) => h('div.ps-row.has-ic.ps-pathrow', {},
    h('span.ps-ic', {}, icon('folder', 16)),
    h('span.ps-lab', {}, h('span.ps-path.mono', { text: x, title: x })),
    h('button.ps-x', { type: 'button', disabled: frozen || null, 'aria-label': `${t('btn.remove')} ${x}`, title: t('btn.remove'), data: { focusKey: `ps-path-${kind}-${i}` },
      on: { click: () => { editPeer(m.id, p0.id, (d) => { d.paths[kind] = d.paths[kind].filter((y) => y !== x); }); renderLayer(); } } }, icon('close', 13))));
  const input = h('input.ps-input.mono', { type: 'text', spellcheck: 'false', autocomplete: 'off', disabled: frozen || null, placeholder: t('ed.paths.add'), 'aria-label': `${t('ed.paths.' + kind)} · ${t('ed.paths.add')}`, data: { focusKey: 'ps-path-add-' + kind },
    on: { keydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); add(e.target); } }, input: (e) => { e.target.classList.remove('is-err'); e.target.removeAttribute('aria-invalid'); e.target.title = ''; } } });
  return [
    h('div.ps-ghead', {}, h('span', { text: t('ed.paths.' + kind) }), list.length ? null : h('span.ps-ghead-v', { text: t('ps.any') })),
    h('div.ps-group', {}, rows,
      h('div.ps-row.has-ic.ps-addrow', {}, h('span.ps-ic.is-accent', {}, icon('plus', 16)), input,
        h('button.ps-textbtn.is-sm', { type: 'button', disabled: frozen || null, data: { focusKey: 'ps-path-ok-' + kind }, on: { click: (e) => add(e.currentTarget.parentNode.querySelector('input')) } }, t('ps.add'))))];
}
/** The usual places, for a machine that does not report its own list (older gate, unreadable). */
function generic(os) {
  const win = os === 'windows';
  return {
    core: { write: [t('ps.fixed.g.app'), win ? '%ProgramData%\\ssh' : '~/.ssh/authorized_keys'] },
    startup: win ? [t('ps.fixed.g.winStartup'), 'Documents\\PowerShell', 'Documents\\WindowsPowerShell']
      : ['~/.bashrc', '~/.profile', '~/.zshrc', '~/.ssh/rc', '~/.ssh/config', '~/.config/autostart', '~/.config/systemd/user'].concat(os === 'macos' ? ['~/Library/LaunchAgents'] : []),
  };
}
/** A fixed, non-removable group: bunshin's own paths, or the startup files. One path per row (wraps, never cut);
    the heading says it all, the longer sentence is its tooltip. */
function fixedGroup(id, title, sub, paths, glyph) {
  const max = 4;
  const open = ui.open[id];
  const shown = open ? paths : paths.slice(0, max);
  return [
    h('div.ps-ghead', { title: sub }, icon(glyph, 13), h('span', { text: title })),
    h('div.ps-group.is-fixed', {},
      shown.map((x) => h('div.ps-row.ps-fixedrow', {}, h('span.ps-path' + (/[\\/~%]/.test(x) ? '.mono' : ''), { text: x, title: x }), icon('lock', 13, 'ps-fixed-lock'))),
      paths.length > max ? h('button.ps-row.is-btn.ps-more', { type: 'button', 'aria-expanded': String(Boolean(open)), data: { focusKey: 'ps-more-' + id }, on: { click: () => { ui.open[id] = !open; renderLayer(); } } },
        h('span', { text: open ? t('ps.fixed.less') : t('ps.fixed.more', { n: paths.length }) }), icon(open ? 'chevron-down' : 'chevron-right', 13, 'ps-chev')) : null)];
}
function fixedGroups(m) {
  const f = fixed.get(m.id);
  if (!f) { loadFixed(m.id); return h('div.ps-fixed', { 'aria-busy': 'true' }); }
  if (f.loading) return h('div.ps-fixed', { 'aria-busy': 'true' }, h('div.ps-ghead', { text: t('ps.fixed.core') }), h('div.ps-group.is-fixed', {}, h('div.ps-row', {}, h('i.sk', { 'aria-hidden': 'true' }))));
  const data = f.data || generic(m.os);
  const core = data.core || {};
  const coreList = [...new Set([...(core.write || []), ...(core.read || [])])];
  // No list from the machine: the usual places, said in the tooltip only.
  const gen = f.data ? '' : ' · ' + t('ps.fixed.generic');
  return h('div.ps-fixed', {},
    coreList.length ? fixedGroup('core', t('ps.fixed.core'), t('ps.fixed.core.sub') + gen, coreList, 'shield') : null,
    (data.startup || []).length ? fixedGroup('startup', t('ps.fixed.startup'), t('ps.fixed.startup.sub') + gen, data.startup, 'cap-run') : null);
}
/** The folders page of the sheet (its ‹ Back sits in the sheet header): readable and writable folders, then the fixed groups. */
function foldersView(m, p, p0, frozen) {
  return [
    h('div.ps-grid', {},
      h('div.ps-col', {}, pathGroup(m, p, p0, 'read', frozen), pathGroup(m, p, p0, 'write', frozen), h('div.ps-gfoot', { text: t('ps.folders.hint') })),
      h('div.ps-col', {}, fixedGroups(m)))];
}

export { foldersView };
