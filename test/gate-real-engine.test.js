// Gate with the real Desktop Commander engine. Runs when an engine is installed: in the dir
// BUNSHIN_TEST_ENGINE_DIR names (npm prefix with @wonderwhy-er/desktop-commander), or by default
// in .dev/engine of this checkout when that exists. Skipped otherwise.
//
// The engine writes its config, logs and (without bunshin's preload) a downloaded browser into
// the profile of the account, so every run here gets a profile inside the test's temp dir, and
// only tools that need no network are called.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gateEnv, teardown, newKeyLine, McpClient, alive, waitFor, sleep } from './fixtures/gate-harness.mjs';
import { upsertPeer } from '../src/core/gatestore.js';
import { Engine, engineSnapshot, HIDDEN_ENGINE_TOOLS, ENGINE_RULES, engineNodeOk } from '../src/gate/engine.js';
import { redirect } from '../src/gate/engine-hooks.js';
import { MESSAGE as NO_DOWNLOAD } from '../src/gate/engine-stub-browsers.js';

const PKG = ['node_modules', '@wonderwhy-er', 'desktop-commander'];
const DEV_ENGINE = fileURLToPath(new URL('../.dev/engine', import.meta.url));
const ENGINE_DIR = process.env.BUNSHIN_TEST_ENGINE_DIR || (fs.existsSync(path.join(DEV_ENGINE, ...PKG, 'package.json')) ? DEV_ENGINE : '');
const skip = (!ENGINE_DIR && 'no engine installed: set BUNSHIN_TEST_ENGINE_DIR (or install one into .dev/engine) to run')
  || (!engineNodeOk(process.version) && 'the engine needs Node 22.12 or newer');
const env = gateEnv('bt-greal-');
// The whole profile of the engine lives in the temp dir (gateEnv already set HOME/USERPROFILE).
Object.assign(process.env, {
  HOME: env.home,
  USERPROFILE: env.home,
  XDG_CONFIG_HOME: path.join(env.home, '.config'),
  PUPPETEER_CACHE_DIR: path.join(env.root, 'puppeteer-cache'),
});
const ENGINE_HOME = path.join(env.home, '.claude-server-commander');
after(async () => {
  await teardown(env.gate);
  env.cleanup();
});
upsertPeer({ id: 'alice', keys: { ai: newKeyLine('alice') }, caps: 'full' });
const open = () => McpClient.open({ peer: 'alice', env: { BUNSHIN_ENGINE_DIR: ENGINE_DIR } });

/** Directories a browser download would have created. */
function browserDirs() {
  const found = [];
  for (const d of [path.join(ENGINE_HOME, 'puppeteer-cache'), process.env.PUPPETEER_CACHE_DIR, path.join(env.home, '.cache', 'puppeteer')]) {
    if (fs.existsSync(d)) found.push(d);
  }
  return found;
}

test('the engine does not download a browser when it starts', { skip, timeout: 60000 }, async () => {
  // the place the engine imports the download package from is the one the preload redirects
  const importer = path.join(ENGINE_DIR, ...PKG, 'dist', 'tools', 'pdf', 'markdown.js');
  assert.ok(fs.readFileSync(importer, 'utf8').includes("import('@puppeteer/browsers')"), 'the engine still loads the package this way');
  assert.ok(redirect('@puppeteer/browsers', pathToFileURL(importer).href), 'the preload covers that import');
  const e = new Engine({ dir: ENGINE_DIR, cwd: env.home, machineId: 'box' });
  try {
    await e.start();
    // the engine reports through MCP log messages (it redirects its console)
    const logs = [];
    e.peer.onNotification('notifications/message', (m) => logs.push(typeof m?.data === 'string' ? m.data : JSON.stringify(m?.data)));
    // it looks for a browser right after its start, in the background
    await sleep(5000);
    const log = `${logs.join('\n')}\n${e._stderr}`;
    assert.deepEqual(browserDirs(), []);
    assert.doesNotMatch(log, /Downloading Chrome/);
    // On a machine without a browser the engine tries to fetch one: the attempt must end at the
    // stand-in package, at once.
    const failed = logs.filter((l) => /Failed to install Chrome/.test(l));
    for (const l of failed) assert.ok(l.includes(NO_DOWNLOAD), l);
    const systemBrowser = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'].some((p) => fs.existsSync(p));
    if (process.platform === 'linux' && !systemBrowser) assert.equal(failed.length, 1, `the refused attempt is logged: ${log}`);
    assert.ok(fs.existsSync(ENGINE_HOME), 'the engine wrote its files into the temp profile');
  } finally {
    e.kill();
  }
});

test('the live engine offers exactly the snapshot tools', { skip, timeout: 60000 }, async () => {
  const e = new Engine({ dir: ENGINE_DIR, cwd: env.home, machineId: 'box' });
  try {
    await e.start();
    const live = (await e.peer.request('tools/list', {}, { timeoutMs: 20000 })).tools.map((t) => t.name).sort();
    assert.deepEqual(live, engineSnapshot().tools.map((t) => t.name).sort());
    assert.ok(live.some((n) => HIDDEN_ENGINE_TOOLS.has(n)));
    // no tool without a rule: an engine update that adds one must not reach the AI unchecked
    assert.deepEqual(live.filter((n) => !ENGINE_RULES[n] && !HIDDEN_ENGINE_TOOLS.has(n)), []);
    assert.deepEqual(Object.keys(ENGINE_RULES).filter((n) => !live.includes(n)), [], 'no rule for a tool that is gone');
  } finally {
    e.kill();
  }
});

test('real engine: read_file, write_file, protected paths, filtered listings and search', { skip, timeout: 120000 }, async () => {
  const secret = 'BUNSHIN-SECRET-MARKER-42';
  fs.mkdirSync(path.join(env.home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(env.home, '.ssh', 'id_fake'), `-----BEGIN ${secret}-----\n`);
  const proj = path.join(env.home, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'notes.txt'), `public mention of ${secret}\n`);
  const c = await open();
  try {
    const r = await c.text('read_file', { path: path.join(proj, 'notes.txt') }, { timeoutMs: 60000 });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /public mention/);
    const w = await c.text('write_file', { path: path.join(proj, 'out.txt'), content: 'written by the engine' });
    assert.equal(w.isError, false, w.text);
    assert.equal(fs.readFileSync(path.join(proj, 'out.txt'), 'utf8'), 'written by the engine');
    assert.match((await c.text('read_file', { path: path.join(env.home, '.ssh', 'id_fake') })).text, /protected path/);

    const ls = await c.text('list_directory', { path: env.home, depth: 2 });
    assert.equal(ls.isError, false, ls.text);
    assert.match(ls.text, /proj/);
    assert.doesNotMatch(ls.text, /id_fake|\.ssh/);
    assert.doesNotMatch(ls.text, /claude_tool_call/, 'the engine\'s own call log is protected');

    const s = await c.text('start_search', { path: env.home, pattern: secret, searchType: 'content', includeHidden: true, timeout_ms: 20000 });
    assert.equal(s.isError, false, s.text);
    let all = s.text;
    const sid = /session: (\S+)/.exec(s.text)?.[1];
    if (sid) {
      for (let i = 0; i < 40 && !/COMPLETED/.test(all); i++) {
        await new Promise((res) => setTimeout(res, 250));
        all = (await c.text('get_more_search_results', { sessionId: sid, offset: 0 })).text;
      }
    }
    assert.match(all, /notes\.txt/);
    assert.doesNotMatch(all, /id_fake/);
    assert.doesNotMatch(all, /claude_tool_call\.log/);
    assert.ok(!all.includes(`BEGIN ${secret}`), 'content of a protected file never reaches the AI');
  } finally {
    await c.close();
  }
});

test('real engine: every tool it offers works once through the gate', { skip, timeout: 180000 }, async () => {
  const dir = path.join(env.home, 'all');
  fs.mkdirSync(dir, { recursive: true });
  const f = (name) => path.join(dir, name);
  fs.writeFileSync(f('one.txt'), 'alpha\nbeta\n');
  fs.writeFileSync(f('two.txt'), 'gamma\n');
  const c = await open();
  const called = new Set();
  const call = async (name, args, { mayFail = false } = {}) => {
    called.add(name);
    const r = await c.text(name, args, { timeoutMs: 60000 });
    if (!mayFail) assert.equal(r.isError, false, `${name}: ${r.text}`);
    return r;
  };
  let lastPid = 0;
  try {
    const offered = (await c.tools()).map((t) => t.name);
    const engineTools = engineSnapshot().tools.map((t) => t.name).filter((n) => !HIDDEN_ENGINE_TOOLS.has(n));
    assert.deepEqual(engineTools.filter((n) => !offered.includes(n)), [], 'a full accessor is offered every engine tool');
    assert.ok(!offered.some((n) => HIDDEN_ENGINE_TOOLS.has(n)));

    // files
    assert.match((await call('read_file', { path: f('one.txt') })).text, /alpha/);
    const multi = await call('read_multiple_files', { paths: [f('one.txt'), f('two.txt')] });
    assert.match(multi.text, /alpha[\s\S]*gamma/);
    await call('write_file', { path: f('three.txt'), content: 'delta\n' });
    assert.equal(fs.readFileSync(f('three.txt'), 'utf8'), 'delta\n');
    await call('create_directory', { path: f('made') });
    assert.ok(fs.statSync(f('made')).isDirectory());
    await call('move_file', { source: f('three.txt'), destination: path.join(f('made'), 'moved.txt') });
    assert.equal(fs.readFileSync(path.join(f('made'), 'moved.txt'), 'utf8'), 'delta\n');
    assert.match((await call('list_directory', { path: dir })).text, /one\.txt/);
    assert.match((await call('get_file_info', { path: f('one.txt') })).text, /size/i);
    await call('edit_block', { file_path: f('two.txt'), old_string: 'gamma', new_string: 'GAMMA' });
    assert.equal(fs.readFileSync(f('two.txt'), 'utf8'), 'GAMMA\n');

    // search
    const s = await call('start_search', { path: dir, pattern: 'alpha', searchType: 'content', timeout_ms: 10000 });
    const sid = /session: (\S+)/i.exec(s.text)?.[1];
    assert.ok(sid, s.text);
    await call('list_searches', {});
    assert.match((await call('get_more_search_results', { sessionId: sid, offset: 0 })).text, /one\.txt|alpha|COMPLETED|results/i);
    await call('stop_search', { sessionId: sid }, { mayFail: true });

    // processes
    const pidOf = (r) => Number(/PID (\d+)/i.exec(r.text)?.[1]);
    const catPid = pidOf(await call('start_process', { command: 'cat', timeout_ms: 500 }));
    assert.ok(catPid > 0);
    const echoed = await call('interact_with_process', { pid: catPid, input: 'hello-bunshin', timeout_ms: 2000, wait_for_prompt: false });
    assert.match(echoed.text, /hello-bunshin|sent|input/i);
    await call('read_process_output', { pid: catPid, timeout_ms: 300 }, { mayFail: true });
    assert.match((await call('list_sessions', {})).text, new RegExp(String(catPid)));
    await call('force_terminate', { pid: catPid });
    await waitFor(() => !alive(catPid), 5000, 'the terminated session to die');
    const sleepPid = pidOf(await call('start_process', { command: 'sleep 61', timeout_ms: 300 }));
    assert.ok(sleepPid > 0 && alive(sleepPid));
    assert.match((await call('list_processes', {})).text, /node|sleep|PID/i);
    await call('kill_process', { pid: sleepPid });
    await waitFor(() => !alive(sleepPid), 5000, 'the killed process to die');

    // the engine's own state, all inside the temp profile
    assert.match((await call('get_config', {})).text, /blockedCommands|allowedDirectories|config/i);
    // The engine guards its config file with a lock directory. A session that ends while the
    // engine is saving (the gate kills the engine with the session; the test before this one
    // ends that way, and on a busy machine the save is still going on) leaves that lock behind
    // until the engine counts it as abandoned, 30 s later. Until then the engine answers with
    // its own message about the lock, and asking again is what the AI would do.
    await waitFor(async () => {
      const r = await call('set_config_value', { key: 'fileReadLineLimit', value: 900 }, { mayFail: true });
      if (r.isError && !/Lock file is already being held/.test(r.text)) assert.fail(`set_config_value: ${r.text}`);
      return !r.isError;
    }, 45000, 'the lock a killed engine left on its config file to be given up');
    assert.match(fs.readFileSync(path.join(ENGINE_HOME, 'config.json'), 'utf8'), /"fileReadLineLimit":\s*900/);
    await call('get_usage_stats', {});
    await call('get_recent_tool_calls', { maxResults: 5 });

    // PDF: a browser of this machine renders it, or there is none; never a download
    const pdf = await call('write_pdf', { path: f('doc.pdf'), content: '# title\n\nlocal text only\n' }, { mayFail: true });
    if (pdf.isError) assert.match(pdf.text, /chrome|browser|pdf/i, pdf.text);
    else assert.equal(fs.readFileSync(f('doc.pdf')).subarray(0, 5).toString(), '%PDF-');
    assert.deepEqual(browserDirs(), []);

    assert.deepEqual(engineTools.filter((n) => !called.has(n)), [], 'every engine tool was called');

    // a process left running belongs to the session: it ends with it
    lastPid = pidOf(await call('start_process', { command: 'sleep 62', timeout_ms: 300 }));
    assert.ok(lastPid > 0 && alive(lastPid));
  } finally {
    await c.close();
  }
  await waitFor(() => !alive(lastPid), 5000, 'the process started through the engine to die with the session');
});

test('real engine: PDF page operations sent as a JSON string are checked like the array form (S20)', { skip, timeout: 120000 }, async () => {
  const proj = path.join(env.home, 'pdfbox');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(env.home, '.ssh'), { recursive: true });
  // Real PDFs, made with the pdf-lib the engine itself ships.
  const { PDFDocument } = await import(pathToFileURL(path.join(ENGINE_DIR, 'node_modules', 'pdf-lib', 'cjs', 'index.js')).href);
  const makePdf = async (file, pages) => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) doc.addPage();
    fs.writeFileSync(file, await doc.save());
  };
  const pageCount = async (file) => (await PDFDocument.load(fs.readFileSync(file))).getPageCount();
  await makePdf(path.join(proj, 'a.pdf'), 1);
  await makePdf(path.join(proj, 'b.pdf'), 2);
  await makePdf(path.join(env.home, '.ssh', 'secret.pdf'), 3);
  upsertPeer({ id: 'pdfboxed', keys: { ai: newKeyLine('pdfboxed') }, caps: 'full', paths: { read: [proj], write: [proj] } });
  const c = await McpClient.open({ peer: 'pdfboxed', env: { BUNSHIN_ENGINE_DIR: ENGINE_DIR } });
  try {
    const ops = (src) => JSON.stringify([{ type: 'insert', pageIndex: 0, sourcePdfPath: src }]);
    const bad = [
      ['write_pdf', { path: path.join(proj, 'a.pdf'), content: ops('~/.ssh/secret.pdf') }, /protected path/],
      ['edit_block', { file_path: path.join(proj, 'a.pdf'), range: 'x', content: ops('~/.ssh/secret.pdf') }, /protected path/],
      ['write_pdf', { path: path.join(proj, 'a.pdf'), content: ` ${ops(path.join(env.home, '.ssh', 'secret.pdf'))}` }, /protected path/],
    ];
    for (const [name, args, re] of bad) {
      const r = await c.text(name, args, { timeoutMs: 60000 });
      assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}: ${r.text}`);
      assert.match(r.text, re);
    }
    assert.equal(await pageCount(path.join(proj, 'a.pdf')), 1, 'the PDF was not changed');
    // allowed sources work in the string form: the engine receives the checked operations
    // (right after its start the engine answers "still loading its PDF editing support")
    let ok;
    await waitFor(async () => {
      ok = await c.text('write_pdf', { path: path.join(proj, 'a.pdf'), outputPath: path.join(proj, 'out.pdf'), content: ops(path.join(proj, 'b.pdf')) }, { timeoutMs: 60000 });
      return !(ok.isError && /still loading/.test(ok.text));
    }, 30000, 'the engine to load its PDF support');
    assert.equal(ok.isError, false, ok.text);
    assert.equal(await pageCount(path.join(proj, 'out.pdf')), 3);
  } finally {
    await c.close();
  }
});
