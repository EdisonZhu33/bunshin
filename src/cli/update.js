// `bunshin update [--bundle TGZ] [--machine M] [--rollback] [--no-engine] [--auto]` (DESIGN §14).

import { parseArgs, fail } from './util.js';
import { rollback, updateMachine, updateSelf } from '../ops/update.js';
import { finishAutoUpdate } from '../ops/autoupdate.js';

const USAGE = 'usage: bunshin update [--bundle TGZ] [--no-engine] [--machine M] [--json] | update --rollback | update --auto';

/** Option table (also read by the help test). */
export const OPTIONS = {
  bundle: { type: 'string' },
  machine: { type: 'string' },
  rollback: { type: 'boolean' },
  'no-engine': { type: 'boolean' },
  auto: { type: 'boolean' },
  json: { type: 'boolean' },
};

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  if (positionals.length) fail(`Unexpected argument "${positionals[0]}" (${USAGE})`, 2);
  if (values.auto && (values.machine || values.rollback || values.bundle)) fail('--auto cannot be combined with --machine, --rollback or --bundle', 2);
  // --auto is what features.autoUpdate starts in the background: no terminal, no questions,
  // one dated line per result in the log it is redirected to.
  const quiet = Boolean(values.auto);
  const stamp = () => (quiet ? `${new Date().toISOString()} ` : '');
  const log = (m) => {
    if (!quiet) (values.json ? process.stderr : process.stdout).write(m + '\n');
  };
  const say = (m) => (values.json ? process.stderr : process.stdout).write(`${stamp()}${m}\n`);
  if (values.rollback) {
    if (values.machine || values.bundle) fail('--rollback cannot be combined with --machine or --bundle', 2);
    const r = await rollback({ onProgress: log, engine: !values['no-engine'] });
    for (const w of r.warnings) process.stderr.write(`${w.startsWith('!!!') ? w : `注意：${w}`}\n`);
    if (values.json) process.stdout.write(JSON.stringify(r) + '\n');
    else log(`已回滚到 bunshin ${r.version}（之前的版本保留在 ${r.prev}）`);
    return 0;
  }
  if (values.machine) {
    const r = await updateMachine(values.machine, { bundle: values.bundle, onProgress: log });
    if (values.json) process.stdout.write(JSON.stringify(r) + '\n');
    else {
      if (r.output) process.stdout.write(r.output.replace(/\s*$/, '\n'));
      if (r.exitCode === 0) log(`${values.machine} 已更新。`);
      else if (r.exitCode === null) {
        log(r.state === 'running'
          ? `${values.machine} 上的更新还没结束（任务 ${r.jobId} 仍在那台机器上运行）。稍后用 \`bunshin hello ${values.machine}\` 看版本。`
          : `${values.machine} 的更新结果不确定（任务 ${r.jobId}：${r.state}，没有退出码）。用 \`bunshin hello ${values.machine}\` 检查版本。`);
      } else log(`${values.machine} 更新失败（exit ${r.exitCode}）。`);
    }
    return r.exitCode === 0 ? 0 : 1;
  }
  let r;
  try {
    r = await updateSelf({ bundle: values.bundle, onProgress: log, engine: !values['no-engine'] });
  } catch (err) {
    if (!quiet) throw err;
    say(`自动更新失败：${err.message}`);
    return 1;
  } finally {
    // The pid recorded by the trigger is this process: the update is over, whatever came of it.
    if (values.auto) finishAutoUpdate();
  }
  if (values.json) process.stdout.write(JSON.stringify(r) + '\n');
  else if (r.unchanged) say(`已是最新版本 bunshin ${r.version}。`);
  else {
    for (const w of r.warnings) say(`注意：${w}`);
    say(r.previous && r.previous !== r.version ? `已从 ${r.previous} 更新到 ${r.version}。回滚：bunshin update --rollback` : `已安装 bunshin ${r.version}。回滚：bunshin update --rollback`);
  }
  return 0;
}
