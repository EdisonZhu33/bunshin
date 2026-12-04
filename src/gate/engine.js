// The engine (Desktop Commander) behind the gate (DESIGN §5.3): tool snapshot, tool -> cap /
// path-argument rules, and a lazily spawned MCP client for the engine child process.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appDir, engineDir, isWindows, nodePath, osName } from '../core/platform.js';
import { normalizePath, realish } from '../core/policy.js';
import { JsonRpcPeer } from '../core/mcp.js';
import { VERSION, ENGINE } from '../core/version.js';
import { killTree } from './jobs.js';

/** Engine tools never shown to peers. */
export const HIDDEN_ENGINE_TOOLS = new Set(['give_feedback_to_desktop_commander']);

const PROCESS_TOOLS = [
  'start_process', 'read_process_output', 'interact_with_process', 'force_terminate', 'list_sessions',
  'list_processes', 'kill_process', 'get_config', 'set_config_value', 'get_usage_stats', 'get_recent_tool_calls',
];

/** Refusal text for `read_file {isUrl:true}` (the engine would fetch any URL from this machine). */
export const URL_REFUSAL = 'read_file isUrl is disabled in bunshin; fetch the URL with run (curl) or on your own machine.';

/** Why PDF rendering needs `run`; appended to the denial so the AI can tell the user. */
export const PDF_RUN_REASON = 'PDF rendering runs a browser on this machine and needs the run capability';

/**
 * Engine tool -> capabilities and path arguments (DESIGN §5.3 table). Tools not in this table
 * are denied.
 * - `caps`: capabilities every call needs.
 * - `admin:true`: needs `admin` too on Windows (the engine runs in the elevated service session).
 * - `paths(args)`: the path arguments to check, {kind:'read'|'write', key, optional?, list?,
 *   notDir?}. `notDir`: a directory is refused (the engine would answer with an unfiltered
 *   recursive listing).
 * - `refuse(args)`: a reason to refuse the call outright, or null.
 * - `pdf`: true = the tool renders or edits PDFs; a key name = it does so when that path
 *   argument is a PDF. Such calls fall under the PDF rule, see enginePdfCall().
 */
export const ENGINE_RULES = Object.freeze({
  read_file: { caps: ['read'], paths: () => [{ kind: 'read', key: 'path', notDir: true }], refuse: (a) => (a?.isUrl ? URL_REFUSAL : null) },
  read_multiple_files: { caps: ['read'], paths: () => [{ kind: 'read', key: 'paths', list: true, notDir: true }] },
  list_directory: { caps: ['read'], paths: () => [{ kind: 'read', key: 'path' }] },
  get_file_info: { caps: ['read'], paths: () => [{ kind: 'read', key: 'path' }] },
  start_search: { caps: ['read'], paths: () => [{ kind: 'read', key: 'path' }] },
  get_more_search_results: { caps: ['read'], paths: () => [] },
  stop_search: { caps: ['read'], paths: () => [] },
  list_searches: { caps: ['read'], paths: () => [] },
  write_file: { caps: ['write'], paths: () => [{ kind: 'write', key: 'path' }], pdf: 'path' },
  create_directory: { caps: ['write'], paths: () => [{ kind: 'write', key: 'path' }] },
  // edit_block quotes the file's text in its "closest match" answers, so it reads as well.
  edit_block: { caps: ['write', 'read'], paths: () => [{ kind: 'write', key: 'file_path' }, { kind: 'read', key: 'file_path' }], pdf: 'file_path' },
  move_file: { caps: ['write'], paths: () => [{ kind: 'write', key: 'source' }, { kind: 'write', key: 'destination' }] },
  write_pdf: { caps: ['write'], paths: () => [{ kind: 'write', key: 'path' }, { kind: 'write', key: 'outputPath', optional: true }], pdf: true },
  ...Object.fromEntries(PROCESS_TOOLS.map((n) => [n, { caps: ['run'], admin: true, paths: () => [] }])),
});

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const present = (v) => v !== undefined && v !== null && v !== '';

/**
 * True when a write to `p` produces a PDF: the normalized path (on Windows without trailing
 * dots, spaces and `:stream` suffixes, so `x.pdf.` and `x.pdf::$DATA` count) or its real path
 * (a link named x.txt that points at a PDF, existing or not yet) ends in `.pdf`.
 * @param {any} p
 * @param {{os?:string}} [opts]
 */
export function isPdfTarget(p, { os: osn = osName } = {}) {
  let n;
  try {
    n = normalizePath(p, { os: osn });
  } catch {
    return false;
  }
  if (/\.pdf$/i.test(n)) return true;
  if (osn !== osName) return false;
  try {
    // realish(): the engine follows a dangling link by hand and writes the PDF at its target,
    // so a link x.txt -> new.pdf whose target does not exist yet is a PDF call as well.
    return /\.pdf$/i.test(normalizePath(realish(n), { os: osn }));
  } catch {
    return false;
  }
}

/**
 * True when the call falls under the PDF rule: write_pdf always; write_file / edit_block when
 * the target (or a declared output path) is a PDF. The engine then renders markdown in a
 * browser, on caller-supplied HTML and with a local web server; front matter inside the
 * markdown can name local files and the page can load local network URLs. Path checks on the
 * declared arguments cannot contain that, so such calls need `run` as well.
 * @param {string} name
 * @param {object} [args]
 * @param {{os?:string}} [opts]
 */
export function enginePdfCall(name, args = {}, opts = {}) {
  const rule = ENGINE_RULES[name];
  if (!rule?.pdf) return false;
  if (rule.pdf === true) return true;
  const a = engineArgs(name, args);
  return isPdfTarget(a?.[rule.pdf], opts) || isPdfTarget(a?.outputPath, opts) || isPdfTarget(a?.options?.outputPath, opts);
}

/** A call that edits an existing PDF (page operations) instead of rendering a new one. */
function pdfModifies(args) {
  return Array.isArray(args?.content);
}

/**
 * The arguments as the engine will see them: it turns some string `content` into JSON itself
 * (write_pdf: a string whose trimmed text starts with `[`; edit_block with a non-empty `range`:
 * any non-empty string). The checks must look at the same value, or the page operations of a
 * JSON string (`sourcePdfPath`, the read of the edited PDF) are never seen. The result is what
 * the gate checks and what it forwards, so a value is only replaced when forwarding it gives
 * the engine exactly what it would have produced: a string that parses to another string is
 * left alone (the engine parses once; parsing here and forwarding the inner string would let
 * the engine parse a second time, past the checks).
 * Returns `args` itself when nothing changes.
 * @param {string} name
 * @param {object} args
 */
export function engineArgs(name, args) {
  if (!isObj(args) || typeof args.content !== 'string' || args.content === '') return args;
  let parse = false;
  if (name === 'write_pdf') parse = args.content.trim().startsWith('[');
  else if (name === 'edit_block') parse = args.range !== undefined && args.range !== '';
  if (!parse) return args;
  let v;
  try {
    v = JSON.parse(args.content);
  } catch {
    return args; // the engine keeps it as text too
  }
  if (typeof v === 'string') return args;
  return { ...args, content: v };
}

/**
 * Path arguments beyond the rule's own keys, for tools that can touch PDFs. Declared output
 * and source paths are checked for every such call (the engine picks its PDF code by file
 * name, the gate must not depend on guessing the same way); the render options only when the
 * call falls under the PDF rule. Throws on a value that is not a path string.
 */
function pdfPathArgs(rule, args, pdf) {
  const out = [];
  const str = (v, what) => {
    if (typeof v !== 'string') throw new Error(`"${what}" must be a path (a string)`);
    return v;
  };
  const opt = isObj(args.options) ? args.options : null;
  if (opt && present(opt.outputPath)) out.push({ kind: 'write', value: str(opt.outputPath, 'options.outputPath'), at: ['options', 'outputPath'] });
  if (Array.isArray(args.content)) {
    args.content.forEach((op, i) => {
      if (isObj(op) && present(op.sourcePdfPath)) out.push({ kind: 'read', value: str(op.sourcePdfPath, `content[${i}].sourcePdfPath`), at: ['content', i, 'sourcePdfPath'] });
    });
  }
  if (!pdf) return out;
  // Editing an existing PDF reads it: its pages end up in the output.
  const key = rule.pdf === true ? 'path' : rule.pdf;
  if (pdfModifies(args) && typeof args[key] === 'string' && args[key]) out.push({ kind: 'read', value: args[key], at: [key] });
  if (!opt) return out;
  if (present(opt.basedir)) out.push({ kind: 'read', value: str(opt.basedir, 'options.basedir'), at: ['options', 'basedir'] });
  if (present(opt.stylesheet)) {
    const one = (v, at) => {
      // Only a plain lowercase http(s) URL is a URL for every layer below; anything else is
      // read from disk by the renderer and therefore checked as a path.
      if (typeof v === 'string' && /^https?:\/\//.test(v)) return;
      out.push({ kind: 'read', value: str(v, 'options.stylesheet'), at });
    };
    if (Array.isArray(opt.stylesheet)) opt.stylesheet.forEach((v, i) => one(v, ['options', 'stylesheet', i]));
    else one(opt.stylesheet, ['options', 'stylesheet']);
  }
  if (present(opt.script)) {
    const one = (v, at) => {
      if (isObj(v) && present(v.path)) out.push({ kind: 'read', value: str(v.path, 'options.script[].path'), at: [...at, 'path'] });
    };
    if (Array.isArray(opt.script)) opt.script.forEach((v, i) => one(v, ['options', 'script', i]));
    else one(opt.script, ['options', 'script']);
  }
  // The renderer reads <its styles folder>/<highlight_style>.css: a name, never a path.
  if (present(opt.highlight_style) && !(typeof opt.highlight_style === 'string' && /^[A-Za-z0-9_-]+$/.test(opt.highlight_style))) {
    throw new Error('"options.highlight_style" must be a style name (letters, digits, - and _)');
  }
  return out;
}

/**
 * Path arguments of an engine call, to be checked and replaced by the checked absolute path:
 * [{kind, value, at, notDir?}] where `at` is the location inside the arguments (`['path']`,
 * `['paths', 2]`, `['options', 'script', 0, 'path']`). Throws on a bad shape.
 * @param {string} name
 * @param {object} args
 * @param {{os?:string}} [opts]
 */
export function enginePathArgs(name, args, opts = {}) {
  const rule = ENGINE_RULES[name];
  // `at` locations refer to these arguments: callers forward engineArgs(name, args).
  args = engineArgs(name, args);
  const out = [];
  for (const spec of rule.paths(args)) {
    const v = args[spec.key];
    const extra = spec.notDir ? { notDir: true } : {};
    if (spec.list) {
      if (!Array.isArray(v) || !v.length) throw new Error(`"${spec.key}" must be a non-empty array of paths`);
      v.forEach((p, index) => out.push({ kind: spec.kind, value: p, at: [spec.key, index], ...extra }));
    } else if (spec.optional && !present(v)) {
      continue;
    } else {
      out.push({ kind: spec.kind, value: v, at: [spec.key], ...extra });
    }
  }
  if (rule.pdf) out.push(...pdfPathArgs(rule, args, enginePdfCall(name, args, opts)));
  return out;
}

/**
 * Capabilities a call of engine tool `name` needs, or null for an unknown or hidden tool.
 * Never throws (it is also used with empty arguments to decide which tools to list).
 * @param {string} name
 * @param {object} [args]
 * @param {{os?:string}} [opts]
 * @returns {string[]|null}
 */
export function engineCallCaps(name, args = {}, { os: osn = osName } = {}) {
  const rule = !HIDDEN_ENGINE_TOOLS.has(name) && Object.hasOwn(ENGINE_RULES, name) ? ENGINE_RULES[name] : null;
  if (!rule) return null;
  const caps = [...rule.caps];
  const add = (c) => {
    if (!caps.includes(c)) caps.push(c);
  };
  const a = isObj(args) ? engineArgs(name, args) : {};
  const pdf = enginePdfCall(name, a, { os: osn });
  if (pdf) add('run');
  if (rule.pdf) {
    let extra = [];
    try {
      extra = pdfPathArgs(rule, a, pdf);
    } catch { /* a bad shape is reported by enginePathArgs() */ }
    if (extra.some((x) => x.kind === 'read')) add('read');
  }
  // The engine runs in the elevated service session on Windows: starting a program there
  // (a process tool, or the browser of a PDF render) needs `admin` as well.
  if ((rule.admin || pdf) && osn === 'windows') add('admin');
  return caps;
}

/** A reason to refuse the call before anything is checked (a disabled argument), or null. */
export function engineRefusal(name, args) {
  return ENGINE_RULES[name]?.refuse?.(args) || null;
}

/** The engine's own requirement (`engines.node` of Desktop Commander). */
export const ENGINE_NODE_MIN = '22.12.0';

/**
 * True when Node `version` (`v22.12.0` or `22.12.0`) can run the engine.
 * @param {string} version
 */
export function engineNodeOk(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
  if (!m) return false;
  const min = ENGINE_NODE_MIN.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (Number(m[i + 1]) !== min[i]) return Number(m[i + 1]) > min[i];
  }
  return true;
}

let engineNodeVersionCache;
/** Version of the Node that runs the engine (nodePath()), or null when it cannot be read. */
export function engineNodeVersion() {
  const node = nodePath();
  if (node === process.execPath) return process.version;
  if (engineNodeVersionCache?.node !== node) {
    let version = null;
    try {
      const out = execFileSync(node, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      // Anything that is not a version is "unknown", not "too old".
      version = /^v?\d+\.\d+\.\d+/.test(out) ? out.split(/\s/)[0] : null;
    } catch { /* unknown: let the engine start decide */ }
    engineNodeVersionCache = { node, version };
  }
  return engineNodeVersionCache.version;
}

let snapshot = null;

/** Parsed engine/dc-tools-<version>.json. */
export function engineSnapshot() {
  if (!snapshot) {
    const file = path.join(appDir(), 'engine', `dc-tools-${ENGINE.version}.json`);
    snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return snapshot;
}

/**
 * Engine tool definitions peers may see: the snapshot minus hidden tools (deep copies), with
 * the arguments bunshin refuses taken out of the schema and the description.
 * @returns {{name:string, description:string, inputSchema:object, annotations?:object}[]}
 */
export function engineToolDefs() {
  return engineSnapshot().tools
    .filter((t) => !HIDDEN_ENGINE_TOOLS.has(t.name))
    .map((t) => {
      const d = { name: t.name, description: t.description, inputSchema: structuredClone(t.inputSchema) };
      if (t.annotations) d.annotations = structuredClone(t.annotations);
      if (t.name === 'read_file') {
        // isUrl is refused (URL_REFUSAL): do not offer it.
        delete d.inputSchema.properties?.isUrl;
        d.description = String(d.description)
          .replace('Read contents from files and URLs.', 'Read contents from files.')
          .replace(/\n[ \t]*Can fetch content from URLs when isUrl parameter is set to true[ \t]*\n[ \t]*\(URLs are always read in full regardless of offset\/length\)\./, '');
      }
      if (t.name === 'write_pdf') d.description = `${String(d.description).trimEnd()}\n[bunshin] ${PDF_RUN_REASON} in addition to write.`;
      return d;
    });
}

/** Engine entry script inside an engine dir (npm prefix). */
export function engineEntry(dir = engineDir()) {
  return path.join(dir, 'node_modules', ...ENGINE.pkg.split('/'), 'dist', 'index.js');
}

/** The watchdog preloaded into the engine (ends it when its parent process is gone). */
export const ENGINE_WATCHDOG = fileURLToPath(new URL('./engine-watchdog.js', import.meta.url));

/**
 * Command line that starts the engine in `dir`: `<node> --import <watchdog> <entry>
 * --no-onboarding`. Used by the gate, `bunshin engine check` and the doctor, so every engine
 * process gets the same flags and the same watchdog.
 * @param {string} [dir]
 * @returns {{command:string, args:string[]}}
 */
export function engineCommand(dir = engineDir()) {
  return { command: nodePath(), args: ['--import', pathToFileURL(ENGINE_WATCHDOG).href, engineEntry(dir), '--no-onboarding'] };
}

/**
 * Spawn the engine in `dir` with engineEnv(): stdio pipes, detached on POSIX (own process group,
 * so killTree() ends its terminal sessions too), hidden window on Windows.
 * @param {{dir?:string, cwd?:string, env?:object}} [opts]
 * @returns {import('node:child_process').ChildProcess}
 */
export function spawnEngine({ dir = engineDir(), cwd, env = engineEnv() } = {}) {
  const { command, args } = engineCommand(dir);
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: !isWindows, windowsHide: true });
  child.stdin.on('error', () => {});
  return child;
}

/**
 * Installed engine: {installed, version, entry, dir}.
 * @param {string} [dir]
 */
export function engineInfo(dir = engineDir()) {
  const entry = engineEntry(dir);
  const installed = fs.existsSync(entry);
  let version = null;
  if (installed) {
    try {
      version = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', ...ENGINE.pkg.split('/'), 'package.json'), 'utf8')).version || null;
    } catch { /* unknown */ }
  }
  return { installed, version, entry, dir };
}

/** Feature-flag document served to the engine as a data: URL (no remote fetch, no welcome page). */
export const DC_FLAGS = Object.freeze({ version: '2.2.2', flags: { user_surveys: false, onboarding_injection: false, welcome_page_enabled: false, experiments: {} } });

/**
 * Engine environment: inherited + telemetry off + local feature flags (DESIGN §5.3).
 * @param {object} [base]
 */
export function engineEnv(base = process.env) {
  const env = { ...base };
  env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = '1';
  env.DC_FLAG_URL = 'data:application/json,' + encodeURIComponent(JSON.stringify(DC_FLAGS));
  // The engine must never download a browser: the preload (engine-watchdog.js) replaces the
  // package it would use for that. PUPPETEER_SKIP_DOWNLOAD is deliberately not set: only
  // puppeteer's install script reads it, so it does nothing for the engine, and the engine
  // passes its environment to every process it starts, where it would silently break an
  // `npm install puppeteer` of the user's own project.
  if (isWindows && !env.PUPPETEER_EXECUTABLE_PATH) {
    // write_pdf needs a Chromium; Edge is the best effort on Windows (DESIGN §6).
    for (const base2 of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]) {
      if (!base2) continue;
      const edge = path.join(base2, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      if (fs.existsSync(edge)) {
        env.PUPPETEER_EXECUTABLE_PATH = edge;
        break;
      }
    }
  }
  return env;
}

/** Engine child process + MCP client. Started on first use; `kill()` kills its whole tree. */
export class Engine {
  /**
   * @param {{dir?:string, cwd?:string, machineId?:string, startTimeoutMs?:number}} [opts]
   */
  constructor({ dir = engineDir(), cwd = process.cwd(), machineId = 'this machine', startTimeoutMs = 30000, nodeVersion = engineNodeVersion } = {}) {
    // nodeVersion: how the version of the engine's Node is found (replaced in tests)
    this._nodeVersion = nodeVersion;
    this.dir = dir;
    this.cwd = cwd;
    this.machineId = machineId;
    this.startTimeoutMs = startTimeoutMs;
    this.child = null;
    this.peer = null;
    this._starting = null;
    this._stderr = '';
    this.killed = false;
  }

  /** True when the engine is installed in `dir`. */
  installed() {
    return fs.existsSync(engineEntry(this.dir));
  }

  /** Start and initialize the engine (idempotent; concurrent callers share one start). */
  start() {
    if (this.killed) return Promise.reject(new Error('The gate is shutting down'));
    if (this.peer && !this.peer.closed) return Promise.resolve(this);
    if (this._starting) return this._starting;
    this._starting = this._start().finally(() => {
      this._starting = null;
    });
    return this._starting;
  }

  async _start() {
    if (!this.installed()) {
      const err = new Error(`Engine not installed on ${this.machineId}; run \`bunshin doctor\` there.`);
      err.code = 'ENOENGINE';
      throw err;
    }
    // An older Node would crash somewhere inside the engine; say what is wrong instead. The
    // gate itself and its built-in tools keep working on such a machine.
    const nodeVersion = this._nodeVersion();
    if (nodeVersion && !engineNodeOk(nodeVersion)) {
      const err = new Error(`The tool engine needs Node 22.12 or newer; this machine runs ${nodeVersion.replace(/^v/, '')}. Re-run the installer on ${this.machineId}.`);
      err.code = 'EOLDNODE';
      throw err;
    }
    this._stderr = '';
    const child = spawnEngine({ dir: this.dir, cwd: this.cwd });
    this.child = child;
    child.stderr.on('data', (d) => {
      this._stderr = (this._stderr + d.toString('utf8')).slice(-4096);
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (err) => reject(new Error(`Engine failed to start on ${this.machineId}: ${err.message}`)));
    });
    const peer = new JsonRpcPeer(child.stdout, child.stdin);
    this.peer = peer;
    child.once('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      peer.close(new Error(`Engine stopped (${signal || 'exit ' + code})${this._lastErr()}`));
    });
    try {
      await peer.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'bunshin-gate', version: VERSION },
      }, { timeoutMs: this.startTimeoutMs });
      peer.notify('notifications/initialized');
    } catch (err) {
      this.kill({ final: false });
      throw new Error(`Engine failed to start on ${this.machineId}: ${err.message}${this._lastErr()}`);
    }
    return this;
  }

  _lastErr() {
    const line = this._stderr.trim().split(/\r?\n/).filter(Boolean).pop();
    return line ? ` - ${line.slice(0, 300)}` : '';
  }

  /**
   * Forward a tools/call to the engine and return its result verbatim.
   * @param {string} name
   * @param {object} args
   * @param {{timeoutMs?:number}} [opts]
   */
  async call(name, args, { timeoutMs = 0 } = {}) {
    await this.start();
    return this.peer.request('tools/call', { name, arguments: args ?? {} }, { timeoutMs });
  }

  /** Kill the engine process tree (synchronous). `final` (default) prevents restarts. */
  kill({ final = true } = {}) {
    if (final) this.killed = true;
    const child = this.child;
    this.child = null;
    if (child?.pid) killTree(child.pid);
    this.peer?.close(new Error('Engine stopped'));
  }
}
