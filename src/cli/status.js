// `bunshin status [MACHINE] [--json]`: system status of one machine or all machines.

import { loadMachines } from '../core/clientstore.js';
import { oneShotGate } from '../gateway/conn.js';
import { replyTimeout } from '../ops/remote.js';
import { requireMachine } from './hello.js';
import { parseArgs } from './util.js';

/** Option table (also read by the help test). */
export const OPTIONS = { json: { type: 'boolean' } };
/**
 * A direct machine answers `status` well within this; a hop adds its own connection time
 * (BUNSHIN_STATUS_BASE_MS: tests).
 */
const STATUS_BASE_MS = Number(process.env.BUNSHIN_STATUS_BASE_MS) > 0 ? Number(process.env.BUNSHIN_STATUS_BASE_MS) : 30000;

function fmtUptime(sec) {
  const s = Number(sec) || 0;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d} 天 ${h} 小时` : h ? `${h} 小时 ${m} 分` : `${m} 分`;
}

/** Chinese text block for one status reply. */
export function formatStatus(id, st) {
  if (!st || st.ok === false) return `== ${id} ==\n  拿不到状态：${st?.error || '未知原因'}`;
  const lines = [`== ${id}（${st.hostname || '?'}，${st.os || '?'}）==`];
  lines.push(`  开机 ${fmtUptime(st.uptimeSec)}；CPU ${st.cpu?.count ?? '?'} 核，负载 ${st.cpu?.load1 ?? '?'}；内存 空闲 ${st.mem?.freeMB ?? '?'} / ${st.mem?.totalMB ?? '?'} MB`);
  for (const d of st.disks || []) lines.push(`  磁盘 ${d.mount}：已用 ${d.usedPct}%，剩 ${d.freeGB} / ${d.totalGB} GB`);
  for (const g of st.gpus || []) lines.push(`  GPU${g.index} ${g.name}：利用率 ${g.util}%，显存 ${g.memUsedMB} / ${g.memTotalMB} MB，${g.tempC}°C`);
  if (st.desktop) lines.push(`  桌面：${st.desktop.available ? (st.desktop.locked ? '已锁屏' : '可用') : '不可用'}`);
  if (st.version) lines.push(`  bunshin ${st.version}，引擎 ${st.engineVersion || '未安装'}`);
  for (const w of st.warnings || []) lines.push(`  ⚠ ${w}`);
  return lines.join('\n');
}

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const machines = positionals[0] ? [requireMachine(positionals[0])] : loadMachines().machines;
  if (!machines.length) {
    process.stdout.write('还没有机器。用 `bunshin machine add` 或 `bunshin pair create` 添加。\n');
    return 0;
  }
  const results = await Promise.all(machines.map(async (m) => {
    try {
      return (await oneShotGate(m, 'status', null, { timeoutMs: replyTimeout(m, STATUS_BASE_MS) })).reply;
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }));
  if (values.json) {
    const out = Object.fromEntries(machines.map((m, i) => [m.id, results[i]]));
    process.stdout.write(JSON.stringify(positionals[0] ? results[0] : out, null, 2) + '\n');
  } else {
    process.stdout.write(machines.map((m, i) => formatStatus(m.id, results[i])).join('\n\n') + '\n');
  }
  return results.some((r) => !r || r.ok === false) ? 1 : 0;
}
