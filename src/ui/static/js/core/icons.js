import { s } from './dom.js';

/* ---------- icons: one thin-stroke family (SPEC rev 3, section 3) ----------
   24 grid, stroke 1.5, round caps and joins, no fills (except tiny status dots drawn with F()).
   Sizes in use: 12 (capsules, notes, crown badge), 14 (row glyphs, metrics), 16 (buttons, tabs),
   20 (inside 36 px tiles / 28 px avatars), 28 (inside the 56 px tile). */
const P = (d) => ['path', { d }];
const C = (cx, cy, r) => ['circle', { cx, cy, r }];
const R = (x, y, w, hh, rx) => ['rect', { x, y, width: w, height: hh, rx }];
/** A small solid dot (status lights, the dot of "i" and "!"). */
const F = (cx, cy, r) => ['circle', { cx, cy, r, fill: 'currentColor', stroke: 'none' }];

/* device types */
const DESKTOP = [R(2.75, 4, 18.5, 12.5, 2.25), P('M9 20.5h6M12 16.5v4')];
const SERVER = [R(3.5, 4, 17, 7, 2), R(3.5, 13, 17, 7, 2), F(7.25, 7.5, 1), F(7.25, 16.5, 1), P('M11.5 7.5h5M11.5 16.5h5')];
const LAPTOP = [P('M5 15.5V7a1.75 1.75 0 0 1 1.75-1.75h10.5A1.75 1.75 0 0 1 19 7v8.5'), P('M2.75 18.75h18.5')];
const GRID = [R(3.75, 3.75, 7, 7, 2), R(13.25, 3.75, 7, 7, 2), R(3.75, 13.25, 7, 7, 2), R(13.25, 13.25, 7, 7, 2)];
const TERMINAL = [R(3, 4.5, 18, 15, 3), P('M7.5 9.5l3 2.5-3 2.5M12.5 15h4')];
const SHIELD = 'M12 3l7 3v5.5c0 4.4-2.9 7.9-7 9.5-4.1-1.6-7-5.1-7-9.5V6z';
const SLIDERS = [P('M4 7.5h9M17.5 7.5H20M4 16.5h3M11.5 16.5H20'), C(15.25, 7.5, 2.25), C(9.25, 16.5, 2.25)];
const LOGS = [P('M9.5 6.5h10M9.5 12h10M9.5 17.5h10'), F(5, 6.5, 1.1), F(5, 12, 1.1), F(5, 17.5, 1.1)];
const GEAR = [C(12, 12, 3), P('M12 2.8l1.6 2.3 2.7-.7.7 2.7 2.7.8-.6 2.7L21 12l-1.9 1.9.6 2.7-2.7.8-.7 2.7-2.7-.7L12 21.2l-1.6-2.3-2.7.7-.7-2.7-2.7-.8.6-2.7L3 12l1.9-1.4-.6-2.7 2.7-.8.7-2.7 2.7.7z')];

const ICONS = {
  /* device types (the master gets the crown badge on its tile, see crownIcon) */
  'dev-desktop': DESKTOP,
  'dev-server': SERVER,
  'dev-laptop': LAPTOP,
  'dev-unknown': DESKTOP,
  crown: [P('M5 17.5l-1.5-9 4.75 3.75L12 5.5l3.75 6.75L20.5 8.5l-1.5 9z')],
  /* outside visitors */
  'vis-ai': [P('M11 4l1.7 4.6 4.6 1.7-4.6 1.7L11 16.6l-1.7-4.6-4.6-1.7 4.6-1.7z'), P('M18 14.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z')],
  'vis-laptop': LAPTOP,
  'vis-desktop': [R(2.75, 5, 12.5, 9.5, 1.75), P('M6.5 19h5M9 14.5V19'), R(17.25, 4.5, 4, 15, 1.25), P('M19.25 8h0')],
  'vis-server': SERVER,
  'vis-phone': [R(7, 3, 10, 18, 2.5), P('M10.75 18h2.5')],
  user: [C(12, 8.25, 3.5), P('M5 20c.9-3.6 3.6-5.6 7-5.6s6.1 2 7 5.6')],
  /* capabilities */
  'cap-read': [P('M6.5 3.5h7l4.5 4.5v12.5h-11.5z'), P('M13.5 3.5V8H18M9.5 12.5h5M9.5 16h5')],
  'cap-write': [P('M4.5 19.5l1-4L16 5a2.1 2.1 0 0 1 3 3L8.5 18.5z'), P('M14 7l3 3')],
  'cap-run': TERMINAL,
  'cap-admin': [P(SHIELD), P('M9 12l2 2 4-4')],
  'cap-screen': [P('M4 8.5v-2A2.5 2.5 0 0 1 6.5 4h2M15.5 4h2A2.5 2.5 0 0 1 20 6.5v2M20 15.5v2a2.5 2.5 0 0 1-2.5 2.5h-2M8.5 20h-2A2.5 2.5 0 0 1 4 17.5v-2'), C(12, 12, 3)],
  'cap-input': [P('M6 3.5l12 7-5.2 1.4L10.4 17z'), P('M12.9 12l3.6 6')],
  'cap-transfer': [P('M8 19.5v-15M4.5 8L8 4.5 11.5 8M16 4.5v15M12.5 16l3.5 3.5 3.5-3.5')],
  'cap-forward': [P('M9 3.5v4M15 3.5v4M7 7.5h10v3.25a5 5 0 0 1-10 0z'), P('M12 15.75v4.75')],
  'cap-relay': [C(5.5, 18.5, 2), P('M7.5 18.5H15a3.25 3.25 0 0 0 0-6.5H9a3.25 3.25 0 0 1 0-6.5h9.5'), P('M16 3l2.5 2.5L16 8')],
  'cap-manage': SLIDERS,
  /* status */
  warn: [P('M10.3 4.9a2 2 0 0 1 3.4 0l7 12.2a2 2 0 0 1-1.7 3H5a2 2 0 0 1-1.7-3z'), P('M12 9.5v4'), F(12, 16.75, 1)],
  error: [C(12, 12, 8.5), P('M12 7.5v5.5'), F(12, 16.25, 1)],
  info: [C(12, 12, 8.5), P('M12 11v5.5'), F(12, 7.75, 1)],
  clock: [C(12, 12, 8.5), P('M12 7.5V12l3 2')],
  pause: [P('M9 6.5v11M15 6.5v11')],
  play: [P('M8 5.5v13l10.5-6.5z')],
  stop: [R(6.5, 6.5, 11, 11, 2.5)],
  question: [P('M9.25 9.25a2.75 2.75 0 0 1 5.4.6c0 1.8-2.65 2.3-2.65 4.15'), F(12, 17.5, 1)],
  lock: [R(5, 10.5, 14, 10, 2.75), P('M8 10.5V8a4 4 0 0 1 8 0v2.5')],
  unlock: [R(5, 10.5, 14, 10, 2.75), P('M8 10.5V8a4 4 0 0 1 7.6-1.75')],
  'link-off': [P('M9.5 14.5l-1.8 1.8a3 3 0 0 1-4.2-4.2l2.6-2.6M14.5 9.5l1.8-1.8a3 3 0 0 1 4.2 4.2l-2.6 2.6M4 4l16 16')],
  check: [P('M5 12.5l4.5 4.5L19 7.5')],
  'check-circle': [C(12, 12, 8.5), P('M8.5 12.25l2.5 2.5 4.5-5')],
  online: [C(12, 12, 4), F(12, 12, 2.5)],
  offline: [C(12, 12, 4)],
  /* metrics */
  cpu: [R(6.5, 6.5, 11, 11, 2.5), P('M10 3.5v3M14 3.5v3M10 17.5v3M14 17.5v3M3.5 10h3M3.5 14h3M17.5 10h3M17.5 14h3')],
  memory: [R(3, 7, 18, 9.5, 2), P('M7 16.5v3M11 16.5v3M15 16.5v3M7.5 10.5v2.5M12 10.5v2.5M16.5 10.5v2.5')],
  disk: [R(3, 5.5, 18, 13, 2.75), P('M3 13.25h18'), F(17, 16, 1)],
  gpu: [R(2.75, 6, 18.5, 11.5, 2), C(9, 11.75, 2.75), P('M15 9.75h3M15 13.75h3M5.5 17.5v2.5')],
  uptime: [C(12, 13, 7.5), P('M12 9.5V13l2.5 1.5M9.5 3h5')],
  temp: [P('M10 14.6V5.5a2 2 0 0 1 4 0v9.1a4 4 0 1 1-4 0z'), P('M12 11v6')],
  network: [C(12, 12, 8.5), P('M3.5 12h17M12 3.5c2.3 2.4 3.5 5.2 3.5 8.5s-1.2 6.1-3.5 8.5c-2.3-2.4-3.5-5.2-3.5-8.5S9.7 5.9 12 3.5z')],
  /* direction */
  'arrow-in': [P('M4.5 5.5v13'), P('M19.5 12H9M12.5 8.5L9 12l3.5 3.5')],
  'arrow-out': [P('M4.5 5.5v13'), P('M9 12h10.5M16 8.5l3.5 3.5-3.5 3.5')],
  'arrow-right': [P('M5 12h13.5M13.5 7L18.5 12l-5 5')],
  'arrow-left': [P('M19 12H5.5M10.5 7L5.5 12l5 5')],
  'arrow-both': [P('M4 9h15.5M16 5.5L19.5 9 16 12.5M20 15H4.5M8 11.5L4.5 15 8 18.5')],
  route: [C(5.5, 18.5, 2), C(18.5, 5.5, 2), P('M7.5 18.5H15a3.25 3.25 0 0 0 0-6.5H9a3.25 3.25 0 0 1 0-6.5h7.5')],
  /* navigation and UI */
  'grid-cards': GRID,
  cards: GRID,
  overview: GRID,
  devices: DESKTOP,
  table: [R(3.5, 4.5, 17, 15, 2.5), P('M3.5 9.5h17M9.5 9.5v10')],
  logs: LOGS,
  activity: LOGS,
  settings: GEAR,
  perms: [P(SHIELD)],
  shield: [P(SHIELD)],
  plus: [P('M12 5.5v13M5.5 12h13')],
  minus: [P('M5.5 12h13')],
  refresh: [P('M19.5 12a7.5 7.5 0 1 1-2.2-5.3'), P('M19.5 4.5v4h-4')],
  'chevron-right': [P('M9.5 6l6 6-6 6')],
  'chevron-left': [P('M14.5 6l-6 6 6 6')],
  'chevron-down': [P('M6 9.5l6 6 6-6')],
  'chevron-up': [P('M6 14.5l6-6 6 6')],
  close: [P('M7 7l10 10M17 7L7 17')],
  more: [F(6, 12, 1.3), F(12, 12, 1.3), F(18, 12, 1.3)],
  search: [C(11, 11, 6.25), P('M15.75 15.75L20 20')],
  filter: [P('M4 6.5h16M7 12h10M10 17.5h4')],
  copy: [R(8.5, 8.5, 11.5, 11.5, 2.5), P('M15.5 8.5V6.5A2.5 2.5 0 0 0 13 4H6.5A2.5 2.5 0 0 0 4 6.5V13a2.5 2.5 0 0 0 2.5 2.5h2')],
  external: [P('M14 4.5h5.5V10M19.5 4.5l-8.5 8.5M17.5 14v4a2 2 0 0 1-2 2h-9.5a2 2 0 0 1-2-2V8.5a2 2 0 0 1 2-2h4')],
  sun: [C(12, 12, 3.75), P('M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4')],
  moon: [P('M19.5 14.6A8 8 0 0 1 9.4 4.5a8 8 0 1 0 10.1 10.1z')],
  globe: [C(12, 12, 8.5), P('M3.5 12h17M12 3.5c2.3 2.4 3.5 5.2 3.5 8.5s-1.2 6.1-3.5 8.5c-2.3-2.4-3.5-5.2-3.5-8.5S9.7 5.9 12 3.5z')],
  hand: [P('M9.5 11.5V5.75a1.6 1.6 0 0 1 3.2 0V11l4.3 1a2 2 0 0 1 1.5 2.3l-.9 4.7H10l-3.6-4.2a1.6 1.6 0 0 1 2.3-2.2z')],
  download: [P('M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14')],
  upload: [P('M12 15V4M7.5 8.5L12 4l4.5 4.5M5 19.5h14')],
  folder: [P('M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z')],
  book: [P('M5 18.5V6a2 2 0 0 1 2-2h12v13H7a2 2 0 0 0-2 2 2 2 0 0 0 2 2h12')],
  power: [P('M12 3.5v8M7.2 6.5a7 7 0 1 0 9.6 0')],
  trash: [P('M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13')],
  key: [C(8, 15, 4), P('M11 12l8.5-8.5M16 7l2.5 2.5M14 9l2 2')],
  pencil: [P('M4.5 19.5l1-4L16 5a2.1 2.1 0 0 1 3 3L8.5 18.5z'), P('M14 7l3 3')],
  eye: [P('M2.75 12S6 5.5 12 5.5 21.25 12 21.25 12 18 18.5 12 18.5 2.75 12 2.75 12z'), C(12, 12, 3)],
  bell: [P('M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z'), P('M10 20.5h4')],
  sparkle: [P('M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9z')],
  terminal: TERMINAL,
  history: [P('M4.5 12a7.5 7.5 0 1 0 2.2-5.3'), P('M4.5 4.5v4h4'), P('M12 8v4l2.5 1.5')],
};
/* old names keep working: the filled Windows logo and the terminal are gone from the family */
ICONS['os-windows'] = ICONS['dev-desktop'];
ICONS['os-linux'] = ICONS['dev-server'];
ICONS['os-macos'] = ICONS['dev-laptop'];
ICONS['os-unknown'] = ICONS['dev-unknown'];


function icon(name, size = 16, cls) {
  const el = s('svg', {
    viewBox: '0 0 24 24', width: size, height: size, class: 'ic' + (cls ? ' ' + cls : ''), fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false',
  });
  for (const [tag, at] of ICONS[name] || ICONS.info) el.appendChild(s(tag, at));
  return el;
}
/** The master's crown, filled (the one filled glyph of the family; it sits in the crown badge). */
function crownIcon(size = 12, cls) {
  const el = icon('crown', size, 'ic-crown' + (cls ? ' ' + cls : ''));
  el.setAttribute('stroke-width', '1');
  el.firstChild.setAttribute('fill', 'currentColor');
  return el;
}
/** Device glyph for an OS: Windows = desktop, Linux = server, macOS = laptop. */
const devGlyph = (os) => ({ windows: 'dev-desktop', linux: 'dev-server', macos: 'dev-laptop', darwin: 'dev-laptop' }[os] || 'dev-unknown');
/** Glyphs an outside visitor can wear (the visitor popover's picker); 'letter' = the initial. */
const VISITOR_GLYPHS = ['letter', 'vis-ai', 'vis-laptop', 'vis-desktop', 'vis-server', 'vis-phone', 'user'];
/** The brand mark: two overlapping rounded squares (the "shadow clone"). */
function logo(size = 24) {
  return s('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'logo', 'aria-hidden': 'true' },
    s('rect', { x: 2, y: 2, width: 14, height: 14, rx: 4.5, class: 'logo-shadow' }),
    s('rect', { x: 8, y: 8, width: 14, height: 14, rx: 4.5, class: 'logo-body' }));
}

export { VISITOR_GLYPHS, crownIcon, devGlyph, icon, logo };
