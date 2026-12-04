// What bunshin records about an installed engine (CONTRACTS §O, §J.2): the pinned manifest and
// lockfile shipped with the app, the marker file `<engineDir>/bunshin-engine.json`, and the
// places in the account's profile where the engine keeps its own state.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appDir } from '../core/platform.js';
import { ENGINE } from '../core/version.js';

/** Marker written into the engine directory after a successful install. */
export const ENGINE_MARKER = 'bunshin-engine.json';

/**
 * Where Desktop Commander keeps its own state, relative to the home directory of the account
 * that runs it: the configuration, the log of every tool call with its arguments
 * (`claude_tool_call.log*`, `tool-history.jsonl`) and its log directory. `installEngine`
 * records which of them did not exist before the first install; uninstall removes only those
 * (someone may use Desktop Commander on their own on the same account).
 */
export const ENGINE_STATE_PATHS = Object.freeze(['.claude-server-commander', '.claude-server-commander-logs']);

/** Absolute candidate state paths for `home` (default: this account's home directory). */
export function engineStateCandidates(home = os.homedir()) {
  return ENGINE_STATE_PATHS.map((rel) => path.join(home, rel));
}

/** The manifest and lockfile shipped for the pinned engine version. */
export function enginePinFiles(app = appDir(), version = ENGINE.version) {
  return {
    manifest: path.join(app, 'engine', `package-${version}.json`),
    lock: path.join(app, 'engine', `package-lock-${version}.json`),
  };
}

/** sha256 (hex) of the shipped lockfile, or null when this build has none. */
export function shippedLockSha256(app = appDir(), version = ENGINE.version) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(enginePinFiles(app, version).lock)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * The marker of an engine directory, or null when missing or unreadable.
 * @param {string} dir
 * @returns {{version?:string, lockSha256?:string|null, installed?:string, stateCreated?:string[]}|null}
 */
export function readEngineMarker(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, ENGINE_MARKER), 'utf8'));
    return m && typeof m === 'object' && !Array.isArray(m) ? m : null;
  } catch {
    return null;
  }
}

/** Write the marker into `dir`. */
export function writeEngineMarker(dir, { version, lockSha256, stateCreated }) {
  const marker = { version, lockSha256: lockSha256 || null, installed: new Date().toISOString(), stateCreated: Array.isArray(stateCreated) ? stateCreated : [] };
  fs.writeFileSync(path.join(dir, ENGINE_MARKER), JSON.stringify(marker, null, 2) + '\n', { mode: 0o644 });
  return marker;
}

/** True when the engine in `dir` was installed from the lockfile this app ships. */
export function enginePinned(dir) {
  const sha = shippedLockSha256();
  const have = readEngineMarker(dir)?.lockSha256;
  return Boolean(sha && typeof have === 'string' && have === sha);
}
