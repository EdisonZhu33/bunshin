// Shared CLI helpers: argument parsing, passphrase prompt, durations, caps, tables, errors.

import { parseArgs as nodeParseArgs } from 'node:util';
import { CAPS, MODES, PRESETS, presetCaps } from '../core/policy.js';

/**
 * Throw an error the dispatcher prints as `bunshin: <msg>` and exits with `code`.
 * @param {string} msg
 * @param {number} [code]
 * @returns {never}
 */
export function fail(msg, code = 1) {
  const err = new Error(msg);
  err.exitCode = code;
  throw err;
}

/**
 * Thin wrapper over util.parseArgs with positionals allowed.
 * `spec` is either an options map ({name:{type, short, multiple, default}}) or
 * {options, strict?}. Unknown options fail with exit code 2.
 * @param {string[]} args
 * @param {object} [spec]
 * @returns {{values:object, positionals:string[], rest:string[]}} rest = args after the first `--`
 */
export function parseArgs(args, spec = {}) {
  const isWrapped = spec && typeof spec.options === 'object' && spec.options !== null && !('type' in spec.options);
  const options = isWrapped ? spec.options : spec;
  const strict = isWrapped && spec.strict !== undefined ? spec.strict : true;
  const dd = args.indexOf('--');
  const rest = dd >= 0 ? args.slice(dd + 1) : [];
  try {
    const { values, positionals } = nodeParseArgs({ args, options, allowPositionals: true, strict });
    return { values: { ...values }, positionals, rest };
  } catch (err) {
    return fail(err.message.replace(/^TypeError \[[A-Z_]+\]: /, ''), 2);
  }
}

/**
 * Read a passphrase. TTY: prompt on stderr and read without echo. Otherwise from env var
 * `envVar` (e.g. from --passphrase-env) or BUNSHIN_PASSPHRASE.
 * @param {{prompt?:string, confirm?:boolean, envVar?:string}} [opts]
 * @returns {Promise<string>}
 */
export async function promptPassphrase({ prompt = '管理密码: ', confirm = false, envVar } = {}) {
  const fromEnv = envVar ? process.env[envVar] : process.env.BUNSHIN_PASSPHRASE;
  if (envVar && fromEnv === undefined) fail(`Environment variable ${envVar} is not set`);
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  if (!process.stdin.isTTY) fail('No passphrase: run in a terminal, or set BUNSHIN_PASSPHRASE / use --passphrase-env VAR');
  const first = await readHidden(prompt);
  if (!first) fail('Empty passphrase');
  if (confirm) {
    const second = await readHidden('再输入一次: ');
    if (first !== second) fail('Passphrases do not match');
  }
  return first;
}

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let buf = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      process.stderr.write('\n');
    };
    const onData = (s) => {
      for (const ch of s) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup();
          resolve(buf);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          const e = new Error('Cancelled');
          e.exitCode = 130;
          reject(e);
          return;
        }
        if (ch === '\u007f' || ch === '\b') buf = [...buf].slice(0, -1).join('');
        else if (ch >= ' ') buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };

/**
 * Parse a duration ('30m', '2h', '7d', '1w', '90s', '1d12h') relative to `now`, or an absolute
 * time ('2026-12-31T18:00', '2026-12-31 18:00', with or without a zone; '2026-12-31' alone is
 * that day's local midnight), into a Date.
 *
 * Digits without a unit are refused: `Date.parse('30')` is a date in some year, so "30" (meant
 * as minutes or days) used to become a time nobody asked for. An absolute time in the past is
 * refused too, because every caller but a log filter sets an expiry with it and an expiry in
 * the past locks the peer out at once; log filters pass `allowPast`.
 * @param {string} str
 * @param {{now?:Date|number, allowPast?:boolean}} [opts]
 * @returns {Date}
 */
export function parseDuration(str, { now = Date.now(), allowPast = false } = {}) {
  const s = String(str ?? '').trim();
  if (!s) fail('Empty duration');
  const base = now instanceof Date ? now.getTime() : Number(now);
  if (/^(\d+(\.\d+)?[smhdw])+$/i.test(s)) {
    let ms = 0;
    for (const [, n, u] of s.toLowerCase().matchAll(/(\d+(?:\.\d+)?)([smhdw])/g)) ms += Number(n) * UNIT_MS[u];
    return new Date(base + ms);
  }
  if (/^[+-]?\d+(\.\d+)?$/.test(s)) fail(`"${s}" has no unit: write ${s}m, ${s}h or ${s}d (s, m, h, d, w), or a time like 2026-12-31T18:00`);
  let t;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (day) {
    // A date alone is read as UTC by Date.parse; a person typing it means their own midnight.
    const d = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
    const real = d.getFullYear() === Number(day[1]) && d.getMonth() === Number(day[2]) - 1 && d.getDate() === Number(day[3]);
    t = real ? d.getTime() : NaN;
  } else {
    t = Date.parse(s);
  }
  if (Number.isNaN(t)) fail(`Invalid duration or time "${s}" (examples: 30m, 2h, 7d, 2026-12-31T18:00)`);
  if (!allowPast && t < base) fail(`"${s}" is in the past`);
  return new Date(t);
}

/**
 * Parse caps: a preset ('full', 'readonly', ...), 'k=v,...' (partial: only those keys), or
 * 'preset,k=v,...' (preset then overrides). Values: auto | confirm | deny.
 * @param {string} str
 * @returns {Record<string,string>}
 */
export function parseCaps(str) {
  const parts = String(str ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!parts.length) fail('Empty caps');
  let caps = {};
  parts.forEach((part, i) => {
    const eq = part.indexOf('=');
    if (eq < 0) {
      if (i !== 0) fail(`Preset "${part}" must come first in caps`);
      if (!PRESETS.includes(part)) fail(`Unknown preset "${part}" (use ${PRESETS.join(', ')})`);
      caps = presetCaps(part);
      return;
    }
    const cap = part.slice(0, eq).trim();
    const mode = part.slice(eq + 1).trim();
    if (!CAPS.includes(cap)) fail(`Unknown capability "${cap}" (use ${CAPS.join(', ')})`);
    if (!MODES.includes(mode)) fail(`Invalid mode "${mode}" for ${cap} (use auto, confirm or deny)`);
    caps[cap] = mode;
  });
  return caps;
}

/** Terminal display width (CJK and wide chars count 2). */
export function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (c < 32 || (c >= 0x300 && c <= 0x36f) || c === 0x200b) continue;
    const wide = (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1f64f) || (c >= 0x1f900 && c <= 0x1f9ff) ||
      (c >= 0x20000 && c <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

/**
 * Format rows as an aligned text table.
 * @param {object[]} rows
 * @param {(string|{key:string, title?:string})[]} [cols] default: keys of the first row
 * @returns {string}
 */
export function formatTable(rows, cols) {
  const list = rows || [];
  const columns = (cols || Object.keys(list[0] || {})).map((c) => (typeof c === 'string' ? { key: c, title: c } : { title: c.key, ...c }));
  const cell = (v) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(/\r?\n/g, ' ');
  const matrix = [columns.map((c) => c.title), ...list.map((r) => columns.map((c) => cell(r[c.key])))];
  const widths = columns.map((_, i) => Math.max(...matrix.map((row) => displayWidth(row[i]))));
  return matrix
    .map((row) => row.map((v, i) => (i === row.length - 1 ? v : v + ' '.repeat(widths[i] - displayWidth(v)))).join('  ').trimEnd())
    .join('\n');
}

/**
 * Print rows as an aligned table to stdout.
 * @param {object[]} rows
 * @param {(string|{key:string, title?:string})[]} [cols]
 */
export function printTable(rows, cols) {
  process.stdout.write(formatTable(rows, cols) + '\n');
}
