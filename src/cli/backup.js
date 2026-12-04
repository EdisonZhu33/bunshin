// `bunshin backup FILE [--with-keys] [--passphrase-env VAR]` (DESIGN §14).

import { parseArgs, promptPassphrase, fail } from './util.js';
import { createBackup } from '../ops/backup.js';

const USAGE = 'usage: bunshin backup FILE [--with-keys] [--passphrase-env VAR]';

/** Option table (also read by the help test). */
export const OPTIONS = {
  'with-keys': { type: 'boolean' },
  'passphrase-env': { type: 'string' },
  json: { type: 'boolean' },
};

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const [file, ...extra] = positionals;
  if (!file) fail(USAGE, 2);
  if (extra.length) fail(`Unexpected argument "${extra[0]}" (${USAGE})`, 2);
  let passphrase;
  if (values['with-keys']) passphrase = await promptPassphrase({ prompt: '管理密码（用来加密备份）: ', envVar: values['passphrase-env'] });
  const r = createBackup(file, { withKeys: !!values['with-keys'], passphrase });
  if (values.json) process.stdout.write(JSON.stringify(r) + '\n');
  else {
    process.stdout.write(`已备份 ${r.files} 个文件到 ${r.file}${r.encrypted ? '（含密钥，已用管理密码加密）' : '（不含密钥）'}\n`);
    if (!r.encrypted) process.stdout.write('恢复后需要重新 bunshin init 生成密钥，或用 --with-keys 备份密钥。\n');
  }
  return 0;
}
