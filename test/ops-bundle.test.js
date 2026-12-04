import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { tgzList, REPO } from './fixtures/ops-helpers.mjs';
import { makeBundle, extractBundle, installApp, rollbackApp, readAppVersion, findRootWith } from '../src/ops/bundle.js';
import { ENGINE, VERSION } from '../src/core/version.js';

const env = setupTempEnv('bt-ops-bundle-');
after(() => env.cleanup());

function fakeApp(dir, version = '9.9.9') {
  const w = (rel, text = 'x') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  w('bin/bunshin.mjs', '// launcher');
  w('package.json', JSON.stringify({ name: 'bunshin', version }));
  w('src/core/version.js', `export const VERSION = '${version}';\nexport const ENGINE = Object.freeze({ pkg: '@wonderwhy-er/desktop-commander', version: '0.3.5' });\n`);
  w('src/test/nested-test-dir-is-kept.js');
  w('src/node_modules/dep/index.js');
  w('docs/test-notes.md');
  w('.gitignore', 'node_modules/\n');
  w('.git/config');
  w('.dev/engine/big.bin');
  w('test/a.test.js');
  w('node_modules/x/index.js');
  return dir;
}

test('makeBundle leaves out .git .dev test node_modules', () => {
  const app = fakeApp(path.join(env.root, 'app1'));
  const out = path.join(env.root, 'out', 'b.tgz');
  const r = makeBundle(out, { srcDir: app });
  assert.equal(r.file, out);
  assert.ok(r.size > 0);
  assert.match(r.sha256, /^[0-9a-f]{64}$/);
  const names = tgzList(out).map((n) => n.replace(/\/$/, ''));
  const top = `bunshin-${VERSION}`;
  assert.ok(names.includes(`${top}/bin/bunshin.mjs`));
  assert.ok(names.includes(`${top}/package.json`));
  assert.ok(names.includes(`${top}/.gitignore`));
  assert.ok(names.includes(`${top}/docs/test-notes.md`));
  assert.ok(names.includes(`${top}/src/test/nested-test-dir-is-kept.js`), 'only the top-level test/ is excluded');
  for (const bad of ['.git', '.dev', 'test', 'node_modules']) {
    assert.ok(!names.some((n) => n === `${top}/${bad}` || n.startsWith(`${top}/${bad}/`)), `${bad} must not be in the bundle`);
  }
  assert.ok(!names.some((n) => n.includes('/node_modules/')), 'nested node_modules are excluded too');
  assert.ok(names.every((n) => n === top || n.startsWith(`${top}/`)), 'single top directory');
  assert.ok(!fs.readdirSync(path.dirname(out)).some((n) => n.endsWith('.tmp')));
});

test('makeBundle of the running app (the repo) has the code but no tests', () => {
  const out = path.join(env.root, 'repo.tgz');
  makeBundle(out);
  const names = tgzList(out);
  const top = `bunshin-${VERSION}`;
  // The engine manifest and lockfile travel with the app: `engine install` on the target is
  // `npm ci` against exactly these two files.
  for (const f of ['bin/bunshin.mjs', 'src/core/platform.js', 'src/ops/bundle.js', 'install/install.sh', 'package.json', 'src/cli/help.js', `engine/package-${ENGINE.version}.json`, `engine/package-lock-${ENGINE.version}.json`]) {
    assert.ok(names.includes(`${top}/${f}`), f);
  }
  assert.ok(!names.some((n) => n.startsWith(`${top}/test/`) || n.startsWith(`${top}/.dev/`) || n.startsWith(`${top}/.git/`)));
  if (fs.existsSync(path.join(REPO, '.dev'))) assert.ok(!names.some((n) => n.includes('desktop-commander')));
});

test('makeBundle refuses a directory that is not an app', () => {
  fs.mkdirSync(path.join(env.root, 'empty'), { recursive: true });
  assert.throws(() => makeBundle(path.join(env.root, 'x.tgz'), { srcDir: path.join(env.root, 'empty') }), /Not a bunshin app/);
});

test('extractBundle finds the app root and versions; installApp keeps app.prev; rollback swaps', () => {
  const v1 = makeBundle(path.join(env.root, 'v1.tgz'), { srcDir: fakeApp(path.join(env.root, 'src-v1'), '1.0.0') });
  const v2 = makeBundle(path.join(env.root, 'v2.tgz'), { srcDir: fakeApp(path.join(env.root, 'src-v2'), '2.0.0') });
  const x1 = extractBundle(v1.file, path.join(env.root, 'x1'));
  assert.equal(x1.version, '1.0.0');
  assert.equal(x1.engineVersion, '0.3.5');
  assert.ok(fs.existsSync(path.join(x1.appRoot, 'bin', 'bunshin.mjs')));
  const root = path.join(env.root, 'install-root');
  const a = installApp(x1.appRoot, { root });
  assert.equal(a.prev, null);
  assert.equal(readAppVersion(path.join(root, 'app')).version, '1.0.0');
  const x2 = extractBundle(v2.file, path.join(env.root, 'x2'));
  const b = installApp(x2.appRoot, { root });
  assert.equal(b.prev, path.join(root, 'app.prev'));
  assert.equal(readAppVersion(path.join(root, 'app')).version, '2.0.0');
  assert.equal(readAppVersion(path.join(root, 'app.prev')).version, '1.0.0');
  assert.ok(!fs.existsSync(path.join(root, 'app.new')));
  const r = rollbackApp({ root });
  assert.equal(r.version, '1.0.0');
  assert.equal(readAppVersion(path.join(root, 'app.prev')).version, '2.0.0');
});

test('extractBundle rejects a tarball without the app', () => {
  const d = path.join(env.root, 'notapp');
  fs.mkdirSync(path.join(d, 'x'), { recursive: true });
  fs.writeFileSync(path.join(d, 'x', 'readme.txt'), 'hi');
  const tgz = path.join(env.root, 'notapp.tgz');
  fs.writeFileSync(tgz, '');
  const { spawnSync } = process.getBuiltinModule('node:child_process');
  assert.equal(spawnSync('tar', ['-czf', tgz, '-C', d, '.']).status, 0);
  assert.throws(() => extractBundle(tgz, path.join(env.root, 'notapp-x')), /not a bunshin bundle/);
  assert.equal(findRootWith(path.join(env.root, 'notapp-x'), 'bin/bunshin.mjs'), null);
});
