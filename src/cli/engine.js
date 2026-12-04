// `bunshin engine install [--from TGZ] [--force]` | `bunshin engine check [--json]` (DESIGN §6).

import { parseArgs, fail } from './util.js';
import { engineDir } from '../core/platform.js';
import { ENGINE } from '../core/version.js';
import { checkEngine, installEngine, packEngine } from '../ops/engine-install.js';

const USAGE = 'usage: bunshin engine install [--from TGZ] [--force] [--json] | engine pack --out FILE | engine check [--json]';

/** Option table (also read by the help test). */
export const OPTIONS = {
  out: { type: 'string' },
  from: { type: 'string' },
  force: { type: 'boolean' },
  json: { type: 'boolean' },
};

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const [sub, ...extra] = positionals;
  if (extra.length) fail(`Unexpected argument "${extra[0]}" (${USAGE})`, 2);
  if (sub === 'pack') {
    if (!values.out) fail(USAGE, 2);
    await packEngine(values.out, console.error);
    return 0;
  }
  if (sub === 'install') {
    // With --json stdout is one JSON document; progress goes to stderr.
    const progress = values.json ? process.stderr : process.stdout;
    const r = await installEngine({ from: values.from, force: values.force, onProgress: (m) => progress.write(m + '\n') });
    if (values.json) process.stdout.write(JSON.stringify(r) + '\n');
    return 0;
  }
  if (sub === 'check') {
    const r = await checkEngine();
    if (values.json) {
      process.stdout.write(JSON.stringify({ ...r, dir: engineDir(), expected: ENGINE.version }) + '\n');
    } else if (r.ok) {
      process.stdout.write(`OK   引擎 ${ENGINE.pkg}@${r.version}，${r.tools} 个工具，启动 ${r.ms} ms（${engineDir()}）\n`);
      if (!r.pinned) process.stdout.write('WARN 引擎的依赖不是按随附的锁定文件安装的；运行 bunshin engine install --force 重新安装\n');
    } else {
      process.stdout.write(`FAIL 引擎：${r.error}\n     修复：bunshin engine install${r.version ? ' --force' : ''}\n`);
    }
    return r.ok ? 0 : 1;
  }
  fail(sub ? `Unknown engine command "${sub}" (${USAGE})` : USAGE, 2);
}
