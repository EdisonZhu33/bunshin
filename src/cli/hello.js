// `bunshin hello MACHINE [--json]`: connection test; shows what the target says about you.

import { getMachine } from '../core/clientstore.js';
import { CAPS, capApplies, capLabelZh } from '../core/policy.js';
import { oneShotGate, routeText } from '../gateway/conn.js';
import { replyTimeout } from '../ops/remote.js';
import { fail, parseArgs } from './util.js';

/** Option table (also read by the help test). */
export const OPTIONS = { json: { type: 'boolean' }, timeout: { type: 'string' } };
/** A direct machine answers `hello` well within this; a hop adds its own connection time. */
const HELLO_BASE_MS = 20000;

/** Chinese summary of effective caps: {auto, confirm, deny} lists of labels. */
export function capsZh(caps, osn) {
  const by = { auto: [], confirm: [], deny: [] };
  for (const c of CAPS) {
    if (osn && osn !== 'unknown' && !capApplies(c, osn)) continue;
    (by[caps?.[c]] || by.deny).push(`${capLabelZh(c)}(${c})`);
  }
  return by;
}

/** Look up a machine or fail with a Chinese message. */
export function requireMachine(id) {
  if (!id) fail('缺少机器 ID（见 `bunshin machine list`）', 2);
  const m = getMachine(id);
  if (!m) fail(`没有这台机器：${id}（见 \`bunshin machine list\`）`);
  return m;
}

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const m = requireMachine(positionals[0]);
  let timeoutMs = replyTimeout(m, HELLO_BASE_MS);
  if (values.timeout !== undefined) {
    const s = Number(values.timeout);
    if (!Number.isFinite(s) || s <= 0) fail(`无效的 --timeout "${values.timeout}"（秒数）`, 2);
    timeoutMs = s * 1000;
  }
  let r;
  try {
    r = await oneShotGate(m, 'hello', null, { timeoutMs });
  } catch (err) {
    fail(`连不上 ${m.id}：${err.message}`);
  }
  const h = r.reply || {};
  if (values.json) {
    process.stdout.write(JSON.stringify({ ...h, route: routeText(m, r.routeIndex), ms: r.ms }, null, 2) + '\n');
    return h.ok ? 0 : 1;
  }
  if (!h.ok) fail(`${m.id} 拒绝了连接：${h.error || '未知原因'}`);
  const osn = h.os || m.os;
  const caps = capsZh(h.caps, osn);
  const lines = [
    `${h.machineId || m.id}（${h.name || m.name || m.id}）${osn}，经 ${routeText(m, r.routeIndex)} 连接，用时 ${r.ms} ms`,
    `bunshin ${h.version || '?'}，引擎 ${h.engineVersion || '未安装'}`,
    `自动允许：${caps.auto.join('、') || '无'}`,
  ];
  if (caps.confirm.length) lines.push(`需要确认：${caps.confirm.join('、')}`);
  lines.push(`不允许：${caps.deny.join('、') || '无'}`);
  if (osn === 'windows') lines.push(`桌面助手：${h.desktop?.available ? `可用${h.desktop.user ? `（${h.desktop.user}）` : ''}` : '不可用（没人登录或助手没运行）'}`);
  const notes = String(h.notes || '').trim();
  if (notes) lines.push('说明书：', ...notes.split(/\r?\n/).map((l) => `  ${l}`));
  process.stdout.write(lines.join('\n') + '\n');
  return 0;
}
