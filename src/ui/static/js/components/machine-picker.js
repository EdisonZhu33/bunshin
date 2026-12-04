import { deviceTile } from './identity.js';
import { h } from '../core/dom.js';
import { keepFocus } from '../core/focus.js';
import { t } from '../core/i18n.js';
import { isOff, master, stableDevices } from '../core/model.js';

/* ---------- machine picker: the same chip row as Overview › Relationships (glass chips, the selected one filled
   accent), machines only: the master first, then registered devices in stable name order. No counts, no subtitles:
   the tile's dot carries the status, the tooltip and the label carry the words. Identical to the Relationships
   chips: no warning dot, offline names not greyed (disk warnings live on Devices). ---------- */
function machinePicker(current, onPick) {
  const ms = [master(), ...stableDevices()];
  const keys = (e) => {
    const i = ms.findIndex((m) => m.id === current);
    const j = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: ms.length - 1 }[e.key];
    if (j === undefined || !ms[j] || j === i) return;
    e.preventDefault();
    keepFocus(e.currentTarget, '[aria-selected="true"]');
    onPick(ms[j].id);
  };
  return h('div.mp', { role: 'tablist', 'aria-label': t('ps.pick'), data: { scrollKey: 'mpick' }, on: { keydown: keys } }, ms.map((m) => {
    const on = m.id === current;
    const state = m.checking ? t('status.checking') : isOff(m) ? t('status.offline') : t('status.online');
    const label = [m.name, m.self ? t('role.master') : null, state].filter(Boolean).join(' · ');
    return h('button.mp-chip' + (on ? '.is-on' : ''), {
      type: 'button', role: 'tab', 'aria-selected': String(on), tabindex: on ? '0' : '-1', 'aria-label': label, title: label,
      data: { pick: m.id, focusKey: 'mpick-' + m.id }, on: { click: () => { if (!on) onPick(m.id); } } },
    deviceTile(m, 28, { dot: true, title: false }),
    h('span.mp-name', { text: m.name }));
  }));
}

export { machinePicker };
