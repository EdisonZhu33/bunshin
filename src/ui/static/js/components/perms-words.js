import { DAY, HOUR, MIN, now } from '../core/constants.js';
import { t } from '../core/i18n.js';

/* ---------- the permission sheet's short durations (the capsule itself is foundation's capsuleBox) ---------- */
/** "5 小时" / "5 h", "3 天" / "3 d", "40 分钟" / "40 min". */
function leftShort(at) {
  const a = Math.max(0, at - now());
  if (a < HOUR) return t('unit.min', { n: Math.max(1, Math.floor(a / MIN)) });
  if (a < DAY) return t('unit.hour', { n: Math.floor(a / HOUR) });
  return t('unit.d', { n: Math.floor(a / DAY) });
}

export { leftShort };
