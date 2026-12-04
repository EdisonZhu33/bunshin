// The gateway's static tool catalog (DESIGN §8.3): gateway tools + every gate tool (engine
// snapshot minus hidden tools, plus the native gate tools), each gate tool extended with a
// required `machine` argument. Built without any network access, from the same definitions the
// gate lists (src/gate/engine.js, src/gate/tools-native.js), so both always agree.

import { HIDDEN_ENGINE_TOOLS as GATE_HIDDEN, engineToolDefs } from '../gate/engine.js';
import { NATIVE_TOOLS } from '../gate/tools-native.js';

/** Engine tools the gateway never offers (DESIGN §5.3). */
export const HIDDEN_ENGINE_TOOLS = [...GATE_HIDDEN];

/** Names of the tools implemented by the gateway itself. */
export const GATEWAY_TOOL_NAMES = ['machines', 'run_many', 'transfer', 'forward', 'doctor'];

const PREFIX = '[bunshin] ';
const MAX_LISTED_MACHINES = 40;

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

/**
 * Read-only tools whose state lives in the gate / engine process (run ids, terminal sessions,
 * search sessions). That state dies with the connection, so they are not retried after a
 * reconnect: the AI gets "connection lost" instead of a misleading "unknown id".
 */
export const SESSION_BOUND_TOOLS = new Set(['run_output', 'read_process_output', 'get_more_search_results', 'list_sessions', 'list_searches']);

/** Schemas of the gateway's own tools. */
export const GATEWAY_TOOLS = [
  {
    name: 'machines',
    description: `${PREFIX}List the user's machines you can operate: id, name, OS, online, route, your permissions on each (auto / confirm / deny per capability), desktop availability and each machine's notes. Call this first and read the notes before working on a machine.`,
    inputSchema: obj({ refresh: { type: 'boolean', description: 'Ignore the 60 s cache and probe every machine now (waits up to 8 s per machine; 25 s for machines behind a jump host or relay).' } }),
    annotations: { title: 'Machines', readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'run_many',
    description: `${PREFIX}Run the same shell command on several machines in parallel and return the combined output per machine.`,
    inputSchema: obj({
      machines: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Machine ids.' },
      command: { type: 'string', description: 'Command line (each machine uses its default shell; mind Windows vs POSIX syntax).' },
      timeout_s: { type: 'number', description: 'Per machine, as in run (default 60, max 600).' },
    }, ['machines', 'command']),
    annotations: { title: 'Run on many machines', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'transfer',
    description: `${PREFIX}Copy a file or a directory between machines, streaming raw bytes (any size, binary-safe). Endpoints are "<machine>:<path>"; "local:<path>" is the machine this AI runs on. A file copied onto an existing directory (or a path ending in / or \\) goes inside it. A directory's contents are copied into the destination directory (created if missing). Interrupted copies resume (resume, default true). sync:true skips files whose size and mtime already match (and replaces changed ones). verify (default true) compares sha256 of both sides. Existing destination files are only replaced with overwrite:true (or when sync finds them changed).`,
    inputSchema: obj({
      from: { type: 'string', description: 'Source: "<machine>:<path>" or "local:<path>".' },
      to: { type: 'string', description: 'Destination: "<machine>:<path>" or "local:<path>".' },
      overwrite: { type: 'boolean', description: 'Replace existing files (default false).' },
      resume: { type: 'boolean', description: 'Continue an interrupted copy (default true).' },
      sync: { type: 'boolean', description: 'Directory mode: skip files with the same size and mtime (default false).' },
      verify: { type: 'boolean', description: 'Compare sha256 after copying (default true; files up to 2 GB).' },
    }, ['from', 'to']),
    annotations: { title: 'Transfer files', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'forward',
    description: `${PREFIX}Port forwarding: make a TCP port that listens on a machine's localhost reachable on this machine at 127.0.0.1:<local_port> (e.g. a web UI or a database). action "start" needs machine and remote_port (local_port optional, default: any free port); "stop" needs local_port; "list" shows active forwards. Forwards live as long as this bunshin gateway.`,
    inputSchema: obj({
      action: { type: 'string', enum: ['start', 'stop', 'list'] },
      machine: { type: 'string', description: 'Machine id (start).' },
      remote_port: { type: 'integer', minimum: 1, maximum: 65535, description: 'Port on the machine\'s 127.0.0.1 (start).' },
      local_port: { type: 'integer', minimum: 0, maximum: 65535, description: 'Local port (start: optional; stop: required).' },
    }, ['action']),
    annotations: { title: 'Port forwarding', readOnlyHint: false, openWorldHint: true },
  },
  {
    name: 'doctor',
    description: `${PREFIX}Diagnose bunshin: local setup (keys, machines, gate, engine, MCP registration) and each machine (route and connect time, versions, permissions, disk warnings, desktop helper). Lines are OK / WARN / FAIL with fix hints. Pass machine to check only that machine.`,
    inputSchema: obj({ machine: { type: 'string', description: 'Only check this machine.' } }),
    annotations: { title: 'Doctor', readOnlyHint: true, openWorldHint: true },
  },
];

/** Engine tools from the snapshot, minus hidden ones (deep copies). */
export function loadEngineTools() {
  return engineToolDefs();
}

/**
 * Native gate tool definitions (the gate's NATIVE_TOOLS, deep copies). `notify` is listed even
 * though only Windows gates run it: the catalog is the same for every machine.
 * @returns {object[]}
 */
export function loadNativeTools() {
  return NATIVE_TOOLS.map((t) => structuredClone(t));
}

/** Description of the `machine` argument listing the known machines. */
export function machineArgDescription(machines = []) {
  const list = machines.slice(0, MAX_LISTED_MACHINES).map((m) => (m.name && m.name !== m.id ? `${m.id} (${m.name})` : m.id));
  const more = machines.length > MAX_LISTED_MACHINES ? `, ... (${machines.length - MAX_LISTED_MACHINES} more)` : '';
  const known = list.length ? `Known machines: ${list.join(', ')}${more}.` : 'No machines are configured yet.';
  return `Target machine id. ${known} Call \`machines\` for status, permissions and notes.`;
}

function withMachine(tool, machineDesc) {
  const schema = tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object' };
  const props = { ...(schema.properties || {}) };
  delete props.machine;
  const required = (Array.isArray(schema.required) ? schema.required : []).filter((r) => r !== 'machine');
  const out = {
    name: tool.name,
    description: PREFIX + (tool.description || ''),
    inputSchema: { ...schema, type: 'object', properties: { machine: { type: 'string', description: machineDesc }, ...props }, required: ['machine', ...required] },
  };
  if (tool.annotations) out.annotations = tool.annotations;
  return out;
}

/** The merged catalog. */
export class Catalog {
  /**
   * @param {{engineTools:object[], nativeTools:object[]}} parts
   */
  constructor({ engineTools, nativeTools }) {
    /** @type {Map<string, {tool:object, source:'engine'|'native'}>} */
    this.gateTools = new Map();
    for (const t of engineTools) this.gateTools.set(t.name, { tool: t, source: 'engine' });
    for (const t of nativeTools) {
      if (GATEWAY_TOOL_NAMES.includes(t.name)) continue;
      this.gateTools.set(t.name, { tool: t, source: 'native' });
    }
  }

  /** True for a tool executed by a gate. */
  isGateTool(name) {
    return this.gateTools.has(name);
  }

  /** True for a tool implemented by the gateway. */
  isGatewayTool(name) {
    return GATEWAY_TOOL_NAMES.includes(name);
  }

  /** True when the tool is annotated readOnlyHint. */
  isReadOnly(name) {
    return this.gateTools.get(name)?.tool.annotations?.readOnlyHint === true;
  }

  /** True when a call lost with its connection may be retried once after reconnecting. */
  isRetrySafe(name) {
    return this.isReadOnly(name) && !SESSION_BOUND_TOOLS.has(name);
  }

  /** Names of all gate tools. */
  gateToolNames() {
    return [...this.gateTools.keys()];
  }

  /**
   * tools/list result for the AI.
   * @param {object[]} machines machines.json entries (for the `machine` description)
   * @returns {object[]}
   */
  list(machines = []) {
    const desc = machineArgDescription(machines);
    return [...GATEWAY_TOOLS.map((t) => structuredClone(t)), ...[...this.gateTools.values()].map(({ tool }) => withMachine(tool, desc))];
  }
}

/**
 * Build the catalog from the engine snapshot and the native tool schemas. No network.
 * (Async for API stability: callers await it.)
 * @returns {Promise<Catalog>}
 */
export async function loadCatalog() {
  return new Catalog({ engineTools: loadEngineTools(), nativeTools: loadNativeTools() });
}
