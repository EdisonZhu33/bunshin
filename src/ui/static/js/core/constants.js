/* ---------- constants ---------- */
const CAPS = ['read', 'write', 'run', 'admin', 'screen', 'input', 'transfer', 'forward', 'relay', 'manage'];
const WIN_ONLY = new Set(['admin', 'screen', 'input']);
/** The top bar's page tabs, in order (SPEC rev 3, 4.1; Permissions kept as its own page at the orchestrator's request). */
const NAV_PAGES = ['overview', 'machines', 'perms', 'logs', 'settings'];
const SVGNS = 'http://www.w3.org/2000/svg';
const MIN = 60000; const HOUR = 3600000; const DAY = 24 * HOUR;
const SELF = '@self';   // identity key of the master: known even while locked
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MACHINES_EVERY = 60000; const HEARTBEAT_EVERY = 30000; const LOGS_EVERY = 10000; const OVERVIEW_MAX_AGE = 5 * MIN;
const allCaps = (mode, extra) => Object.assign(Object.fromEntries(CAPS.map((c) => [c, c === 'manage' ? 'deny' : mode])), extra || {});
/** Presets of the editor and the grant dialogs; `manage` is never part of a preset. */
const PRESETS = { full: () => allCaps('auto'), readonly: () => allCaps('deny', { read: 'auto', transfer: 'auto' }), none: () => allCaps('deny') };
const now = () => Date.now();
const enc = encodeURIComponent;
const clone = (o) => JSON.parse(JSON.stringify(o));

export { CAPS, DAY, HEARTBEAT_EVERY, HOUR, ID_RE, LOGS_EVERY, MACHINES_EVERY, MIN, NAV_PAGES, OVERVIEW_MAX_AGE, PRESETS, SELF, SVGNS, WIN_ONLY, allCaps, clone, enc, now };
