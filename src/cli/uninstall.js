// `bunshin uninstall [--keep-data] [--yes]` (DESIGN §13.3).

import { parseArgs, fail } from './util.js';
import { askYesNo } from './restore.js';
import { uninstall, uninstallTargets } from '../ops/uninstall.js';

/** Option table (also read by the help test). */
export const OPTIONS = {
  'keep-data': { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  json: { type: 'boolean' },
};

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  if (positionals.length) fail(`Unexpected argument "${positionals[0]}" (usage: bunshin uninstall [--keep-data] [--yes])`, 2);
  const keepData = !!values['keep-data'];
  if (!values.yes) {
    const t = uninstallTargets();
    if (!process.stdin.isTTY) fail('Refusing to uninstall without confirmation; rerun with --yes');
    process.stderr.write([
      '将要卸载 bunshin：',
      `  安装目录 ${t.root}`,
      keepData ? '  保留客户端目录和守门数据（--keep-data）' : `  客户端目录 ${t.home}（含密钥）和守门数据 ${t.gate}`,
      '  authorized_keys 里的 bunshin 区块、MCP 注册和使用规则',
      '  引擎自己的记录（~/.claude-server-commander*：只删安装 bunshin 之后才出现的，其余列在「保留」里）',
      '',
    ].join('\n'));
    if (!(await askYesNo('确定卸载？[y/N] '))) {
      process.stderr.write('已取消。\n');
      return 1;
    }
  }
  const report = await uninstall({ keepData, onProgress: (m) => process.stderr.write(m + '\n') });
  if (values.json) {
    process.stdout.write(JSON.stringify(report) + '\n');
    return 0;
  }
  const out = [];
  if (report.removed.length) out.push('已删除：', ...report.removed.map((x) => `  - ${x}`));
  else out.push('没有找到需要删除的东西。');
  if (report.kept.length) out.push('保留：', ...report.kept.map((x) => `  - ${x}`));
  if (report.warnings.length) out.push('注意：', ...report.warnings.map((x) => `  - ${x}`));
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}
