// The engine tool snapshot is shown to AIs for every machine: it must be host-independent
// (no container mounts, paths, user or host names of the machine that generated it).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { leaks, sanitizeTools } from '../engine/snapshot.mjs';

const SNAP = fileURLToPath(new URL('../engine/dc-tools-0.3.4.json', import.meta.url));

test('the committed snapshot carries no host-specific guidance', () => {
  const text = fs.readFileSync(SNAP, 'utf8');
  const snap = JSON.parse(text);
  assert.equal(snap.serverInfo.version, '0.3.4');
  assert.equal(snap.tools.length, 25);
  assert.doesNotMatch(text, /🐳|Running on |Container: |mount (locations|points)|Verified mounts/);
  assert.doesNotMatch(text, /\/home\/[a-z]|C:\\\\Users\\\\[A-Za-z]/);
  const sp = snap.tools.find((t) => t.name === 'start_process');
  assert.match(sp.description, /Runs on the selected machine with its default shell/);
});

test('sanitizeTools removes OS and container guidance, keeps the rest', () => {
  const head = 'Absolute paths are the most reliable because they do not depend on the current working directory. Paths are automatically normalized regardless of slash direction.';
  const tools = [
    {
      name: 'start_process',
      description: 'Start a process.\n    \n    Running on Linux (Docker). Default shell: /bin/bash.\n\n🐳 DOCKER CONTAINER ENVIRONMENT DETECTED:\n- /home/alice (read-write)\nContainer: box1\n    \nLINUX-SPECIFIC NOTES:\n- apt\n    \n    Examples:\n    • start_process("ls")',
      inputSchema: { type: 'object' },
    },
    {
      name: 'read_file',
      description: `Read a file.\n    ${head}\n\n🐳 DOCKER: Verified mounts for persistent file operations: /home/alice.\nFiles outside verified mounts may not persist. Relative paths depend on the current working directory, and more.`,
      inputSchema: { type: 'object' },
    },
    { name: 'stop_search', description: 'Stop a search.', inputSchema: { type: 'object' } },
  ];
  const out = sanitizeTools(tools);
  assert.doesNotMatch(out[0].description, /Docker|alice|box1|LINUX-SPECIFIC/);
  assert.match(out[0].description, /^Start a process\.\n {4}\n {4}Runs on the selected machine[^\n]*\n {4}\n {4}Examples:\n/);
  assert.equal(out[1].description, `Read a file.\n    ${head} Relative paths depend on the current working directory, and more.`);
  assert.equal(out[2].description, 'Stop a search.');
  assert.match(tools[0].description, /Docker/, 'input not mutated');
});

test('the leak check looks for paths and host forms, not for bare words', () => {
  // A maintainer called root, on a host called server, working in .../app with a temp home
  // whose last segment is "node": every one of those words is ordinary description text.
  const who = { home: '/tmp/bunshin-snapshot-ab12/node', cwd: '/srv/work/app', host: 'server', user: 'root' };
  const prose = JSON.stringify({ d: 'List files from the root directory. The user runs a server; node and app are common words. See node.js docs; ask root@localhost.' });
  assert.deepEqual(leaks(prose, who), []);
  assert.deepEqual(leaks(fs.readFileSync(SNAP, 'utf8'), who), [], 'the committed snapshot passes for such a maintainer');
  assert.deepEqual(leaks(fs.readFileSync(SNAP, 'utf8'), { home: '/tmp/x-home', cwd: '/tmp/x-cwd', host: 'node', user: 'dev' }), []);

  // real leaks are still found
  assert.deepEqual(leaks('config in /tmp/bunshin-snapshot-ab12/node/.cfg', who), [who.home]);
  assert.deepEqual(leaks('cwd is /srv/work/app here', who), [who.cwd]);
  assert.deepEqual(leaks('the cwd is /srv/work/app.', who), [who.cwd], 'a full stop after the path');
  assert.deepEqual(leaks('/srv/work/apple and /srv/work/app.old', who), [], 'a longer name is another path');
  assert.deepEqual(leaks('files under /home/root/data', who), ['root']);
  assert.deepEqual(leaks('files under /home/rooty/data', who), []);
  assert.deepEqual(leaks(JSON.stringify('C:\\Users\\dev\\Desktop'), { user: 'dev', host: 'box' }), ['dev']);
  assert.deepEqual(leaks(JSON.stringify('C:\\work\\repo'), { cwd: 'C:\\work\\repo', user: 'dev', host: 'box' }), ['C:\\work\\repo']);
  assert.deepEqual(leaks('ssh root@server now', who), ['root', 'server']);
  assert.deepEqual(leaks('open http://server/x', who), ['server']);
  assert.deepEqual(leaks('host gpu1.example.com answered', { user: 'alice', host: 'gpu1.example.com' }), ['gpu1.example.com']);
  assert.deepEqual(leaks('🐳 DOCKER', who), ['container guidance']);
});
