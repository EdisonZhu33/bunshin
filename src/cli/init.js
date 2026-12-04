// `bunshin init`: create the client home (config, ai key, admin key with the management
// passphrase). Idempotent. `--no-admin` skips the admin key when no passphrase can be asked
// (non-interactive installs); run `bunshin init` later in a terminal to add it.
// `--self` (installers) also adds this machine to its own machines.json and, when the gate is
// set up, its own keys as a full+manage peer, so the UI manages this machine through the gate.

import fs from 'node:fs';
import { parseArgs, promptPassphrase, fail } from './util.js';
import { clientPaths, initClient, keyPaths, loadMachines, readClientKeys } from '../core/clientstore.js';
import { validateId } from '../core/gatestore.js';
import { fingerprint } from '../core/keys.js';
import { addSelf as opsAddSelf, adminKeyToSelfPeer, initWithoutAdmin } from '../ops/init.js';

/** Option table (also read by the help test). */
export const OPTIONS = {
  id: { type: 'string' },
  name: { type: 'string' },
  'passphrase-env': { type: 'string' },
  'no-admin': { type: 'boolean' },
  self: { type: 'boolean' },
  'ssh-port': { type: 'string' },
  json: { type: 'boolean' },
};

/**
 * Add this machine to its own machines.json and, with a gate, its own keys as a peer (see
 * ops/init.js addSelf: an existing self peer keeps its settings). Errors become CLI failures.
 * @param {object} config
 * @param {{port?:number}} [opts]
 */
export function addSelf(config, opts = {}) {
  try {
    return opsAddSelf(config, opts);
  } catch (err) {
    return fail(err.message);
  }
}

const fp = (line) => {
  try {
    return fingerprint(line);
  } catch {
    return null;
  }
};

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  if (positionals.length) fail(`Unexpected argument "${positionals[0]}" (usage: bunshin init [--id ID] [--name NAME] [--passphrase-env VAR])`, 2);
  if (values.id !== undefined) validateId(values.id, 'machine id');
  const k = keyPaths();
  const needAdmin = !fs.existsSync(k.adminPem);
  let result;
  if (needAdmin && values['no-admin']) {
    result = initWithoutAdmin({ id: values.id, name: values.name });
  } else {
    let passphrase;
    if (needAdmin) {
      if (!values['passphrase-env'] && !process.env.BUNSHIN_PASSPHRASE && process.stdin.isTTY) {
        process.stderr.write('设置管理密码：改权限、管理其他机器时需要它（AI 拿不到）。请记住它，忘了只能重新 init。\n');
      }
      passphrase = await promptPassphrase({ prompt: '管理密码: ', confirm: true, envVar: values['passphrase-env'] });
    }
    result = initClient({ id: values.id, name: values.name, passphrase });
  }
  const config = result.config;
  let self = null;
  if (values.self) {
    const port = values['ssh-port'] ? Number(values['ssh-port']) : undefined;
    if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) fail(`Invalid --ssh-port "${values['ssh-port']}"`, 2);
    self = addSelf(config, { port });
  }
  const keys = readClientKeys();
  // A management key made after the rest (an install without a passphrase, then `bunshin init`
  // in a terminal): this machine's own peer gets it now, so the UI and `manage` work here, and
  // the other machines are listed with the command that brings it to them (CONTRACTS §I).
  const adminLater = keys.admin ? adminKeyToSelfPeer(config) : { state: 'no-key' };
  const others = result.created.admin && !result.created.config
    ? loadMachines().machines.filter((m) => m.id !== config.machineId).map((m) => m.id)
    : [];
  if (values.json) {
    process.stdout.write(JSON.stringify({
      machineId: config.machineId, name: config.name, os: config.os, home: clientPaths().dir,
      created: result.created, keys: { ai: fp(keys.ai), admin: fp(keys.admin) },
      self: self ? { machine: self.machine.id, peer: self.peer, peerCreated: self.peerCreated, renamedFrom: self.renamedFrom, keyMismatch: self.keyMismatch } : null,
      selfAdminKey: adminLater.state, ...(adminLater.command ? { selfAdminKeyCommand: adminLater.command } : {}),
      adminKeyMachines: others,
    }) + '\n');
    return 0;
  }
  const mark = (b) => (b ? '（新建）' : '');
  const lines = [
    `本机：${config.name}（ID ${config.machineId}，${config.os}）`,
    `客户端目录：${clientPaths().dir}`,
    `ai 密钥：${fp(keys.ai) || '无'}${mark(result.created.ai)}`,
    keys.admin ? `管理密钥：${fp(keys.admin)}${mark(result.created.admin)}` : '管理密钥：未创建（在终端里运行 `bunshin init` 设置管理密码后创建）',
  ];
  if (self) {
    const what = !self.peer ? '' : self.peerCreated ? '，并授权本机密钥管理本机（full+manage）' : '；本机密钥在本机的权限保持原样';
    lines.push(`已把本机加入机器列表（127.0.0.1:${self.machine.routes[0].port}）${what}`);
    if (self.renamedFrom) lines.push(`本机 ID 变了：原来的「${self.renamedFrom}」已改名为「${config.machineId}」，权限设置保留。`);
    if (self.keyMismatch.length) {
      lines.push(`注意：本机权限表里「${config.machineId}」的 ${self.keyMismatch.join(' / ')} 密钥和现在的不一样，没有改动。要换成现在的密钥：bunshin peer set ${config.machineId} --ai-key @${keyPaths().aiPub}`);
    }
  }
  if (adminLater.state === 'updated') lines.push('已把管理密钥登记到本机的权限表：现在可以用管理界面和 `bunshin manage` 管理本机。');
  else if (adminLater.state === 'denied') {
    lines.push(
      result.created.admin
        ? '管理密钥还没有登记到本机的权限表（这个终端没有权限改守门数据）。请在「以管理员身份运行」的终端里运行：'
        : '这个终端读不到本机的权限表，无法确认管理密钥是否已登记。如果管理界面管不了本机，请在「以管理员身份运行」的终端里运行：',
      `  ${adminLater.command}`,
    );
  } else if (adminLater.state === 'mismatch') {
    lines.push('注意：本机权限表里登记的是另一把管理密钥。要换成现在这把：', `  ${adminLater.command}`);
  }
  if (others.length) {
    lines.push(
      '其他机器还不认识这把管理密钥。逐台登记（需要那台机器允许本机 run）：',
      ...others.map((id) => `  bunshin machine admin-key ${id}`),
      '或一次全部：bunshin machine admin-key --all',
    );
  }
  process.stdout.write(lines.join('\n') + '\n');
  return 0;
}
