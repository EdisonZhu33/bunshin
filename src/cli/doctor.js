// `bunshin doctor [--machine M | --local] [--passphrase-env VAR] [--json]` (DESIGN §10)

import { runDoctor, formatDoctor, localChecks } from '../gateway/doctor.js';
import { unlockAdmin } from '../core/manage-client.js';
import { fail, parseArgs, promptPassphrase } from './util.js';

/** Option table (also read by the help test). */
export const OPTIONS = {
  machine: { type: 'string' },
  local: { type: 'boolean' },
  'passphrase-env': { type: 'string' },
  json: { type: 'boolean' },
};

/**
 * Only the checks of this machine (`--local`): nothing is sent to any other machine, so it also
 * answers quickly when machines are off or far away.
 */
async function localOnly() {
  const lines = [];
  await localChecks((level, text, hint) => lines.push(hint ? { level, text, hint } : { level, text }));
  return { lines, ok: !lines.some((l) => l.level === 'FAIL') };
}

/**
 * Print OK / WARN / FAIL lines with fix hints; exit code 1 if anything failed.
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  if (positionals.length) fail(`多余的参数 "${positionals[0]}"（用法: bunshin doctor [--machine M | --local] [--json]）`, 2);
  if (values.local && values.machine) fail('--local 只检查本机，不能和 --machine 一起用', 2);
  if (values.local && values['passphrase-env']) fail('--passphrase-env 用来检查其他机器是否认本机的管理密钥，不能和 --local 一起用', 2);
  // The doctor never asks for the passphrase by itself. Given one (from the environment), it
  // also asks every machine whether it accepts this machine's management key.
  let unlocked = null;
  if (values['passphrase-env']) unlocked = await unlockAdmin(await promptPassphrase({ envVar: values['passphrase-env'] }));
  let r;
  try {
    r = values.local ? await localOnly() : await runDoctor({ machineId: values.machine, ...(unlocked ? { agentSock: unlocked.sock } : {}) });
  } finally {
    await unlocked?.close?.();
  }
  if (values.json) {
    process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  } else {
    const fails = r.lines.filter((l) => l.level === 'FAIL').length;
    const warns = r.lines.filter((l) => l.level === 'WARN').length;
    process.stdout.write(`${formatDoctor(r)}\n\n检查完成：${fails} 项失败，${warns} 项警告。\n`);
  }
  return r.ok ? 0 : 1;
}
