import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { VERSION } from '../../src/core/version.js';
import { appAssets, describe, dist, linuxName, manifest, publicRepo } from './assets.mjs';

const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' } } });
const { assets, version } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
if (version !== VERSION) throw new Error('Manifest version mismatch');
const names = Object.keys(assets).sort();
for (const name of names) {
  const actual = describe(name);
  if (actual.sha256 !== assets[name].sha256 || actual.size !== assets[name].size) throw new Error(`Asset changed: ${name}`);
}
for (const name of [...appAssets, linuxName + '.tar.gz']) {
  if (!names.includes(name)) throw new Error(`Missing release asset: ${name}`);
}
const hasWindows = names.some(n => n.toLowerCase().endsWith('.exe'));
const tag = 'v' + VERSION;
const title = 'bunshin ' + VERSION;
const files = [...names, 'latest.json'].map(name => path.join(dist, name));
// Published as a normal release marked latest: GitHub leaves prereleases out of
// releases/latest, which the installers' default base and the update channel use. The
// version itself (0.1.0-beta.N) says it is a beta.
console.log(`${publicRepo} · ${tag} · latest\n${files.join('\n')}`);
if (!hasWindows) console.error('Windows installer pending');
if (!values['dry-run']) {
  if (!hasWindows) throw new Error('Register the Windows installer before publishing');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-release-'));
  try {
    const notes = path.join(tmp, 'notes.txt');
    fs.writeFileSync(notes, `${title}\nClosed beta. Download the offline installer for your platform.\n`);
    execFileSync('gh', ['release', 'create', tag, '--repo', publicRepo, '--latest', '--title', title, '--notes-file', notes, ...files], { stdio: 'inherit' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
