import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { VERSION } from '../src/core/version.js';
import { compareVersions, latestRelease } from '../src/ops/release.js';
import { updateSelf } from '../src/ops/update.js';

test('release precedence follows SemVer, including numeric prerelease identifiers', () => {
  const versions = ['0.1.0-alpha', '0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.10', '0.1.0-rc', '0.1.0', '0.2.0'];
  for (const [i, version] of versions.entries()) {
    assert.equal(compareVersions(version, version + '+build.7'), 0);
    for (const later of versions.slice(i + 1)) {
      assert.ok(compareVersions(version, later) < 0);
      assert.ok(compareVersions(later, version) > 0);
    }
  }
  for (const invalid of ['1', '1.2.3-beta.01', '1.2.3-', '01.2.3']) assert.throws(() => compareVersions(invalid, VERSION));
});

test('redirected release manifest, corrupt download, current and older versions', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-release-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  fs.mkdirSync(app);
  const pkg = JSON.stringify({ name: 'bunshin', version: VERSION });
  fs.writeFileSync(path.join(app, 'package.json'), pkg);
  let version = '99.0.0'; // always newer than the running VERSION
  let asset = { size: 3, sha256: crypto.createHash('sha256').update('yes').digest('hex') };
  let downloads = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/channel/latest.json') res.writeHead(302, { Location: '/cdn/manifest' }).end();
    else if (req.url === '/cdn/manifest') res.end(JSON.stringify({ version, assets: { 'bunshin.tgz': asset } }));
    else if (req.url === '/channel/bunshin.tgz') { downloads++; res.end('bad'); }
    else res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/channel/`;
  const previousUrl = process.env.BUNSHIN_UPDATE_URL;
  process.env.BUNSHIN_UPDATE_URL = base + 'latest.json';
  t.after(() => {
    if (previousUrl === undefined) delete process.env.BUNSHIN_UPDATE_URL;
    else process.env.BUNSHIN_UPDATE_URL = previousUrl;
  });
  assert.deepEqual(await latestRelease(), { version, ...asset, url: base + 'bunshin.tgz' });
  await assert.rejects(updateSelf({ root, os: 'posix' }), /SHA-256 mismatch/);
  assert.equal(downloads, 1);
  for (version of [VERSION, '0.0.9']) {
    assert.equal((await updateSelf({ root, os: 'posix' })).unchanged, true);
    assert.equal(downloads, 1);
  }
  assert.deepEqual(fs.readdirSync(root), ['app']);
  assert.equal(fs.readFileSync(path.join(app, 'package.json'), 'utf8'), pkg);
  asset = { size: 3, sha256: 'invalid' };
  await assert.rejects(latestRelease(), /Invalid release manifest/);
});
