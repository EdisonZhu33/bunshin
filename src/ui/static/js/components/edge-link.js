import { openDrawer } from './layers.js';

const openEdge = (mid, p) => openDrawer({ type: 'edge', machine: mid, peer: p.id || null, who: p.who });

export { openEdge };
