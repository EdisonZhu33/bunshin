// Audit log (gate, DESIGN §4.6) and gateway call log: monthly JSONL files.

import fs from 'node:fs';
import path from 'node:path';
import { gatePaths, loadGate } from './gatestore.js';
import { clientPaths } from './clientstore.js';
import { ensureDir } from './store.js';
import { jsonLine } from './jsonl.js';
import { timeMs } from './policy.js';
import { isWindows } from './platform.js';

const SUMMARY_MAX = 300;

function monthOf(ms) {
  return new Date(ms).toISOString().slice(0, 7);
}

function truncate(s) {
  if (typeof s !== 'string') return s;
  return s.length > SUMMARY_MAX ? s.slice(0, SUMMARY_MAX - 1) + '…' : s;
}

function append(dir, prefix, entry) {
  const now = Date.now();
  const rec = { ts: new Date(now).toISOString(), ...entry };
  if (rec.summary !== undefined) rec.summary = truncate(String(rec.summary));
  ensureDir(dir, isWindows ? {} : { mode: 0o700 });
  fs.appendFileSync(path.join(dir, `${prefix}-${monthOf(now)}.jsonl`), jsonLine(rec), { mode: 0o600 });
  return rec;
}

let featureCache = { mtime: -1, auditLog: true };
function auditEnabled() {
  try {
    const m = fs.statSync(gatePaths().gateJson).mtimeMs;
    if (m !== featureCache.mtime) {
      const g = loadGate({ optional: true });
      featureCache = { mtime: m, auditLog: g ? g.features.auditLog !== false : true };
    }
    return featureCache.auditLog;
  } catch {
    return true;
  }
}

/**
 * Append one audit entry to GATE/logs/audit-YYYY-MM.jsonl (adds `ts`; summary capped at 300
 * chars). No-op when gate features.auditLog is false. Never throws.
 * @param {object} entry {peer, key, mode, tool, cap, decision, ok, ms, summary, error?}
 * @returns {object|null} the written record
 */
export function appendAudit(entry) {
  try {
    if (!auditEnabled()) return null;
    return append(gatePaths().logs, 'audit', entry);
  } catch {
    return null;
  }
}

/**
 * Append one entry to HOME_B/logs/gateway-YYYY-MM.jsonl. Never throws.
 * @param {object} entry {machine, tool, ok, ms, summary, error?}
 */
export function appendGatewayLog(entry) {
  try {
    return append(clientPaths().logs, 'gateway', entry);
  } catch {
    return null;
  }
}

function monthlyFiles(dir, prefix) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const re = new RegExp(`^${prefix}-(\\d{4}-\\d{2})\\.jsonl$`);
  return names
    .map((n) => {
      const m = re.exec(n);
      return m ? { file: path.join(dir, n), month: m[1] } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (a.month < b.month ? 1 : -1));
}

function query(dir, prefix, { since, until, peer, machine, tool, errors, q, limit = 200 } = {}) {
  const sinceMs = timeMs(since);
  const untilMs = timeMs(until);
  const max = Math.max(1, Math.min(Number(limit) || 200, 10000));
  const needle = q ? String(q).toLowerCase() : '';
  const out = [];
  for (const { file, month } of monthlyFiles(dir, prefix)) {
    if (!Number.isNaN(sinceMs) && month < monthOf(sinceMs)) break;
    if (!Number.isNaN(untilMs) && month > monthOf(untilMs)) continue;
    let lines;
    try {
      lines = fs.readFileSync(file, 'utf8').split('\n');
    } catch {
      continue;
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      let e;
      try {
        e = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const t = Date.parse(e.ts);
      if (!Number.isNaN(sinceMs) && t < sinceMs) continue;
      if (!Number.isNaN(untilMs) && t > untilMs) continue;
      if (peer && e.peer !== peer) continue;
      if (machine && e.machine !== machine) continue;
      if (tool && e.tool !== tool) continue;
      if (errors && e.ok !== false) continue;
      if (needle && !JSON.stringify(e).toLowerCase().includes(needle)) continue;
      out.push(e);
    }
  }
  out.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  return out.slice(0, max);
}

/**
 * Audit entries newest first across monthly files.
 * @param {{since?:any, until?:any, peer?:string, tool?:string, errors?:boolean, q?:string, limit?:number}} [opts]
 *   tool: exact tool name; errors: only entries with ok === false. Filters apply before `limit`.
 * @returns {object[]}
 */
export function queryAudit(opts = {}) {
  return query(gatePaths().logs, 'audit', opts);
}

/** Gateway log entries newest first ({since, until, machine, tool, errors, q, limit}; see queryAudit). */
export function queryGatewayLog(opts = {}) {
  return query(clientPaths().logs, 'gateway', opts);
}

function prune(dir, prefix, days, now) {
  const d = Number(days);
  if (!Number.isFinite(d) || d <= 0) return [];
  const cutoff = timeMs(now) - d * 86400000;
  const removed = [];
  for (const { file, month } of monthlyFiles(dir, prefix)) {
    const [y, m] = month.split('-').map(Number);
    const monthEnd = Date.UTC(y, m, 1);
    if (monthEnd <= cutoff) {
      try {
        fs.unlinkSync(file);
        removed.push(file);
      } catch { /* ignore */ }
    }
  }
  return removed;
}

/**
 * Delete monthly audit files whose whole month is older than `days`.
 * Has no switch of its own: whether the audit log is being written (features.auditLog) is the
 * caller's business, and old entries must go away either way.
 * @param {number} days
 * @param {{now?:Date|number}} [opts]
 * @returns {string[]} removed files
 */
export function pruneAudit(days, { now = Date.now() } = {}) {
  return prune(gatePaths().logs, 'audit', days, now);
}

/**
 * Delete monthly gateway call log files (HOME_B/logs/gateway-YYYY-MM.jsonl) whose whole month
 * is older than `days`. The log holds command text and paths of every AI tool call; nothing
 * else ever removes it. Never throws.
 * @param {number} [days] default 90; 0 or less keeps everything
 * @param {{now?:Date|number}} [opts]
 * @returns {string[]} removed files
 */
export function pruneGatewayLog(days = 90, { now = Date.now() } = {}) {
  try {
    return prune(clientPaths().logs, 'gateway', days, now);
  } catch {
    return [];
  }
}
