// `bunshin forward MACHINE REMOTE_PORT [LOCAL_PORT]`: port forward in the foreground.

import { ForwardManager } from '../gateway/forward.js';
import { requireMachine } from './hello.js';
import { fail, parseArgs } from './util.js';

/** Option table (also read by the help test): no options. */
export const OPTIONS = {};

/**
 * Forward 127.0.0.1:LOCAL_PORT here to MACHINE's 127.0.0.1:REMOTE_PORT until Ctrl+C.
 * @param {string[]} args
 */
export async function main(args = []) {
  const { positionals } = parseArgs(args, OPTIONS);
  const [id, rp, lp] = positionals;
  if (!id || !rp) fail('用法: bunshin forward MACHINE REMOTE_PORT [LOCAL_PORT]', 2);
  const m = requireMachine(id);
  const fm = new ForwardManager();
  let r;
  try {
    r = await fm.start({ machine: m, remotePort: rp, localPort: lp ?? 0 });
  } catch (err) {
    fail(`转发失败：${err.message}`);
  }
  process.stdout.write(`已转发：127.0.0.1:${r.localPort} → ${m.id} 的 127.0.0.1:${r.remotePort}，按 Ctrl+C 结束。\n`);
  await new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  // Wait for the tunnels to be closed (their ssh processes ended) before the process exits.
  await fm.closeAll();
  process.stdout.write('已停止转发。\n');
  return 0;
}
