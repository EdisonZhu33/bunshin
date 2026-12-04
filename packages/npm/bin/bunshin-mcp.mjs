#!/usr/bin/env node
// npx bunshin-mcp install [installer options]
//   Downloads the official installer (install.sh / install.ps1) of the latest bunshin release
//   from GitHub, checks its SHA-256 against that release's latest.json, and runs it with the
//   given options. The installer itself downloads and verifies the rest.
// npx bunshin-mcp            (stdin not a terminal, as when an MCP client starts it)
//   Runs the installed bunshin's MCP gateway over stdio.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.BUNSHIN_RELEASE_BASE || 'https://github.com/EdisonZhu33/bunshin/releases/latest/download';
const win = process.platform === 'win32';
const HELP = `bunshin-mcp: installs bunshin, one AI conversation for all your computers.

  npx bunshin-mcp install [options]   install or update bunshin on this machine
  npx bunshin-mcp install --help      the installer's options
  npx bunshin-mcp                     (started by an MCP client) run bunshin's MCP gateway

Linux / macOS options go to install.sh (e.g. --gate, --pair <code>);
Windows options go to install.ps1 (e.g. -Pair <code>; run it in an administrator terminal).

After installing, use the \`bunshin\` command (\`bunshin --help\`).
Guide: https://github.com/EdisonZhu33/bunshin/blob/main/docs/GUIDE.en.md
Support the author: https://ifdian.net/a/edisonz
`;

function die(msg) {
  process.stderr.write(`bunshin-mcp: ${msg}\n`);
  process.exit(1);
}

async function get(url) {
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: 'inherit', ...opts });
    child.on('error', (e) => die(`could not start ${cmd}: ${e.message}`));
    child.on('exit', (code, signal) => resolve(signal ? 1 : code ?? 1));
  });
}

async function install(args) {
  const name = win ? 'install.ps1' : 'install.sh';
  let manifest;
  try {
    manifest = JSON.parse((await get(`${BASE}/latest.json`)).toString('utf8'));
  } catch (e) {
    die(`cannot read the release manifest: ${e.message}`);
  }
  const want = manifest?.assets?.[name]?.sha256;
  if (!want) die(`the release manifest has no ${name}`);
  let body;
  try {
    body = await get(`${BASE}/${name}`);
  } catch (e) {
    die(`cannot download ${name}: ${e.message}`);
  }
  const got = createHash('sha256').update(body).digest('hex');
  if (got !== want) die(`${name} does not match the release manifest (sha256 ${got}, expected ${want}); nothing was run`);
  process.stderr.write(`bunshin-mcp: running the bunshin ${manifest.version} installer (${name}, sha256 verified)\n`);
  const dir = mkdtempSync(join(tmpdir(), 'bunshin-mcp-'));
  const file = join(dir, name);
  writeFileSync(file, body);
  try {
    return win
      ? await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args])
      : await run('sh', [file, ...args]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function gateway() {
  // The installer puts `bunshin` on PATH (Windows: bunshin.cmd, which needs a shell to start).
  const code = await new Promise((resolve) => {
    const child = spawn('bunshin', ['gateway'], { stdio: 'inherit', shell: win });
    child.on('error', () => resolve(127));
    child.on('exit', (c, s) => resolve(s ? 1 : c ?? 1));
  });
  if (code === 127) die('bunshin is not installed (or not on PATH). Install it first: npx bunshin-mcp install');
  return code;
}

const [cmd, ...rest] = process.argv.slice(2);
let code;
if (cmd === 'install') code = await install(rest);
else if (cmd === 'gateway' || (cmd === undefined && !process.stdin.isTTY)) code = await gateway();
else if (cmd === undefined || cmd === 'help' || cmd === '--help' || cmd === '-h') {
  process.stdout.write(HELP);
  code = 0;
}
else if (cmd === '--version' || cmd === '-v') {
  process.stdout.write(`${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\n`);
  code = 0;
}
else die(`unknown command "${cmd}" (try: npx bunshin-mcp install)`);
process.exit(code);
