import { now } from '../core/constants.js';

/** What a capability shows: a limit that ran out has already turned it to Deny. */
const shownMode = (p, c) => (p.until[c] && p.until[c] <= now() ? 'deny' : p.caps[c] || 'deny');

export { shownMode };
