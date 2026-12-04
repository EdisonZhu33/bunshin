// System status (DESIGN §5.7): host, uptime, CPU load, memory, disks, NVIDIA GPUs, desktop
// helper state, versions and warnings (disk almost full, jobs that may not survive a logout,
// large job logs, leftovers of an earlier version).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { isWindows, osName, windowsSystemExe } from '../core/platform.js';
import { VERSION } from '../core/version.js';
import { engineInfo } from './engine.js';
import { desktopInfo } from './desktop-client.js';
import { gatePaths } from '../core/gatestore.js';
import { findExecutable, logindUserState } from './jobs.js';

const GB = 1024 ** 3;
const PSEUDO_FS = /^(tmpfs|devtmpfs|overlay|squashfs|proc|sysfs|udev|none|efivarfs|cgroup2?|shm|ramfs|devfs|map |autofs)/i;

function run(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

const round1 = (n) => Math.round(n * 10) / 10;

/**
 * Parse `df -kP` output into disks: home, root and mounts >= 10 GB (max 8, deduplicated).
 * @param {string} text
 * @param {{home?:string}} [opts]
 */
export function parseDf(text, { home = os.homedir(), isDir = dirExists } = {}) {
  const rows = [];
  for (const line of String(text || '').split('\n').slice(1)) {
    const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const [, fsName, total, , avail, , mount] = m;
    if (Number(total) > 0) rows.push({ fs: fsName, mount, totalKB: Number(total), freeKB: Number(avail) });
  }
  // Home and root count whatever they are (a container root is overlay); other mounts must be
  // real filesystems on directories (not file bind mounts) of at least 10 GB.
  const containing = (p) => rows.filter((r) => p === r.mount || p.startsWith(r.mount.endsWith('/') ? r.mount : r.mount + '/'))
    .sort((a, b) => b.mount.length - a.mount.length)[0];
  const picked = [];
  const add = (r) => {
    if (r && !picked.some((x) => x.mount === r.mount || (x.fs === r.fs && x.fs.startsWith('/dev/')))) picked.push(r);
  };
  add(containing(home));
  add(rows.find((r) => r.mount === '/'));
  const big = rows.filter((x) => !PSEUDO_FS.test(x.fs) && x.totalKB * 1024 >= 10 * GB && isDir(x.mount));
  for (const r of big.sort((a, b) => b.totalKB - a.totalKB)) add(r);
  return picked.slice(0, 8).map((r) => toDisk(r.mount, r.totalKB * 1024, r.freeKB * 1024));
}

function dirExists(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function toDisk(mount, totalBytes, freeBytes) {
  const usedPct = totalBytes > 0 ? Math.round(((totalBytes - freeBytes) / totalBytes) * 1000) / 10 : 0;
  return { mount, totalGB: round1(totalBytes / GB), freeGB: round1(freeBytes / GB), usedPct };
}

async function disksPosix() {
  const out = await run('df', ['-kP'], 10000);
  return out ? parseDf(out) : [];
}

async function disksWindows() {
  const ps = windowsSystemExe(['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe']);
  const cmd = "Get-CimInstance Win32_LogicalDisk -Filter DriveType=3 | Select-Object DeviceID,Size,FreeSpace | ConvertTo-Json -Compress";
  const out = await run(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], 15000);
  if (!out) return [];
  try {
    let list = JSON.parse(out.trim());
    if (!Array.isArray(list)) list = [list];
    return list.filter((d) => d && Number(d.Size) > 0).map((d) => toDisk(`${d.DeviceID}\\`, Number(d.Size), Number(d.FreeSpace)));
  } catch {
    return [];
  }
}

/**
 * Parse `nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu
 * --format=csv,noheader,nounits` output.
 * @param {string} text
 */
export function parseNvidiaSmi(text) {
  const num = (s) => {
    const n = Number(String(s).trim());
    return Number.isFinite(n) ? n : null;
  };
  return String(text || '').split(/\r?\n/).filter((l) => l.trim()).map((l) => {
    const p = l.split(',').map((x) => x.trim());
    return { index: num(p[0]), name: p[1] || '', util: num(p[2]), memUsedMB: num(p[3]), memTotalMB: num(p[4]), tempC: num(p[5]) };
  }).filter((g) => g.index !== null);
}

async function gpus() {
  let exe = findExecutable('nvidia-smi');
  if (!exe && isWindows) {
    exe = windowsSystemExe(['System32', 'nvidia-smi.exe']);
  }
  if (!exe) return [];
  const out = await run(exe, ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'], 5000);
  return out ? parseNvidiaSmi(out) : [];
}

/** Warnings for disks >= 95 % used or < 20 GB free. */
export function diskWarnings(disks) {
  return disks.filter((d) => d.usedPct >= 95 || d.freeGB < 20).map((d) => `disk ${d.mount} almost full (${d.freeGB} GB free)`);
}

/**
 * Total size of the files under `dir` (symbolic links are not followed). Stops after
 * `maxEntries` entries so a huge tree cannot stall a status call; `truncated` says so.
 * @param {string} dir
 * @param {{maxEntries?:number}} [opts]
 * @returns {{bytes:number, truncated:boolean, exists:boolean}}
 */
export function dirSize(dir, { maxEntries = 50000 } = {}) {
  let bytes = 0;
  let seen = 0;
  let truncated = false;
  let exists = false;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
      if (d === dir) exists = true;
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > maxEntries) {
        truncated = true;
        stack.length = 0;
        break;
      }
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        try {
          bytes += fs.statSync(p).size;
        } catch { /* gone meanwhile */ }
      }
    }
  }
  return { bytes, truncated, exists };
}

function sizeText(bytes, truncated) {
  const mb = bytes / 1024 ** 2;
  const t = mb >= 1024 ? `${round1(mb / 1024)} GB` : `${Math.max(1, Math.round(mb))} MB`;
  return truncated ? `more than ${t}` : t;
}

/**
 * Warning when logind kills this user's processes at logout and lingering is off: detached
 * jobs then end with the user's last session. null when there is nothing to warn about.
 * @param {{killProcesses:boolean|null, linger:boolean|null}|null} state see logindStateFrom (jobs.js)
 */
export function logindWarning(state) {
  if (!state || state.killProcesses !== true || state.linger === true) return null;
  return 'jobs may be killed when the last session of this user ends (systemd-logind KillUserProcesses=yes or KillOnlyUsers lists this user); enable lingering with `loginctl enable-linger`';
}

/**
 * Warning when the job logs take more than 1 GB, else null. It says what is removed on its own
 * and how to free the space now: no tool deletes a job, and the log of a running job, or of a
 * job younger than the keep time, stays until then.
 */
export function jobsSizeWarning(size, dir) {
  if (!size || !(size.bytes > GB)) return null;
  return `job logs use ${sizeText(size.bytes, size.truncated)} in ${dir}; ${jobKeepText()}, a running job keeps its whole log; `
    + `to free the space now, end jobs that are no longer needed with job_stop and delete the directories of jobs that are not running from ${dir} on the machine`;
}

function jobKeepText() {
  const raw = process.env.BUNSHIN_JOB_KEEP_DAYS;
  const days = raw === undefined || raw.trim() === '' || Number.isNaN(Number(raw)) ? 14 : Number(raw);
  return days > 0
    ? `finished jobs and jobs whose process is gone are removed after ${days} days`
    : 'jobs are never removed (BUNSHIN_JOB_KEEP_DAYS=0)';
}

/**
 * Warning about a browser the engine of an earlier version downloaded (it no longer downloads
 * one, CONTRACTS §B.1), else null. Nothing deletes it: that is the owner's decision.
 */
export function puppeteerLeftoverWarning(size, dir) {
  if (!size || !size.exists) return null;
  return `${dir} (${sizeText(size.bytes, size.truncated)}) holds a browser the engine of an earlier bunshin version downloaded; bunshin no longer uses it and it can be deleted`;
}

/** Warnings that are not about disks: job survival, job log size, leftover downloads. */
function housekeepingWarnings() {
  const out = [];
  const add = (fn) => {
    try {
      const w = fn();
      if (w) out.push(w);
    } catch { /* a warning is never worth failing the status */ }
  };
  add(() => logindWarning(logindUserState()));
  add(() => {
    const dir = gatePaths().jobs;
    return jobsSizeWarning(dirSize(dir), dir);
  });
  add(() => {
    // Only the engine's own download directory: ~/.cache/puppeteer is puppeteer's shared default
    // cache, which other programs on the machine may use, so it is not ours to call removable.
    const dir = path.join(os.homedir(), '.claude-server-commander', 'puppeteer-cache');
    return puppeteerLeftoverWarning(dirSize(dir), dir);
  });
  return out;
}

/**
 * Full status object (DESIGN §5.7).
 * @param {{gate:object}} opts gate.json
 * @returns {Promise<object>}
 */
export async function systemStatus({ gate }) {
  const [disks, gpuList, desktop] = await Promise.all([
    isWindows ? disksWindows() : disksPosix(),
    gpus(),
    desktopInfo(),
  ]);
  return {
    ok: true,
    machineId: gate.machineId,
    os: osName,
    hostname: os.hostname(),
    uptimeSec: Math.round(os.uptime()),
    time: new Date().toISOString(),
    cpu: { count: os.cpus().length, load1: isWindows ? null : Math.round(os.loadavg()[0] * 100) / 100 },
    mem: { totalMB: Math.round(os.totalmem() / 1048576), freeMB: Math.round(os.freemem() / 1048576) },
    disks,
    gpus: gpuList,
    desktop: { available: Boolean(desktop.available), locked: desktop.available ? Boolean(desktop.locked) : null },
    version: VERSION,
    engineVersion: engineInfo().version,
    warnings: [...diskWarnings(disks), ...housekeepingWarnings()],
  };
}
