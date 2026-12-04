// NEW-bare-exe-cwd-hijack (round 4, all groups): on Windows a bare program name is looked up in
// the current directory before PATH (libuv search_path, like CreateProcess), and the gate's
// current directory is the account's profile folder, which a peer with write access can write
// to. Every program bunshin starts is named by absolute path; the fallbacks for programs outside
// %SystemRoot% (ssh.exe, ssh-keygen.exe, ssh-keyscan.exe, tar.exe) search absolute PATH entries.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { windowsPathLookup, windowsSystemExe } from '../src/core/platform.js';
import { windowsSystemExe as fromPolicy } from '../src/core/policy.js';

const SRC = new URL('../src/', import.meta.url);

function jsFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...jsFiles(p));
    else if (/\.(m?js)$/.test(e.name)) out.push(p);
  }
  return out;
}

// Spawns of a bare name that only run off Windows (POSIX branches), by file.
const POSIX_ONLY = {
  'gate/jobs.js': ["spawnSync('ps'"],
};

test('no source file outside the UI starts a program by bare name (except POSIX-only branches)', () => {
  const root = new URL('.', SRC).pathname;
  const files = jsFiles(root).filter((f) => !path.relative(root, f).startsWith(`ui${path.sep}`));
  assert.ok(files.length > 40, 'scanned the tree');
  const bad = [];
  for (const f of files) {
    const rel = path.relative(root, f).split(path.sep).join('/');
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/(?<![\w$])(?:execFileSync|execFile|spawnSync|spawn|exec)\(\s*['"`]([A-Za-z0-9_.-]+)['"`]/g)) {
      if ((POSIX_ONLY[rel] || []).some((ok) => m[0].startsWith(ok))) continue;
      bad.push(`${rel}: ${m[0]}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('windowsSystemExe lives in platform.js and is the same function policy.js exports', () => {
  assert.equal(fromPolicy, windowsSystemExe);
  assert.equal(windowsSystemExe(['System32', 'whoami.exe'], { SystemRoot: 'C:\\WINDOWS' }), 'C:\\WINDOWS\\System32\\whoami.exe');
  assert.equal(windowsSystemExe(['System32', 'icacls.exe'], { SystemRoot: '.' }), 'C:\\Windows\\System32\\icacls.exe');
  const platform = fs.readFileSync(new URL('core/platform.js', SRC), 'utf8');
  assert.match(platform, /execFileSync\(windowsSystemExe\(\['System32', 'whoami\.exe'\]\)/);
  for (const f of ['core/keys.js', 'core/authkeys.js']) {
    assert.match(fs.readFileSync(new URL(f, SRC), 'utf8'), /spawnSync\(windowsSystemExe\(\['System32', 'icacls\.exe'\]\)/, f);
  }
  assert.match(fs.readFileSync(new URL('gate/jobs.js', SRC), 'utf8'), /spawnSync\(systemExe\('System32', 'taskkill\.exe'\)/);
});

test('windowsPathLookup: only absolute PATH entries, first match wins, null when absent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-pathlookup-'));
  try {
    // path.win32.join on this POSIX test machine gives backslash paths that do not exist here, so
    // the lookup is exercised through entries that are relative (always skipped) or absent.
    assert.equal(windowsPathLookup('ssh.exe', { Path: '.;bin;;"relative"' }), null, 'relative entries are never searched');
    assert.equal(windowsPathLookup('ssh.exe', {}), null);
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(dir, 'tool-x.exe'), '');
      assert.equal(windowsPathLookup('tool-x.exe', { Path: `.;${dir}` }), path.win32.join(dir, 'tool-x.exe'));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
