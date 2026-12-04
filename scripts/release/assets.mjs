import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../../src/core/version.js';
import { sha256File } from '../../src/ops/bundle.js';
import { acquireLock } from '../../src/ops/lockfile.js';

export const repo = fileURLToPath(new URL('../../', import.meta.url));
export const dist = path.resolve(repo, 'dist', 'release', VERSION);
export const manifest = path.join(dist, 'latest.json');
export const linuxName = `bunshin-${VERSION}-linux-x64`;
export const appAssets = ['bunshin.tgz', 'install.sh', 'install.ps1', 'uninstall.ps1'];
export const publicRepo = 'EdisonZhu33/bunshin';

export function describe(name) {
  if (name !== path.basename(name) || !/^[a-z\d][\w.-]*$/i.test(name) || name === 'latest.json') throw new Error(`Invalid asset name: ${name}`);
  const file = path.join(dist, name);
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${name}`);
  return { sha256: sha256File(file), size: stat.size };
}

export function register(names) {
  const lock = acquireLock(path.join(dist, 'manifest.lock'));
  if (!lock.release) throw new Error('Another builder is updating latest.json. Retry registration.');
  const tmp = manifest + '.' + process.pid;
  try {
    const data = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) :
      { version: VERSION, published: new Date().toISOString(), assets: {} };
    if (data.version !== VERSION) throw new Error('Manifest version mismatch');
    for (const name of names) data.assets[name] = describe(name);
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, manifest);
  } finally {
    fs.rmSync(tmp, { force: true });
    lock.release();
  }
}
