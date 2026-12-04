#!/usr/bin/env node
// Fake Desktop Commander engine for tests: a tiny MCP stdio server.
// Tools: read_file {path}, write_file {path, content}, list_directory {path},
// start_process {command} (echoes its arguments). The other file tools of the real engine
// (ECHO_TOOLS below) answer with their name and the arguments they received, so tests can see
// exactly what the gate forwarded. Like the real engine it does NOT exit on stdin EOF, so the
// gate's kill logic is exercised.
// Env: FAKE_ENGINE_PIDFILE=<file> writes this process's pid there at startup.
//      FAKE_ENGINE_LOG=<file> appends every received message (one JSON per line).

import fs from 'node:fs';
import path from 'node:path';

if (process.env.FAKE_ENGINE_PIDFILE) fs.writeFileSync(process.env.FAKE_ENGINE_PIDFILE, String(process.pid));

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read the contents of a file.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, isUrl: { type: 'boolean' } }, required: ['path'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write_file',
    description: 'Write content to a file.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
  {
    name: 'list_directory',
    description: 'List a directory.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'start_process',
    description: 'Start a process (fake: echoes the arguments).',
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } }, required: ['command'] },
  },
];

/** Tools that only report what they were called with. */
const ECHO_TOOLS = ['read_multiple_files', 'edit_block', 'write_pdf', 'move_file', 'create_directory', 'get_file_info'];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function text(t, isError = false) {
  const r = { content: [{ type: 'text', text: t }] };
  if (isError) r.isError = true;
  return r;
}

function callTool(name, args = {}) {
  try {
    switch (name) {
      case 'read_file':
        return text(fs.readFileSync(args.path, 'utf8'));
      case 'write_file':
        fs.mkdirSync(path.dirname(args.path), { recursive: true });
        fs.writeFileSync(args.path, args.content ?? '');
        return text(`Successfully wrote to ${args.path}`);
      case 'list_directory':
        return text(fs.readdirSync(args.path, { withFileTypes: true }).map((d) => `${d.isDirectory() ? '[DIR]' : '[FILE]'} ${d.name}`).join('\n'));
      case 'start_process':
        return text(`fake start_process ${JSON.stringify(args)}`);
      default:
        if (ECHO_TOOLS.includes(name)) return text(`fake ${name} ${JSON.stringify(args)}`);
        return text(`Unknown tool: ${name}`, true);
    }
  } catch (err) {
    return text(`Error: ${err.message}`, true);
  }
}

function handle(msg) {
  if (process.env.FAKE_ENGINE_LOG) fs.appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify(msg) + '\n');
  if (msg.id === undefined || msg.id === null) return; // notifications are ignored
  switch (msg.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {}, logging: {} },
          serverInfo: { name: 'fake-engine', version: '0.0.0' },
        },
      });
      // The real engine sends log notifications; the gate must drop them.
      send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'fake engine ready' } });
      return;
    case 'ping':
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    case 'tools/list':
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
      return;
    case 'tools/call':
      send({ jsonrpc: '2.0', id: msg.id, result: callTool(msg.params?.name, msg.params?.arguments) });
      return;
    default:
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).replace(/\r$/, '');
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    handle(msg);
  }
});
// Deliberately keep running after stdin EOF, like the real engine.
process.stdin.on('end', () => {});
setInterval(() => {}, 1 << 30);
