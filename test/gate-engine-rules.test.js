// Argument rules of engine tools, enforced by the gate before the engine is called (fake engine):
// read_file isUrl and directories, edit_block needing read, and the PDF rule (write_pdf, and
// write_file / edit_block on a PDF, need `run`; every declared path is checked and forwarded
// as the checked absolute path).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gateEnv, teardown, newKeyLine, McpClient } from './fixtures/gate-harness.mjs';
import { upsertPeer } from '../src/core/gatestore.js';
import {
  ENGINE_RULES, PDF_RUN_REASON, URL_REFUSAL, engineCallCaps, enginePathArgs, enginePdfCall, engineRefusal, engineToolDefs, isPdfTarget,
} from '../src/gate/engine.js';
import { toolCaps } from '../src/gate/mcp-session.js';

const env = gateEnv('bt-grules-');
after(async () => {
  await teardown(env.gate);
  env.cleanup();
});

const peer = (id, caps, extra = {}) => upsertPeer({ id, keys: { ai: newKeyLine(id) }, caps, ...extra });
const proj = path.join(env.work, 'proj');
const outside = path.join(env.work, 'outside');
fs.mkdirSync(path.join(proj, 'sub'), { recursive: true });
fs.mkdirSync(outside, { recursive: true });
fs.mkdirSync(path.join(env.home, '.ssh'), { recursive: true });
fs.writeFileSync(path.join(proj, 'a.txt'), 'line one\n');
fs.writeFileSync(path.join(proj, 'real.pdf'), '%PDF-1.7 fake\n');
fs.writeFileSync(path.join(outside, 'o.pdf'), '%PDF-1.7 outside\n');
fs.writeFileSync(path.join(env.home, '.ssh', 'secret.pdf'), '%PDF-1.7 secret\n');
fs.symlinkSync(path.join(proj, 'real.pdf'), path.join(proj, 'link.txt'));
// a dangling link: the engine follows it by hand and writes a PDF at its target (S2)
fs.symlinkSync(path.join(proj, 'new.pdf'), path.join(proj, 'dang.txt'));

peer('full', 'full');
peer('reader', 'readonly');
peer('norun', { read: 'auto', write: 'auto', run: 'deny' });
peer('wonly', { write: 'auto' });
peer('boxed', 'full', { paths: { read: [proj], write: [proj] } });

let logSeq = 0;
/** Open a session whose fake engine logs what it receives; `sent()` lists the tools/call arguments. */
async function session(id) {
  const log = path.join(env.root, `engine-${logSeq++}.log`);
  const c = await McpClient.open({ peer: id, env: { FAKE_ENGINE_LOG: log } });
  c.sent = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.method === 'tools/call').map((m) => m.params) : []);
  return c;
}

test('read_file isUrl is refused and not offered (S4, S24)', async () => {
  const c = await session('reader');
  for (const args of [
    { path: 'http://127.0.0.1:8080/x', isUrl: true },
    { path: 'HTTP://127.0.0.1/../../.ssh/secret.pdf', isUrl: true },
    { path: path.join(proj, 'a.txt'), isUrl: 'yes' },
    { path: path.join(proj, 'a.txt'), isUrl: 1 },
  ]) {
    const r = await c.text('read_file', args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.equal(r.text, 'read_file isUrl is disabled in bunshin; fetch the URL with run (curl) or on your own machine.');
  }
  // isUrl false or absent is an ordinary file read
  assert.equal((await c.text('read_file', { path: path.join(proj, 'a.txt'), isUrl: false })).text, 'line one\n');
  const listed = (await c.tools()).find((t) => t.name === 'read_file');
  assert.ok(listed.inputSchema.properties.path);
  assert.equal('isUrl' in listed.inputSchema.properties, false, 'the schema the gate lists has no isUrl');
  await c.close();
  assert.equal(c.sent().length, 1, 'no refused call reached the engine');
  assert.equal(URL_REFUSAL, engineRefusal('read_file', { path: 'x', isUrl: true }));
  assert.equal(engineRefusal('read_file', { path: 'x' }), null);
  // the static definitions (what the gateway shows the AI) agree
  const def = engineToolDefs().find((t) => t.name === 'read_file');
  assert.equal('isUrl' in def.inputSchema.properties, false);
  assert.doesNotMatch(def.description, /isUrl|from URLs|files and URLs/);
  assert.match(def.description, /Read contents from files\./);
  assert.match(engineToolDefs().find((t) => t.name === 'write_pdf').description, /\[bunshin\] PDF rendering runs a browser on this machine and needs the run capability in addition to write\.$/);
});

test('read_file / read_multiple_files refuse a directory (S3)', async () => {
  const c = await session('reader');
  const d = await c.text('read_file', { path: env.home });
  assert.equal(d.isError, true);
  assert.match(d.text, /is a directory; read_file reads files\. Use list_directory to list it\./);
  assert.ok(d.text.startsWith(env.home));
  const m = await c.text('read_multiple_files', { paths: [path.join(proj, 'a.txt'), path.join(proj, 'sub'), proj] });
  assert.equal(m.isError, true);
  assert.match(m.text, new RegExp(`^${path.join(proj, 'sub').replace(/[.\\/]/g, '\\$&')} is a directory`), 'names the entry');
  // a link to a directory is a directory too
  fs.symlinkSync(path.join(proj, 'sub'), path.join(proj, 'sub-link'));
  assert.match((await c.text('read_file', { path: path.join(proj, 'sub-link') })).text, /is a directory/);
  // a protected directory is refused by the path rule, without saying whether it exists
  assert.match((await c.text('read_file', { path: path.join(env.home, '.ssh') })).text, /protected path/);
  // files, and files that do not exist, go to the engine
  assert.equal((await c.text('read_multiple_files', { paths: [path.join(proj, 'a.txt'), path.join(proj, 'missing.txt')] })).isError, false);
  await c.close();
  const sent = c.sent();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].arguments.paths, [path.join(proj, 'a.txt'), path.join(proj, 'missing.txt')]);
});

test('edit_block needs read as well as write, on the same path (S5)', async () => {
  assert.deepEqual(ENGINE_RULES.edit_block.caps, ['write', 'read']);
  const w = await session('wonly');
  const r = await w.text('edit_block', { file_path: path.join(proj, 'a.txt'), old_string: 'guess', new_string: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.text, /Permission denied on box: read is not granted to wonly/);
  assert.ok(!(await w.tools()).some((t) => t.name === 'edit_block'), 'not listed for a write-only accessor');
  assert.ok((await w.tools()).some((t) => t.name === 'write_file'));
  await w.close();
  assert.equal(w.sent().length, 0);
  // write allowed on the path, read limited to another place
  peer('split', { read: 'auto', write: 'auto' }, { paths: { read: [outside], write: [proj] } });
  const s = await session('split');
  assert.match((await s.text('edit_block', { file_path: path.join(proj, 'a.txt'), old_string: 'a', new_string: 'b' })).text, /outside the read paths allowed for split/);
  await s.close();
  assert.equal(s.sent().length, 0);
  const ok = await session('norun');
  const e = await ok.text('edit_block', { file_path: '~/notes.txt', old_string: 'a', new_string: 'b' });
  assert.equal(e.isError, false, e.text);
  await ok.close();
  assert.equal(ok.sent()[0].arguments.file_path, path.join(env.home, 'notes.txt'));
});

test('PDF rule: write_pdf, and write_file / edit_block on a PDF, need run (S1, S2, S20)', async () => {
  const c = await session('norun');
  const refused = async (name, args) => {
    const r = await c.text(name, args);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(r.text, /Permission denied on box: run is not granted to norun/);
    assert.ok(r.text.endsWith(`${PDF_RUN_REASON}.`), r.text);
  };
  await refused('write_pdf', { path: path.join(proj, 'new.pdf'), content: '# hi' });
  await refused('write_pdf', { path: path.join(proj, 'not-even-pdf.txt'), content: '# hi' });
  await refused('write_file', { path: path.join(proj, 'x.pdf'), content: '# hi' });
  for (const target of ['x.pdf', 'X.PDF', 'link.txt']) {
    await refused('edit_block', { file_path: path.join(proj, target), range: 'x', content: [] });
    await refused('edit_block', { file_path: path.join(proj, target), old_string: 'a', new_string: 'b' });
  }
  await refused('write_file', { path: path.join(proj, 'link.txt'), content: 'through the link' });
  await refused('write_file', { path: path.join(proj, 'dang.txt'), content: '# through a dangling link' });
  // a declared PDF output makes it a PDF call whatever the input is called
  await refused('edit_block', { file_path: path.join(proj, 'a.txt'), range: 'x', content: [], options: { outputPath: path.join(proj, 'out.pdf') } });
  // ordinary files are not affected
  assert.equal((await c.text('write_file', { path: path.join(proj, 'x.pdf.txt'), content: 'text' })).isError, false);
  assert.equal((await c.text('edit_block', { file_path: path.join(proj, 'a.txt'), old_string: 'a', new_string: 'b' })).isError, false);
  const names = (await c.tools()).map((t) => t.name);
  assert.ok(!names.includes('write_pdf') && names.includes('write_file') && names.includes('edit_block'));
  await c.close();
  assert.deepEqual(c.sent().map((p) => p.name), ['write_file', 'edit_block'], 'no PDF call reached the engine');
});

test('PDF rule: which paths count as a PDF (normalized path, real path)', () => {
  const w = { os: 'windows' };
  for (const p of ['C:\\x\\a.pdf', 'C:\\x\\a.PDF', 'C:\\x\\a.pdf.', 'C:\\x\\a.pdf...', 'C:\\x\\a.pdf ', 'C:\\x\\a.pdf::$DATA', 'C:\\x\\a.pdf:stream', 'c:/x/a.pdf', '\\\\?\\C:\\x\\a.pdf.']) {
    assert.equal(isPdfTarget(p, w), true, p);
    assert.equal(enginePdfCall('write_file', { path: p }, w), true, p);
    assert.deepEqual(engineCallCaps('edit_block', { file_path: p }, w), ['write', 'read', 'run', 'admin'], p);
  }
  for (const p of ['C:\\x\\a.pdf.txt', 'C:\\x\\a.pdfx', 'C:\\x\\pdf', 'C:\\x.pdf\\a.txt', '', null, 7]) assert.equal(isPdfTarget(p, w), false, String(p));
  assert.equal(isPdfTarget(path.join(proj, 'link.txt')), true, 'a link to a PDF');
  assert.equal(isPdfTarget(path.join(proj, 'dang.txt')), true, 'a dangling link to a PDF that does not exist yet');
  assert.deepEqual(engineCallCaps('write_file', { path: path.join(proj, 'dang.txt') }), ['write', 'run']);
  assert.equal(isPdfTarget(path.join(proj, 'a.txt')), false);
  assert.equal(isPdfTarget('~/doc.PDF'), true);
  // capabilities, per call
  const l = { os: 'linux' };
  assert.deepEqual(engineCallCaps('write_pdf', { path: 'a.pdf', content: '# x' }, l), ['write', 'run']);
  assert.deepEqual(engineCallCaps('write_pdf', {}, l), ['write', 'run']);
  assert.deepEqual(engineCallCaps('write_pdf', { path: 'a.pdf', content: [] }, l), ['write', 'run', 'read'], 'editing an existing PDF reads it');
  // the engine parses a JSON string itself (S20): the same operations, the same capabilities
  assert.deepEqual(engineCallCaps('write_pdf', { path: 'a.pdf', content: '  [{"type":"delete","pageIndexes":[0]}]' }, l), ['write', 'run', 'read']);
  assert.deepEqual(engineCallCaps('write_pdf', { path: 'a.pdf', content: '[not json' }, l), ['write', 'run'], 'text that only starts with [ is markdown');
  assert.deepEqual(engineCallCaps('write_pdf', { path: 'a.pdf', content: '"[{}]"' }, l), ['write', 'run'], 'a JSON string is markdown to the engine');
  assert.deepEqual(engineCallCaps('write_pdf', { path: 'a.pdf', content: '# x', options: { basedir: '/srv' } }, l), ['write', 'run', 'read']);
  assert.deepEqual(engineCallCaps('write_file', { path: 'a.txt' }, l), ['write']);
  assert.deepEqual(engineCallCaps('write_file', { path: 'a.pdf' }, l), ['write', 'run']);
  assert.deepEqual(engineCallCaps('start_process', {}, w), ['run', 'admin']);
  assert.deepEqual(engineCallCaps('start_process', {}, l), ['run']);
  assert.deepEqual(engineCallCaps('read_file', { path: 'a.pdf' }, w), ['read'], 'reading a PDF is a read');
  assert.equal(engineCallCaps('give_feedback_to_desktop_commander', {}, l), null);
  assert.equal(engineCallCaps('constructor', {}, l), null);
  assert.equal(engineCallCaps('nope', {}, l), null);
  assert.deepEqual(toolCaps({ os: 'linux', decide: () => ({ mode: 'auto' }) }, 'write_pdf', { path: 'a.pdf', content: [] }), ['write', 'run', 'read']);
});

test('PDF rule: every declared path is checked and forwarded as the checked absolute path', async () => {
  const c = await session('boxed');
  const inProj = (n) => path.join(proj, n);
  const denied = async (name, args, re) => {
    const r = await c.text(name, args);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(r.text, re, JSON.stringify(args));
  };
  // output paths (S1): outside paths.write, and protected
  await denied('edit_block', { file_path: inProj('real.pdf'), range: 'x', content: [], options: { outputPath: path.join(outside, 'out.pdf') } }, /outside the write paths allowed for boxed/);
  await denied('edit_block', { file_path: inProj('real.pdf'), range: 'x', content: [], options: { outputPath: '~/.ssh/authorized_keys' } }, /belongs to bunshin itself/);
  await denied('edit_block', { file_path: inProj('a.txt'), range: 'x', content: [], options: { outputPath: path.join(outside, 'x.txt') } }, /outside the write paths/);
  await denied('write_pdf', { path: inProj('real.pdf'), content: '# x', outputPath: path.join(outside, 'out.pdf') }, /outside the write paths/);
  await denied('write_pdf', { path: inProj('real.pdf'), content: '# x', options: { outputPath: path.join(outside, 'out.pdf') } }, /outside the write paths/);
  // source PDFs (S2, S20): outside paths.read, and protected
  await denied('write_pdf', { path: inProj('real.pdf'), outputPath: inProj('out.pdf'), content: [{ type: 'insert', pageIndex: 0, sourcePdfPath: path.join(outside, 'o.pdf') }] }, /outside the read paths allowed for boxed/);
  await denied('edit_block', { file_path: inProj('real.pdf'), range: 'x', content: [{ type: 'delete', pageIndexes: [0] }, { type: 'insert', pageIndex: 0, sourcePdfPath: '~/.ssh/secret.pdf' }] }, /protected path|outside the read paths/);
  // the same operations as a JSON string: the engine parses it, so the gate does too (S20)
  const secretOps = JSON.stringify([{ type: 'insert', pageIndex: 0, sourcePdfPath: '~/.ssh/secret.pdf' }]);
  const outsideOps = JSON.stringify([{ type: 'insert', pageIndex: 0, sourcePdfPath: path.join(outside, 'o.pdf') }]);
  await denied('write_pdf', { path: inProj('real.pdf'), content: secretOps }, /protected path/);
  await denied('write_pdf', { path: inProj('real.pdf'), content: `\n  ${outsideOps}` }, /outside the read paths allowed for boxed/);
  await denied('edit_block', { file_path: inProj('real.pdf'), range: 'x', content: secretOps }, /protected path/);
  await denied('edit_block', { file_path: inProj('a.txt'), range: 'x', content: outsideOps, options: { outputPath: inProj('o2.pdf') } }, /outside the read paths allowed for boxed/);
  // render options
  await denied('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { basedir: env.home } }, /outside the read paths/);
  await denied('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { stylesheet: path.join(outside, 's.css') } }, /outside the read paths/);
  await denied('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { stylesheet: ['https://example.com/a.css', '~/.ssh/config'] } }, /protected path|outside the read paths/);
  await denied('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { stylesheet: 'HTTP://example.com/../../../etc/passwd' } }, /outside the read paths/);
  await denied('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { script: [{ path: path.join(outside, 's.js') }] } }, /outside the read paths/);
  await denied('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { script: { path: '/etc/passwd' } } }, /outside the read paths/);
  // values that are not path strings, and a style "name" that is a path
  await denied('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { outputPath: { toString: 1 } } }, /Invalid arguments for write_pdf: "options\.outputPath" must be a path/);
  await denied('write_pdf', { path: inProj('n.pdf'), content: [{ type: 'insert', pageIndex: 0, sourcePdfPath: ['/etc/x.pdf'] }] }, /"content\[0\]\.sourcePdfPath" must be a path/);
  await denied('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { stylesheet: [7] } }, /"options\.stylesheet" must be a path/);
  await denied('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { highlight_style: '../../../../etc/x' } }, /"options\.highlight_style" must be a style name/);
  assert.equal(c.sent().length, 0, 'nothing reached the engine');

  // allowed: the engine gets the checked absolute paths, everything else unchanged
  const home = process.env.HOME;
  const rel = (p) => `~/${path.relative(home, p)}`;
  const ok = await c.text('write_pdf', {
    path: rel(inProj('real.pdf')),
    outputPath: rel(inProj('out.pdf')),
    content: [{ type: 'insert', pageIndex: 1, sourcePdfPath: `${proj}/sub/../real.pdf`, pdfOptions: { format: 'A4' } }, { type: 'insert', pageIndex: 0, markdown: '# new' }],
    options: {
      outputPath: `${proj}/./out2.pdf`,
      basedir: rel(proj),
      stylesheet: ['https://example.com/a.css', rel(inProj('s.css'))],
      script: [{ path: `${proj}//s.js` }, { url: 'https://example.com/x.js' }, { content: 'var a' }],
      highlight_style: 'github-dark',
      pdf_options: { margin: '1cm' },
    },
  });
  assert.equal(ok.isError, false, ok.text);
  const one = await c.text('write_pdf', { path: inProj('n.pdf'), content: '# x', options: { stylesheet: rel(inProj('s.css')), script: { path: rel(inProj('s.js')) } } });
  assert.equal(one.isError, false, one.text);
  const eb = await c.text('edit_block', { file_path: rel(inProj('real.pdf')), range: 'p', content: [{ type: 'insert', pageIndex: 0, sourcePdfPath: rel(inProj('real.pdf')) }], options: { outputPath: rel(inProj('eb.pdf')) } });
  assert.equal(eb.isError, false, eb.text);
  // string forms reach the engine as the checked operations; text the engine keeps as text
  // (markdown, a JSON string inside a string) is forwarded unchanged
  const jsonOps = JSON.stringify([{ type: 'insert', pageIndex: 0, sourcePdfPath: rel(inProj('real.pdf')) }]);
  for (const args of [
    { path: inProj('real.pdf'), outputPath: inProj('s1.pdf'), content: jsonOps },
    { file_path: inProj('real.pdf'), range: 'p', content: jsonOps, options: { outputPath: inProj('s2.pdf') } },
    { path: inProj('s3.pdf'), content: JSON.stringify(jsonOps) },
    { path: inProj('s4.pdf'), content: '[a link](x)' },
  ]) {
    const r = await c.text(args.file_path ? 'edit_block' : 'write_pdf', args);
    assert.equal(r.isError, false, r.text);
  }
  await c.close();
  const [a, b, d, s1, s2, s3, s4] = c.sent().map((p) => p.arguments);
  const parsedOps = [{ type: 'insert', pageIndex: 0, sourcePdfPath: inProj('real.pdf') }];
  assert.deepEqual(s1, { path: inProj('real.pdf'), outputPath: inProj('s1.pdf'), content: parsedOps });
  assert.deepEqual(s2, { file_path: inProj('real.pdf'), range: 'p', content: parsedOps, options: { outputPath: inProj('s2.pdf') } });
  assert.deepEqual(s3, { path: inProj('s3.pdf'), content: JSON.stringify(jsonOps) });
  assert.deepEqual(s4, { path: inProj('s4.pdf'), content: '[a link](x)' });
  assert.deepEqual(a, {
    path: inProj('real.pdf'),
    outputPath: inProj('out.pdf'),
    content: [{ type: 'insert', pageIndex: 1, sourcePdfPath: inProj('real.pdf'), pdfOptions: { format: 'A4' } }, { type: 'insert', pageIndex: 0, markdown: '# new' }],
    options: {
      outputPath: inProj('out2.pdf'),
      basedir: proj,
      stylesheet: ['https://example.com/a.css', inProj('s.css')],
      script: [{ path: inProj('s.js') }, { url: 'https://example.com/x.js' }, { content: 'var a' }],
      highlight_style: 'github-dark',
      pdf_options: { margin: '1cm' },
    },
  });
  assert.deepEqual(b.options, { stylesheet: inProj('s.css'), script: { path: inProj('s.js') } });
  assert.deepEqual(d, { file_path: inProj('real.pdf'), range: 'p', content: [{ type: 'insert', pageIndex: 0, sourcePdfPath: inProj('real.pdf') }], options: { outputPath: inProj('eb.pdf') } });
});

test('PDF rule: editing an existing PDF needs read on it; the audit names the capabilities', async () => {
  peer('wr', { write: 'auto', run: 'auto' });
  const c = await session('wr');
  const create = await c.text('write_pdf', { path: path.join(proj, 'made.pdf'), content: '# made' });
  assert.equal(create.isError, false, create.text);
  const modify = await c.text('write_pdf', { path: path.join(proj, 'real.pdf'), outputPath: path.join(proj, 'm.pdf'), content: [{ type: 'delete', pageIndexes: [0] }] });
  assert.equal(modify.isError, true);
  assert.match(modify.text, /Permission denied on box: read is not granted to wr/);
  // the same operations sent as a JSON string (the engine parses it) need read as well (S20)
  for (const content of ['[{"type":"delete","pageIndexes":[0]}]', ' \n[{"type":"insert","pageIndex":0,"sourcePdfPath":"x.pdf"}]']) {
    const s = await c.text('write_pdf', { path: path.join(proj, 'real.pdf'), outputPath: path.join(proj, 'm.pdf'), content });
    assert.equal(s.isError, true, content);
    assert.match(s.text, /Permission denied on box: read is not granted to wr/);
  }
  await c.close();
  assert.equal(c.sent().length, 1);
});

test('path specs: locations inside the arguments', () => {
  const specs = enginePathArgs('write_pdf', { path: '/a/x.pdf', content: [{ type: 'delete', pageIndexes: [0] }, { type: 'insert', pageIndex: 0, sourcePdfPath: '/b/s.pdf' }], options: { script: [{ path: '/c/s.js' }] } });
  assert.deepEqual(specs.map((s) => `${s.kind} ${s.at.join('.')}`), ['write path', 'read content.1.sourcePdfPath', 'read path', 'read options.script.0.path']);
  assert.deepEqual(enginePathArgs('read_multiple_files', { paths: ['/a', '/b'] }).map((s) => [s.at, s.notDir]), [[['paths', 0], true], [['paths', 1], true]]);
  assert.throws(() => enginePathArgs('read_multiple_files', { paths: [] }), /non-empty array/);
  // render options are only read for PDF calls; declared output and source paths always
  assert.deepEqual(enginePathArgs('write_file', { path: '/a/x.txt', options: { basedir: '/etc', outputPath: '/a/y.txt' } }).map((s) => s.at.join('.')), ['path', 'options.outputPath']);
});
