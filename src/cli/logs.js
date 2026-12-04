// `bunshin logs [--machine ID] [--since 1d|TIME] [--tool NAME] [--errors] [--json] [-n COUNT]`:
// the gateway's call log on this machine (what the AI asked the other machines to do), read
// with core queryGatewayLog (CONTRACTS §R.6).

import { queryGatewayLog } from '../core/log.js';
import { fail, formatTable, parseArgs, parseDuration } from './util.js';

/** Option table (also read by the help test). */
export const OPTIONS = {
  machine: { type: 'string' },
  since: { type: 'string' },
  tool: { type: 'string' },
  errors: { type: 'boolean' },
  json: { type: 'boolean' },
  count: { type: 'string', short: 'n' },
};

const USAGE = '用法: bunshin logs [--machine ID] [--since 1d|时间] [--tool 工具名] [--errors] [--json] [-n 条数]';
const RELATIVE = /^(\d+(\.\d+)?[smhdw])+$/i;
const DEFAULT_COUNT = 50;

/**
 * `--since`: `2h` / `1d` mean that long ago; anything else is a time (a date alone is that
 * day's local midnight).
 * @param {string} s
 * @param {number} [now]
 * @returns {string} ISO time
 */
export function sinceTime(s, now = Date.now()) {
  if (RELATIVE.test(String(s).trim())) return new Date(now - parseDuration(s, { now: 0 }).getTime()).toISOString();
  return parseDuration(s, { now, allowPast: true }).toISOString();
}

function localTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts ?? '');
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Table text for log entries (oldest first, like a log file). */
export function formatLogs(entries) {
  return formatTable(entries.map((e) => ({
    time: localTime(e.ts),
    machine: e.machine || '-',
    tool: e.tool || '',
    result: e.ok === false ? '失败' : 'ok',
    ms: e.ms ?? '',
    // What was asked; for a failure also the start of the reason.
    detail: [e.summary, e.ok === false && e.error ? `→ ${e.error}` : ''].filter(Boolean).join(' '),
  })), [
    { key: 'time', title: '时间' }, { key: 'machine', title: '机器' }, { key: 'tool', title: '工具' },
    { key: 'result', title: '结果' }, { key: 'ms', title: '毫秒' }, { key: 'detail', title: '内容' },
  ]);
}

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  if (positionals.length) fail(`多余的参数 "${positionals[0]}"\n${USAGE}`, 2);
  let limit = DEFAULT_COUNT;
  if (values.count !== undefined) {
    limit = Number(values.count);
    if (!Number.isInteger(limit) || limit < 1) fail(`无效的条数 "${values.count}"（-n 后面是正整数）`, 2);
  }
  const q = { limit };
  if (values.machine) q.machine = values.machine;
  if (values.tool) q.tool = values.tool;
  if (values.errors) q.errors = true;
  if (values.since !== undefined) {
    try {
      q.since = sinceTime(values.since);
    } catch (err) {
      fail(`无效的 --since：${err.message}`, 2);
    }
  }
  // The query returns the newest `limit` entries, newest first; show them in time order.
  const entries = queryGatewayLog(q).reverse();
  if (values.json) {
    process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
    return 0;
  }
  if (!entries.length) {
    process.stdout.write('没有符合条件的记录。\n');
    return 0;
  }
  process.stdout.write(formatLogs(entries) + '\n');
  return 0;
}
