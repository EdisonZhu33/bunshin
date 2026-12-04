// `bunshin manage MACHINE <command> [...]`: change a machine's permission list, features, notes,
// read its audit log, create pairing codes there. Uses the admin key (management passphrase),
// served from the in-process agent (DESIGN §3, §5.5, §11).

import fs from 'node:fs';
import { parseArgs, parseCaps, parseDuration, printTable, promptPassphrase, fail } from './util.js';
import { getMachine, loadConfig, readClientKeys } from '../core/clientstore.js';
import { openManage, unlockAdmin } from '../core/manage-client.js';
import { CAPS } from '../core/policy.js';
import { oneShot } from '../core/ssh.js';
import { buildPairCode, pairMasterInfo, reachableAddresses } from '../ops/pair.js';
import { replyTimeout } from '../ops/remote.js';
import { formatPairText, ttlSeconds } from './pair.js';

const USAGE = `usage: bunshin manage MACHINE <command> [options] [--passphrase-env VAR] [--json]
  info
  peers
  peer-set PEER [--ai-key K] [--admin-key K] [--caps P|k=v,...] [--until cap=2h|never ...]
                [--expires 2h|ISO|never] [--read-paths a,b] [--write-paths a,b] [--name N] [--note T]
                [--suspend | --resume]
  peer-remove PEER [--force]
  suspend-all [--except a,b] [--include-self]     (this machine's own access is kept unless --include-self)
  features [key=value ...]
  notes [--set TEXT | --file F | --append TEXT]
  logs [--since 1d] [--until ISO] [--peer P] [--q TEXT] [--limit 200]
  pair-create [--ttl 10m] [--base-url URL]`;

/** Option table (also read by the help test). */
export const OPTIONS = {
  'passphrase-env': { type: 'string' },
  json: { type: 'boolean' },
  'ai-key': { type: 'string' },
  'admin-key': { type: 'string' },
  caps: { type: 'string' },
  until: { type: 'string', multiple: true },
  expires: { type: 'string' },
  'read-paths': { type: 'string' },
  'write-paths': { type: 'string' },
  name: { type: 'string' },
  note: { type: 'string' },
  suspend: { type: 'boolean' },
  resume: { type: 'boolean' },
  force: { type: 'boolean' },
  except: { type: 'string' },
  'include-self': { type: 'boolean' },
  set: { type: 'string' },
  file: { type: 'string' },
  append: { type: 'string' },
  since: { type: 'string' },
  peer: { type: 'string' },
  q: { type: 'string' },
  limit: { type: 'string' },
  ttl: { type: 'string' },
  'base-url': { type: 'string' },
};

const NEVER = /^(never|none|null|off|永久)$/i;
const RELATIVE = /^(\d+(\.\d+)?[smhdw])+$/i;
const list = (s) => String(s).split(',').map((x) => x.trim()).filter(Boolean);

/** Future time for `2h` / ISO, or null for never. */
function futureTime(s) {
  if (NEVER.test(String(s).trim())) return null;
  return parseDuration(s).toISOString();
}

/** Past time for `1d` (one day ago) / ISO. */
function pastTime(s) {
  if (RELATIVE.test(String(s).trim())) return new Date(Date.now() - parseDuration(s, { now: 0 }).getTime()).toISOString();
  return parseDuration(s, { allowPast: true }).toISOString();
}

/** Parse `key=value` feature assignments (booleans, numbers, comma lists for protect*). */
export function parseFeatures(pairs) {
  const out = {};
  for (const p of pairs) {
    const i = p.indexOf('=');
    if (i <= 0) fail(`Expected key=value, got "${p}"`, 2);
    const k = p.slice(0, i).trim();
    const v = p.slice(i + 1).trim();
    if (k === 'protectExtra' || k === 'protectAllow') out[k] = v ? v.split(',').map((x) => x.trim()).filter(Boolean) : [];
    else if (/^(true|on|yes)$/i.test(v)) out[k] = true;
    else if (/^(false|off|no)$/i.test(v)) out[k] = false;
    else if (/^-?\d+(\.\d+)?$/.test(v)) out[k] = Number(v);
    else out[k] = v;
  }
  return out;
}

/** The peer object for peers.upsert from peer-set options. */
export function peerFromOptions(id, v) {
  const peer = { id };
  if (v['ai-key'] !== undefined || v['admin-key'] !== undefined) {
    peer.keys = {};
    if (v['ai-key'] !== undefined) peer.keys.ai = NEVER.test(v['ai-key']) ? null : v['ai-key'];
    if (v['admin-key'] !== undefined) peer.keys.admin = NEVER.test(v['admin-key']) ? null : v['admin-key'];
  }
  if (v.caps !== undefined) peer.caps = parseCaps(v.caps);
  if (v.until) {
    peer.until = {};
    for (const u of v.until) {
      const i = u.indexOf('=');
      if (i <= 0) fail(`--until expects cap=time, got "${u}"`, 2);
      const cap = u.slice(0, i).trim();
      if (!CAPS.includes(cap)) fail(`Unknown capability "${cap}" in --until`, 2);
      peer.until[cap] = futureTime(u.slice(i + 1));
    }
  }
  if (v.expires !== undefined) peer.expires = futureTime(v.expires);
  if (v['read-paths'] !== undefined || v['write-paths'] !== undefined) {
    peer.paths = {};
    if (v['read-paths'] !== undefined) peer.paths.read = list(v['read-paths']);
    if (v['write-paths'] !== undefined) peer.paths.write = list(v['write-paths']);
  }
  if (v.name !== undefined) peer.name = v.name;
  if (v.note !== undefined) peer.note = v.note;
  if (v.suspend && v.resume) fail('--suspend and --resume together make no sense', 2);
  if (v.suspend) peer.suspended = true;
  if (v.resume) peer.suspended = false;
  return peer;
}

/** Compact caps text: auto caps plain, confirm caps with `?`. */
export function capsText(caps = {}) {
  const parts = [];
  for (const c of CAPS) {
    if (caps[c] === 'auto') parts.push(c);
    else if (caps[c] === 'confirm') parts.push(`${c}?`);
  }
  return parts.join(' ') || '（无）';
}

const when = (t) => (t ? new Date(t).toLocaleString() : '');

function printPeers(peers) {
  printTable(peers.map((p) => ({
    id: p.id,
    name: p.name,
    caps: capsText(p.caps),
    keys: [p.keys?.ai ? 'ai' : '', p.keys?.admin ? 'admin' : ''].filter(Boolean).join('+'),
    expires: when(p.expires),
    state: p.suspended ? '已暂停' : '',
  })), [{ key: 'id', title: 'ID' }, { key: 'name', title: '名称' }, { key: 'caps', title: '权限（?=需确认）' }, { key: 'keys', title: '密钥' }, { key: 'expires', title: '到期' }, { key: 'state', title: '状态' }]);
}

function printLogs(entries) {
  printTable(entries.map((e) => ({
    ts: when(e.ts),
    peer: `${e.peer || ''}${e.key ? '/' + e.key : ''}`,
    tool: e.tool || e.mode || '',
    decision: e.decision || '',
    ok: e.ok === false ? '失败' : e.ok ? 'ok' : '',
    ms: e.ms ?? '',
    summary: String(e.summary || e.error || '').slice(0, 120),
  })), [{ key: 'ts', title: '时间' }, { key: 'peer', title: '访问者' }, { key: 'tool', title: '工具' }, { key: 'decision', title: '决定' }, { key: 'ok', title: '结果' }, { key: 'ms', title: 'ms' }, { key: 'summary', title: '内容' }]);
}

/** Keys of the machine's own user, for pairing codes created on it. */
async function ownerKeys(machine, call) {
  const config = loadConfig();
  if (machine.id === config.machineId) return readClientKeys();
  const peers = await call('peers.list');
  const self = (Array.isArray(peers) ? peers : peers?.peers || []).find((p) => p.id === machine.id);
  if (!self || (!self.keys?.ai && !self.keys?.admin)) {
    fail(`${machine.id} has no peer entry for its own keys; run \`bunshin pair create\` on ${machine.id} itself.`);
  }
  return { ai: self.keys.ai || null, admin: self.keys.admin || null };
}

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const { values: v, positionals } = parseArgs(args, OPTIONS);
  const [machineId, cmd, ...rest] = positionals;
  if (!machineId || !cmd) fail(USAGE, 2);
  const machine = getMachine(machineId);
  if (!machine) fail(`Unknown machine "${machineId}" (see \`bunshin machine list\`)`);
  const cmds = ['info', 'peers', 'peer-set', 'peer-remove', 'suspend-all', 'features', 'notes', 'logs', 'pair-create'];
  if (!cmds.includes(cmd)) fail(`Unknown manage command "${cmd}"\n${USAGE}`, 2);
  if (['peer-set', 'peer-remove'].includes(cmd) && rest.length !== 1) fail(`manage ${cmd} needs exactly one PEER id`, 2);
  if (!['peer-set', 'peer-remove', 'features'].includes(cmd) && rest.length) fail(`Unexpected argument "${rest[0]}"`, 2);
  if (cmd === 'notes' && [v.set, v.file, v.append].filter((x) => x !== undefined).length > 1) fail('Use only one of --set, --file, --append', 2);

  // Validate everything before asking for the passphrase.
  let params;
  if (cmd === 'peer-set') params = { peer: peerFromOptions(rest[0], v) };
  if (cmd === 'features') params = rest.length ? { features: parseFeatures(rest) } : null;
  const notesContent = v.file !== undefined ? fs.readFileSync(v.file, 'utf8') : v.set;

  const pass = await promptPassphrase({ prompt: '管理密码: ', envVar: v['passphrase-env'] });
  const unlocked = await unlockAdmin(pass);
  let session;
  try {
    session = await openManage(machine, { agentSock: unlocked.sock, timeoutMs: replyTimeout(machine, 30000) });
    const call = session.call;
    const out = (obj, text) => process.stdout.write((v.json || text === undefined ? JSON.stringify(obj, null, v.json ? 0 : 2) : text) + '\n');
    switch (cmd) {
      case 'info': {
        const r = await call('info');
        out(r);
        break;
      }
      case 'peers': {
        const r = await call('peers.list');
        const peers = Array.isArray(r) ? r : r?.peers || [];
        if (v.json) out(peers);
        else printPeers(peers);
        break;
      }
      case 'peer-set': {
        const r = await call('peers.upsert', params);
        out(r, `已更新 ${machine.id} 上的访问者 ${rest[0]}：${capsText(r?.caps || r?.peer?.caps)}`);
        break;
      }
      case 'peer-remove': {
        const r = await call('peers.remove', { id: rest[0], ...(v.force ? { force: true } : {}) });
        out(r, `已从 ${machine.id} 移除访问者 ${rest[0]}`);
        break;
      }
      case 'suspend-all': {
        const except = v.except ? list(v.except) : [];
        const params = { except };
        let own = null;
        if (v['include-self']) {
          params.includeSelf = true;
        } else {
          // Name ourselves: a gate from before this version suspends everyone it is not told
          // to keep, the caller included. The id is the one the target knows us by (the
          // `peer` field of its hello), which need not be this machine's own id.
          const hello = await oneShot(machine, 'hello', null, { key: 'admin', agentSock: unlocked.sock, timeoutMs: replyTimeout(machine, 20000) });
          own = typeof hello?.peer === 'string' && hello.peer ? hello.peer : null;
          if (!own) fail(`${machine.id} did not say under which id it knows this machine, so it cannot be kept out of the suspension. Nothing was changed. Name it with --except <id>, or pass --include-self to suspend everyone.`);
          if (!except.includes(own)) except.unshift(own);
        }
        const r = await call('peers.suspendAll', params);
        const n = typeof r === 'number' ? r : r?.count ?? r;
        const kept = Array.isArray(r?.kept) ? r.kept : except;
        out(r, `已暂停 ${machine.id} 上的 ${n} 个访问者${kept.length ? `（保留 ${kept.join('、')}）` : ''}${v['include-self'] ? '。本机的访问也已暂停：恢复要在那台机器上运行 bunshin peer resume。' : ''}`);
        break;
      }
      case 'features': {
        const r = params ? await call('features.set', params) : (await call('info'))?.features;
        // A current gate answers features.set with {...features, features, applied}; an older
        // one with the features alone.
        const nested = r && typeof r.features === 'object' && r.features !== null;
        out(nested ? r.features : r);
        const level = nested ? r.applied?.desktopElevated : undefined;
        if (level && !v.json) process.stdout.write(`${machine.id} 桌面助手的运行级别已改为 ${level}。\n`);
        break;
      }
      case 'notes': {
        if (notesContent !== undefined) {
          await call('notes.set', { content: notesContent });
          out({ ok: true }, `已更新 ${machine.id} 的说明书`);
        } else if (v.append !== undefined) {
          const cur = await call('notes.get');
          const text = typeof cur === 'string' ? cur : cur?.content || '';
          const content = `${text.replace(/\s*$/, '')}\n- ${v.append} (${new Date().toISOString().slice(0, 10)})\n`;
          await call('notes.set', { content });
          out({ ok: true }, `已追加到 ${machine.id} 的说明书`);
        } else {
          const cur = await call('notes.get');
          const text = typeof cur === 'string' ? cur : cur?.content || '';
          out({ content: text }, text.replace(/\s*$/, ''));
        }
        break;
      }
      case 'logs': {
        const q = {};
        if (v.since) q.since = pastTime(v.since);
        if (v.until) q.until = pastTime(v.until[0]);
        if (v.peer) q.peer = v.peer;
        if (v.q) q.q = v.q;
        if (v.limit) q.limit = Number(v.limit);
        const r = await call('logs.query', q);
        const entries = Array.isArray(r) ? r : r?.entries || [];
        if (v.json) out(entries);
        else printLogs(entries);
        break;
      }
      case 'pair-create': {
        // Everything the code needs is read and checked before a token exists on the target;
        // a token whose code cannot be built is cancelled again (CONTRACTS §N.3).
        const ttlSec = ttlSeconds(v.ttl);
        const keys = await ownerKeys(machine, call);
        const config = loadConfig();
        const self = machine.id === config.machineId;
        // A new machine cannot use a jump host or a relay of ours: only direct routes.
        const direct = (machine.routes || []).filter((r) => !r.jump && !r.via);
        const port = direct[0]?.port || 22;
        const user = direct[0]?.user;
        const routes = self
          ? reachableAddresses().map((host) => ({ host, port, user }))
          : direct.map((r) => ({ host: r.host, port: r.port || 22, user: r.user }));
        if (!routes.length) fail(`${machine.id} is only reachable through a jump host or a relay; a new machine could not reach it. Create the code on ${machine.id} itself.`);
        const master = { id: machine.id, name: machine.name, os: machine.os, routes, hostKey: machine.hostKey, keys };
        pairMasterInfo(master);
        const secret = await call('pair.create', { ttlSec, caps: 'none' });
        let r;
        try {
          r = buildPairCode(secret, master, v['base-url'] ? { baseUrl: v['base-url'] } : {});
        } catch (err) {
          if (typeof secret?.token === 'string') {
            try {
              await call('pair.cancel', { token: secret.token });
            } catch { /* the token expires by itself */ }
          }
          throw err;
        }
        out(r, formatPairText(r));
        break;
      }
      default:
        break;
    }
    return 0;
  } finally {
    session?.close();
    await unlocked.close();
  }
}
