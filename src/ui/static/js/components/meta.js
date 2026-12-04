import { h } from '../core/dom.js';
import { fmt } from '../core/i18n.js';

const sep = () => h('i.sep', { 'aria-hidden': 'true' });
/** A relative time that the 30 s timer keeps current; the full time is in the tooltip. */
const relTime = (v, cls) => h('span' + (cls ? '.' + cls : ''), { data: { rel: String(v) }, title: fmt.full(v), text: fmt.rel(v) });

const kv = (k, v, mono) => h('div.kv', {}, h('span.kv-k', { text: k }), h('span.kv-v' + (mono ? '.mono' : ''), {}, v));

export { kv, relTime, sep };
