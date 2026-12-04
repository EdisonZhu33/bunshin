// `bunshin machine list | add | set | remove | admin-key` (DESIGN §11): the client's
// machines.json, and bringing a management key that was made later to the machines.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getMachine, loadMachines, readClientKeys, removeMachine, upsertMachine, validateRoute } from '../core/clientstore.js';
import { fingerprint } from '../core/keys.js';
import { routeLabel } from '../core/ssh.js';
import { isWindows, windowsPathLookup, windowsSystemExe } from '../core/platform.js';
import { unlockAdmin } from '../core/manage-client.js';
import { Conn, oneShotGate } from '../gateway/conn.js';
import { adminKeyArg } from '../ops/init.js';
import { parseRunStatus, remoteLauncher, replyTimeout } from '../ops/remote.js';
import { fail, parseArgs, printTable, promptPassphrase } from './util.js';

const USAGE = `用法:
  bunshin machine list [--json]
  bunshin machine add ID --host H [--port P] [--user U] [--jump J | --via M] [--route [user@]host[:port] ...]
                         [--hostkey KEY | --accept-new] [--os windows|linux|macos] [--name N] [--notes T]
  bunshin machine set ID [同上的选项；给了 --host 或 --route 就替换全部路线；
                          只给 --port / --user / --jump / --via 则改现有的每条路线，--jump none / --via none 去掉]
  bunshin machine remove ID
  bunshin machine admin-key [ID ...] [--all] [--passphrase-env VAR] [--json]
                         把本机的管理密钥登记到这些机器（管理密码是后来才设的时候用；要那台机器允许本机 run）
  --jump J  经 ssh 跳板机（ssh 配置里的别名或 user@host）
  --via M   经另一台 bunshin 机器 M 中转（M 要给本机「中转」relay 权限）
  --route 只能写直连路线，不能和 --jump / --via 一起用`;

/** Option table (also read by the help test). */
export const OPTIONS = {
  host: { type: 'string' },
  port: { type: 'string' },
  user: { type: 'string' },
  jump: { type: 'string' },
  via: { type: 'string' },
  route: { type: 'string', multiple: true },
  hostkey: { type: 'string' },
  'accept-new': { type: 'boolean' },
  os: { type: 'string' },
  name: { type: 'string' },
  notes: { type: 'string' },
  json: { type: 'boolean' },
  all: { type: 'boolean' },
  'passphrase-env': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

const NONE = /^(none|off)$/i;

/**
 * Parse `[user@]host[:port]` (IPv6 as `[addr]:port`).
 * @param {string} s
 * @param {{user?:string, port?:string|number}} [defaults]
 */
export function parseRouteSpec(s, defaults = {}) {
  let rest = String(s || '').trim();
  let user = defaults.user;
  const at = rest.lastIndexOf('@');
  if (at > 0) {
    user = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  let host = rest;
  let port = defaults.port;
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
  if (v6) {
    host = v6[1];
    if (v6[2]) port = v6[2];
  } else if ((rest.match(/:/g) || []).length === 1) {
    [host, port] = rest.split(':');
  }
  return validateRoute({ host, port: port ?? 22, ...(user ? { user } : {}) });
}

/** Usage errors of the route options, before anything is read or written. */
function checkRouteOptions(values) {
  const hop = (v) => v !== undefined && !NONE.test(v);
  if (hop(values.jump) && hop(values.via)) fail('--jump 和 --via 只能选一个（一条路线要么经跳板机，要么经 bunshin 机器中转）', 2);
  // `--route` is a plain [user@]host[:port]; silently storing it as a direct route while the
  // command line asked for a hop would point the machine somewhere else than intended.
  if ((values.route || []).length && (hop(values.jump) || hop(values.via))) {
    fail('--route 只能写直连路线，不能和 --jump / --via 一起用；经跳板或中转的路线请用 --host H --jump J（或 --via M）', 2);
  }
  if (hop(values.via) && !getMachine(values.via)) fail(`中转机器 ${values.via} 还没添加；先 bunshin machine add ${values.via} ...`, 2);
}

function routesFrom(values) {
  const routes = [];
  const hop = (v) => (v !== undefined && !NONE.test(v) ? v : undefined);
  if (values.host) {
    routes.push(validateRoute({
      host: values.host, port: values.port ?? 22, ...(values.user ? { user: values.user } : {}),
      ...(hop(values.jump) ? { jump: values.jump } : {}), ...(hop(values.via) ? { via: values.via } : {}),
    }));
  }
  for (const r of values.route || []) routes.push(parseRouteSpec(r, { user: values.user, port: values.port }));
  return routes;
}

/**
 * `machine set` with --port / --user / --jump / --via but neither --host nor --route: the
 * options change every existing route (`none` removes a jump host or relay).
 * @param {object[]} routes
 * @param {object} values
 */
export function patchRoutes(routes, values) {
  return (routes || []).map((r) => {
    const next = { ...r };
    if (values.port !== undefined) next.port = values.port;
    if (values.user !== undefined) next.user = values.user;
    if (values.jump !== undefined) {
      delete next.via;
      if (NONE.test(values.jump)) delete next.jump;
      else next.jump = values.jump;
    }
    if (values.via !== undefined) {
      delete next.jump;
      if (NONE.test(values.via)) delete next.via;
      else next.via = values.via;
    }
    return validateRoute(next);
  });
}

function keyscanBinary() {
  if (process.env.BUNSHIN_SSH_KEYSCAN) return process.env.BUNSHIN_SSH_KEYSCAN;
  if (isWindows) {
    // Never the bare name on Windows: it is looked up in the current directory first.
    const p = windowsSystemExe(['System32', 'OpenSSH', 'ssh-keyscan.exe']);
    return fs.existsSync(p) ? p : (windowsPathLookup('ssh-keyscan.exe') || p);
  }
  return 'ssh-keyscan';
}

/**
 * Fetch a host's ed25519 key with ssh-keyscan (no jump hosts). Returns `ssh-ed25519 AAAA...`.
 * @param {{host:string, port:number, jump?:string}} route
 */
export function scanHostKey(route) {
  if (route.jump || route.via) fail('经跳板机或中转的路线无法用 --accept-new 取主机公钥，请用 --hostkey 指定');
  const r = spawnSync(keyscanBinary(), ['-T', '8', '-t', 'ed25519', '-p', String(route.port || 22), route.host], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (r.error) fail(`ssh-keyscan 运行失败：${r.error.message}`);
  const line = (r.stdout || '').split(/\r?\n/).find((l) => l && !l.startsWith('#') && l.includes('ssh-ed25519'));
  if (!line) fail(`没能从 ${route.host}:${route.port} 取到 ed25519 主机公钥（${(r.stderr || '').trim().split('\n').pop() || '无输出'}）`);
  const parts = line.trim().split(/\s+/);
  return `${parts[1]} ${parts[2]}`;
}

function listMachines(values) {
  const list = loadMachines().machines;
  if (values.json) {
    process.stdout.write(JSON.stringify(list, null, 2) + '\n');
    return 0;
  }
  if (!list.length) {
    process.stdout.write('还没有机器。用 `bunshin machine add` 或 `bunshin pair create` 添加。\n');
    return 0;
  }
  printTable(list.map((m) => ({
    id: m.id,
    name: m.name || '',
    os: m.os || '',
    routes: m.transport === 'local' ? '(本地测试)' : (m.routes || []).map(routeLabel).join(' | '),
    hostKey: m.hostKey ? fingerprint(m.hostKey).slice(0, 19) + '…' : '未设置',
  })), [{ key: 'id', title: 'ID' }, { key: 'name', title: '名称' }, { key: 'os', title: '系统' }, { key: 'routes', title: '路线' }, { key: 'hostKey', title: '主机公钥' }]);
  return 0;
}

function applyCommon(m, values) {
  if (values.name !== undefined) m.name = values.name;
  if (values.os !== undefined) m.os = values.os;
  if (values.notes !== undefined) m.notes = values.notes;
  if (values.hostkey) m.hostKey = values.hostkey;
}

const resultText = (r) => (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

/**
 * Register this client's management key on one machine (CONTRACTS §I): ask the machine under
 * which id it knows us (hello over the ai key), run `peer set <that id> --admin-key ...` there
 * through its `run` tool, then prove the key works with a hello over the admin key.
 * @param {object} m machine
 * @param {{adminLine:string, agentSock:string}} ctx
 * @returns {Promise<{id:string, ok:boolean, state:'present'|'set'|'failed', peer:string|null, error?:string, command?:string}>}
 */
export async function adminKeyToMachine(m, { adminLine, agentSock }) {
  const keyArg = adminKeyArg(adminLine);
  const manual = (peer) => `bunshin peer set ${peer || '<本机在那台机器上的访问者 ID>'} --admin-key "${keyArg}"`;
  const verify = async () => {
    try {
      const r = await oneShotGate(m, 'hello', null, { key: 'admin', agentSock, timeoutMs: replyTimeout(m, 20000) });
      return r.reply?.ok === true && r.reply.key === 'admin';
    } catch {
      return false;
    }
  };
  let hello;
  try {
    hello = (await oneShotGate(m, 'hello', null, { timeoutMs: replyTimeout(m, 20000) })).reply;
  } catch (err) {
    return { id: m.id, ok: false, state: 'failed', peer: null, error: `连不上：${err.message}`, command: manual(null) };
  }
  if (!hello?.ok) return { id: m.id, ok: false, state: 'failed', peer: null, error: `${m.id} 拒绝了连接：${hello?.error || '未知原因'}`, command: manual(null) };
  const peer = typeof hello.peer === 'string' && hello.peer ? hello.peer : null;
  if (await verify()) return { id: m.id, ok: true, state: 'present', peer };
  if (!peer) return { id: m.id, ok: false, state: 'failed', peer, error: `${m.id} 没有说明它用哪个 ID 认识本机（那边的 bunshin 太旧）`, command: manual(null) };
  const windows = (hello.os || m.os) === 'windows';
  const need = windows ? ['run', 'admin'] : ['run'];
  const missing = need.filter((c) => hello.caps?.[c] === 'deny' || hello.caps?.[c] === undefined);
  if (missing.length) {
    return { id: m.id, ok: false, state: 'failed', peer, error: `${m.id} 没有给本机 ${missing.join(' / ')} 权限，不能替你登记`, command: manual(peer) };
  }
  const command = remoteLauncher(windows, `peer set ${peer} --admin-key "${keyArg}"`);
  const conn = new Conn(m);
  let st;
  let text;
  try {
    const r = await conn.call('run', { command, timeout_s: 60, ...(windows ? { session: 'service' } : {}) });
    text = resultText(r);
    if (r?.isError) return { id: m.id, ok: false, state: 'failed', peer, error: text.split('\n')[0] || 'run 失败', command: manual(peer) };
    st = parseRunStatus(text);
  } catch (err) {
    return { id: m.id, ok: false, state: 'failed', peer, error: err.message, command: manual(peer) };
  } finally {
    await conn.close();
  }
  if (!(st.kind === 'exit' && st.code === 0)) {
    const last = st.body.trim().split(/\r?\n/).filter(Boolean).pop() || '';
    return { id: m.id, ok: false, state: 'failed', peer, error: `那台机器上的命令没有成功（${st.line || '没有退出码'}）${last ? `：${last}` : ''}`, command: manual(peer) };
  }
  if (!(await verify())) {
    return { id: m.id, ok: false, state: 'failed', peer, error: '命令执行了，但用管理密钥还是连不上', command: manual(peer) };
  }
  return { id: m.id, ok: true, state: 'set', peer };
}

async function adminKeyMain(ids, values) {
  const all = loadMachines().machines;
  let targets;
  if (values.all) {
    if (ids.length) fail('--all 和机器 ID 只能选一个', 2);
    targets = all;
  } else {
    if (!ids.length) fail(`缺少机器 ID（或用 --all）\n${USAGE}`, 2);
    targets = ids.map((id) => getMachine(id) || fail(`没有这台机器：${id}（见 \`bunshin machine list\`）`));
  }
  const adminLine = readClientKeys().admin;
  if (!adminLine) fail('本机还没有管理密钥：先在终端里运行 `bunshin init` 设置管理密码。');
  if (!targets.length) {
    process.stdout.write(values.json ? '[]\n' : '还没有机器。\n');
    return 0;
  }
  // The passphrase proves afterwards that the key really works on each machine.
  const pass = await promptPassphrase({ prompt: '管理密码: ', envVar: values['passphrase-env'] });
  const unlocked = await unlockAdmin(pass);
  const results = [];
  try {
    for (const m of targets) {
      const r = await adminKeyToMachine(m, { adminLine, agentSock: unlocked.sock });
      results.push(r);
      if (values.json) continue;
      if (r.ok) process.stdout.write(`${m.id}: ok${r.state === 'present' ? '（已经登记过）' : ''}\n`);
      else {
        process.stdout.write(`${m.id}: 失败：${r.error}\n  在 ${m.id} 上手动运行（Windows 用「以管理员身份运行」的终端）：\n    ${r.command}\n`);
      }
    }
  } finally {
    await unlocked.close();
  }
  if (values.json) process.stdout.write(JSON.stringify(results, null, 2) + '\n');
  return results.every((r) => r.ok) ? 0 : 1;
}

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values, positionals } = parseArgs(args, OPTIONS);
  const [sub, id] = positionals;
  if (sub === 'admin-key') return adminKeyMain(positionals.slice(1), values);
  if (values.help || !sub) {
    process.stdout.write(USAGE + '\n');
    return sub || values.help ? 0 : 2;
  }
  if (values.hostkey && values['accept-new']) fail('--hostkey 和 --accept-new 只能选一个', 2);
  switch (sub) {
    case 'list':
      return listMachines(values);
    case 'add': {
      if (!id) fail(`缺少机器 ID\n${USAGE}`, 2);
      if (getMachine(id)) fail(`机器 ${id} 已存在；修改请用 \`bunshin machine set ${id} ...\``);
      checkRouteOptions(values);
      const routes = routesFrom(values);
      if (!routes.length) fail('至少需要一条路线：--host H 或 --route [user@]host[:port]', 2);
      const m = { id, name: values.name || id, os: values.os || 'unknown', routes, notes: values.notes || '' };
      applyCommon(m, values);
      if (values['accept-new']) m.hostKey = scanHostKey(routes[0]);
      const saved = upsertMachine(m);
      process.stdout.write(`已添加 ${saved.id}（${saved.routes.map(routeLabel).join(' | ')}）\n`);
      if (!saved.hostKey) process.stdout.write('注意：还没有主机公钥，连不上。用 --hostkey 或 --accept-new 设置（`bunshin machine set ' + id + ' --accept-new`）。\n');
      else process.stdout.write(`主机公钥 ${fingerprint(saved.hostKey)}\n`);
      return 0;
    }
    case 'set': {
      if (!id) fail(`缺少机器 ID\n${USAGE}`, 2);
      const cur = getMachine(id);
      if (!cur) fail(`没有这台机器：${id}`);
      checkRouteOptions(values);
      const m = { id };
      const routes = routesFrom(values);
      const routeOpts = ['port', 'user', 'jump', 'via'].filter((k) => values[k] !== undefined);
      if (routes.length) m.routes = routes;
      else if (routeOpts.length) {
        if (cur.transport === 'local' || !(cur.routes || []).length) fail(`${id} 没有可以修改的路线；用 --host H 或 --route 指定`, 2);
        try {
          m.routes = patchRoutes(cur.routes, values);
        } catch (err) {
          fail(err.message, 2);
        }
      }
      applyCommon(m, values);
      if (values['accept-new']) m.hostKey = scanHostKey((m.routes || cur.routes)[0]);
      if (Object.keys(m).length === 1) fail(`没有要修改的内容\n${USAGE}`, 2);
      const saved = upsertMachine(m);
      process.stdout.write(`已更新 ${saved.id}${m.routes ? `（${saved.routes.map(routeLabel).join(' | ')}）` : ''}\n`);
      return 0;
    }
    case 'remove': {
      if (!id) fail(`缺少机器 ID\n${USAGE}`, 2);
      if (!removeMachine(id)) fail(`没有这台机器：${id}`);
      process.stdout.write(`已从本机列表移除 ${id}（目标机器上的权限没有改动）\n`);
      return 0;
    }
    default:
      fail(`未知的子命令 "${sub}"\n${USAGE}`, 2);
  }
  return 0;
}
