import { bind, dlgError, field, sheet } from './dialog-shell.js';
import { h } from '../core/dom.js';
import { fmt, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { planRestore, runRestore } from '../pages/settings.js';

/* ---------- Restore from a backup: preview, then write (SPEC 6.5.3; THE sheet shell, review r2 design.problems[1]) ---------- */
function RestoreDialog(d) {
  const r = d.plan;
  const file = h('div.rfile', {}, h('span.drop-ic', {}, icon('upload', 18)),
    h('div.rfile-t', {}, h('b', { text: d.name }), r && r.created ? h('span.hint', { text: t('dlg.restore.meta', { date: fmt.date(r.created), v: r.bunshin || '?' }) }) : null));
  const base = { cls: 'w480', title: t('dlg.restore.title') };
  if (!r) return sheet(d, { ...base, action: { label: t('btn.continue'), busy: true }, body: [file, h('div.eblock', { 'aria-busy': 'true' }, h('i.spin.spin-lg'), h('span.vh', { text: t('a11y.loading') }))] });
  if (r.needsPassphrase || !r.counts) {
    return sheet(d, { ...base, onSubmit: () => { if (d.pass) planRestore(d); }, action: { label: t('btn.continue'), busy: d.busy },
      body: [file, field(t('dlg.restore.pass'), bind(d, 'pass', { type: 'password', autocomplete: 'off', err: d.error, placeholder: t('dlg.unlock.ph'), data: { focusKey: 'restore-pass', autofocus: '1' } }), { err: d.error })] });
  }
  const differs = (r.files || []).filter((f) => f.state === 'differs');
  const cnt = (k, n, tone) => h('div.rcount' + (tone ? '.is-' + tone : ''), {}, h('b', { text: String(n) }), h('span', { text: t('dlg.restore.' + k) }));
  const writes = r.counts.new + r.counts.differs;
  return sheet(d, { ...base,
    action: { label: r.counts.differs ? t('settings.restore.replace') : t('dlg.restore.plain'), busy: d.busy, danger: Boolean(r.counts.differs), disabled: !writes, focusKey: 'dlg-ok', act: 'confirm', onClick: () => runRestore(d) },
    body: [file,
      h('div.rcounts', {}, cnt('new', r.counts.new), cnt('same', r.counts.same), cnt('differs', r.counts.differs, r.counts.differs ? 'warn' : '')),
      differs.length ? h('details.rawlog.rlist-d', {}, h('summary', {}, icon('chevron-right', 13), h('span', { text: t('dlg.restore.list') })),
        h('div.rlist', {}, differs.map((f) => h('div.mono', { text: f.rel })))) : null,
      dlgError(d)] });
}

export { RestoreDialog };
