// `bunshin peer ...` (DESIGN §11): edit this machine's permission list (local gate data), then
// rewrite the authorized_keys block. Every change is audited as mode "cli".

import fs from 'node:fs';
import { CAPS, capLabelZh, effectiveCaps, isExpired, timeMs } from '../core/policy.js';
import { getPeer, loadPeers, removePeer, upsertPeer } from '../core/gatestore.js';
import { syncAuthorizedKeys } from '../core/authkeys.js';
import { appendAudit } from '../core/log.js';
import { gateAccessState, gateDeniedTextZh } from '../ops/gate-access.js';
import { fail, formatTable, parseArgs, parseCaps, parseDuration } from './util.js';

const USAGE = `用法:
  bunshin peer list [--json]
  bunshin peer show ID
  bunshin peer add ID --ai-key K [--admin-key K] [--caps 预设|k=v,...] [--expires 2h|时间] [--name 名称] [--note 备注]
  bunshin peer set ID [--caps ...] [--until 能力=2h ...] [--expires 2h|时间|none]
                      [--read-paths a,b] [--write-paths a,b] [--name N] [--note T] [--ai-key K|none] [--admin-key K|none]
  bunshin peer remove ID | suspend ID | resume ID

预设: full（除管理外全部自动）, full+manage, readonly（只读+传文件）, none
能力: ${CAPS.join(', ')}；取值 auto / confirm / deny
密钥可写成 @文件路径（读取 .pub 文件）
`;

/** Option table (also read by the help test). */
export const OPTIONS = {
  'ai-key': { type: 'string' },
  'admin-key': { type: 'string' },
  caps: { type: 'string' },
  expires: { type: 'string' },
  until: { type: 'string', multiple: true },
  'read-paths': { type: 'string' },
  'write-paths': { type: 'string' },
  name: { type: 'string' },
  note: { type: 'string' },
  json: { type: 'boolean' },
};

function keyArg(v) {
  if (v === undefined) return undefined;
  if (v === 'none' || v === '') return null;
  if (v.startsWith('@')) {
    try {
      return fs.readFileSync(v.slice(1), 'utf8').trim();
    } catch (err) {
      return fail(`读不到密钥文件 ${v.slice(1)}：${err.message}`);
    }
  }
  return v;
}

function pathList(v) {
  if (v === undefined) return undefined;
  return v.split(',').map((x) => x.trim()).filter(Boolean);
}

function untilArg(list) {
  if (!list) return undefined;
  const out = {};
  for (const item of list) {
    const eq = item.indexOf('=');
    if (eq < 0) fail(`--until 需要 能力=时长，例如 write=2h（收到 "${item}"）`, 2);
    const cap = item.slice(0, eq).trim();
    const v = item.slice(eq + 1).trim();
    if (!CAPS.includes(cap)) fail(`未知能力 "${cap}"（可用：${CAPS.join(', ')}）`, 2);
    out[cap] = v === 'none' || v === '' ? null : parseDuration(v).toISOString();
  }
  return out;
}

function expiresArg(v) {
  if (v === undefined) return undefined;
  if (v === 'none' || v === '') return null;
  return parseDuration(v).toISOString();
}

function localTime(v) {
  const ms = timeMs(v);
  if (Number.isNaN(ms)) return String(v);
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function statusText(peer) {
  if (peer.suspended) return '已暂停';
  if (isExpired(peer.expires)) return '已过期';
  return '正常';
}

function capsText(peer) {
  const eff = effectiveCaps(peer);
  const parts = CAPS.filter((c) => eff[c] !== 'deny').map((c) => (eff[c] === 'confirm' ? `${c}?` : c));
  return parts.length ? parts.join(' ') : '（无）';
}

function limitsText(peer) {
  const parts = [];
  if (peer.expires) parts.push(`整体至 ${localTime(peer.expires)}`);
  for (const [cap, t] of Object.entries(peer.until || {})) parts.push(`${capLabelZh(cap)}至 ${localTime(t)}`);
  return parts.join('；') || '—';
}

function requireGate() {
  // "No gate" and "a gate this terminal may not read" need different advice: `gate init` only
  // fails with an access error in the second case (Windows without elevation).
  const st = gateAccessState();
  if (st === 'denied') fail(gateDeniedTextZh());
  if (st === 'missing') fail('本机还没有初始化守门程序，先运行 bunshin gate init');
}

function audited(tool, id, fn) {
  const t0 = Date.now();
  try {
    const r = fn();
    const sync = syncAuthorizedKeys();
    appendAudit({ peer: 'local', key: 'cli', mode: 'cli', tool, cap: 'manage', decision: 'auto', ok: true, ms: Date.now() - t0, summary: id });
    return { r, sync };
  } catch (err) {
    appendAudit({ peer: 'local', key: 'cli', mode: 'cli', tool, cap: 'manage', decision: 'auto', ok: false, ms: Date.now() - t0, summary: id, error: err.message });
    throw err;
  }
}

function printPeer(peer) {
  process.stdout.write(`${peer.id}（${peer.name}）：${statusText(peer)}\n  权限：${capsText(peer)}\n  期限：${limitsText(peer)}\n`);
}

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '-h' || sub === '--help') {
    process.stderr.write(USAGE);
    return sub ? 0 : 1;
  }
  const { values: v, positionals } = parseArgs(rest, OPTIONS);
  const id = positionals[0];
  const needId = () => {
    if (!id) fail(`缺少访问者 ID\n${USAGE}`, 2);
    return id;
  };

  switch (sub) {
    case 'list': {
      requireGate();
      const peers = loadPeers().peers;
      if (v.json) {
        process.stdout.write(JSON.stringify(peers, null, 2) + '\n');
        return 0;
      }
      if (!peers.length) {
        process.stdout.write('还没有访问者。用 bunshin peer add ID --ai-key "ssh-ed25519 ..." 添加。\n');
        return 0;
      }
      const rows = peers.map((p) => ({
        id: p.id, name: p.name, status: statusText(p), caps: capsText(p), limits: limitsText(p),
        keys: ['ai', 'admin'].filter((k) => p.keys?.[k]).join('+') || '—',
      }));
      process.stdout.write(formatTable(rows, [
        { key: 'id', title: 'ID' }, { key: 'name', title: '名称' }, { key: 'status', title: '状态' },
        { key: 'keys', title: '密钥' }, { key: 'caps', title: '权限（?=需确认）' }, { key: 'limits', title: '期限' },
      ]) + '\n');
      return 0;
    }
    case 'show': {
      requireGate();
      const peer = getPeer(needId());
      if (!peer) fail(`没有访问者 ${id}`);
      process.stdout.write(JSON.stringify(peer, null, 2) + '\n');
      return 0;
    }
    case 'add': {
      requireGate();
      needId();
      if (getPeer(id)) fail(`访问者 ${id} 已存在；修改请用 bunshin peer set ${id} ...`);
      const ai = keyArg(v['ai-key']);
      const admin = keyArg(v['admin-key']);
      if (!ai && !admin) fail('需要 --ai-key（或 --admin-key）', 2);
      const partial = { id, keys: { ai: ai || null, admin: admin || null } };
      if (v.name !== undefined) partial.name = v.name;
      if (v.note !== undefined) partial.note = v.note;
      if (v.caps !== undefined) partial.caps = parseCaps(v.caps);
      if (v.expires !== undefined) partial.expires = expiresArg(v.expires);
      if (v.until) partial.until = untilArg(v.until);
      const paths = {};
      if (v['read-paths'] !== undefined) paths.read = pathList(v['read-paths']);
      if (v['write-paths'] !== undefined) paths.write = pathList(v['write-paths']);
      if (Object.keys(paths).length) partial.paths = paths;
      const { r: peer, sync } = audited('peer.add', id, () => upsertPeer(partial));
      process.stdout.write(`已添加访问者 ${peer.id}\n`);
      printPeer(peer);
      if (v.caps === undefined) process.stdout.write(`  注意：没有指定 --caps，暂无任何权限。授权示例：bunshin peer set ${id} --caps full\n`);
      process.stdout.write(`  authorized_keys：${sync.file}\n`);
      return 0;
    }
    case 'set': {
      requireGate();
      needId();
      if (!getPeer(id)) fail(`没有访问者 ${id}；添加请用 bunshin peer add`);
      const partial = { id };
      if (v.name !== undefined) partial.name = v.name;
      if (v.note !== undefined) partial.note = v.note;
      if (v.caps !== undefined) partial.caps = parseCaps(v.caps);
      if (v.expires !== undefined) partial.expires = expiresArg(v.expires);
      if (v.until) partial.until = untilArg(v.until);
      const keys = {};
      if (v['ai-key'] !== undefined) keys.ai = keyArg(v['ai-key']);
      if (v['admin-key'] !== undefined) keys.admin = keyArg(v['admin-key']);
      if (Object.keys(keys).length) partial.keys = keys;
      const paths = {};
      if (v['read-paths'] !== undefined) paths.read = pathList(v['read-paths']);
      if (v['write-paths'] !== undefined) paths.write = pathList(v['write-paths']);
      if (Object.keys(paths).length) partial.paths = paths;
      if (Object.keys(partial).length === 1) fail(`没有要修改的内容\n${USAGE}`, 2);
      const { r: peer } = audited('peer.set', id, () => upsertPeer(partial));
      process.stdout.write('已更新\n');
      printPeer(peer);
      return 0;
    }
    case 'suspend':
    case 'resume': {
      requireGate();
      needId();
      if (!getPeer(id)) fail(`没有访问者 ${id}`);
      const { r: peer } = audited(`peer.${sub}`, id, () => upsertPeer({ id, suspended: sub === 'suspend' }));
      process.stdout.write(sub === 'suspend' ? `已暂停 ${peer.id}：它的密钥已从 authorized_keys 移除，正在进行的连接会在下一次调用时断开。\n` : `已恢复 ${peer.id}\n`);
      return 0;
    }
    case 'remove': {
      requireGate();
      needId();
      if (!getPeer(id)) fail(`没有访问者 ${id}`);
      audited('peer.remove', id, () => removePeer(id));
      process.stdout.write(`已删除访问者 ${id}\n`);
      return 0;
    }
    default:
      return fail(`未知的子命令 "${sub}"\n${USAGE}`, 2);
  }
}
