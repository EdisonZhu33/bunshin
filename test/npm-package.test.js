import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const root = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const npmPkg = JSON.parse(fs.readFileSync(new URL('../packages/npm/package.json', import.meta.url), 'utf8'));
const bin = new URL('../packages/npm/bin/bunshin-mcp.mjs', import.meta.url);

test('npm package bunshin-mcp follows the app version', () => {
  assert.equal(npmPkg.name, 'bunshin-mcp');
  assert.equal(npmPkg.version, root.version);
  assert.equal(npmPkg.mcpName, 'io.github.EdisonZhu33/bunshin');
  assert.ok(fs.existsSync(bin));
});

test('bunshin-mcp prints help and its version, rejects unknown commands', () => {
  const help = spawnSync(process.execPath, [bin.pathname, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /npx bunshin-mcp install/);
  const v = spawnSync(process.execPath, [bin.pathname, '--version'], { encoding: 'utf8' });
  assert.equal(v.stdout.trim(), root.version);
  const bad = spawnSync(process.execPath, [bin.pathname, 'nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
});
