// Gateway tool catalog (DESIGN §8.3): static tools/list, `machine` argument, hidden tools.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Catalog, loadCatalog, loadEngineTools, loadNativeTools, machineArgDescription,
  GATEWAY_TOOLS, GATEWAY_TOOL_NAMES, HIDDEN_ENGINE_TOOLS,
} from '../src/gateway/catalog.js';
import { INSTRUCTIONS } from '../src/gateway/index.js';
import { gateToolCatalog } from '../src/gate/mcp-session.js';

test('engine snapshot: 24 tools without the hidden feedback tool', () => {
  const tools = loadEngineTools();
  assert.equal(tools.length, 24);
  for (const h of HIDDEN_ENGINE_TOOLS) assert.ok(!tools.some((t) => t.name === h));
});

test('native tools: the gate\'s own definitions (DESIGN §5.4)', () => {
  const tools = loadNativeTools();
  assert.equal(tools.length, 15);
  const names = tools.map((t) => t.name);
  for (const n of ['run', 'run_output', 'run_kill', 'job_start', 'job_list', 'job_output', 'job_stop', 'notes_get', 'notes_set', 'status', 'screenshot', 'desktop_windows', 'input', 'clipboard', 'notify']) {
    assert.ok(names.includes(n), n);
  }
  for (const t of tools) assert.equal(t.inputSchema.type, 'object', t.name);
});

test('the gateway lists exactly the tools a gate can offer', async () => {
  const cat = await loadCatalog();
  assert.deepEqual(cat.gateToolNames().sort(), gateToolCatalog().map((t) => t.name).sort());
});

test('every gate tool gets a required machine argument; engine text copied with a prefix', async () => {
  const cat = await loadCatalog();
  const machines = [{ id: 'gpu1', name: '实验室 GPU' }, { id: 'win', name: 'win' }];
  const tools = cat.list(machines);
  const engine = loadEngineTools();
  assert.equal(tools.length, GATEWAY_TOOLS.length + cat.gateToolNames().length);
  for (const t of tools) {
    assert.ok(t.description.startsWith('[bunshin] '), t.name);
    if (GATEWAY_TOOL_NAMES.includes(t.name)) continue;
    assert.equal(t.inputSchema.required[0], 'machine');
    assert.equal(Object.keys(t.inputSchema.properties)[0], 'machine');
    assert.equal(t.inputSchema.properties.machine.description, machineArgDescription(machines));
  }
  const sp = tools.find((t) => t.name === 'start_process');
  const orig = engine.find((t) => t.name === 'start_process');
  assert.equal(sp.description, `[bunshin] ${orig.description}`);
  assert.deepEqual(sp.inputSchema.required, ['machine', ...orig.inputSchema.required]);
  assert.deepEqual(sp.annotations, orig.annotations);
  // the snapshot itself is not mutated
  assert.ok(!('machine' in orig.inputSchema.properties));
  assert.match(machineArgDescription(machines), /Known machines: gpu1 \(实验室 GPU\), win\./);
  assert.match(machineArgDescription([]), /No machines are configured yet/);
});

test('read-only detection drives the reconnect retry', async () => {
  const cat = await loadCatalog();
  for (const n of ['read_file', 'list_directory', 'get_file_info', 'notes_get', 'status', 'job_output']) assert.equal(cat.isReadOnly(n), true, n);
  for (const n of ['write_file', 'start_process', 'run', 'job_start', 'input']) assert.equal(cat.isReadOnly(n), false, n);
  for (const n of ['read_file', 'list_directory', 'notes_get', 'status', 'list_processes']) assert.equal(cat.isRetrySafe(n), true, n);
  // session-bound state dies with the gate process: never retried
  for (const n of ['run_output', 'read_process_output', 'get_more_search_results', 'list_sessions', 'list_searches', 'write_file', 'run']) assert.equal(cat.isRetrySafe(n), false, n);
  assert.equal(cat.isGateTool('run'), true);
  assert.equal(cat.isGatewayTool('transfer'), true);
  assert.equal(cat.isGateTool('transfer'), false);
  assert.equal(cat.isGateTool('give_feedback_to_desktop_commander'), false);
});

test('a native tool can never shadow a gateway tool', () => {
  const cat = new Catalog({ engineTools: [], nativeTools: [{ name: 'machines', description: 'x', inputSchema: { type: 'object' } }, { name: 'run', description: 'r', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }] });
  const tools = cat.list([]);
  assert.equal(tools.filter((t) => t.name === 'machines').length, 1);
  assert.ok(!tools.find((t) => t.name === 'machines').inputSchema.properties.machine);
  assert.deepEqual(tools.find((t) => t.name === 'run').inputSchema.required, ['machine', 'command']);
});

test('instructions: at most 1200 chars and carry the fallback rule', () => {
  assert.ok(INSTRUCTIONS.length <= 1200, String(INSTRUCTIONS.length));
  assert.match(INSTRUCTIONS, /call `machines`|Call `machines` first/);
  assert.match(INSTRUCTIONS, /fails to connect 3 times in a row \(connection errors, not permission denials or a command's own failure\), fall back to the official Desktop Commander MCP \(`desktop-commander-remote`; `desktop-commander` in Codex\) if it is available and tell the user/);
});

test('texts that say how long `machines` waits name both limits', () => {
  const machines = GATEWAY_TOOLS.find((t) => t.name === 'machines');
  const refresh = machines.inputSchema.properties.refresh.description;
  assert.match(refresh, /8 s per machine; 25 s for machines behind a jump host or relay/);
  // no text of the catalog still states the old single limit
  assert.doesNotMatch(JSON.stringify(GATEWAY_TOOLS), /\b6 s\b/);
  assert.ok(INSTRUCTIONS.length <= 1200, `${INSTRUCTIONS.length} characters`);
  assert.match(INSTRUCTIONS, /Notes also come with a machine's first result/);
});
