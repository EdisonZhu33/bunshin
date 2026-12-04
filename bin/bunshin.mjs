#!/usr/bin/env node
// bunshin command dispatcher: argv[2] selects src/cli/<name>.js, whose exported async
// main(args) runs the command. Nothing is printed to stdout before dispatching, because
// `gate` and `gateway` use stdout for their protocols.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const COMMANDS = [
  'version', 'init', 'gate', 'peer', 'machine', 'hello', 'status', 'doctor', 'logs', 'run', 'cp',
  'forward', 'push', 'pair', 'manage', 'mcp', 'gateway', 'ui', 'engine', 'update', 'backup',
  'restore', 'uninstall', 'help', 'relay-pipe',
];

/** Commands that speak a protocol on stdout and whose stderr is shown as a failure reason. */
const PROTOCOL_COMMANDS = ['gate', 'gateway', 'relay-pipe'];

/** Commands that answer --help themselves. */
const OWN_HELP = [...PROTOCOL_COMMANDS, 'machine', 'mcp', 'peer', 'help'];

// Used only when src/cli/help.js (the full reference) cannot be loaded.
const SHORT_HELP = `bunshin（影分身）— 让 AI 操作你的其他机器

用法: bunshin <命令> [参数]

命令: ${COMMANDS.filter((c) => c !== 'relay-pipe').join(', ')}
`;

function cliFile(name) {
  return fileURLToPath(new URL(`../src/cli/${name}.js`, import.meta.url));
}

async function printHelp(stream) {
  let text = SHORT_HELP;
  try {
    if (fs.existsSync(cliFile('help'))) text = (await import(pathToFileURL(cliFile('help')).href)).HELP || SHORT_HELP;
  } catch { /* the short text will do */ }
  stream.write(text);
}

/**
 * One operation id for everything this process starts (CONTRACTS §E.2): an ssh connection
 * through a relay runs `bunshin relay-pipe` as its ProxyCommand, which reads the id from the
 * environment, so the relay machine asks once for this command instead of once per connection.
 * Not for `gate`: the commands a gate runs for a peer inherit its environment, and each of
 * them is an operation of its own.
 */
function setOperationId(cmd) {
  if (cmd === 'gate' || process.env.BUNSHIN_OP) return;
  process.env.BUNSHIN_OP = crypto.randomBytes(16).toString('base64url');
}

/**
 * The tool engine needs Node 22.12; bunshin itself runs on older ones. Never exit here: every
 * ssh connection to this machine starts the gate through this file, and a machine installed
 * with Node 20 would lose all remote access with the update that brought this check. One line
 * for a person at a terminal is all, and nothing at all for the protocol commands.
 */
async function warnOldNode(cmd) {
  if (PROTOCOL_COMMANDS.includes(cmd) || !process.stderr.isTTY) return;
  try {
    const check = await import(pathToFileURL(cliFile('node-check')).href);
    if (check.shouldWarnNode(cmd)) process.stderr.write(check.nodeWarning() + '\n');
  } catch { /* a warning is not worth failing for */ }
}

async function run(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd) {
    await printHelp(process.stderr);
    return 1;
  }
  if (cmd === '-h' || cmd === '--help') return dispatch('help', rest);
  if (cmd === '-v' || cmd === '--version') return dispatch('version', rest);
  if (!COMMANDS.includes(cmd)) {
    process.stderr.write(`bunshin: unknown command "${cmd}"\n\n`);
    await printHelp(process.stderr);
    return 1;
  }
  // `bunshin <command> --help`: that command's part of the reference. Commands with a usage
  // text of their own (and the protocol commands) get the flag themselves.
  if ((rest[0] === '--help' || rest[0] === '-h') && !OWN_HELP.includes(cmd)) return dispatch('help', [cmd]);
  setOperationId(cmd);
  await warnOldNode(cmd);
  return dispatch(cmd, rest);
}

async function dispatch(cmd, rest) {
  const file = cliFile(cmd);
  if (!fs.existsSync(file)) {
    if (cmd === 'help') {
      await printHelp(process.stdout);
      return 0;
    }
    process.stderr.write(`bunshin: command "${cmd}" is not available in this build\n\n`);
    await printHelp(process.stderr);
    return 1;
  }
  const mod = await import(pathToFileURL(file).href);
  if (typeof mod.main !== 'function') {
    process.stderr.write(`bunshin: command "${cmd}" has no main()\n`);
    return 1;
  }
  const code = await mod.main(rest);
  return typeof code === 'number' ? code : undefined;
}

function exitSoon(code) {
  process.exitCode = code;
  // Force the exit if leftover handles keep the loop alive, but only after stdout/stderr have
  // drained: process.exit() drops queued pipe writes (e.g. a large `run` output whose remote
  // command failed). The timer is unref'd, so a process with nothing else pending just ends.
  const tryExit = () => {
    const pending = (process.stdout.writableLength || 0) + (process.stderr.writableLength || 0);
    if (pending === 0) process.exit(code);
    else setTimeout(tryExit, 50).unref();
  };
  setTimeout(tryExit, 100).unref();
}

try {
  const code = await run(process.argv.slice(2));
  if (typeof code === 'number' && code !== 0) exitSoon(code);
  else if (code === 0) process.exitCode = 0;
} catch (err) {
  const code = Number.isInteger(err?.exitCode) && err.exitCode > 0 ? err.exitCode : 1;
  process.stderr.write(`bunshin: ${err?.message || err}\n`);
  if (process.env.BUNSHIN_DEBUG && err?.stack) process.stderr.write(err.stack + '\n');
  exitSoon(code);
}
