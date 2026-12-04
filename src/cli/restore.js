// `bunshin restore FILE [--yes] [--passphrase-env VAR]` (DESIGN §14): asks before overwriting.

import readline from 'node:readline';
import { parseArgs, promptPassphrase, fail } from './util.js';
import { readBackup, restoreBackup } from '../ops/backup.js';

const USAGE = 'usage: bunshin restore FILE [--yes] [--passphrase-env VAR]';

/** Option table (also read by the help test). */
export const OPTIONS = {
  yes: { type: 'boolean', short: 'y' },
  'passphrase-env': { type: 'string' },
  json: { type: 'boolean' },
};

/**
 * Ask a yes/no question on the terminal (stderr prompt). Without a TTY the answer is no.
 * @param {string} question
 * @returns {Promise<boolean>}
 */
export async function askYesNo(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const ans = await new Promise((resolve) => rl.question(question, resolve));
    return /^(y|yes|是|好|确定)$/i.test(String(ans).trim());
  } finally {
    rl.close();
  }
}

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const [file, ...extra] = positionals;
  if (!file) fail(USAGE, 2);
  if (extra.length) fail(`Unexpected argument "${extra[0]}" (${USAGE})`, 2);
  const head = readBackup(file);
  const r = await restoreBackup(file, {
    passphrase: head.encrypted ? () => promptPassphrase({ prompt: '管理密码（备份时用的）: ', envVar: values['passphrase-env'] }) : undefined,
    confirm: async (conflicts) => {
      if (values.yes) return true;
      if (!process.stdin.isTTY) fail(`${conflicts.length} existing file(s) differ from the backup; rerun with --yes to overwrite them`);
      process.stderr.write(`以下 ${conflicts.length} 个文件会被覆盖：\n${conflicts.slice(0, 30).map((c) => '  ' + c).join('\n')}${conflicts.length > 30 ? '\n  …' : ''}\n`);
      return askYesNo('继续覆盖？[y/N] ');
    },
  });
  if (values.json) process.stdout.write(JSON.stringify(r) + '\n');
  else {
    process.stdout.write(`已恢复 ${r.written.length} 个文件（${r.unchanged} 个本来就一样），备份时间 ${new Date(r.created).toLocaleString()}\n`);
    if (r.skipped?.length) process.stdout.write(`没有恢复 ${r.skipped.length} 个只属于备份那台机器的状态文件（${r.skipped.slice(0, 5).join('、')}${r.skipped.length > 5 ? ' …' : ''}）。\n`);
    if (r.synced) process.stdout.write('已同步 authorized_keys。\n');
    if (r.syncError) process.stderr.write(`注意：authorized_keys 没有同步（${r.syncError}）；请运行 bunshin gate sync。\n`);
    if (!r.withKeys) process.stdout.write('备份不含密钥：如果本机还没有密钥，运行 bunshin init。\n');
  }
  return 0;
}
