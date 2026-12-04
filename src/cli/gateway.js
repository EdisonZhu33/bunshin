// `bunshin gateway`: the MCP server AI clients start (stdio). Nothing but protocol goes to stdout.

import { startGateway } from '../gateway/index.js';
import { parseArgs } from './util.js';

/**
 * Serve MCP on stdin/stdout until stdin ends (or SIGTERM / SIGINT), then close every gate
 * connection and port forward and exit.
 * @param {string[]} args
 */
export async function main(args = []) {
  parseArgs(args, {});
  const gw = await startGateway();
  const stop = () => {
    gw.close();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  await gw.closed;
  await new Promise((resolve) => {
    if (!process.stdout.writableLength) resolve();
    else process.stdout.once('drain', resolve);
  });
  process.exit(0);
}
