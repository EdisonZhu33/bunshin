#!/usr/bin/env node
// Regenerate engine/dc-tools-<version>.json from an installed engine (maintainers only):
//   node engine/snapshot.mjs [<engine dir>]        (default: BUNSHIN_ENGINE_DIR or ROOT/engine)
//
// The engine builds two parts of its tool descriptions from the machine it runs on:
//   - OS_GUIDANCE in start_process: "Running on <OS>. Default shell: ...", container type, mount
//     points, container name and OS-specific notes;
//   - PATH_GUIDANCE in the file tools: container mount lists.
// The snapshot is shown to AIs for every machine (and must not carry the generating host's
// paths or names), so both are replaced with neutral text. The engine runs with a throwaway
// HOME and working directory, so its config holds nothing of the maintainer's.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const PATH_HEAD = 'Absolute paths are the most reliable because they do not depend on the current working directory. Paths are automatically normalized regardless of slash direction.';
const PATH_TAIL = ' Relative paths depend on the current working directory';
const OS_NEUTRAL = 'Runs on the selected machine with its default shell (Windows: PowerShell; Linux/macOS: usually bash). Read the machine\'s notes (notes_get, or the machines tool) for OS-specific conventions.';
const EXAMPLES = /\n[ \t]*\n[ \t]*Examples:/;

/**
 * Replace host-specific parts of the engine's tool descriptions (see the header).
 * @param {{name:string, description?:string}[]} tools
 * @returns {object[]} sanitized deep copies
 */
export function sanitizeTools(tools) {
  return tools.map((t0) => {
    const t = structuredClone(t0);
    let d = String(t.description ?? '');
    // PATH_GUIDANCE: drop the container mount paragraphs between the fixed head and tail.
    d = d.split(PATH_HEAD).map((part, i) => {
      if (i === 0) return part;
      const end = part.indexOf(PATH_TAIL);
      return end > 0 ? part.slice(end) : part;
    }).join(PATH_HEAD);
    // OS_GUIDANCE: from "Running on" up to the blank line before "Examples:".
    const start = d.indexOf('Running on ');
    if (start >= 0) {
      const m = EXAMPLES.exec(d.slice(start));
      if (!m) throw new Error(`${t.name}: cannot find the end of the OS guidance`);
      d = d.slice(0, start) + OS_NEUTRAL + d.slice(start + m.index);
    }
    t.description = d;
    return t;
  });
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Characters that continue a file or host name (a match must not end in the middle of one). */
const NAME_CHARS = 'A-Za-z0-9._-';

/**
 * Details of the generating host that must never appear in a snapshot. `text` is the JSON text
 * of the snapshot.
 *
 * Only path- and host-shaped forms count: the home and working directory as whole paths, the
 * user name as a profile directory (`/home/<user>`, `/Users/<user>`, `\Users\<user>`) or in
 * `<user>@<host>`, the host name after `@` or `//` (or anywhere when it is a dotted name).
 * A bare word does not: the descriptions legitimately say "root directory", "the user",
 * "server", "node" and "app", and a maintainer called root on a host called server would
 * otherwise never be able to regenerate the snapshot.
 * @param {string} text
 * @param {{home?:string, cwd?:string, host?:string, user?:string}} [o]
 * @returns {string[]} what was found (empty: nothing leaked)
 */
export function leaks(text, { home, cwd, host = os.hostname(), user = os.userInfo().username } = {}) {
  const found = [];
  // The match must end where the name ends: not before a further name character, but a full
  // stop that ends a sentence is no part of the name.
  const end = '(?![A-Za-z0-9_-])(?!\\.[A-Za-z0-9_-])';
  // A backslash in a path is written twice in JSON text.
  const spellings = (p) => [...new Set([p, p.replace(/\\/g, '\\\\')])];
  for (const p of [home, cwd].filter((x) => x && x.length > 2)) {
    if (spellings(p).some((f) => new RegExp(escapeRe(f) + end).test(text))) found.push(p);
  }
  if (user) {
    const u = escapeRe(user);
    const h = host ? escapeRe(host) : '';
    const profile = new RegExp(`[/\\\\]+(?:home|Users)[/\\\\]+${u}${end}`);
    const login = h ? new RegExp(`(?<![${NAME_CHARS}])${u}@${h}${end}`) : null;
    if (profile.test(text) || login?.test(text)) found.push(user);
  }
  if (host && host.length > 2) {
    const h = escapeRe(host);
    const shaped = new RegExp(`(?:@|//)${h}${end}`);
    const dotted = host.includes('.') ? new RegExp(`(?<![${NAME_CHARS}])${h}${end}`) : null;
    if (shaped.test(text) || dotted?.test(text)) found.push(host);
  }
  if (/🐳|\bmount(ed|s)? (locations|points)|Container: /i.test(text)) found.push('container guidance');
  return [...new Set(found)];
}

async function main() {
  const { engineDir } = await import('../src/core/platform.js');
  const { ENGINE } = await import('../src/core/version.js');
  const dir = path.resolve(process.argv[2] || engineDir());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-snapshot-'));
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, APPDATA: path.join(tmp, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(tmp, 'AppData', 'Local') };
  const { spawnEngine } = await import('../src/gate/engine.js');
  const { engineEnv } = await import('../src/gate/engine.js');
  const { JsonRpcPeer } = await import('../src/core/mcp.js');
  const { killTree } = await import('../src/gate/jobs.js');
  const child = spawnEngine({ dir, cwd: tmp, env: engineEnv(env) });
  child.stderr.resume();
  const peer = new JsonRpcPeer(child.stdout, child.stdin);
  try {
    const init = await peer.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bunshin-snapshot', version: '0' } }, { timeoutMs: 30000 });
    peer.notify('notifications/initialized');
    const list = await peer.request('tools/list', {}, { timeoutMs: 30000 });
    if (init?.serverInfo?.version !== ENGINE.version) throw new Error(`engine in ${dir} is ${init?.serverInfo?.version}, expected ${ENGINE.version}`);
    const snap = { serverInfo: init.serverInfo, instructions: init.instructions, tools: sanitizeTools(list.tools || []) };
    const text = JSON.stringify(snap, null, 1) + '\n';
    const bad = leaks(text, { home: tmp, cwd: process.cwd() });
    if (bad.length) throw new Error(`snapshot still contains host details: ${bad.join(', ')}`);
    const out = path.join(HERE, `dc-tools-${ENGINE.version}.json`);
    fs.writeFileSync(out, text);
    process.stdout.write(`${out}: ${snap.tools.length} tools\n`);
  } finally {
    peer.close();
    killTree(child.pid);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`snapshot: ${err.message}\n`);
    process.exit(1);
  });
}
