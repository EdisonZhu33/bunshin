import { sheet } from './dialog-shell.js';
import { techDetails } from './errors.js';
import { masterMini } from './identity.js';
import { closeDialog } from './layers.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';
import { icon } from '../core/icons.js';
import { machine } from '../core/model.js';

/* ---------- Update progress (THE sheet shell, review r2 design.problems[1]) ----------
   One row per machine with a calm step mark; the raw output stays behind a disclosure. */
function UpdatingDialog(d) {
  const row = (id, i) => {
    const m = machine(id); const res = d.results[id];
    const st = res ? (res.ok ? 'done' : 'failed') : d.running && i === d.at ? 'running' : 'pending';
    return h('li.step.is-' + st, {},
      h('span.step-mark', {}, st === 'done' ? icon('check', 13) : st === 'failed' ? icon('close', 13) : st === 'running' ? h('i.spin') : h('span', { text: String(i + 1) })),
      h('div.step-main', {}, h('span.step-t', {}, h('span', { text: m ? m.name : id }), m && m.self ? masterMini() : null),
        res && !res.ok ? h('span.step-err', { role: 'alert', text: res.text }) : null, res && !res.ok && res.raw ? techDetails(res.raw) : null));
  };
  const one = d.ids.length === 1 ? machine(d.ids[0]) : null;
  const done = () => { d.sticky = false; closeDialog(true, d); };
  return sheet(d, { cls: 'w480', title: one ? t('dlg.update.title', { machine: one.name }) : t('set.upd.all'), cancel: false,
    action: { label: d.running ? t('btn.close') : t('btn.done'), onClick: done, autofocus: true, focusKey: 'upd-done' },
    note: d.running ? t('settings.upd.running') : null,
    body: [h('ol.steps', {}, d.ids.map(row)),
      h('details.rawlog', { open: d.showLog || null, on: { toggle: (e) => { d.showLog = e.currentTarget.open; } } },
        h('summary', {}, icon('chevron-right', 13), h('span', { text: t('dlg.update.output') })),
        h('pre.rawlog-pre.mono', { lang: 'en', data: { updateLog: '1', scrollKey: 'update-log' }, text: d.log || '' }))] });
}

export { UpdatingDialog };
