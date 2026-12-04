import '../../i18n.js';
// Per-area string files (rows [key, zh-CN, en]); later files override earlier ones.
import '../strings/foundation.js';
import '../strings/overview.js';
import '../strings/perms.js';
import '../strings/devices.js';
import '../strings/settings-logs.js';

const I = window.BunshinI18n;
const { t, parts, fmt } = I;

export { I, fmt, parts, t };
