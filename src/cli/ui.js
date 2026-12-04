// `bunshin ui [--port P] [--no-open] [--page PAGE]`: start the management UI server on
// 127.0.0.1 and open it in an app window (DESIGN §12). Runs until the page has been closed
// for 10 minutes, or Ctrl+C. The window gets in with a one-time launch code (30 s, single use);
// whenever the window may not have opened, a launch link is printed, and pressing Enter in the
// terminal prints a new one (a closed window, a reload elsewhere, an SSH tunnel set up late).

import readline from 'node:readline';
import { parseArgs, fail } from './util.js';
import { osName } from '../core/platform.js';
import { startUiServer } from '../ui/server.js';
import { LAUNCH_TTL_MS } from '../ui/api.js';
import { openWindow, surelyOpened } from '../ui/open-window.js';

const PAGES = { machines: 'machines', perms: 'perms', permissions: 'perms', logs: 'logs', settings: 'settings' };

/**
 * Map a --page value to the page id used in the URL fragment.
 * @param {string|undefined} page
 * @returns {string|null}
 */
export function pageId(page) {
  if (page === undefined || page === null || page === '') return null;
  const p = PAGES[String(page).toLowerCase()];
  if (!p) fail(`Unknown page "${page}" (use machines, perms, logs or settings)`, 2);
  return p;
}

/**
 * @param {string[]} args
 * @param {{startUiServer?:Function, openWindow?:Function, stdout?:{write:(s:string)=>void},
 *          stdin?:object|null, os?:string}} [deps] injectable for tests
 * @returns {Promise<number>}
 */
export async function main(args = [], deps = {}) {
  const start = deps.startUiServer || startUiServer;
  const open = deps.openWindow || openWindow;
  const out = deps.stdout || process.stdout;
  const input = deps.stdin === undefined ? process.stdin : deps.stdin;
  const osn = deps.os || osName;
  const { values, positionals } = parseArgs(args, {
    port: { type: 'string' },
    'no-open': { type: 'boolean' },
    page: { type: 'string' },
  });
  if (positionals.length) fail(`Unexpected argument "${positionals[0]}"`, 2);
  let port = 0;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`Invalid port "${values.port}"`, 2);
  }
  const page = pageId(values.page);

  let srv;
  try {
    srv = await start({ port, log: (m) => process.env.BUNSHIN_DEBUG && process.stderr.write(m + '\n') });
  } catch (err) {
    if (err?.code === 'EADDRINUSE') fail(`Port ${port} is already in use; pick another with --port or omit it.`);
    throw err;
  }
  // Each link carries its own code; earlier ones stay valid until used or expired.
  const issueUrl = (onDone) => srv.url + 'launch?code=' + srv.api.issueLaunch(page, { onDone });
  const ttl = Math.round(LAUNCH_TTL_MS / 1000);
  const printLink = () => out.write(`打开管理界面（${ttl} 秒内有效，只能用一次）：\n${issueUrl()}\n`);

  let method = 'none';
  if (!values['no-open']) {
    let used;
    const until = new Promise((r) => { used = r; });
    try {
      method = (await open(issueUrl(() => used()), { until }))?.method || 'none';
    } catch {
      method = 'none';
    }
  }
  // Linux: xdg-open "succeeds" as soon as it starts, whether or not a browser shows up.
  const sure = surelyOpened(method) && osn !== 'linux';
  if (sure) out.write('已打开管理界面。\n');
  else printLink();
  const canAsk = Boolean(input && input.isTTY);
  out.write(canAsk ? '按回车获取新链接，Ctrl+C 退出。\n' : '链接过期后可重新运行 bunshin ui。按 Ctrl+C 退出。\n');
  out.write('页面关闭约 10 分钟后自动退出。\n');

  let rl = null;
  if (canAsk) {
    rl = readline.createInterface({ input, terminal: false });
    rl.on('line', () => printLink());
    rl.on('error', () => {});
    input.unref?.(); // the server, not the terminal, keeps the process alive
  }

  const stop = () => srv.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await srv.closed;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    rl?.close();
    input?.pause?.();
  }
  return 0;
}
