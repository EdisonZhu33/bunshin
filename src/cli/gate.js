// `bunshin gate`: `init` / `sync` / `features` / `notes` for people, and the forced command of
// bunshin keys (`gate --peer ID --key ai|admin [--fp F]`, `gate --pair TOKEN`), whose stdout is
// a protocol.

import fs from 'node:fs';
import { jsonLine } from '../core/jsonl.js';
import { DEFAULT_FEATURES, initGate, gatePaths, loadGate, loadPeers, readNotes, writeNotes } from '../core/gatestore.js';
import { syncAuthorizedKeys } from '../core/authkeys.js';
import { appendAudit } from '../core/log.js';
import { gateAccessState, gateDeniedTextZh } from '../ops/gate-access.js';
import { fail, parseArgs } from './util.js';

const USAGE = `用法:
  bunshin gate init [--id ID] [--name NAME]   初始化守门程序数据（权限表、说明书）
  bunshin gate sync                           按权限表重写 authorized_keys 中的 bunshin 段
  bunshin gate features [键=值 ...] [--json]  查看 / 修改本机的功能开关
                                              （例：protect=false confirmTimeoutSec=90 protectExtra=/data,/srv）
  bunshin gate notes [--set 文本 | --file 路径 | --append 文本]
                                              查看 / 修改本机的说明书（给 AI 看的备注）
  bunshin gate --peer ID --key ai|admin [--fp 指纹]   （内部）SSH 强制命令
  bunshin gate --pair TOKEN                   （内部）配对码连接
`;

/** Option tables of the subcommands for people (also read by the help test). */
export const OPTIONS = {
  init: { id: { type: 'string' }, name: { type: 'string' } },
  sync: {},
  features: { json: { type: 'boolean' } },
  notes: { set: { type: 'string' }, file: { type: 'string' }, append: { type: 'string' } },
};

/** Exit once stdout/stderr have drained (the protocol output must not be cut). */
function exitAfterFlush(code) {
  return new Promise(() => {
    const started = Date.now();
    const tryExit = () => {
      const pending = (process.stdout.writableLength || 0) + (process.stderr.writableLength || 0);
      if (pending === 0 || Date.now() - started > 30000) process.exit(code);
      else setTimeout(tryExit, 10);
    };
    tryExit();
  });
}

/**
 * Arguments of the forced command. Known: `--peer`, `--key`, `--fp`, `--pair` (each with a
 * value, `--name value` or `--name=value`). An unknown `--name [value]` is skipped: the line in
 * authorized_keys may have been written by a newer version than the code that reads it (after a
 * rollback), and failing here would lock every accessor out. Anything that is not an option is
 * still an error.
 * @param {string[]} args
 * @returns {{peer?:string, key?:string, fp?:string, pair?:string, error?:string}}
 */
export function forcedArgs(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const m = /^--([A-Za-z][A-Za-z0-9-]*)(?:=(.*))?$/.exec(a);
    if (!m) return { error: `Unexpected argument "${a}" in the forced command.` };
    const known = ['peer', 'key', 'fp', 'pair'].includes(m[1]);
    let value = m[2];
    if (value === undefined) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i++;
      } else if (known) {
        return { error: `Missing value for --${m[1]} in the forced command.` };
      }
    }
    if (known) out[m[1]] = value;
  }
  return out;
}

async function forced(args) {
  const opts = forcedArgs(args);
  let code;
  try {
    if (opts.error) {
      process.stdout.write(jsonLine({ ok: false, error: opts.error }));
      code = 2;
    } else if (opts.pair !== undefined) {
      const { runPairGate } = await import('../gate/index.js');
      code = await runPairGate({ token: opts.pair });
    } else {
      const { runGate } = await import('../gate/index.js');
      code = await runGate({ peer: opts.peer, key: opts.key, ...(opts.fp !== undefined ? { fp: opts.fp } : {}) });
    }
  } catch (err) {
    process.stdout.write(jsonLine({ ok: false, error: `Gate error: ${err?.message || err}` }));
    if (process.env.BUNSHIN_DEBUG && err?.stack) process.stderr.write(err.stack + '\n');
    code = 1;
  }
  return exitAfterFlush(code);
}

function requireGate() {
  const st = gateAccessState();
  if (st === 'denied') fail(gateDeniedTextZh());
  if (st === 'missing') fail('本机还没有初始化守门程序，先运行 bunshin gate init');
}

/**
 * `key=value` words -> a features patch. The type follows the default of each switch: true/false
 * (also on/off, yes/no, 1/0), a whole number, or a comma-separated list of paths (empty = none).
 * @param {string[]} words
 * @returns {object}
 */
export function parseFeatureWords(words) {
  const patch = {};
  for (const w of words) {
    const eq = w.indexOf('=');
    if (eq <= 0) fail(`需要 键=值（收到 "${w}"）。可用的键：${Object.keys(DEFAULT_FEATURES).join(', ')}`, 2);
    const key = w.slice(0, eq).trim();
    const raw = w.slice(eq + 1).trim();
    if (!Object.hasOwn(DEFAULT_FEATURES, key)) fail(`没有这个开关："${key}"（可用：${Object.keys(DEFAULT_FEATURES).join(', ')}）`, 2);
    const def = DEFAULT_FEATURES[key];
    if (typeof def === 'boolean') {
      const v = raw.toLowerCase();
      if (['true', 'on', 'yes', '1'].includes(v)) patch[key] = true;
      else if (['false', 'off', 'no', '0'].includes(v)) patch[key] = false;
      else fail(`${key} 只能是 true 或 false（收到 "${raw}"）`, 2);
    } else if (typeof def === 'number') {
      if (!/^\d+$/.test(raw)) fail(`${key} 需要一个整数（收到 "${raw}"）`, 2);
      patch[key] = Number(raw);
    } else {
      patch[key] = raw ? raw.split(',').map((x) => x.trim()).filter(Boolean) : [];
    }
  }
  return patch;
}

/**
 * Apply a features patch to the local gate with the gate's own setFeatures(): validation, side
 * effects such as the desktop helper's run level, save. Loaded on use: the forced command of
 * every connection goes through this file and does not need the manage module.
 */
async function applyFeatures(patch) {
  const { setFeatures } = await import('../gate/manage.js');
  return setFeatures(patch);
}

function featureText(v) {
  return Array.isArray(v) ? (v.length ? v.join(',') : '（空）') : String(v);
}

async function featuresCommand(args) {
  const { values, positionals } = parseArgs(args, OPTIONS.features);
  requireGate();
  let applied = {};
  if (positionals.length) {
    const patch = parseFeatureWords(positionals);
    const t0 = Date.now();
    const summary = Object.entries(patch).map(([k, v]) => `${k}=${featureText(v)}`).join(' ');
    try {
      applied = (await applyFeatures(patch))?.applied || {};
      appendAudit({ peer: 'local', key: 'cli', mode: 'cli', tool: 'features.set', cap: 'manage', decision: 'auto', ok: true, ms: Date.now() - t0, summary });
    } catch (err) {
      appendAudit({ peer: 'local', key: 'cli', mode: 'cli', tool: 'features.set', cap: 'manage', decision: 'auto', ok: false, ms: Date.now() - t0, summary, error: err.message });
      // Nothing was saved (CONTRACTS §G.1): a wrong value is a usage error, a failed side
      // effect (for example the helper's run level without elevation) a plain failure.
      fail(`没有改动：${err.message}`, err.code === -32602 ? 2 : 1);
    }
  }
  const features = { ...DEFAULT_FEATURES, ...(loadGate().features || {}) };
  if (values.json) {
    process.stdout.write(JSON.stringify({ features, ...(positionals.length ? { applied } : {}) }, null, 2) + '\n');
    return 0;
  }
  const lines = Object.keys(features).map((k) => `  ${k} = ${featureText(features[k])}`);
  process.stdout.write(`${positionals.length ? '已更新。' : ''}本机的功能开关：\n${lines.join('\n')}\n`);
  if (applied.desktopElevated) process.stdout.write(`桌面助手的运行级别已改为 ${applied.desktopElevated}（下次登录或助手重启后生效）。\n`);
  return 0;
}

function notesCommand(args) {
  const { values, positionals } = parseArgs(args, OPTIONS.notes);
  if (positionals.length) fail(`多余的参数 "${positionals[0]}"（文本请放在 --set 或 --append 后面，并加引号）`, 2);
  const given = ['set', 'file', 'append'].filter((k) => values[k] !== undefined);
  if (given.length > 1) fail('--set、--file、--append 只能用一个', 2);
  requireGate();
  if (!given.length) {
    const text = readNotes();
    process.stdout.write(text.endsWith('\n') || !text ? text : text + '\n');
    return 0;
  }
  let text;
  if (values.set !== undefined) text = values.set;
  else if (values.file !== undefined) {
    try {
      text = fs.readFileSync(values.file, 'utf8');
    } catch (err) {
      fail(`读不到 ${values.file}：${err.message}`);
    }
  } else {
    const old = readNotes();
    text = old + (old && !old.endsWith('\n') ? '\n' : '') + values.append;
  }
  if (text && !text.endsWith('\n')) text += '\n';
  writeNotes(text);
  appendAudit({ peer: 'local', key: 'cli', mode: 'cli', tool: 'notes.set', cap: 'manage', decision: 'auto', ok: true, ms: 0, summary: `${Buffer.byteLength(text)} bytes` });
  process.stdout.write(`已更新说明书：${gatePaths().notes}\n`);
  return 0;
}

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const sub = args[0];
  // Before the forced-command branch: `gate --help` typed by a person is not a protocol call.
  if (sub === 'help' || sub === '-h' || sub === '--help') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (sub && sub.startsWith('--')) return forced(args);
  if (sub === 'init') {
    const { values } = parseArgs(args.slice(1), OPTIONS.init);
    if (gateAccessState() === 'denied') fail(gateDeniedTextZh());
    const gate = initGate({ id: values.id, name: values.name });
    const p = gatePaths();
    process.stdout.write(`守门程序已就绪：${p.dir}\n机器 ID：${gate.machineId}\n名称：${gate.name}\n系统：${gate.os}\n访问者：${loadPeers().peers.length} 个\n说明书：${p.notes}\n`);
    return 0;
  }
  if (sub === 'sync') {
    parseArgs(args.slice(1), OPTIONS.sync);
    requireGate();
    const r = syncAuthorizedKeys();
    process.stdout.write(r.changed ? `已更新 ${r.file}（${r.lines} 个 bunshin 密钥）\n` : `无需改动：${r.file}（${r.lines} 个 bunshin 密钥）\n`);
    return 0;
  }
  if (sub === 'features') return featuresCommand(args.slice(1));
  if (sub === 'notes') return notesCommand(args.slice(1));
  if (!sub) {
    process.stderr.write(USAGE);
    return 1;
  }
  return fail(`未知的子命令 "${sub}"\n${USAGE}`, 2);
}
