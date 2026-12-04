// Test helper: point every bunshin path (and HOME / USERPROFILE) at a fresh temp dir so tests
// never touch the real home directory. Call before using any store function.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Create a temp tree and set process.env accordingly.
 * @param {string} [prefix]
 * @returns {{root:string, home:string, bhome:string, gate:string, broot:string, run:string, engine:string, authKeys:string, cleanup:()=>void, env:object}}
 */
export function setupTempEnv(prefix = 'bt-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const p = {
    root,
    home: path.join(root, 'h'),
    bhome: path.join(root, 'h', '.bunshin'),
    gate: path.join(root, 'gate'),
    broot: path.join(root, 'root'),
    run: path.join(root, 'run'),
    engine: path.join(root, 'engine'),
    authKeys: path.join(root, 'h', '.ssh', 'authorized_keys'),
  };
  fs.mkdirSync(p.home, { recursive: true });
  const env = {
    HOME: p.home,
    USERPROFILE: p.home,
    BUNSHIN_HOME: p.bhome,
    BUNSHIN_GATE_DIR: p.gate,
    BUNSHIN_ROOT: p.broot,
    BUNSHIN_RUN_DIR: p.run,
    BUNSHIN_ENGINE_DIR: p.engine,
    BUNSHIN_AUTHORIZED_KEYS: p.authKeys,
    // A finished job shows a desktop notification (notify-send / osascript): never on the
    // desktop of whoever runs the tests. A test of the notification sets its own program.
    BUNSHIN_JOB_NOTIFY_CMD: 'off',
  };
  Object.assign(process.env, env);
  // A suite started from an ssh session must behave like one started at the desk: the gate
  // takes SSH_CONNECTION as "started by sshd", and on Windows bunshin refuses to start ssh
  // from inside an ssh session.
  for (const k of ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY']) delete process.env[k];
  return { ...p, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
