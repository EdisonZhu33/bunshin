// Finish hook of a detached job (DESIGN §5.4): `node job-finish.js <jobDir> [<exitCode>]`,
// started by the job's wrapper (the POSIX `sh` wrapper, `run.cmd` on Windows) after the command
// ended. It completes exit.json and, unless features.notify is off, shows a desktop
// notification. It always exits 0 and never changes the exit code the wrapper recorded.
//
// Only Node built-ins are imported at the top: a Windows job is created through WMI and does
// not have the gate's environment, so the BUNSHIN_* path variables saved in meta.json are put
// back before any bunshin module (which reads them to find the gate directory) is loaded.

import fs from 'node:fs';
import path from 'node:path';

/** Longest the hook may run: the wrapper process stays until it returns. */
const HARD_LIMIT_MS = 20000;

async function main() {
  const dir = process.argv[2];
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return;
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch { /* no meta.json: finishJob still records the exit code when the directory exists */ }
  // meta.json is written by the gate into its own (administrator-only) directory, like gate.json.
  if (meta && meta.env && typeof meta.env === 'object') {
    for (const [k, v] of Object.entries(meta.env)) if (/^BUNSHIN_[A-Z0-9_]+$/.test(k) && typeof v === 'string' && v) process.env[k] = v;
  }
  const { finishJob } = await import('./jobs.js');
  await finishJob(dir, process.argv[3]);
}

const timer = setTimeout(() => process.exit(0), HARD_LIMIT_MS);
timer.unref();
process.on('uncaughtException', () => process.exit(0));
process.on('unhandledRejection', () => process.exit(0));
main().catch(() => {}).finally(() => process.exit(0));
