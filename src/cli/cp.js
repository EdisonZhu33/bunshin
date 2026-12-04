// `bunshin cp SRC DST [--sync] [--no-resume] [--overwrite] [--no-verify] [-q]` (DESIGN §8.5)

import { transfer, formatBytes } from '../gateway/transfer.js';
import { ConnPool } from '../gateway/conn.js';
import { fail, parseArgs } from './util.js';

/** Option table (also read by the help test). */
export const OPTIONS = {
  sync: { type: 'boolean' },
  'no-resume': { type: 'boolean' },
  overwrite: { type: 'boolean' },
  'no-verify': { type: 'boolean' },
  quiet: { type: 'boolean', short: 'q' },
};

/**
 * Copy a file or directory between machines. SRC / DST: `machine:path` or `local:path`.
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const [from, to] = positionals;
  if (!from || !to || positionals.length > 2) fail('用法: bunshin cp SRC DST [--sync] [--no-resume] [--overwrite] [--no-verify] [-q]（SRC/DST 为 machine:path 或 local:path）', 2);
  const pool = new ConnPool();
  const tty = process.stderr.isTTY && !values.quiet;
  let last = 0;
  const onProgress = (p) => {
    if (!tty) return;
    const now = Date.now();
    if (now - last < 1000) return;
    last = now;
    process.stderr.write(`\r${p.files}/${p.fileCount} 个文件，${formatBytes(p.bytes)}${p.total ? ` / ${formatBytes(p.total)}` : ''}   `);
  };
  let r;
  try {
    r = await transfer({
      from,
      to,
      overwrite: Boolean(values.overwrite),
      resume: !values['no-resume'],
      sync: Boolean(values.sync),
      verify: !values['no-verify'],
    }, { callTool: (machine, name, a) => pool.get(machine).call(name, a), onProgress });
  } catch (err) {
    if (tty) process.stderr.write('\n');
    fail(`传输失败：${err.message}`);
  } finally {
    await pool.closeAll();
  }
  if (tty) process.stderr.write('\r\x1b[K');
  if (!r.ok) fail(r.text);
  process.stdout.write(r.text + '\n');
  return 0;
}
