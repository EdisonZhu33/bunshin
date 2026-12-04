#!/usr/bin/env node
// Fake `claude` CLI for `bunshin mcp register` tests. Appends argv (JSON) to FAKE_CLAUDE_LOG and
// emulates `claude mcp add|remove --scope user <name>` on the JSON file BUNSHIN_CLAUDE_JSON
// ({mcpServers:{<name>:{command,args,env}}}). `remove` of a missing server exits 1 like the real CLI.

import fs from 'node:fs';

const argv = process.argv.slice(2);
if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(argv) + '\n');
const file = process.env.BUNSHIN_CLAUDE_JSON;
const read = () => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
};
if (argv[0] !== 'mcp' || !file) process.exit(2);
const dd = argv.indexOf('--');
const head = dd >= 0 ? argv.slice(0, dd) : argv;
const words = head.slice(2).filter((a, i, all) => !a.startsWith('-') && !['--scope', '-s', '-e', '--env'].includes(all[i - 1]));
const name = words[0];
const j = read();
j.mcpServers = j.mcpServers || {};
if (argv[1] === 'remove') {
  if (!j.mcpServers[name]) {
    process.stderr.write(`No MCP server found with name: ${name}\n`);
    process.exit(1);
  }
  delete j.mcpServers[name];
} else if (argv[1] === 'add') {
  const env = {};
  head.forEach((a, i) => {
    if ((a === '-e' || a === '--env') && head[i + 1]) {
      const [k, ...v] = head[i + 1].split('=');
      env[k] = v.join('=');
    }
  });
  const cmd = argv.slice(dd + 1);
  j.mcpServers[name] = { type: 'stdio', command: cmd[0], args: cmd.slice(1), env };
} else {
  process.exit(2);
}
fs.writeFileSync(file, JSON.stringify(j, null, 2));
