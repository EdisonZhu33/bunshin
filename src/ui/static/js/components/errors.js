import { h } from '../core/dom.js';
import { I, t } from '../core/i18n.js';
import { icon } from '../core/icons.js';

/* ---------- errors: codes to text (SPEC 11.7) ---------- */
function netLine(net, host) {
  if (!net) return '';
  const k = 'err.net.' + (I.has('err.net.' + net) ? net : 'unknown');
  return t(!host && I.has(k + '.nohost') ? k + '.nohost' : k, { host: host || '' });
}
const reasonText = (err) => (err.reason && I.has('err.reason.' + err.reason) ? t('err.reason.' + err.reason, Object.assign({ peer: '' }, err.detail)) : '');
/** The localized message for an API error. The server's English sentence is never used when a code is known. */
function errText(err, mname) {
  const code = (err && err.code) || 'failed';
  const p = { machine: mname || t('role.thatMachine'), code };
  if (code === 'unreachable') return t('err.unreachable', Object.assign(p, { net: netLine(err.detail && err.detail.net, err.detail && err.detail.host) })).trim();
  if (code === 'rejected') return (err.reason === 'no_manage' ? reasonText(err) : t('err.rejected', Object.assign(p, { reason: reasonText(err) }))).trim();
  if (code === 'no_permission') return t('err.no_permission', Object.assign(p, { cap: t('cap.' + ((err.detail && err.detail.cap) || 'run') + '.name') }));
  if (code === 'failed' && err.detail && err.detail.exitCode !== undefined && err.detail.exitCode !== null) return t('err.exit', { exitCode: err.detail.exitCode });
  if (code === 'failed' && reasonText(err)) return reasonText(err);
  return I.has('err.' + code) ? t('err.' + code, p) : t('err.other', p);
}
/** True for errors whose code says little: their original text is offered under "Technical details". */
function vague(err) {
  if (!err || !err.message) return false;
  if (err.code === 'rejected') return !reasonText(err);
  if (err.code === 'unreachable') return !(err.detail && err.detail.net && err.detail.net !== 'unknown');
  return ['failed', 'internal', 'error'].includes(err.code) || !I.has('err.' + err.code);
}
const techDetails = (raw) => h('details.tech', {}, h('summary', {}, icon('chevron-right', 12), h('span', { text: t('err.details') })), h('div.tech-k', { text: t('err.original') }), h('pre.mono', { text: raw }));
/** Message plus, for vague codes, the collapsed original text. */
const errNode = (err, mname) => [h('span', { text: errText(err, mname) }), vague(err) ? techDetails(err.message) : null];

export { errNode, errText, netLine, techDetails, vague };
