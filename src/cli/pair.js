// `bunshin pair create [--ttl 10m]` (on the master) | `bunshin pair join CODE` (on the new
// machine). DESIGN §9.2.
// `bunshin pair create --accessor [--caps full]` (on the machine that will be accessed) makes a
// code that lets one other machine reach this one; the machine that joins with it needs no ssh
// server and gives nobody access to itself.

import { parseArgs, parseCaps, parseDuration, promptPassphrase, fail } from './util.js';
import { createPair, joinPair } from '../ops/pair.js';
import { presetCaps } from '../core/policy.js';

const USAGE = 'usage: bunshin pair create [--ttl 10m] [--accessor [--caps full]] [--base-url URL] [--json] | pair join CODE [--replace] [--json]';

/** Option table (also read by the help test). */
export const OPTIONS = {
  ttl: { type: 'string' },
  json: { type: 'boolean' },
  'passphrase-env': { type: 'string' },
  accessor: { type: 'boolean' },
  caps: { type: 'string' },
  'base-url': { type: 'string' },
  replace: { type: 'boolean' },
};

/**
 * Pairing lifetime in seconds from `10m`, `1h`, `600` (seconds) ...
 * @param {string|undefined} s
 */
export function ttlSeconds(s) {
  if (s === undefined) return 600;
  if (/^\d+$/.test(String(s).trim())) return Number(s);
  if (!/^(\d+(\.\d+)?[smhdw])+$/i.test(String(s).trim())) fail(`Invalid --ttl "${s}" (examples: 10m, 1h, 600)`, 2);
  return Math.round(parseDuration(s, { now: 0 }).getTime() / 1000);
}

/**
 * Human text for a created code.
 * @param {{code:string, commands:{linux:string, windows:string, join:string, offline?:string}, expires:string, kind?:string}} r
 */
export function formatPairText(r) {
  const head = [
    `配对码（${new Date(r.expires).toLocaleString()} 前有效，只能用一次）：`,
    '',
    r.code,
    '',
  ];
  if (r.kind === 'accessor') {
    return [
      ...head,
      '在要访问本机的那台机器（运行 AI 的那台）上运行其中一条：',
      '  已经装好 bunshin 的机器（Linux / macOS / Windows）：',
      `    ${r.commands.join}`,
      '  还没装的 Linux / macOS（只装访问别人用的部分，不开 SSH 服务）：',
      `    ${r.commands.linux}`,
      '  还没装的 Windows（以管理员身份打开 PowerShell；只装访问别人用的部分，不开 SSH 服务）：',
      `    ${r.commands.windows}`,
      ...(r.commands.offline ? ['', r.commands.offline] : []),
      '',
      '加入后，那台机器可以按这个配对码给的权限访问本机（不含管理）；本机对那台机器没有任何权限，那台机器也不需要开 SSH 服务。',
    ].join('\n');
  }
  return [
    ...head,
    '在要加入的机器上运行其中一条：',
    '  Linux / macOS：',
    `    ${r.commands.linux}`,
    '  Windows（以管理员身份打开 PowerShell）：',
    `    ${r.commands.windows}`,
    '  已经装好 bunshin 的机器：',
    `    ${r.commands.join}`,
    ...(r.commands.offline ? ['', r.commands.offline] : []),
    '',
    '加入后，本机对新机器有完全控制权（含管理）；新机器对本机没有任何权限。',
  ].join('\n');
}

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const [sub, code, ...extra] = positionals;
  if (sub === 'create') {
    if (code !== undefined) fail(`Unexpected argument "${code}" (${USAGE})`, 2);
    if (values.replace) fail(`--replace belongs to "pair join" (${USAGE})`, 2);
    if (values.caps !== undefined && !values.accessor) {
      fail('--caps only applies to --accessor codes: a machine that joins with a normal code gets no access to this one.', 2);
    }
    let caps;
    if (values.caps !== undefined) {
      try {
        // A partial list ("read=auto") is applied on top of "none": the stored set is complete.
        caps = { ...presetCaps('none'), ...parseCaps(values.caps) };
      } catch (err) {
        fail(`Invalid --caps "${values.caps}": ${err.message}`, 2);
      }
    }
    const r = await createPair({
      ttlSec: ttlSeconds(values.ttl),
      passphrase: () => promptPassphrase({ prompt: '管理密码: ', envVar: values['passphrase-env'] }),
      accessor: Boolean(values.accessor),
      ...(caps !== undefined ? { caps } : {}),
      ...(values['base-url'] ? { baseUrl: values['base-url'] } : {}),
    });
    for (const w of r.warnings || []) process.stderr.write(`bunshin: ${w}\n`);
    process.stdout.write((values.json ? JSON.stringify(r) : formatPairText(r)) + '\n');
    return 0;
  }
  if (sub === 'join') {
    if (!code) fail(`Missing pairing code (${USAGE})`, 2);
    if (extra.length) fail(`Unexpected argument "${extra[0]}" (${USAGE})`, 2);
    for (const k of ['accessor', 'caps', 'ttl', 'base-url']) {
      if (values[k] !== undefined) fail(`--${k} belongs to "pair create" (${USAGE})`, 2);
    }
    const r = await joinPair(code, {
      replace: Boolean(values.replace),
      onProgress: (m) => (values.json ? process.stderr : process.stdout).write(m + '\n'),
    });
    if (values.json) process.stdout.write(JSON.stringify(r) + '\n');
    else if (r.kind === 'accessor') process.stdout.write(`本机现在可以访问 ${r.targetName}（${r.targetId}）。试一下：bunshin hello ${r.targetId}\n`);
    else process.stdout.write(`本机已加入 ${r.masterName}（${r.masterId}）。主控可以在「机器」页看到本机。\n`);
    return 0;
  }
  fail(sub ? `Unknown pair command "${sub}" (${USAGE})` : USAGE, 2);
}
