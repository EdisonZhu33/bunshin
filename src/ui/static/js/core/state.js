import { I } from './i18n.js';
import { render } from './router.js';
import { ls } from './storage.js';

/* ---------- state ---------- */
/** Server data, as fetched. */
const S = {
  token: '',
  state: null,            // GET /api/state
  bootError: null,
  selfId: null,
  machines: [],           // GET /api/machines entries; .live is set once a machine was probed
  machinesAt: 0, machinesLoading: null, machinesError: null,
  probing: new Set(),     // machine ids with a status probe in flight
  ov: null,               // GET /api/overview: { machines: Map id -> entry, identities, at }
  ovLoading: false, ovError: null,
  policy: new Map(),      // machine id -> { loading, error, features, notes } (Settings > Device settings)
  forwards: [], fwdAvailable: true,
  update: null,           // GET /api/update, when the server has it
  gone: false, badToken: false, hbFails: 0,
  wseq: new Map(), wseqAll: 0, // writes finished per machine (and to all): an older read must not undo them
};
/** View state: survives every re-render (language switch, data refresh). */
const ui = {
  theme: ls.get('bunshin.theme') || 'light',
  page: 'overview', args: [],
  view: 'cards',          // Overview: 'cards' | 'rel' (overview.js reads the stored choice; 'table' and 'map' map onto these)
  dview: ls.get('bunshin.devices.view') === 'list' ? 'list' : 'cards',
  dfilter: 'all',
  allEdges: ls.get('bunshin.map.allEdges') === '1',
  drawer: null, dialogs: [], menu: null, toast: null, expiry: null,
  permMachine: null, setMachine: null,
  log: { machine: 'all', who: 'any', q: '', range: '24h', auto: true, checks: ls.get('bunshin.logs.checks') === '1' },
  notesOpen: false, banner: null, unlockErr: null, unlockBusy: false,
  focus: null, sheet: null, pop: null, selMachine: null, query: {},   // rev 3 (query = parsed '#page?a=b'): overview focus, open sheet / popover, Devices selection
};
const locked = () => !S.state || S.state.locked !== false || viewOnly();
/** No admin key (or not initialized): everything that needs unlocking is simply not available. */
const viewOnly = () => Boolean(S.state) && (!S.state.hasAdminKey || !S.state.initialized);
const feature = (name) => Boolean(S.state && S.state.features && S.state.features[name]);
const selfId = () => (S.state && S.state.machineId) || S.selfId || null;
const resolveTheme = () => (ui.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : ui.theme === 'dark' ? 'dark' : 'light');
function setTheme(theme) { ui.theme = theme; ls.set('bunshin.theme', theme); render(); }
function setLang(lang) { I.setLang(lang); }

export { S, feature, locked, resolveTheme, selfId, setLang, setTheme, ui, viewOnly };
