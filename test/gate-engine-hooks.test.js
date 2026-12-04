// The engine preload (engine-watchdog.js + engine-hooks.js): Desktop Commander's own import of
// `@puppeteer/browsers` gets bunshin's stub, so the engine cannot download a browser at runtime;
// every other importer keeps the real package.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ENGINE_WATCHDOG, engineCommand, engineEnv } from '../src/gate/engine.js';
import { redirect, resolve, resolveSync } from '../src/gate/engine-hooks.js';
import * as stub from '../src/gate/engine-stub-browsers.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-ghooks-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const MESSAGE = 'bunshin: the engine may not download a browser at runtime. Install Chrome, Chromium or Edge on this machine to render PDFs.';

// What a probe prints: which package it got and what the download entry points do.
const PROBE = `
const m = await import('@puppeteer/browsers');
const out = { real: m.REAL === true, chrome: m.Browser?.CHROME, platform: typeof m.detectBrowserPlatform === 'function' ? m.detectBrowserPlatform() : null };
for (const fn of ['resolveBuildId', 'install', 'canDownload']) {
  try {
    out[fn] = 'resolved: ' + JSON.stringify(await m[fn]({}));
  } catch (err) {
    out[fn] = err.message;
  }
}
try {
  const sub = await import('@puppeteer/browsers/internal.js');
  out.sub = sub.REAL === true ? 'real' : 'stub';
} catch (err) {
  out.sub = 'error: ' + err.code;
}
console.log(JSON.stringify(out));
`;

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const nm = path.join(root, 'node_modules');
// A stand-in for the real package: it would "download".
write(path.join(nm, '@puppeteer', 'browsers', 'package.json'), JSON.stringify({ name: '@puppeteer/browsers', version: '0.0.0', type: 'module', exports: { '.': './index.js', './internal.js': './internal.js' } }));
write(path.join(nm, '@puppeteer', 'browsers', 'index.js'), `
export const REAL = true;
export const Browser = { CHROME: 'chrome' };
export const detectBrowserPlatform = () => 'real-platform';
export const resolveBuildId = async () => 'REAL-BUILD';
export const install = async () => 'REAL-INSTALL';
export const canDownload = async () => true;
`);
write(path.join(nm, '@puppeteer', 'browsers', 'internal.js'), 'export const REAL = true;\n');
const enginePkg = path.join(nm, '@wonderwhy-er', 'desktop-commander');
write(path.join(enginePkg, 'package.json'), JSON.stringify({ name: '@wonderwhy-er/desktop-commander', version: '0.3.4', type: 'module' }));
const engineProbe = path.join(enginePkg, 'dist', 'tools', 'pdf', 'probe.js');
write(engineProbe, PROBE);
// puppeteer nested under the engine package is not the engine's own code
const nestedProbe = path.join(enginePkg, 'node_modules', 'puppeteer-core', 'lib', 'probe.js');
write(path.join(enginePkg, 'node_modules', 'puppeteer-core', 'package.json'), JSON.stringify({ name: 'puppeteer-core', version: '0.0.0', type: 'module' }));
write(nestedProbe, PROBE);
const otherProbe = path.join(nm, 'puppeteer-core', 'lib', 'probe.js');
write(path.join(nm, 'puppeteer-core', 'package.json'), JSON.stringify({ name: 'puppeteer-core', version: '0.0.0', type: 'module' }));
write(otherProbe, PROBE);

/** Run a probe as the engine is run: `node --import <watchdog> <file>` with this test as parent. */
function runProbe(file, { preload = true, env = {} } = {}) {
  const args = preload ? ['--import', pathToFileURL(ENGINE_WATCHDOG).href, file] : [file];
  return new Promise((resolveP, reject) => {
    execFile(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, timeout: 30000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${err.message}\n${stderr}`));
      try {
        resolveP({ ...JSON.parse(stdout.trim().split('\n').pop()), stderr });
      } catch (e) {
        reject(new Error(`unexpected probe output: ${stdout}\n${stderr}\n${e.message}`));
      }
    });
  });
}

test('the engine command preloads the watchdog that registers the hook', () => {
  const { args } = engineCommand(path.join(root));
  assert.deepEqual(args.slice(0, 2), ['--import', pathToFileURL(ENGINE_WATCHDOG).href]);
  assert.match(fs.readFileSync(ENGINE_WATCHDOG, 'utf8'), /registerHooks/);
  // The hook is the protection. The engine passes its environment on to the commands it starts,
  // so a download switch there would break the user's own `npm install puppeteer`.
  assert.equal(engineEnv({}).PUPPETEER_SKIP_DOWNLOAD, undefined);
  assert.equal(engineEnv({ PUPPETEER_SKIP_DOWNLOAD: '0' }).PUPPETEER_SKIP_DOWNLOAD, '0', 'the user\'s own setting is passed on unchanged');
});

test('the watchdog kills the engine tree with taskkill by absolute path (no cwd hijack)', () => {
  const src = fs.readFileSync(ENGINE_WATCHDOG, 'utf8');
  assert.doesNotMatch(src, /(?:execFileSync|execFile|spawnSync|spawn)\(\s*['"`][A-Za-z0-9_.-]+['"`]/, 'no bare-name spawn');
  assert.match(src, /spawnSync\(taskkillExe\(\)/);
  assert.match(src, /path\.win32\.join\(root, 'System32', 'taskkill\.exe'\)/);
});

test('the engine\'s own code gets the stub: every download entry point is refused', async () => {
  const r = await runProbe(engineProbe);
  assert.equal(r.real, false, 'the real package was not loaded');
  assert.equal(r.chrome, 'chrome');
  assert.equal(r.platform, process.platform);
  for (const fn of ['resolveBuildId', 'install', 'canDownload']) assert.equal(r[fn], MESSAGE, fn);
  assert.equal(r.sub, 'stub', 'sub-paths of the package are redirected too');
});

test('everything else keeps the real package', async () => {
  for (const file of [otherProbe, nestedProbe]) {
    const r = await runProbe(file);
    assert.equal(r.real, true, file);
    assert.equal(r.platform, 'real-platform');
    assert.equal(r.resolveBuildId, 'resolved: "REAL-BUILD"');
    assert.equal(r.install, 'resolved: "REAL-INSTALL"');
    assert.equal(r.sub, 'real');
  }
  // without the preload the engine's code would have downloaded
  const bare = await runProbe(engineProbe, { preload: false });
  assert.equal(bare.real, true);
  assert.equal(bare.install, 'resolved: "REAL-INSTALL"');
});

test('hook logic: which imports are redirected', async () => {
  const dist = pathToFileURL(path.join(enginePkg, 'dist', 'tools', 'pdf', 'markdown.js')).href;
  const hit = redirect('@puppeteer/browsers', dist);
  assert.equal(hit.shortCircuit, true);
  assert.equal(hit.format, 'module');
  assert.match(hit.url, /^file:.*\/src\/gate\/engine-stub-browsers\.js$/);
  assert.ok(redirect('@puppeteer/browsers/lib/esm/main.js', dist));
  assert.equal(redirect('@puppeteer/browsers-extra', dist), null);
  assert.equal(redirect('puppeteer', dist), null);
  assert.equal(redirect('@puppeteer/browsers', pathToFileURL(nestedProbe).href), null);
  assert.equal(redirect('@puppeteer/browsers', undefined), null);
  assert.equal(redirect('@puppeteer/browsers', 'https://example.com/@wonderwhy-er/desktop-commander/dist/x.js'), null);
  // a Windows install path is a file URL with the same shape
  assert.ok(redirect('@puppeteer/browsers', 'file:///C:/ProgramData/bunshin/engine/node_modules/@wonderwhy-er/desktop-commander/dist/tools/pdf/markdown.js'));
  // both hook flavors (registerHooks and module.register) share the rule and fall through otherwise
  const next = (s) => ({ url: `next:${s}` });
  assert.equal(resolveSync('@puppeteer/browsers', { parentURL: dist }, next).url, hit.url);
  assert.equal(resolveSync('node:fs', { parentURL: dist }, next).url, 'next:node:fs');
  assert.equal((await resolve('@puppeteer/browsers', { parentURL: dist }, next)).url, hit.url);
  assert.equal((await resolve('x', {}, async (s) => ({ url: `next:${s}` }))).url, 'next:x');
});

test('the stub: shape and message', async () => {
  assert.equal(stub.MESSAGE, MESSAGE);
  assert.deepEqual({ ...stub.Browser }, { CHROME: 'chrome' });
  assert.equal(stub.detectBrowserPlatform(), process.platform);
  for (const fn of [stub.resolveBuildId, stub.install, stub.canDownload, stub.default.install]) {
    await assert.rejects(fn(), (err) => err.message === MESSAGE && !/\n/.test(err.stack));
  }
});

test('the preload loads when neither hook API exists (an old Node) and never throws', async () => {
  // Simulate the old Node by hiding both functions before the watchdog is imported.
  const pre = path.join(root, 'hide-hooks.mjs');
  write(pre, "import m from 'node:module';\nm.registerHooks = undefined;\nm.register = undefined;\n");
  const probe = path.join(root, 'plain.mjs');
  write(probe, "console.log(JSON.stringify({ ok: true }));\n");
  const out = await new Promise((resolveP, reject) => {
    execFile(process.execPath, ['--import', pathToFileURL(pre).href, '--import', pathToFileURL(ENGINE_WATCHDOG).href, probe], { cwd: root, timeout: 30000 }, (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolveP(stdout)));
  });
  assert.deepEqual(JSON.parse(out), { ok: true });
});

test('Node without registerHooks: the module.register path redirects the same import', async (t) => {
  const nodeModule = await import('node:module');
  if (typeof nodeModule.register !== 'function') return t.skip('this Node has no module.register');
  const pre = path.join(root, 'hide-sync-hooks.mjs');
  write(pre, "import m from 'node:module';\nm.registerHooks = undefined;\n");
  const out = await new Promise((resolveP, reject) => {
    execFile(process.execPath, ['--import', pathToFileURL(pre).href, '--import', pathToFileURL(ENGINE_WATCHDOG).href, engineProbe], { cwd: root, timeout: 30000 }, (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolveP(stdout)));
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.equal(r.real, false);
  assert.equal(r.install, MESSAGE);
});
