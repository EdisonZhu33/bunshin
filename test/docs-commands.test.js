// The documentation must not promise commands or options the code does not have: every
// `bunshin <command> --flag` in the user-facing docs is checked against the command list of
// bin/bunshin.mjs and the option tables of src/cli/*.js, installer flags against install.sh and
// the param() blocks of the .ps1 scripts, BUNSHIN_* variables against the sources, relative links
// against the file tree, and the Chinese / English README and user guide against each other (same
// headings, same number of code blocks). Pure text checks: nothing is run or installed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** Docs whose commands are checked (the ones people copy commands from). */
const COMMAND_DOCS = [
  'README.md',
  'README.zh-CN.md',
  'docs/GUIDE.md',
  'docs/GUIDE.en.md',
  'skills/bunshin/SKILL.md',
  'docs/ACCEPTANCE.md',
  'docs/SECURITY.md',
  'CONTRIBUTING.md',
  'desktop/README.md',
];
/** Docs whose relative links are checked. */
const LINK_DOCS = [...COMMAND_DOCS, 'docs/DESIGN.md'];

// ---- markdown helpers ------------------------------------------------------------------------

/**
 * Split a markdown text into fenced code blocks and prose (fence-aware: ``` and ~~~, any length).
 * @returns {{fences: {lang:string, body:string, line:number}[], prose: {text:string, line:number}[]}}
 */
function splitMarkdown(text) {
  const fences = [];
  const prose = [];
  const lines = text.split('\n');
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^\s{0,3}(`{3,}|~{3,})\s*([^`\s]*)/.exec(line);
    if (open) {
      if (m && m[1][0] === open.marker[0] && m[1].length >= open.marker.length && line.trim() === m[1]) {
        fences.push({ lang: open.lang, body: open.body.join('\n'), line: open.line });
        open = null;
      } else {
        open.body.push(line);
      }
    } else if (m) {
      open = { marker: m[1], lang: m[2] || '', body: [], line: i + 1 };
    } else {
      prose.push({ text: line, line: i + 1 });
    }
  }
  assert.equal(open, null, 'an unclosed code fence');
  return { fences, prose };
}

/** Inline code spans of one prose line. */
function codeSpans(line) {
  const out = [];
  const re = /(`+)([\s\S]*?[^`])\1(?!`)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[2].trim());
  return out;
}

/** Every piece of code in a doc as {text, where}: each line of a fence, each inline span. */
function codePieces(rel) {
  const { fences, prose } = splitMarkdown(read(rel));
  const out = [];
  for (const f of fences) {
    f.body.split('\n').forEach((t, k) => out.push({ text: t, where: `${rel}:${f.line + 1 + k}` }));
  }
  for (const p of prose) for (const s of codeSpans(p.text)) out.push({ text: s, where: `${rel}:${p.line}` });
  return out;
}

/** Headings (outside fences) as "level text" strings. */
function headings(rel) {
  return splitMarkdown(read(rel)).prose
    .map((p) => /^(#{1,6})\s+(.*)$/.exec(p.text))
    .filter(Boolean)
    .map((m) => ({ level: m[1].length, text: m[2] }));
}

// ---- what the code accepts -------------------------------------------------------------------

function commandList() {
  const src = read('bin/bunshin.mjs');
  return /const COMMANDS = \[([^\]]+)\]/.exec(src)[1].match(/'([a-z-]+)'/g).map((x) => x.slice(1, -1));
}

/** Option names declared as `name: { type: ... }` in a source text. */
function declaredOptions(src) {
  const out = new Set();
  for (const m of src.matchAll(/(?:^|[\s{,])'?([a-z][a-z0-9-]*)'?\s*:\s*\{\s*type\s*:/g)) out.add(m[1]);
  return out;
}

/**
 * Long and short options each command accepts. Commands that export OPTIONS are read from it
 * (gate.js nests one table per subcommand); the rest declare theirs inline in parseArgs.
 * --help / -h are answered by the dispatcher for every command.
 * @returns {Promise<Map<string, Set<string>>>} command -> {"--name", "-x"}
 */
async function acceptedOptions(commands) {
  const map = new Map();
  for (const cmd of commands) {
    const file = path.join(root, 'src/cli', `${cmd}.js`);
    const set = new Set(['--help', '-h']);
    const src = fs.readFileSync(file, 'utf8');
    if (/export const OPTIONS\b/.test(src)) {
      const mod = await import(new URL(`../src/cli/${cmd}.js`, import.meta.url));
      const tables = cmd === 'gate' ? Object.values(mod.OPTIONS) : [mod.OPTIONS];
      for (const t of tables) {
        for (const [name, def] of Object.entries(t)) {
          set.add(`--${name}`);
          if (def.short) set.add(`-${def.short}`);
        }
      }
    } else {
      // ui.js, gateway.js, relay-pipe.js, help.js: not imported (ui.js pulls in the UI server)
      for (const name of declaredOptions(src)) set.add(`--${name}`);
    }
    if (cmd === 'gate') {
      // the forced command's own arguments (forcedArgs)
      const known = /\[('peer'[^\]]*)\]\.includes\(m\[1\]\)/.exec(src);
      assert.ok(known, 'gate.js lists the forced-command arguments');
      for (const k of known[1].match(/'([a-z-]+)'/g)) set.add(`--${k.slice(1, -1)}`);
    }
    map.set(cmd, set);
  }
  return map;
}

/** Flags the install.sh parser accepts (its `case` labels). */
function installShFlags() {
  const src = read('install/install.sh');
  const loop = src.slice(src.indexOf('while [ "$#" -gt 0 ]'));
  const out = new Set();
  for (const m of loop.matchAll(/^\s+((?:-[-a-z]+(?:=\*)?\|?)+)\)/gm)) {
    for (const f of m[1].split('|')) if (f) out.add(f.replace(/=\*$/, ''));
  }
  return out;
}

/** Parameter names of every .ps1 script in the repository (their param() blocks). */
function ps1Params() {
  const out = new Map();
  for (const rel of ['install/install.ps1', 'install/uninstall.ps1', 'desktop/build.ps1', 'desktop/set-run-level.ps1', 'test/desktop/smoke.ps1']) {
    const src = read(rel);
    const start = src.search(/^param\(/m);
    assert.ok(start >= 0, `${rel} has a param() block`);
    const block = src.slice(start, src.indexOf('\n)', start));
    const names = new Set([...block.matchAll(/\]\s*\$([A-Za-z][A-Za-z0-9]*)/g)].map((m) => m[1]));
    out.set(path.basename(rel), names);
  }
  return out;
}

// ---- extracting commands from the docs -------------------------------------------------------

/** Replace quoted strings so their contents are not read as options. */
function unquote(s) {
  // a quote opens only at a word boundary, so the apostrophe in "machine's" is left alone
  return s.replace(/(^|[\s=(:])'[^']*'/g, '$1Q').replace(/(^|[\s=(:])"[^"]*"/g, '$1Q');
}

/**
 * `bunshin <command> ...` occurrences in a piece of code: the command word and the options
 * that follow it, up to the end of the command (` -- `, a pipe, `;`, `&&`, a comment).
 */
function bunshinInvocations(text) {
  const out = [];
  // one shell command per segment: `a; b`, `a && b`, `a | b`
  const segments = unquote(text).split(/;|\s(?:\|\||&&|\|)\s/);
  for (const seg of segments) {
    const m = /(?:^|[\s(/`])bunshin[ \t]+([a-z][a-z-]*)\b(.*)$/.exec(seg);
    if (!m) continue;
    const flags = [];
    for (let tok of m[2].trim().split(/\s+/)) {
      if (!tok) continue;
      if (tok === '--' || tok === '|' || tok === '||' || tok === '&&' || tok === ';' || tok.startsWith('#')) break;
      if (/^\d?>/.test(tok)) break; // a redirection (`<placeholder>` is not one)
      const end = /[;)]$/.test(tok);
      tok = tok.replace(/^[[(]+/, '').replace(/[\]),;]+$/, '');
      const f = /^(--?[A-Za-z][A-Za-z0-9-]*)(?:=.*)?$/.exec(tok);
      if (f) flags.push(f[1]);
      if (end) break;
    }
    out.push({ command: m[1], flags });
  }
  return out;
}

// Prose in code spans that starts with the word bunshin but is not a command line.
const NOT_COMMANDS = new Set(['managed', 'is', 'and', 'or', 'as', 'with', 'for', 'to', 'block']);

test('docs: every `bunshin <command> --flag` exists in the code', async () => {
  const commands = commandList();
  const accepted = await acceptedOptions(commands);
  const problems = [];
  let checked = 0;
  let flagCount = 0;
  for (const rel of COMMAND_DOCS) {
    for (const piece of codePieces(rel)) {
      for (const inv of bunshinInvocations(piece.text)) {
        if (NOT_COMMANDS.has(inv.command)) continue;
        if (!commands.includes(inv.command)) {
          problems.push(`${piece.where}: unknown command "bunshin ${inv.command}" in \`${piece.text}\``);
          continue;
        }
        checked++;
        flagCount += inv.flags.length;
        for (const f of inv.flags) {
          if (!accepted.get(inv.command).has(f)) problems.push(`${piece.where}: bunshin ${inv.command} has no option ${f} (\`${piece.text}\`)`);
        }
      }
    }
  }
  // blocks that list `bunshin manage` subcommands without the `bunshin manage M` prefix
  const SUBS = /^(info|peers|peer-set|peer-remove|suspend-all|features|notes|logs|pair-create)\b/;
  let manageBlocks = 0;
  for (const rel of COMMAND_DOCS) {
    for (const f of splitMarkdown(read(rel)).fences) {
      const lines = f.body.split('\n').filter((l) => l.trim());
      if (!lines.length || !SUBS.test(lines[0]) || !lines.every((l) => SUBS.test(l) || /^\s/.test(l))) continue;
      manageBlocks++;
      for (const l of lines) {
        for (const inv of bunshinInvocations(`bunshin manage M ${l.trim()}`)) {
          for (const flag of inv.flags) {
            if (!accepted.get('manage').has(flag)) problems.push(`${rel}:${f.line}: bunshin manage has no option ${flag} (\`${l.trim()}\`)`);
          }
        }
      }
    }
  }
  assert.ok(manageBlocks >= 2, 'the manage subcommand blocks of both user guides are checked');
  assert.deepEqual(problems, []);
  assert.ok(checked > 150, `${checked} command lines checked`);
  assert.ok(flagCount > 100, `${flagCount} options checked`);
});

test('docs: install.sh flags exist in its parser', () => {
  const flags = installShFlags();
  for (const f of ['--gate', '--pair', '--from-dir', '--passphrase-env', '--yes', '-y', '--help']) assert.ok(flags.has(f), `parser has ${f}`);
  const problems = [];
  let checked = 0;
  for (const rel of COMMAND_DOCS) {
    for (const piece of codePieces(rel)) {
      const s = unquote(piece.text);
      const at = s.search(/install\.sh\b/);
      if (at < 0) continue;
      // `curl ... install.sh | sh -s -- FLAGS`, `sh install.sh FLAGS`, `install.sh --help`
      let rest = s.slice(at + 'install.sh'.length);
      const dashdash = rest.indexOf(' -- ');
      if (dashdash >= 0) rest = rest.slice(dashdash + 4);
      else if (/^\s*\|/.test(rest)) continue;
      for (const tok of rest.split(/\s+/)) {
        if (tok === '|' || tok === ';' || tok === '&&' || tok.startsWith('#')) break;
        const f = /^(--?[a-z][a-z-]*)/.exec(tok.replace(/^[[(]+/, ''));
        if (!f) continue;
        checked++;
        if (!flags.has(f[1])) problems.push(`${piece.where}: install.sh has no option ${f[1]} (\`${piece.text}\`)`);
      }
    }
  }
  // the table of install.sh options in both user guides
  for (const rel of ['docs/GUIDE.md', 'docs/GUIDE.en.md']) {
    const text = read(rel);
    for (const line of text.split('\n')) {
      const m = /^\|\s*`(--[a-z-]+)[^`]*`/.exec(line);
      if (!m) continue;
      // only rows of the install.sh table name options of it; others are bunshin's own
      if (!['--gate', '--pair', '--id', '--name', '--no-mcp', '--passphrase-env', '--engine-from', '--bundle', '--from-dir', '--yes', '--help'].includes(m[1]) && !flags.has(m[1])) continue;
      checked++;
      if (!flags.has(m[1])) problems.push(`${rel}: install.sh has no option ${m[1]}`);
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(checked > 5, `${checked} install.sh flags checked`);
});

// PowerShell's own parameters (powershell.exe and the cmdlets the docs use).
const PS_BUILTIN = new Set([
  'NoProfile', 'NonInteractive', 'ExecutionPolicy', 'File', 'Command', 'EncodedCommand', 'OutFile',
  'UseBasicParsing', 'Uri', 'Path', 'LiteralPath', 'Force', 'Recurse', 'Name', 'Value', 'Scope',
  'ValueOnly', 'ErrorAction', 'Encoding', 'TotalCount', 'Tail', 'Wait', 'Verb', 'ArgumentList',
  'FilePath', 'Filter', 'TaskName', 'Online', 'Credential', 'Raw', 'Algorithm', 'Expand', 'Bypass',
]);

test('docs: PowerShell script parameters exist in the scripts', () => {
  const params = ps1Params();
  assert.ok(params.get('install.ps1').has('ClientOnly') && params.get('smoke.ps1').has('Dialog'));
  const all = new Set();
  for (const set of params.values()) for (const n of set) all.add(n);
  const problems = [];
  let checked = 0;
  for (const rel of COMMAND_DOCS) {
    for (const piece of codePieces(rel)) {
      const s = unquote(piece.text);
      // a named script: its parameters must be its own
      const script = /([A-Za-z-]+\.ps1)\b/.exec(s);
      const own = script && params.get(script[1]);
      for (const m of s.matchAll(/(?<![\w$:\\/.-])-([A-Z][A-Za-z]+)\b/g)) {
        const name = m[1];
        if (PS_BUILTIN.has(name) && !(own && own.has(name))) continue;
        checked++;
        if (own) {
          if (!own.has(name) && !PS_BUILTIN.has(name)) problems.push(`${piece.where}: ${script[1]} has no parameter -${name} (\`${piece.text}\`)`);
        } else if (!all.has(name)) {
          problems.push(`${piece.where}: no script has a parameter -${name} (\`${piece.text}\`)`);
        }
      }
      // the one-line form passes parameters as variables: `$c='CODE'; $cl=1; irm .../install.ps1 | iex`
      if (/install\.ps1\s*\|\s*iex/.test(s)) {
        const src = read('install/install.ps1');
        for (const m of s.matchAll(/\$([a-z]+)\s*=/g)) {
          checked++;
          if (!new RegExp(`Get-Variable -Name ${m[1]} `).test(src)) problems.push(`${piece.where}: install.ps1 does not read $${m[1]}`);
        }
      }
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(checked > 20, `${checked} PowerShell parameters checked`);
});

test('docs: BUNSHIN_* variables exist in the code', () => {
  const sources = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(rel);
      } else if (/\.(m?js|sh|ps1|cs|cmd)$/.test(e.name)) {
        sources.push(read(rel));
      }
    }
  };
  for (const d of ['bin', 'src', 'install', 'desktop', 'test']) walk(d);
  walk('engine');
  const code = sources.join('\n').replace(read('test/docs-commands.test.js'), '');
  const problems = [];
  const seen = new Set();
  for (const rel of [...COMMAND_DOCS, 'docs/DESIGN.md']) {
    for (const m of read(rel).matchAll(/\bBUNSHIN_[A-Z0-9_]*[A-Z0-9]\b/g)) {
      if (seen.has(`${rel} ${m[0]}`)) continue;
      seen.add(`${rel} ${m[0]}`);
      if (!code.includes(m[0])) problems.push(`${rel}: ${m[0]} is not used anywhere in the code`);
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(seen.size > 5);
});

test('docs: relative links resolve', () => {
  const problems = [];
  let checked = 0;
  for (const rel of LINK_DOCS) {
    const { prose } = splitMarkdown(read(rel));
    for (const p of prose) {
      const line = p.text.replace(/(`+)[\s\S]*?\1/g, '');
      for (const m of line.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const target = m[1];
        if (/^(?:[a-z]+:|#)/i.test(target)) continue;
        const file = decodeURIComponent(target.split('#')[0]);
        checked++;
        if (!fs.existsSync(path.resolve(path.dirname(path.join(root, rel)), file))) problems.push(`${rel}:${p.line}: broken link ${target}`);
      }
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(checked > 5, `${checked} links checked`);
});

for (const [zhFile, enFile, minHeadings] of [['README.zh-CN.md', 'README.md', 5], ['docs/GUIDE.md', 'docs/GUIDE.en.md', 20]]) {
  test(`docs: ${enFile} is a full counterpart of ${zhFile}`, () => {
    const zh = headings(zhFile);
    const en = headings(enFile);
    assert.deepEqual(en.map((h) => h.level), zh.map((h) => h.level), 'same heading structure');
    assert.ok(zh.length >= minHeadings);
    const fencesZh = splitMarkdown(read(zhFile)).fences;
    const fencesEn = splitMarkdown(read(enFile)).fences;
    assert.equal(fencesEn.length, fencesZh.length, 'same number of code blocks');
    // the code itself is language-neutral apart from comments and placeholders: same languages
    assert.deepEqual(fencesEn.map((f) => f.lang), fencesZh.map((f) => f.lang));
    // and the same bunshin commands, in the same order
    const cmds = (fences) => fences.flatMap((f) => f.body.split('\n').flatMap((l) => bunshinInvocations(l).map((i) => i.command)));
    assert.deepEqual(cmds(fencesEn), cmds(fencesZh), 'same commands in the code blocks');
  });
}

test('docs-commands helpers: invocations, flags, quotes', () => {
  assert.deepEqual(bunshinInvocations('bunshin run gpu1 --timeout 60 -- ls -la'), [{ command: 'run', flags: ['--timeout'] }]);
  assert.deepEqual(bunshinInvocations("~/.local/bin/bunshin pair join 'x --nope'"), [{ command: 'pair', flags: [] }]);
  assert.deepEqual(bunshinInvocations('bunshin cp [--sync] [-q] a b | tee x --y'), [{ command: 'cp', flags: ['--sync', '-q'] }]);
  assert.deepEqual(bunshinInvocations('bunshin-desktop.exe --log x'), []);
  assert.deepEqual(bunshinInvocations("bunshin logs [-n COUNT]   This machine's log, the AI's --x"), [{ command: 'logs', flags: ['-n', '--x'] }]);
  assert.deepEqual(bunshinInvocations('bunshin peer add alice --caps=read; bunshin status --json'), [
    { command: 'peer', flags: ['--caps'] },
    { command: 'status', flags: ['--json'] },
  ]);
  const md = '# a\n```sh\nbunshin x\n```\n## b `bunshin y`\n````\n```\n# not a heading\n````\n';
  const parts = splitMarkdown(md);
  assert.equal(parts.fences.length, 2);
  assert.equal(parts.fences[1].body, '```\n# not a heading');
});
