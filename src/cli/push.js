// `bunshin push ID --ssh USER@HOST [--port 22] [--jump J] [--name N] [--caps full+manage]
//  [--grant PEER:PRESET ...]` (DESIGN §9.1): install bunshin on a Linux/macOS machine over the
// user's own SSH access and add it to this machine's machines.json.

import { parseArgs, fail } from './util.js';
import { pushMachine, knownPeerKeys } from '../ops/push.js';
import { unlockAdmin } from '../core/manage-client.js';
import { promptPassphrase } from './util.js';
import fs from 'node:fs';
import { keyPaths } from '../core/clientstore.js';

const USAGE = 'usage: bunshin push ID --ssh USER@HOST [--port 22] [--jump J] [--name N] [--caps full+manage] [--grant PEER:PRESET ...]';

/** Option table (also read by the help test). */
export const OPTIONS = {
  ssh: { type: 'string' },
  port: { type: 'string' },
  jump: { type: 'string' },
  name: { type: 'string' },
  caps: { type: 'string' },
  grant: { type: 'string', multiple: true },
  json: { type: 'boolean' },
};

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const [id, ...extra] = positionals;
  if (!id || !values.ssh) fail(USAGE, 2);
  if (extra.length) fail(`Unexpected argument "${extra[0]}" (${USAGE})`, 2);
  let port;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`Invalid --port "${values.port}"`, 2);
  }
  const log = (m) => (values.json ? process.stderr : process.stdout).write(m + '\n');
  const grants = values.grant || [];
  // A granted peer that is not readable locally (e.g. a non-elevated shell on Windows cannot read
  // the gate's permission list) is looked up through the managed machines: needs the admin key.
  let unlocked = null;
  const unknown = grants.map((g) => String(g).split(':')[0]).filter((pid) => /^[a-z0-9][a-z0-9-]{0,31}$/.test(pid) && !knownPeerKeys(pid));
  const canUnlock = fs.existsSync(keyPaths().adminPem) && (process.stdin.isTTY || process.env.BUNSHIN_PASSPHRASE);
  if (unknown.length && canUnlock) {
    const passphrase = await promptPassphrase({ prompt: `查找访问者 ${unknown.join(', ')} 的密钥需要管理口令：` });
    unlocked = await unlockAdmin(passphrase);
  }
  let res;
  try {
    res = await pushMachine({
      id, ssh: values.ssh, port, jump: values.jump, name: values.name, caps: values.caps || 'full+manage', grants, agentSock: unlocked?.agent?.sock,
    }, log);
  } finally {
    await unlocked?.close?.();
  }
  const { machine, hello } = res;
  if (values.json) process.stdout.write(JSON.stringify({ machine, hello }) + '\n');
  else process.stdout.write(`已添加 ${machine.id}。试试：bunshin hello ${machine.id}\n`);
  return 0;
}
