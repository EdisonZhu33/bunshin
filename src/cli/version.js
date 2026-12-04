// `bunshin version`: print the bunshin version and the pinned engine.

import { VERSION, ENGINE } from '../core/version.js';
import { parseArgs } from './util.js';

/** Option table (also read by the help test). */
export const OPTIONS = { json: { type: 'boolean' } };

/**
 * @param {string[]} args `--json` prints a JSON object instead
 */
export async function main(args = []) {
  const { values } = parseArgs(args, OPTIONS);
  if (values.json) {
    process.stdout.write(JSON.stringify({ version: VERSION, engine: ENGINE, node: process.version }) + '\n');
    return;
  }
  process.stdout.write(`bunshin ${VERSION}\nengine ${ENGINE.pkg}@${ENGINE.version}\nnode ${process.version}\n`);
}
