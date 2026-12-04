import { btn } from './buttons.js';
import { toast } from './toast.js';
import { h } from '../core/dom.js';
import { t } from '../core/i18n.js';

function cmdBox(text, clamp) {
  return h('div.cmd-box' + (clamp ? '.is-clamp' : ''), {}, h('code.mono', { text, title: clamp ? text : null, lang: 'en' }), btn('ghost sm', t('btn.copy'), () => copyText(text), 'copy'));
}
/** Both ends of a long token, so two codes can be told apart at a glance. */
const midCut = (text, head = 22, tail = 8) => (text.length > head + tail + 3 ? `${text.slice(0, head)}…${text.slice(-tail)}` : text);
async function copyText(text) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
    const ta = h('textarea.vh', { value: text });
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    ta.remove();
  }
  toast(ok ? t('toast.copied') : t('toast.copyFailed'), ok ? 'ok' : 'error');
}

export { cmdBox, copyText, midCut };
