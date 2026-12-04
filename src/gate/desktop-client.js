// Gate side of the Windows desktop helper protocol (DESIGN §7): find the helper's rendezvous
// file `RUN/desktop-<sessionId>.json`, connect to 127.0.0.1:<port> and exchange newline-
// delimited JSON requests `{id, token, method, params}` -> `{id, result}` | `{id, error}`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { gateDir, isWindows, rootDir, runDir } from '../core/platform.js';
import { jsonLine, lineReader } from '../core/jsonl.js';
import { readJson, writeJsonAtomic } from '../core/store.js';
import { loadGate } from '../core/gatestore.js';
import { windowsSystemExe } from '../core/policy.js';

/**
 * Windows system tools by absolute path: a bare name is searched in the current directory first
 * (the gate's cwd is the account's profile folder, writable through transfer `put`).
 */
const POWERSHELL = () => windowsSystemExe(['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe']);
const SYSTEM32 = (exe) => windowsSystemExe(['System32', exe]);

const DEFAULT_TIMEOUT_MS = 10000;
const LOOKUP_CACHE_MS = 30000;

/**
 * True when this gate may use a desktop helper: Windows, or any OS when the test hook
 * BUNSHIN_DESKTOP_ANY_OS=1 is set (lets Linux tests run a fake helper).
 */
export function desktopSupported() {
  return isWindows || process.env.BUNSHIN_DESKTOP_ANY_OS === '1';
}

/** True when a process with `pid` exists. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readInfo(file) {
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    const port = Number(info.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (typeof info.token !== 'string' || !/^[0-9A-Fa-f]{16,128}$/.test(info.token)) return null;
    const pid = Number(info.pid);
    const st = fs.statSync(file);
    return { ...info, port, pid, file, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Rendezvous records of running helpers (pid alive), newest first.
 * @param {{dir?:string}} [opts]
 * @returns {object[]} {port, token, pid, sessionId, user, elevated, version, started, file}
 */
export function findHelpers({ dir = runDir() } = {}) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!/^desktop-[A-Za-z0-9_-]+\.json$/.test(n)) continue;
    const info = readInfo(path.join(dir, n));
    if (info && pidAlive(info.pid)) out.push(info);
  }
  const t = (i) => Date.parse(i.started || '') || i.mtimeMs || 0;
  return out.sort((a, b) => t(b) - t(a));
}

/** Windows: session number of the physical console (from `tasklist`), or null. */
function consoleSessionId() {
  if (!isWindows) return null;
  try {
    const out = execFileSync(SYSTEM32('tasklist.exe'), ['/FI', 'SESSIONNAME eq Console', '/FO', 'CSV', '/NH'], {
      encoding: 'latin1', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /^"[^"]*","\d+","[^"]*","(\d+)"/m.exec(out);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

// --- verifying a rendezvous record ------------------------------------------------------------
// Users may create files in RUN (the helper runs as the logged-in user), so a non-admin could
// plant `desktop-x.json` pointing at a listener of their own and answer confirmations, see
// commands sent to the desktop session, or fake screenshots. Nothing in the record is taken on
// trust: the process behind it is inspected (probe facts, from the OS) and a record is used
// only when that process
//   - owns the listening port named in the record,
//   - runs the installed helper binary: a file directly in ROOT\app\desktop (writable only by
//     SYSTEM/Administrators) named bunshin-desktop.exe, or the name desktop/build.ps1 gives a
//     running helper it moves aside during an update. Any other place under ROOT does not
//     count: RUN is user-writable,
//   - runs as the account the helper was installed for (another local user can start the
//     genuine binary in their own session and would otherwise receive the confirmations).
// Which helper is used among several, and their order, also come from the probe (session id,
// creation time), not from the record. Verified records are remembered in GATE (admin-only)
// for a short time so short-lived gate processes (every `hello`) do not each start PowerShell.
// A remembered verification is used only while the port still belongs to the verified pid
// (`netstat`, a native program, no PowerShell). What it cannot tell without PowerShell is the
// pid's creation time: a helper that died, whose pid was given to a new process that then
// listens on the same port, is accepted until the verification expires (DESIGN Deviations).

const VERIFIED_FILE = 'desktop-verified.json';
const VERIFIED_MAX = 8;
/**
 * How long a verification is reused without the full probe. Each reuse still checks the port
 * owner; a recycled pid that also listens on the helper's port is caught only after this.
 */
const VERIFIED_TTL_MS = 60000;
/**
 * How long a refused record is remembered: a record that stays in RUN (planted, or left by a
 * killed helper whose pid now belongs to something else) is not probed again by every gate
 * process. The genuine helper writes a new record (new token) whenever it starts, so this
 * never holds up a helper that was just started.
 */
const REJECTED_TTL_MS = 60000;
const REJECTED_MAX = 16;
/** The helper binary, and the name build.ps1 renames a running one to (same directory). */
const HELPER_EXE_RE = /^bunshin-desktop(?:\.old-\d{14}-[0-9a-f]{4})?\.exe$/i;
const SID_RE = /^S-1-\d+(?:-\d+)+$/i;
const REINSTALL_HINT = 'the account the desktop helper runs as is not recorded on this machine; run the bunshin installer again';

let lastProblem = '';

/** Windows path in a comparable form: `\` separators, no `\\?\` prefix, `..` resolved, lower case. */
function winKey(p) {
  const s = String(p).replace(/\//g, '\\').replace(/^\\\\\?\\(?=[A-Za-z]:)/, '');
  return path.win32.normalize(s).replace(/\\+$/, '').toLowerCase();
}

function sidOrNull(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return SID_RE.test(s) ? s.toUpperCase() : null;
}

/** What the cache remembers of a probe (everything helper choice needs later). */
function keptFacts(facts) {
  const num = (v) => (Number.isInteger(Number(v)) && v !== null && v !== '' ? Number(v) : null);
  return {
    created: String(facts.created ?? ''),
    image: String(facts.image ?? ''),
    ownerSid: String(facts.ownerSid ?? ''),
    sessionId: num(facts.sessionId),
    consoleSessionId: num(facts.consoleSessionId),
  };
}

/** Stable handle of a record: where a cached verification is looked up. */
function recordId(info) {
  return crypto.createHash('sha256').update(JSON.stringify([path.resolve(info.file || ''), info.pid, info.port, info.token])).digest('hex');
}

/**
 * Names the process that was inspected (record, creation time, image, account) in the cache
 * entry. Only written: a cache hit has no fresh facts to compare it with, so what a hit checks
 * again is the port owner (inspectHelper).
 */
function recordKey(info, facts) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([path.resolve(info.file || ''), info.pid, info.port, info.token, facts.created, facts.image, facts.ownerSid]))
    .digest('hex');
}

/**
 * Decide from probe facts whether a record belongs to the real helper (pure; tests use it).
 * @param {{pid:number, port:number}} info rendezvous record
 * @param {{owner:number|null, image:string|null, ownerSid?:string|null}|null} facts owning pid of
 *   127.0.0.1:<port>, image path and account SID of info.pid
 * @param {{root?:string, expectedOwner?:string|null}} [opts] install root (default rootDir());
 *   SID of the account the helper is installed for (nothing is accepted without it)
 * @returns {{ok:boolean, reason:string}}
 */
export function judgeHelper(info, facts, { root = rootDir(), expectedOwner } = {}) {
  if (!facts) return { ok: false, reason: 'could not inspect the helper process' };
  if (Number(facts.owner) !== Number(info.pid)) return { ok: false, reason: `port ${info.port} is not owned by pid ${info.pid}` };
  const image = String(facts.image || '');
  if (!image) return { ok: false, reason: `no image path for pid ${info.pid}` };
  const full = winKey(image);
  const name = path.win32.basename(full);
  if (!HELPER_EXE_RE.test(name)) return { ok: false, reason: `pid ${info.pid} is not bunshin-desktop.exe (${name})` };
  const dir = path.win32.join(String(root), 'app', 'desktop');
  if (path.win32.dirname(full) !== winKey(dir)) return { ok: false, reason: `pid ${info.pid} does not run from ${dir}` };
  const want = sidOrNull(expectedOwner);
  if (!want) return { ok: false, reason: REINSTALL_HINT };
  const got = sidOrNull(facts.ownerSid);
  if (got !== want) return { ok: false, reason: `pid ${info.pid} runs as another account (${got || 'unknown'}), not the one the desktop helper was installed for` };
  return { ok: true, reason: '' };
}

/** `userSid` the installer recorded in install-state.json (CONTRACTS J.2), or null. */
function installedUserSid() {
  try {
    return sidOrNull(readJson(path.join(gateDir(), 'install-state.json'), null)?.userSid);
  } catch {
    return null;
  }
}

/**
 * Windows: facts about the process behind a record, read from the OS in one PowerShell start.
 * `wantTask` adds the SID of the scheduled task's principal (machines installed before
 * install-state.json had `userSid`). Only single quotes are used so the script survives the
 * command line unchanged.
 * @returns {{owner:number|null, image:string|null, ownerSid:string|null, sessionId:number|null,
 *            created:string, consoleSessionId:number|null, taskSid:string|null}|null}
 */
function probeArgs(info, { wantTask = false } = {}) {
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$o = @(Get-NetTCPConnection -State Listen -LocalPort ${Number(info.port)}) | Where-Object { $_.LocalAddress -eq '127.0.0.1' } | Select-Object -First 1 -ExpandProperty OwningProcess`,
    `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(info.pid)}'`,
    "$img = ''; $sid = ''; $ses = ''; $cre = ''",
    // The image path travels as base64 so the console code page cannot change it.
    'if ($p) { if ($p.ExecutablePath) { $img = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$p.ExecutablePath)) }; '
      + '$sid = [string](Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid; $ses = [string]$p.SessionId; '
      + "if ($p.CreationDate) { $cre = ([datetime]$p.CreationDate).ToUniversalTime().ToString('o') } }",
    "$con = ''; foreach ($l in @(tasklist.exe /FI 'SESSIONNAME eq Console' /FO CSV /NH)) { if ($l -match '^\\x22[^\\x22]*\\x22,\\x22\\d+\\x22,\\x22[^\\x22]*\\x22,\\x22(\\d+)\\x22') { $con = $Matches[1]; break } }",
    "$tsk = ''",
    ...(wantTask ? [
      "try { $t = Get-ScheduledTask -TaskName 'bunshin-desktop'; $u = [string]$t.Principal.UserId; "
        + "if ($u -match '^S-1-') { $tsk = $u } elseif ($u) { $tsk = (New-Object Security.Principal.NTAccount($u)).Translate([Security.Principal.SecurityIdentifier]).Value } } catch { }",
    ] : []),
    "Write-Output ('bunshin-probe|' + $o + '|' + $img + '|' + $sid + '|' + $ses + '|' + $cre + '|' + $con + '|' + $tsk)",
  ].join('; ');
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps];
}

const PROBE_TIMEOUT_MS = 20000;

/** The probe, blocking (full lookups: hello, desktop tools, confirmations). */
function probeHelperProcess(info, opts = {}) {
  try {
    const out = execFileSync(POWERSHELL(), probeArgs(info, opts), {
      encoding: 'utf8', windowsHide: true, timeout: PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseProbeLine(out);
  } catch {
    return null;
  }
}

/**
 * The same probe without blocking the event loop (background lookups of the one-shot data
 * modes: the data keeps flowing while PowerShell starts). Resolves null on any failure. The
 * gate process does not wait for it at exit (cli/gate.js ends with process.exit()); Node
 * starts children without the gate's own stdio handles (stdio inheritance is disabled at
 * startup), so a probe still running then cannot hold the ssh channel open.
 * @returns {Promise<object|null>}
 */
function probeHelperProcessAsync(info, opts = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(POWERSHELL(), probeArgs(info, opts), {
        windowsHide: true, timeout: PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      resolve(null);
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (out.length < 1048576) out += d;
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? parseProbeLine(out) : null));
  });
}

/** Parse the probe script's `bunshin-probe|...` line (exported for tests). */
export function parseProbeLine(out) {
  const line = String(out || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('bunshin-probe|')).pop();
  if (!line) return null;
  const f = line.split('|');
  if (f.length !== 8) return null;
  const int = (s) => (/^\d+$/.test(s) ? Number(s) : null);
  let image = null;
  try {
    image = f[2] ? Buffer.from(f[2], 'base64').toString('utf8') : null;
  } catch { /* no image */ }
  const owner = int(f[1]);
  return {
    owner: owner && owner > 0 ? owner : null,
    image: image || null,
    ownerSid: sidOrNull(f[3]),
    sessionId: int(f[4]),
    created: f[5] || '',
    consoleSessionId: int(f[6]),
    taskSid: sidOrNull(f[7]),
  };
}

/**
 * The pid listening on 127.0.0.1:<port> in `netstat -ano -p TCP` output, or null. The state
 * column is translated on some Windows languages, so a listening socket is recognized by its
 * missing remote end (`0.0.0.0:0`). A listener on another address (0.0.0.0) is not the one the
 * gate connects to first, and gives null (exported for tests).
 * @param {string} out
 * @param {number} port
 * @returns {number|null}
 */
export function parseNetstatOwner(out, port) {
  for (const line of String(out || '').split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5 || f[0].toUpperCase() !== 'TCP') continue;
    if (f[1] !== `127.0.0.1:${Number(port)}` || f[2] !== '0.0.0.0:0') continue;
    const pid = f[f.length - 1];
    if (/^\d+$/.test(pid) && Number(pid) > 0) return Number(pid);
  }
  return null;
}

/** Output of the last netstat run: one run serves the records of one lookup. */
let netstatMemo = { at: 0, out: '' };

/** Windows: owner of 127.0.0.1:<port> from netstat (no PowerShell start), or null. */
function netstatPortOwner(port) {
  if (!isWindows) return null;
  const now = Date.now();
  if (now - netstatMemo.at > 1000 || now < netstatMemo.at) {
    try {
      const out = execFileSync(SYSTEM32('netstat.exe'), ['-ano', '-p', 'TCP'], {
        encoding: 'latin1', windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
      netstatMemo = { at: now, out };
    } catch {
      return null;
    }
  }
  return parseNetstatOwner(netstatMemo.out, port);
}

let probeImpl = probeHelperProcess;
let probeAsyncImpl = probeHelperProcessAsync;
let portOwnerImpl = netstatPortOwner;

/**
 * Replace the Windows process probe (tests). `fn(info, { wantTask })` returns the facts
 * `{ owner, image, ownerSid, sessionId, created, consoleSessionId, taskSid? }` or null.
 * `portOwner(port)` replaces the port-owner check of a cached verification (default: netstat,
 * which finds nothing off Windows, so without it every lookup probes). `probeAsync(info, opts)`
 * replaces the non-blocking probe of background lookups (default: `fn` itself). Pass nothing
 * to restore the real ones.
 * @param {Function} [fn]
 * @param {{portOwner?:(port:number) => number|null, probeAsync?:(info:object, opts:object) => Promise<object|null>}} [opts]
 */
export function setHelperProbe(fn, { portOwner, probeAsync } = {}) {
  probeImpl = fn || probeHelperProcess;
  probeAsyncImpl = probeAsync || (fn ? async (i, o) => fn(i, o) : probeHelperProcessAsync);
  portOwnerImpl = portOwner || netstatPortOwner;
}

/** Off Windows without an injected probe (test hook BUNSHIN_DESKTOP_ANY_OS) records are trusted. */
function trustedWithoutProbe() {
  return !isWindows && probeImpl === probeHelperProcess;
}

function readVerified(file) {
  try {
    const list = readJson(file, { entries: [] }).entries;
    return Array.isArray(list) ? list.filter((e) => e && typeof e === 'object') : [];
  } catch {
    return []; // corrupt: verify again
  }
}

/** Store the cache: verified entries first, both kinds bounded. */
function writeVerified(file, entries) {
  try {
    const good = entries.filter((e) => !e.rejectedAt).slice(0, VERIFIED_MAX);
    const bad = entries.filter((e) => e.rejectedAt).slice(0, REJECTED_MAX);
    writeJsonAtomic(file, { entries: [...good, ...bad] });
  } catch { /* the cache is best effort */ }
}

const notVerified = () => ({ ok: false, reason: 'not verified recently', facts: null });

/**
 * What the cache says about one record without a probe: a verification younger than 60 s
 * whose pid is alive and still owns the port, or a refusal younger than 60 s (for the same
 * expected account). null: the record has to be probed.
 * @returns {{ok:boolean, reason:string, facts:object|null}|null}
 */
function cachedVerdict(info, now) {
  const id = recordId(info);
  const cache = readVerified(path.join(gateDir(), VERIFIED_FILE));
  const recorded = installedUserSid();
  const fresh = (at, ttl) => {
    const age = now - Number(at);
    return age >= 0 && age <= ttl;
  };
  const hit = cache.find((e) => e.id === id && !e.rejectedAt);
  if (hit && hit.facts && typeof hit.facts === 'object' && fresh(hit.verifiedAt, VERIFIED_TTL_MS) && pidAlive(Number(info.pid))) {
    // The record (file, pid, port, token) is the one verified (`id`); the port must still
    // belong to that pid. Otherwise the helper is gone and something else listens there: probe.
    let owner = null;
    try {
      owner = portOwnerImpl(Number(info.port));
    } catch { /* unknown: probe */ }
    if (owner !== null && Number(owner) === Number(info.pid)) return { ok: true, reason: '', facts: keptFacts(hit.facts) };
  }
  const refused = cache.find((e) => e.id === id && e.rejectedAt);
  if (refused && fresh(refused.rejectedAt, REJECTED_TTL_MS) && (refused.expect || '') === (recorded || '')) {
    return { ok: false, reason: String(refused.reason || 'not trusted'), facts: null };
  }
  return null;
}

/** Judge probe facts for one record and remember the outcome in the cache. */
function recordProbe(info, facts, recorded, now) {
  const id = recordId(info);
  const file = path.join(gateDir(), VERIFIED_FILE);
  const verdict = judgeHelper(info, facts, { expectedOwner: recorded || facts?.taskSid || null });
  const cache = readVerified(file);
  const rest = cache.filter((e) => e.id !== id);
  const kept = verdict.ok ? keptFacts(facts) : null;
  let entry = [];
  if (verdict.ok) entry = [{ id, key: recordKey(info, kept), verifiedAt: now, facts: kept }];
  // A refusal is remembered only when the process could be inspected: a probe that failed as
  // a whole (PowerShell did not answer) says nothing about the record.
  else if (facts) entry = [{ id, rejectedAt: now, reason: verdict.reason, expect: recorded || '' }];
  if (entry.length || rest.length !== cache.length) writeVerified(file, [...entry, ...rest]);
  if (verdict.ok) probedHere.set(id, Date.now());
  else probedHere.delete(id);
  return { ok: verdict.ok, reason: verdict.reason, facts: kept };
}

/** Records this process verified with a probe of its own: id -> when the probe answered. */
const probedHere = new Map();

/**
 * Verify one record. A verification younger than 60 s is reused while its pid is alive and
 * still owns the port, and so is a refusal younger than 60 s; anything else is probed again
 * (a killed helper whose port was taken over is caught by the port owner at once, one whose
 * pid was recycled as well by the creation time, image and account of the new process once
 * the verification expired). A process that holds a live, answering connection to a verified
 * helper keeps its verification fresh (see keepVerificationFresh).
 * @param {object} info rendezvous record
 * @param {{now?:number, probe?:boolean}} [opts] probe:false answers from the cache only: a record
 *   without a valid cached verification is not used (and not probed)
 * @returns {{ok:boolean, reason:string, facts:object|null}} facts: null when records are trusted
 *   without a probe (off Windows, fake helper of the tests)
 */
function inspectHelper(info, { now = Date.now(), probe = true } = {}) {
  if (trustedWithoutProbe()) return { ok: true, reason: '', facts: null };
  const known = cachedVerdict(info, now);
  if (known) return known;
  if (!probe) return notVerified();
  const recorded = installedUserSid();
  return recordProbe(info, probeImpl(info, { wantTask: !recorded }), recorded, now);
}

/**
 * True when `info` is the real helper (see judgeHelper). Off Windows (test hook
 * BUNSHIN_DESKTOP_ANY_OS) records are trusted unless a probe was injected.
 * @param {object} info
 * @param {{now?:number}} [opts]
 * @returns {boolean}
 */
export function verifyHelper(info, opts = {}) {
  return inspectHelper(info, opts).ok;
}

/**
 * The helper to talk to among verified records: the only one, else the one in the console
 * session, else the newest. Session and age are the probed ones; the record's own `sessionId`
 * and `started` are used only where records are trusted without a probe (off Windows).
 * @param {{dir?:string, now?:number, probe?:boolean}} [opts] probe:false: only records whose
 *   verification is cached and still valid (no PowerShell start; lastProblem is left alone)
 * @returns {object|null}
 */
export function findHelper(opts = {}) {
  const records = findHelpers(opts);
  const good = [];
  let refused = '';
  for (const info of records) {
    const v = inspectHelper(info, opts);
    if (v.ok) good.push({ info, facts: v.facts });
    else if (!refused) refused = v.reason;
  }
  if (opts.probe === false) return pick(good);
  lastProblem = good.length ? '' : refused ? `a helper record was found but is not trusted: ${refused}` : '';
  return pick(good);
}

/** Choose among verified helpers (see findHelper). */
function pick(good) {
  if (good.length <= 1) return good[0]?.info || null;
  if (good.every((g) => g.facts)) {
    const t = (g) => Date.parse(g.facts.created) || 0;
    good.sort((a, b) => t(b) - t(a));
    const sid = good.map((g) => g.facts.consoleSessionId).find((v) => v !== null) ?? null;
    return (good.find((g) => sid !== null && g.facts.sessionId === sid) || good[0]).info;
  }
  const sid = consoleSessionId();
  return (good.find((g) => sid !== null && Number(g.info.sessionId) === sid) || good[0]).info;
}

// --- background lookups (one-shot data modes) -------------------------------------------------
// A `tcp`, `get`, `put` or `hash` process looks for the helper only for the tray notice. It
// uses a valid cached verification when there is one; otherwise it probes the records without
// blocking (the data keeps flowing while PowerShell runs) and shows the notice once the probe
// answered. At most one such probe is started per BACKGROUND_PROBE_EVERY_MS on the machine: a
// browser through a forward opens many connections, each its own gate process, and the first
// probe's verification serves the others. A process that ends before its probe answered just
// leaves the stamp in place, so short tunnels cannot start one PowerShell each.

const PROBE_STAMP_FILE = 'desktop-probe.stamp';
const BACKGROUND_PROBE_EVERY_MS = 30000;

/** Claim the machine-wide background probe slot (best effort; false: someone probed recently). */
function claimBackgroundProbe(now = Date.now()) {
  const file = path.join(gateDir(), PROBE_STAMP_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, `${process.pid} ${now}\n`, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') return false;
    }
    let age;
    try {
      age = now - fs.statSync(file).mtimeMs;
    } catch {
      continue; // removed meanwhile: try again
    }
    // A stamp dated in the future (the clock went back) does not block for ever.
    if (age >= 0 && age < BACKGROUND_PROBE_EVERY_MS) return false;
    try {
      fs.unlinkSync(file);
    } catch { /* someone else replaced it: the next create decides */ }
  }
  return false;
}

/**
 * findHelper for background lookups: cached verdicts first, then (when the slot is free) a
 * non-blocking probe of the records the cache says nothing about. Never starts the task and
 * leaves lastProblem alone (no error is shown from here).
 * @returns {Promise<object|null>}
 */
async function findHelperInBackground() {
  const records = findHelpers();
  if (!records.length) return null;
  if (trustedWithoutProbe()) return pick(records.map((info) => ({ info, facts: null })));
  const good = [];
  const unknown = [];
  for (const info of records) {
    const v = cachedVerdict(info, Date.now());
    if (v?.ok) good.push({ info, facts: v.facts });
    else if (!v) unknown.push(info);
  }
  if (good.length || !unknown.length || !claimBackgroundProbe()) return pick(good);
  const recorded = installedUserSid();
  for (const info of unknown) {
    let facts = null;
    try {
      facts = await probeAsyncImpl(info, { wantTask: !recorded });
    } catch { /* no facts */ }
    const v = recordProbe(info, facts, recorded, Date.now());
    if (v.ok) good.push({ info, facts: v.facts });
  }
  return pick(good);
}

// --- keeping a verification fresh -------------------------------------------------------------
// The verification other gate processes reuse lasts 60 s. A process that holds a connection to
// a verified helper (the long-lived `mcp` gate, which looks the helper up for every tool call's
// tray notice) renews it while that connection is open and the helper answers `ping`: the
// process that accepted the connection is still alive, so its pid has not been reused, and its
// port is checked again by every process that uses the renewed entry. Without this the
// one-shot `tcp`/`get`/`put`/`hash` processes of a session would find no fresh verification a
// minute after the session's last `hello` and would have to probe themselves.
// Only a connection this process vouches for is used: one opened right after its own probe of
// the record. A connection opened on another process's cached verification (up to 60 s old,
// the window in which a recycled pid listening on the helper's port is not noticed) is first
// probed once in the background: the connected process is alive, so the probe inspects exactly
// it. A refusal closes the connection (it does not lead to the helper). Renewal runs only while
// features.trayActivity is on (nothing else reads the cache without a probe), and only an entry
// that is still valid is renewed: a refused, replaced or expired one is left to the next probe.

const RENEW_MIN_MS = 50;
const RENEW_DEFAULT_MS = 20000;
/** A connection opened this long after the process's own probe of the record is vouched for. */
const VOUCH_MS = 10000;
/** After a vouching probe that got no answer at all, the next one is tried this much later. */
const VOUCH_RETRY_MS = 300000;

function renewEveryMs() {
  return Math.max(RENEW_MIN_MS, Number(process.env.BUNSHIN_DESKTOP_RENEW_MS) || RENEW_DEFAULT_MS);
}

function trayActivityOn() {
  try {
    return loadGate({ optional: true })?.features?.trayActivity !== false;
  } catch {
    return false;
  }
}

/** Move the cached verification of `info` to `now`, if it is still a valid one. */
function renewVerification(info, now = Date.now()) {
  const id = recordId(info);
  const file = path.join(gateDir(), VERIFIED_FILE);
  const cache = readVerified(file);
  const i = cache.findIndex((e) => e.id === id && !e.rejectedAt);
  if (i < 0 || !cache[i].facts || typeof cache[i].facts !== 'object') return false;
  const age = now - Number(cache[i].verifiedAt);
  if (!(age >= 0 && age <= VERIFIED_TTL_MS)) return false;
  cache[i] = { ...cache[i], verifiedAt: now };
  writeVerified(file, cache);
  return true;
}

/**
 * Renew the verification of `client`'s helper while the client is this process's live one.
 * @param {DesktopClient} client
 * @param {number} connectedAt when the connection was opened
 */
function keepVerificationFresh(client, connectedAt) {
  if (trustedWithoutProbe()) return;
  const id = recordId(client.info);
  const own = probedHere.get(id);
  let vouched = own !== undefined && connectedAt - own >= 0 && connectedAt - own <= VOUCH_MS;
  let nextVouchAt = 0;
  let busy = false;
  const live = () => !client.closed && cache.client === client;
  const timer = setInterval(async () => {
    if (!live()) {
      clearInterval(timer);
      return;
    }
    if (busy || !trayActivityOn()) return;
    busy = true;
    try {
      if (!vouched) {
        if (Date.now() < nextVouchAt) return;
        const recorded = installedUserSid();
        let facts = null;
        try {
          facts = await probeAsyncImpl(client.info, { wantTask: !recorded });
        } catch { /* no facts */ }
        if (!live()) return;
        if (!facts) {
          // No answer says nothing about the process: the other process's verification stays
          // (it expires by itself), this one is not renewed, and PowerShell is tried later.
          nextVouchAt = Date.now() + VOUCH_RETRY_MS;
          return;
        }
        const v = recordProbe(client.info, facts, recorded, Date.now());
        if (v.ok) {
          vouched = true; // the probe wrote a fresh verification itself
        } else {
          // The process behind this connection is not the helper: stop using it.
          lastProblem = `a helper record was found but is not trusted: ${v.reason}`;
          clearInterval(timer);
          client.close();
        }
        return;
      }
      await client.call('ping', {}, { timeoutMs: 3000 });
      if (live()) renewVerification(client.info);
    } catch { /* no answer: not renewed; it expires */ } finally {
      busy = false;
    }
  }, renewEveryMs());
  timer.unref?.();
}

/** One persistent connection to a desktop helper. */
export class DesktopClient {
  /** @param {object} info rendezvous record ({port, token, ...}) */
  constructor(info) {
    this.info = info;
    this.closed = false;
    this._nextId = 1;
    this._pending = new Map();
    this._socket = null;
    this._connecting = null;
  }

  /** Connect (idempotent). Rejects when the helper does not accept the connection. */
  connect({ timeoutMs = 3000 } = {}) {
    if (this._socket) return Promise.resolve(this);
    if (this._connecting) return this._connecting;
    this._connecting = new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: this.info.port });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('Desktop helper did not accept the connection'));
      }, timeoutMs);
      sock.once('connect', () => {
        clearTimeout(timer);
        sock.unref();
        this._socket = sock;
        lineReader(sock, (line) => this._onLine(line), { onEnd: () => this._onClose() });
        sock.on('error', () => this._onClose());
        sock.on('close', () => this._onClose());
        resolve(this);
      });
      sock.once('error', (err) => {
        clearTimeout(timer);
        this._connecting = null;
        reject(new Error(`Desktop helper is not reachable (${err.code || err.message})`));
      });
    });
    return this._connecting;
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const entry = this._pending.get(msg?.id);
    if (!entry) return;
    this._pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error !== undefined && msg.error !== null) entry.reject(new Error(String(msg.error?.message || msg.error)));
    else entry.resolve(msg.result);
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const [id, e] of this._pending) {
      clearTimeout(e.timer);
      e.reject(new Error('The desktop helper closed the connection'));
      this._pending.delete(id);
    }
  }

  /**
   * Call a helper method.
   * @param {string} method
   * @param {object} [params]
   * @param {{timeoutMs?:number}} [opts] default 10 s
   * @returns {Promise<any>} result; rejects with the helper's error text
   */
  async call(method, params = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    await this.connect();
    if (this.closed) throw new Error('The desktop helper closed the connection');
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`The desktop helper did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._socket.write(jsonLine({ id, token: this.info.token, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  /** Fire-and-forget call (errors ignored). */
  send(method, params = {}) {
    this.call(method, params, { timeoutMs: 5000 }).catch(() => {});
  }

  /** Close the connection. */
  close() {
    this._onClose();
    try {
      this._socket?.destroy();
    } catch { /* ignore */ }
  }
}

let cache = { at: 0, client: null };

/**
 * How getDesktop() of this process looks for a helper by default: 'full' (probe, task start),
 * 'cached' (only a valid cached verification; useCachedHelperOnly) or 'background' (a valid
 * cached verification, else a non-blocking probe; useBackgroundHelperLookup).
 */
let lookupDefault = 'full';

/**
 * From now on getDesktop() of this process uses only helpers whose verification is cached and
 * still valid: no probe, no task start. `false` restores full lookups.
 * @param {boolean} [on]
 */
export function useCachedHelperOnly(on = true) {
  lookupDefault = on ? 'cached' : 'full';
}

/**
 * One-shot data modes (`tcp`, `get`, `put`, `hash`) are each a gate process of their own. Once
 * the request is authorized (a confirmation needs the full lookup, so not before), they look
 * for the helper only to show a tray notice, which must never delay the data. They call this
 * then: from there on the lookups of this process never block (no synchronous PowerShell, no
 * helper task start). They use the client the confirmation connected, a helper whose
 * verification by another process is still valid, or else verify the records with a probe that
 * runs beside the data (at most one per 30 s on the machine), and the notice appears once it
 * answered. `false` restores full lookups.
 * @param {boolean} [on]
 */
export function useBackgroundHelperLookup(on = true) {
  lookupDefault = on ? 'background' : 'full';
}

/** The background lookup in flight in this process (shared by concurrent notices). */
let backgroundLookup = null;

// --- bringing a stopped helper back -----------------------------------------------------------
// The helper starts at logon. After a crash or the tray's "exit" it would stay down until the
// next logon, and with it screenshots, input and every confirmation. When no verified helper
// is found the gate asks the task scheduler to start it again (the task's "do not start a
// second instance" setting makes that harmless) and waits a moment for its rendezvous file.

const RESTART_FILE = 'desktop-restart.json';
const RESTART_WAIT_MS = 4000;
/** No new attempt this soon after one that brought a helper up / that did not. */
const RESTART_AGAIN_MS = 60000;
const RESTART_FAILED_AGAIN_MS = 600000;

function restartTask() {
  execFileSync(SYSTEM32('schtasks.exe'), ['/Run', '/TN', 'bunshin-desktop'], { windowsHide: true, timeout: 10000, stdio: 'ignore' });
}

let restartImpl = isWindows ? restartTask : null;
let restartWaitMs = RESTART_WAIT_MS;
let restartTried = false;

/**
 * Replace the command that starts the helper task (tests; also clears "already tried in this
 * process"). Pass nothing to restore the default (`schtasks /Run /TN bunshin-desktop` on
 * Windows, nothing elsewhere).
 * @param {(() => void)|null} [fn]
 * @param {{waitMs?:number}} [opts] how long to wait for a rendezvous file
 */
export function setHelperRestart(fn, { waitMs = RESTART_WAIT_MS } = {}) {
  restartImpl = fn || (isWindows ? restartTask : null);
  restartWaitMs = waitMs;
  restartTried = false;
}

/**
 * Start the helper task and wait for a verified helper. At most once per gate process, and
 * not at all shortly after another gate process tried: every `hello` is its own process, and
 * on a machine where nobody is logged in each of them would otherwise wait in vain.
 * @returns {Promise<object|null>} rendezvous record
 */
async function restartHelper() {
  if (restartTried || !restartImpl) return null;
  restartTried = true;
  const file = path.join(gateDir(), RESTART_FILE);
  const now = Date.now();
  let last = null;
  try {
    last = readJson(file, null);
  } catch { /* unreadable: try */ }
  const age = now - Number(last?.at);
  if (last && age >= 0 && age < (last.ok ? RESTART_AGAIN_MS : RESTART_FAILED_AGAIN_MS)) return null;
  const note = (ok) => {
    try {
      writeJsonAtomic(file, { at: now, ok });
    } catch { /* a gate without write access simply tries again next time */ }
  };
  note(false);
  try {
    restartImpl();
  } catch {
    lastProblem = 'the scheduled task bunshin-desktop could not be started (is a user logged in?)';
    return null;
  }
  const end = Date.now() + restartWaitMs;
  for (;;) {
    const info = findHelper();
    if (info) {
      note(true);
      return info;
    }
    if (Date.now() >= end) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!lastProblem) lastProblem = 'the scheduled task bunshin-desktop was started but no helper appeared (is a user logged in?)';
  return null;
}

/**
 * A connected client for the current helper, or null when none is running (or unsupported on
 * this OS). Lookups are cached for 30 s; a closed connection triggers a new lookup. When no
 * verified helper is found the helper task is started once (see restartHelper). While the
 * client is open it keeps its helper's cached verification fresh for other gate processes.
 * @param {{fresh?:boolean, cachedOnly?:boolean, background?:boolean}} [opts] cachedOnly: no
 *   probe and no task start, only a helper whose cached verification is valid; background: as
 *   cachedOnly, but records without one are probed without blocking. Either one `false` asks
 *   for a full lookup. Default: the process setting (useCachedHelperOnly /
 *   useBackgroundHelperLookup), else full.
 * @returns {Promise<DesktopClient|null>}
 */
export async function getDesktop({ fresh = false, cachedOnly, background } = {}) {
  if (!desktopSupported()) return null;
  const now = Date.now();
  if (!fresh && cache.client && !cache.client.closed) return cache.client;
  if (!fresh && !cache.client && now - cache.at < LOOKUP_CACHE_MS) return null;
  const mode = cachedOnly === true ? 'cached'
    : background === true ? 'background'
      : cachedOnly === false || background === false ? 'full' : lookupDefault;
  let info;
  if (mode === 'cached') {
    // Not remembered when nothing is found: a full lookup later in this process may find one.
    info = findHelper({ probe: false });
  } else if (mode === 'background') {
    // Not remembered either; concurrent notices of this process share one lookup.
    if (!backgroundLookup) backgroundLookup = findHelperInBackground().finally(() => { backgroundLookup = null; });
    info = await backgroundLookup;
    // Another caller of this process may have connected meanwhile.
    if (cache.client && !cache.client.closed) return cache.client;
  } else {
    cache = { at: now, client: null };
    info = findHelper() || await restartHelper();
  }
  if (!info) return null;
  const client = new DesktopClient(info);
  try {
    await client.connect();
  } catch (err) {
    if (mode !== 'background') lastProblem = `a helper is registered (pid ${info.pid}) but ${err.message.replace(/^Desktop helper /, '')}`;
    return null;
  }
  if (mode === 'background' && cache.client && !cache.client.closed) {
    // A concurrent background lookup of this process got there first: keep one connection.
    client.close();
    return cache.client;
  }
  cache = { at: now, client };
  keepVerificationFresh(client, Date.now());
  return client;
}

/**
 * Forget the cached helper and which records this process probed itself (tests; also ends a
 * desktop-session command in progress).
 */
export function resetDesktopCache() {
  try {
    cache.client?.close();
  } catch { /* ignore */ }
  cache = { at: 0, client: null };
  probedHere.clear();
}

/** gate.json, or null (missing or unreadable). */
function gateOrNull() {
  try {
    return loadGate({ optional: true }) || null;
  } catch {
    return null;
  }
}

/**
 * Helper state for hello/status/manage info: `{available, user, elevated, locked, sessionId,
 * version}`, or `{available:false, elevated, hint}` without a usable helper. `elevated` is true
 * when the verified helper says so or when the owner switched features.desktopElevated on (the
 * helper is then meant to run elevated; callers require `admin` for what an elevated helper can
 * do, so the switch counts even before the helper was restarted or while it is down). `hint`
 * (only where a helper can exist: Windows, or the test hook) is the text a desktop tool would
 * fail with (desktopUnavailableMessage), naming the cause the lookup saw.
 * @param {{timeoutMs?:number, machine?:string}} [opts] machine: the id named in the hint
 *   (default: gate.json machineId)
 */
export async function desktopInfo({ timeoutMs = 3000, machine } = {}) {
  const gate = gateOrNull();
  const switched = gate?.features?.desktopElevated === true;
  const unavailable = () => (desktopSupported()
    ? { available: false, elevated: switched, hint: desktopUnavailableMessage(machine || gate?.machineId || 'this machine') }
    : { available: false, elevated: switched });
  const client = await getDesktop();
  if (!client) return unavailable();
  try {
    const r = await client.call('ping', {}, { timeoutMs });
    return {
      available: true,
      user: r?.user ?? client.info.user ?? null,
      elevated: Boolean(r?.elevated ?? client.info.elevated) || switched,
      locked: Boolean(r?.locked),
      sessionId: r?.sessionId ?? client.info.sessionId ?? null,
      version: r?.version ?? client.info.version ?? null,
    };
  } catch (err) {
    lastProblem = `the helper (pid ${client.info.pid}) ${String(err?.message || err).replace(/^The desktop helper /, '')}`;
    return unavailable();
  }
}

/**
 * Whether the verified helper says it runs elevated (its `ping` reply alone, without the
 * desktopElevated switch that desktopInfo() adds), or null when that cannot be told (no
 * helper, no answer, a helper that does not report it).
 * @param {{timeoutMs?:number}} [opts]
 * @returns {Promise<boolean|null>}
 */
export async function helperElevated({ timeoutMs = 3000 } = {}) {
  try {
    const client = await getDesktop();
    if (!client) return null;
    const r = await client.call('ping', {}, { timeoutMs });
    return typeof r?.elevated === 'boolean' ? r.elevated : null;
  } catch {
    return null;
  }
}

/**
 * The error text used when a desktop tool needs the helper and none is usable. Names the
 * cause the last lookup saw (untrusted record, task could not be started, no connection).
 */
export function desktopUnavailableMessage(machine) {
  const base = `The desktop helper is not running on ${machine}`;
  return lastProblem ? `${base}: ${lastProblem}.` : `${base} (is a user logged in?)`;
}
