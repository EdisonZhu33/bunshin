// Doctor (DESIGN §10): local setup checks and per-machine checks, as OK / WARN / FAIL lines
// with fix hints. Shared by `bunshin doctor` and the gateway's `doctor` tool. Every line states
// something that was looked at just now: a check that cannot be made prints nothing.

import fs from 'node:fs';
import nodeModule from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { exec, execFile } from 'node:child_process';
import { appDir, engineDir, isWindows, launcherPath, nodePath, shellQuotePath } from '../core/platform.js';
import { VERSION, ENGINE } from '../core/version.js';
import { clientPaths, keyPaths, loadConfig, loadMachines, getMachine, readClientKeys, validateRoute } from '../core/clientstore.js';
import { gateAccess, gatePaths, loadGate, loadPeers, listPairs } from '../core/gatestore.js';
import { enginePinned as enginePinnedIn } from '../ops/engine.js';
import { adminKeyCommand } from '../ops/init.js';
import { authorizedKeysFile, renderBlock, replaceBlock } from '../core/authkeys.js';
import { capApplies, CAPS } from '../core/policy.js';
import { JsonRpcPeer } from '../core/mcp.js';
import { readText } from '../core/store.js';
import { engineEnv, engineInfo, spawnEngine, ENGINE_WATCHDOG } from '../gate/engine.js';
import { killTree } from '../gate/jobs.js';
import { findHelpers } from '../gate/desktop-client.js';
import { helloMachine, oneShotGate, replyTimeout } from './conn.js';
import { claudeBin, claudeJsonPath, claudeRegistered, codexConfigPath, codexPresent, codexRegistered } from '../cli/mcp.js';

const ENGINE_START_TIMEOUT_MS = 10000;
/** How long a test start of the engine is watched for a browser download directory. */
const ENGINE_SETTLE_MS = 1500;
/** The tool engine's own requirement (its package.json `engines.node`). */
const ENGINE_NODE_MIN = [22, 12, 0];
/** bunshin itself (gate, gateway, relay) starts on this. */
const NODE_FLOOR = [20, 0, 0];
const LOW_DISK_BYTES = 1024 ** 3;

/** True when version text `v` ("v22.11.0") is lower than `min` ([major, minor, patch]). Unknown text: false. */
export function nodeOlderThan(v, min) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  if (!m) return false;
  for (let i = 0; i < 3; i++) {
    const a = Number(m[i + 1]);
    if (a !== min[i]) return a < min[i];
  }
  return false;
}

/** Directories where the engine (or the puppeteer it bundles) would put a downloaded browser. */
function browserDownloadDirs(home = os.homedir()) {
  return [
    process.env.PUPPETEER_CACHE_DIR,
    path.join(home, '.claude-server-commander', 'puppeteer-cache'),
    path.join(home, '.cache', 'puppeteer'),
  ].filter(Boolean);
}

/** What is in a download directory (two levels), or null when it does not exist. */
function dirState(dir) {
  const level = (d) => {
    let names;
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      return null;
    }
    return names.map((n) => {
      let t = 0;
      try {
        t = fs.statSync(path.join(d, n)).mtimeMs;
      } catch { /* gone again */ }
      return `${n}@${t}`;
    }).join('|');
  };
  const top = level(dir);
  return top === null ? null : `${top}//${level(path.join(dir, 'chrome')) ?? ''}`;
}

/**
 * Start the engine, initialize it and stop it again. While it runs, the places a browser
 * download would land in are watched: the engine starts such a download by itself after
 * `initialized` unless the gate's preload keeps it from doing so.
 * @param {{dir?:string, timeoutMs?:number, settleMs?:number, home?:string}} [opts]
 * @returns {Promise<{ok:boolean, ms?:number, tools?:number, error?:string, download?:string|null}>}
 *   download: a directory that appeared or changed during the start (null: none)
 */
export async function probeEngine({ dir = engineDir(), timeoutMs = ENGINE_START_TIMEOUT_MS, settleMs = ENGINE_SETTLE_MS, home } = {}) {
  if (!engineInfo(dir).installed) return { ok: false, error: 'not installed' };
  const watched = browserDownloadDirs(home).map((d) => ({ dir: d, before: dirState(d) }));
  const changed = () => watched.find((w) => dirState(w.dir) !== w.before)?.dir ?? null;
  const t0 = Date.now();
  const child = spawnEngine({ dir });
  child.stderr.resume();
  const peer = new JsonRpcPeer(child.stdout, child.stdin);
  try {
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    await peer.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bunshin-doctor', version: VERSION } }, { timeoutMs });
    const ms = Date.now() - t0;
    peer.notify('notifications/initialized');
    const list = await peer.request('tools/list', {}, { timeoutMs });
    const until = Date.now() + settleMs;
    let download = changed();
    while (!download && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      download = changed();
    }
    return { ok: true, ms, tools: Array.isArray(list?.tools) ? list.tools.length : 0, download };
  } catch (err) {
    return { ok: false, error: err.message, download: changed() };
  } finally {
    peer.close();
    if (child.exitCode === null && child.signalCode === null) killTree(child.pid);
  }
}

/**
 * Was the installed engine put there from the lockfile this app ships (CONTRACTS §O)? The rule
 * is ops' (`checkEngine().pinned` uses the same function); asked directly so that the engine is
 * not started a second time for it.
 * @returns {boolean}
 */
function enginePinned() {
  return enginePinnedIn(engineDir());
}

/**
 * Run `<launcher> version`: the forced command of every ssh connection starts this file, so it
 * has to be executable where it is (a home directory mounted `noexec` installs fine and then
 * refuses every connection).
 * @param {string} [launcher]
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
export function runLauncher(launcher = launcherPath()) {
  return new Promise((resolve) => {
    const opts = { timeout: 20000, windowsHide: true };
    const done = (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true });
      let why;
      if (err.code === 'ENOENT') why = 'the file does not exist';
      else if (err.code === 'EACCES') why = 'permission denied: it is not executable, or its directory is mounted noexec';
      else if (err.killed) why = 'no answer within 20 s';
      else why = String(stderr || err.message || '').trim().split(/\r?\n/).filter(Boolean).pop() || `exit ${err.code}`;
      resolve({ ok: false, error: why });
    };
    // A .cmd file is run by cmd.exe: one command line, the path quoted for it.
    if (isWindows) exec(`"${launcher}" version`, opts, done);
    else execFile(launcher, ['version'], opts, done);
  });
}

function modeOk(file) {
  if (isWindows) return true;
  try {
    return (fs.statSync(file).mode & 0o077) === 0;
  } catch {
    return true;
  }
}

function capsSummary(caps, osn) {
  const by = { auto: [], confirm: [] };
  for (const c of CAPS) {
    if (!capApplies(c, osn === 'unknown' ? 'windows' : osn)) continue;
    const m = caps?.[c];
    if (m === 'auto' || m === 'confirm') by[m].push(c);
  }
  return by;
}

/** 'ok' | 'missing' | 'denied' for the local gate data. */
function gateAccessState() {
  return gateAccess();
}

const keyBody = (line) => String(line || '').trim().split(/\s+/).slice(0, 2).join(' ');

/** Free space of the volumes bunshin writes to. Prints nothing where it cannot be measured. */
function diskChecks(add, statfs) {
  if (typeof statfs !== 'function') return;
  const places = [['client home', clientPaths().dir], ['gate data', gatePaths().dir], ['engine', engineDir()]];
  /** volume signature -> {free, names, dir} */
  const volumes = new Map();
  for (const [name, dir] of places) {
    let s;
    try {
      if (!fs.existsSync(dir)) continue;
      s = statfs(dir);
    } catch {
      continue;
    }
    const free = Number(s?.bavail) * Number(s?.bsize);
    if (!Number.isFinite(free)) continue;
    const key = `${s.bsize}/${s.blocks}/${s.bavail}`;
    const v = volumes.get(key) || { free, names: [], dir };
    v.names.push(name);
    volumes.set(key, v);
  }
  for (const v of volumes.values()) {
    const gb = (v.free / 1024 ** 3).toFixed(1);
    if (v.free < LOW_DISK_BYTES) add('WARN', `disk: only ${gb} GB free where the ${v.names.join(', ')} live${v.names.length === 1 ? 's' : ''} (${v.dir})`, 'Free up space: logs, partial transfers and the engine need room.');
    else add('OK', `disk: ${gb} GB free (${v.names.join(', ')})`);
  }
}

/**
 * Checks of this machine.
 * @param {(level:string, text:string, hint?:string)=>void} add
 * @param {object} [deps] replacements for what the checks look at (tests): nodeVersion,
 *   gateAccess(), statfs(dir), runLauncher(), probeEngine(), enginePinned(), engineEnv(base),
 *   hookFiles (paths), windows (boolean)
 */
export async function localChecks(add, deps = {}) {
  const d = {
    nodeVersion: process.version,
    gateAccess: gateAccessState,
    statfs: fs.statfsSync,
    runLauncher,
    probeEngine,
    enginePinned,
    engineEnv,
    hookFiles: ['engine-hooks.js', 'engine-stub-browsers.js'].map((f) => path.join(path.dirname(ENGINE_WATCHDOG), f)),
    windows: isWindows,
  };
  // `undefined` keeps the real check; `statfs: null` stands for a platform without it.
  for (const [k, v] of Object.entries(deps)) if (v !== undefined) d[k] = v;
  if (nodeOlderThan(d.nodeVersion, NODE_FLOOR)) add('FAIL', `node ${d.nodeVersion} is too old`, 'Re-run the bunshin installer: it installs its own Node.js (22.12 or newer).');
  else if (nodeOlderThan(d.nodeVersion, ENGINE_NODE_MIN)) add('WARN', `node ${d.nodeVersion} is older than 22.12.0: bunshin runs, but the tool engine (file tools) needs 22.12 or newer`, 'Re-run the bunshin installer on this machine: it installs its own Node.js.');
  else add('OK', `node ${d.nodeVersion} (${nodePath()})`);
  add('OK', `bunshin ${VERSION} (${appDir()})`);

  // Client role
  let config = null;
  try {
    config = loadConfig({ optional: true });
  } catch (err) {
    add('FAIL', `config.json: ${err.message}`, 'Fix or delete the file, then run `bunshin init`.');
  }
  let machines = [];
  try {
    machines = loadMachines().machines;
  } catch (err) {
    add('FAIL', `machines.json: ${err.message}`, `Fix ${clientPaths().machines} (it must be valid JSON).`);
  }
  if (config) {
    add('OK', `client home ${clientPaths().dir} (machine id ${config.machineId})`);
    const k = keyPaths();
    if (!fs.existsSync(k.ai)) add('FAIL', 'ai key missing', 'Run `bunshin init` to create it.');
    else if (!modeOk(k.ai)) add('WARN', `ai key ${k.ai} is readable by other users`, `Run \`chmod 600 ${k.ai}\`; ssh refuses such keys.`);
    else add('OK', 'ai key present');
    if (!fs.existsSync(k.adminPem)) add('WARN', 'admin key missing (needed to manage permissions)', 'Run `bunshin init`.');
    else if (!modeOk(k.adminPem)) add('WARN', 'admin key file is readable by other users', `Run \`chmod 600 ${k.adminPem}\`.`);
    else add('OK', 'admin key present (encrypted)');
  } else if (machines.length) {
    add('FAIL', 'client not initialized but machines.json has machines', 'Run `bunshin init`.');
  } else {
    add('OK', 'client role not set up (this machine does not access others)');
  }
  const bad = [];
  for (const m of machines) {
    if (m.transport === 'local') continue;
    try {
      if (!Array.isArray(m.routes) || !m.routes.length) throw new Error('no routes');
      m.routes.forEach(validateRoute);
    } catch (err) {
      bad.push(`${m.id}: ${err.message}`);
    }
  }
  if (bad.length) add('FAIL', `machines.json has invalid machines: ${bad.join('; ')}`, 'Fix them with `bunshin machine set` or remove them.');
  else if (config || machines.length) add('OK', `machines.json: ${machines.length} machine(s)`);

  // Gate role
  const access = d.gateAccess();
  if (access === 'denied') {
    // On Windows the gate data is for administrators only: a normal terminal must not take
    // "cannot read it" for "there is none" and suggest setting it up again.
    add('WARN', `gate ${gatePaths().dir} exists but this terminal cannot read it: the gate, engine and desktop helper were not checked`, d.windows ? 'Run `bunshin doctor` in an elevated terminal (PowerShell: "Run as administrator").' : 'Run `bunshin doctor` as the account that owns the gate data.');
  } else if (access === 'ok') {
    let gate = null;
    try {
      gate = loadGate();
      const peers = loadPeers().peers;
      add('OK', `gate ${gatePaths().dir} (machine id ${gate.machineId}, ${peers.length} peer(s))`);
      const file = authorizedKeysFile();
      const block = renderBlock(peers, listPairs(), { now: new Date() });
      const text = readText(file, '');
      if (replaceBlock(text, block, { eol: isWindows ? '\r\n' : '\n' }) === text) add('OK', `authorized_keys block in sync (${file})`);
      else add('WARN', `authorized_keys block out of sync (${file})`, 'Run `bunshin gate sync`.');
      // The management key of this client on its own gate (an install without a passphrase
      // gets the key later; without it the UI cannot manage this very machine).
      const mine = config ? readClientKeys().admin : null;
      const self = config ? peers.find((p) => p.id === config.machineId) : null;
      if (mine && self && keyBody(self.keys?.admin) !== keyBody(mine)) {
        // On Windows the gate data is written by administrators only, and `bunshin` may not be
        // on the PATH of an elevated terminal: the full path of the launcher.
        const launcher = d.windows ? shellQuotePath(launcherPath(), 'windows') : 'bunshin';
        const where = d.windows ? ' in an elevated terminal' : '';
        const setKey = adminKeyCommand(self.id, mine, { launcher });
        add('WARN', `this machine's own entry on its gate (peer ${self.id}) has ${self.keys?.admin ? 'another' : 'no'} management key: it cannot be managed from here`,
          `Run${where}: \`${self.keys?.admin ? setKey : `${launcher} init --self`}\`.`);
      }
    } catch (err) {
      add('FAIL', `gate data: ${err.message}`, 'Run `bunshin gate init` (keeps existing peers).');
    }
    const launcher = launcherPath();
    const lr = await d.runLauncher(launcher);
    if (lr.ok) add('OK', `launcher runs (${launcher})`);
    else add('FAIL', `launcher ${launcher} cannot be executed (${lr.error}): every ssh connection to this machine starts it and will fail`, 'Re-run the installer; the bunshin directory must not be on a filesystem mounted noexec.');

    const v = engineInfo().version;
    if (!v) add('FAIL', `engine not installed (${engineDir()})`, 'Run `bunshin engine install`.');
    else if (v !== ENGINE.version) add('WARN', `engine ${v} installed, bunshin is tested with ${ENGINE.version}`, 'Run `bunshin engine install`.');
    else add('OK', `engine ${ENGINE.pkg}@${v}`);
    let probe = null;
    if (v) {
      if (d.enginePinned() === false) add('WARN', 'engine dependencies were not installed from the pinned lockfile; run "bunshin engine install --force"');
      probe = await d.probeEngine();
      if (probe.ok) add('OK', `engine starts (initialize ${probe.ms} ms, ${probe.tools} tools)`);
      else add('FAIL', `engine does not start: ${probe.error}`, 'Run `bunshin engine install` again.');
    }
    // Telemetry and downloads: what the gate really hands the engine, not what it should.
    const eenv = d.engineEnv({});
    const problems = [];
    if (eenv.DESKTOP_COMMANDER_DISABLE_TELEMETRY !== '1') problems.push('the engine environment lacks DESKTOP_COMMANDER_DISABLE_TELEMETRY=1');
    if (!String(eenv.DC_FLAG_URL || '').startsWith('data:')) problems.push('the engine would fetch its feature flags from the network (DC_FLAG_URL is not local)');
    // PUPPETEER_SKIP_DOWNLOAD is deliberately not checked: the gate no longer sets it (only
    // puppeteer's install script reads it, and it leaked into every start_process child). The
    // runtime download is blocked by the resolve hook, checked through hookFiles below.
    for (const f of d.hookFiles) if (!fs.existsSync(f)) problems.push(`${path.basename(f)} is missing (it keeps the engine from downloading a browser)`);
    if (typeof nodeModule.registerHooks !== 'function' && typeof nodeModule.register !== 'function') problems.push(`node ${d.nodeVersion} cannot load the hook that keeps the engine from downloading a browser`);
    if (probe?.download) problems.push(`a browser download directory appeared while the engine started (${probe.download})`);
    if (problems.length) add('FAIL', `engine telemetry / downloads: ${problems.join('; ')}`, 'Reinstall bunshin (`bunshin update`).');
    else add('OK', `engine telemetry off, no browser download (checked: engine environment, preload hook${probe?.ok ? ', a test start' : ''})`);
    if (d.windows || gate?.os === 'windows') {
      // Rendezvous files of running helpers (readable only when elevated; DESIGN §7).
      const found = findHelpers()[0] || null;
      if (found) add('OK', `desktop helper running (user ${found.user || '?'}, session ${found.sessionId ?? '?'})`);
      else add('WARN', 'desktop helper not running (screenshots, keyboard/mouse and confirmations unavailable)', 'Log in to Windows, or start the scheduled task `bunshin-desktop`.');
    }
  } else {
    add('OK', 'gate role not set up (others cannot access this machine)');
  }

  diskChecks(add, d.statfs);

  // MCP registration
  const claudeSeen = Boolean(claudeBin()) || fs.existsSync(claudeJsonPath());
  if (claudeSeen) {
    if (claudeRegistered()) add('OK', 'registered in Claude Code');
    else add('WARN', 'not registered in Claude Code', 'Run `bunshin mcp register --claude --instructions`.');
  }
  if (codexPresent()) {
    if (codexRegistered()) add('OK', `registered in Codex (${codexConfigPath()})`);
    else add('WARN', 'not registered in Codex', 'Run `bunshin mcp register --codex --instructions`.');
  }
  if (!claudeSeen && !codexPresent() && config) add('WARN', 'no MCP client (Claude Code / Codex) found on this machine', 'Install one, then run `bunshin mcp register --instructions`.');
}

/**
 * Checks of one machine.
 * @param {object} m machines.json entry
 * @param {(level:string, text:string, hint?:string)=>void} add
 * @param {object} [deps] hello(machine, opts), oneShot(machine, mode, arg, opts): replacements
 *   (tests); timeScale: factor on every timeout (tests); agentSock: an unlocked management key,
 *   which adds the check that the machine accepts it
 */
export async function machineChecks(m, add, deps = {}) {
  const { hello: helloFn = helloMachine, oneShot = oneShotGate, timeScale = 1, agentSock } = deps;
  const tag = m.name && m.name !== m.id ? `${m.id} (${m.name})` : m.id;
  // The time allowed per connection attempt follows the route: a machine behind a jump host
  // or a relay needs two handshakes before it can answer.
  const h = await helloFn(m, { refresh: true, timeoutMs: replyTimeout(m, 15000) * timeScale });
  if (!h.ok) {
    if (h.code === 'EGATE') add('FAIL', `${tag}: the gate refused: ${h.error}`, 'Ask the owner of that machine to check your access (bunshin UI → 权限).');
    else add('FAIL', `${tag}: cannot reach (${h.error})`, 'Check that the machine is on, sshd is running and the route is right (`bunshin machine list`).');
    return;
  }
  const hello = h.hello;
  add('OK', `${tag}: reachable via ${h.route} (${h.ms} ms)`);
  if (hello.version === VERSION) add('OK', `${tag}: bunshin ${hello.version}`);
  else add('WARN', `${tag}: bunshin ${hello.version || '?'} there, ${VERSION} here`, `Run \`bunshin update --machine ${m.id}\`.`);
  if (hello.node && nodeOlderThan(hello.node, ENGINE_NODE_MIN)) {
    add('WARN', `${tag}: Node.js ${hello.node} there is older than 22.12.0: bunshin runs, but the tool engine (file tools) needs 22.12 or newer`, `Re-run the bunshin installer on ${m.id}: it installs its own Node.js.`);
  }
  const osn = hello.os || m.os;
  const caps = capsSummary(hello.caps, osn);
  if (!caps.auto.length && !caps.confirm.length) add('WARN', `${tag}: you have no permissions there`, 'Ask the owner to grant some in the bunshin UI.');
  else add('OK', `${tag}: caps auto: ${caps.auto.join(', ') || '-'}${caps.confirm.length ? `; confirm: ${caps.confirm.join(', ')}` : ''}`);
  if (!hello.engineVersion) add('WARN', `${tag}: engine not installed (file tools unavailable)`, `Run \`bunshin engine install\` on ${m.id}.`);
  else if (hello.engineVersion !== ENGINE.version) add('WARN', `${tag}: engine ${hello.engineVersion}, expected ${ENGINE.version}`, `Run \`bunshin engine install\` on ${m.id}.`);
  if (osn === 'windows') {
    if (hello.service?.elevated === false) {
      add('WARN', `${tag}: the gate there does not run elevated: \`run\` with session "service" has no administrator rights, and permission changes and updates on that machine will fail`,
        `The account bunshin logs in as on ${m.id} must be an administrator; re-run install.ps1 there in an elevated PowerShell.`);
    }
    if (hello.desktop?.available) add('OK', `${tag}: desktop helper available${hello.desktop.user ? ` (${hello.desktop.user})` : ''}`);
    else add('WARN', `${tag}: desktop helper not available`, 'Someone must be logged in on that machine for screenshots and keyboard/mouse.');
  }
  if (agentSock) {
    // The ai key works (above). When the management key is refused, the machine was set up
    // before this client had one.
    try {
      const { reply } = await oneShot(m, 'hello', null, { key: 'admin', agentSock, timeoutMs: replyTimeout(m, 15000) * timeScale });
      if (reply?.ok === false) add('WARN', `${tag}: the management key is refused there (${reply.error})`, `Run \`bunshin machine admin-key ${m.id}\`.`);
      else add('OK', `${tag}: management key accepted`);
    } catch (err) {
      add('WARN', `${tag}: the management key is not accepted there (${err.message})`, `Run \`bunshin machine admin-key ${m.id}\`.`);
    }
  }
  try {
    const { reply } = await oneShot(m, 'status', null, { timeoutMs: replyTimeout(m, 20000) * timeScale });
    if (reply?.ok === false) add('WARN', `${tag}: status refused: ${reply.error}`);
    else {
      const w = Array.isArray(reply?.warnings) ? reply.warnings : [];
      for (const x of w) add('WARN', `${tag}: ${x}`, 'Free up space or move data.');
      if (!w.length) add('OK', `${tag}: status ok`);
    }
  } catch (err) {
    add('WARN', `${tag}: status failed: ${err.message}`);
  }
}

/**
 * Run the doctor.
 * @param {{machineId?:string, local?:boolean, machines?:boolean, agentSock?:string}} [opts]
 *   machineId: only check that machine. local (default: !machineId): include the checks of
 *   this machine. machines (default true): `false` contacts no machine at all (with
 *   `local: true`: this machine only). agentSock: socket of an agent holding the unlocked
 *   management key; each machine is then also asked whether it accepts that key.
 * @param {object} [deps] passed to localChecks / machineChecks (tests)
 * @returns {Promise<{lines:{level:'OK'|'WARN'|'FAIL', text:string, hint?:string}[], ok:boolean}>}
 */
export async function runDoctor({ machineId, local, machines: withMachines = true, agentSock } = {}, deps = {}) {
  const lines = [];
  const add = (level, text, hint) => lines.push(hint ? { level, text, hint } : { level, text });
  if (local ?? !machineId) await localChecks(add, deps);
  let machines = [];
  if (withMachines === false) {
    // only this machine
  } else if (machineId) {
    let m = null;
    try {
      m = getMachine(machineId);
    } catch (err) {
      add('FAIL', `machines.json: ${err.message}`);
    }
    if (!m) add('FAIL', `unknown machine "${machineId}"`, 'See `bunshin machine list`.');
    else machines = [m];
  } else {
    try {
      machines = loadMachines().machines;
    } catch { /* reported by the local checks */ }
  }
  const per = await Promise.all(machines.map(async (m) => {
    const out = [];
    await machineChecks(m, (level, text, hint) => out.push(hint ? { level, text, hint } : { level, text }), { ...deps, agentSock });
    return out;
  }));
  for (const p of per) lines.push(...p);
  return { lines, ok: !lines.some((l) => l.level === 'FAIL') };
}

/**
 * Doctor lines as plain text (`OK   text` / `WARN text  -> hint`).
 * @param {{lines:object[]}} result
 */
export function formatDoctor(result) {
  return result.lines.map((l) => `${l.level.padEnd(4)} ${l.text}${l.hint ? `\n     -> ${l.hint}` : ''}`).join('\n');
}
