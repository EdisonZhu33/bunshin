// Native gate tools (DESIGN §5.4): schemas, capability rules and handlers. Engine tools are
// in engine.js; mcp-session.js authorizes every call before a handler runs.

import { textResult, errorResult } from '../core/mcp.js';
import { readNotes, writeNotes } from '../core/gatestore.js';
import { formatTable } from '../cli/util.js';
import { formatHelperRun, getJob, jobOutput, jobStatusText, listJobs, markJobAnnounced, pageTrailer, startJob, stopJob } from './jobs.js';
import { systemStatus } from './sysinfo.js';
import { desktopInfo, desktopUnavailableMessage } from './desktop-client.js';

const str = (description) => ({ type: 'string', description });
const num = (description, extra = {}) => ({ type: 'number', description, ...extra });
const ann = (title, readOnly, extra = {}) => ({ title, readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: false, ...extra });

/** Native tool definitions as listed to peers (name, description, inputSchema, annotations). */
export const NATIVE_TOOLS = Object.freeze([
  {
    name: 'run',
    description: 'Run a shell command on this machine and wait for it (timeout_s default 60, max 600). Returns `exit=<code> (<ms> ms)`, stdout and a [stderr] section; output is decoded to UTF-8 and long output keeps the first 20 KB and last 80 KB (the rest can be read with run_output and offset). If the command is still running at the timeout it keeps running: the result says status=running with an id; call run_output with that id to wait for more output or run_kill to stop it. Commands stop when the bunshin connection closes; use job_start for long tasks. Linux/macOS: bash -lc (sh -c without bash). Windows: PowerShell 5.1 (separate commands with `;`), or shell "cmd"; session "desktop" runs in the logged-in user\'s desktop session (not elevated, unless the desktop helper was set up elevated: then it also needs admin). In the desktop session only powershell and cmd exist and a command that is still running at timeout_s is stopped: there is no id and no run_output, so choose timeout_s up to 600.',
    inputSchema: {
      type: 'object',
      properties: {
        command: str('Command line to run.'),
        cwd: str('Working directory (default: the home directory).'),
        timeout_s: num('Seconds to wait before returning status=running (default 60, max 600).', { minimum: 1, maximum: 600 }),
        session: { type: 'string', enum: ['auto', 'service', 'desktop'], description: 'Windows only: service = elevated background session (needs admin), desktop = the logged-in user\'s desktop session (the command is stopped at timeout_s), auto = service if allowed else desktop.' },
        shell: { type: 'string', enum: ['powershell', 'cmd', 'bash', 'sh'], description: 'Shell to use (default: powershell on Windows, bash elsewhere; the Windows desktop session has only powershell and cmd).' },
      },
      required: ['command'],
    },
    annotations: ann('Run Command', false, { openWorldHint: true }),
  },
  {
    name: 'run_output',
    description: 'Wait up to wait_s seconds (default 10, max 300) for a command started by run to finish, then return its output since the last read and its status (status=running or exit=<code>). With offset it returns that part of the complete output instead (stdout and stderr in the order they arrived, at most 100 KB per call) and a next_offset to continue from; this also works after the command ended, for a run whose result said output was omitted or that was still running.',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Run id returned by run.'),
        wait_s: num('Seconds to wait (default 10, max 300; default 0 with offset).', { minimum: 0, maximum: 300 }),
        offset: { type: 'integer', minimum: 0, description: 'Byte position in the complete output to read from (0 = start). Leave out to get only the new output.' },
        length: { type: 'integer', minimum: 1, maximum: 102400, description: 'Bytes to return with offset (default and max 102400).' },
      },
      required: ['id'],
    },
    annotations: ann('Read Command Output', true),
  },
  {
    name: 'run_kill',
    description: 'Kill a command started by run (its whole process tree) and return its remaining output.',
    inputSchema: { type: 'object', properties: { id: str('Run id returned by run.') }, required: ['id'] },
    annotations: ann('Kill Command', false),
  },
  {
    name: 'job_start',
    description: 'Start a long-running command as a detached job that survives disconnects. Output goes to a log on this machine; use job_output to read it, job_list to see jobs, job_stop to stop one. Returns the job id. Finished jobs are removed after 14 days.',
    inputSchema: { type: 'object', properties: { command: str('Command line to run.'), cwd: str('Working directory (default: the home directory).'), name: str('Short name for the job list.') }, required: ['command'] },
    annotations: ann('Start Job', false, { openWorldHint: true }),
  },
  {
    name: 'job_list',
    description: 'List the last 50 jobs on this machine, newest first, with status (running, finished with exit code, stopped, unknown).',
    inputSchema: { type: 'object', properties: {} },
    annotations: ann('List Jobs', true),
  },
  {
    name: 'job_output',
    description: 'Show the last lines of a job\'s output (tail_lines default 200) and its status. With offset it returns that part of the log instead (at most 100 KB per call) and a next_offset to continue from, so a long log can be read completely.',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Job id.'),
        tail_lines: num('Number of lines from the end (default 200, max 5000).', { minimum: 1, maximum: 5000 }),
        offset: { type: 'integer', minimum: 0, description: 'Byte position in the log to read from (0 = start). Leave out to get the last lines.' },
        length: { type: 'integer', minimum: 1, maximum: 102400, description: 'Bytes to return with offset (default and max 102400).' },
      },
      required: ['id'],
    },
    annotations: ann('Read Job Output', true),
  },
  {
    name: 'job_stop',
    description: 'Stop a running job (kills its process tree). A job whose process cannot be identified any more (status unknown) is not touched.',
    inputSchema: { type: 'object', properties: { id: str('Job id.') }, required: ['id'] },
    annotations: ann('Stop Job', false),
  },
  {
    name: 'notes_get',
    description: 'Read this machine\'s notes (说明书): how to work on this machine, conventions, gotchas. Read them before first use.',
    inputSchema: { type: 'object', properties: {} },
    annotations: ann('Read Machine Notes', true),
  },
  {
    name: 'notes_set',
    description: 'Update this machine\'s notes: `content` replaces them, `append` adds one dated bullet line. Record durable facts other AIs should know (e.g. where projects live, quirks).',
    inputSchema: { type: 'object', properties: { content: str('New full notes text (replaces).'), append: str('Text of one bullet to append.') } },
    annotations: ann('Update Machine Notes', false, { destructiveHint: false }),
  },
  {
    name: 'status',
    description: 'System status of this machine: uptime, CPU load, memory, disks, NVIDIA GPUs, desktop helper state and warnings (e.g. disk almost full).',
    inputSchema: { type: 'object', properties: {} },
    annotations: ann('System Status', true),
  },
  {
    name: 'screenshot',
    description: 'Take a screenshot of the Windows desktop (default: primary monitor, scaled to fit max_width 1600 and max_height 1600, JPEG). Returns the image and the mapping from image to screen coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        monitor: { description: 'Monitor index or "all" (default: primary).', anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string', enum: ['all'] }] },
        region: { type: 'object', description: 'Screen region in physical pixels.', properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } }, required: ['x', 'y', 'width', 'height'] },
        max_width: num('Maximum image width in pixels (default 1600).', { minimum: 100, maximum: 7680 }),
        max_height: num('Maximum image height in pixels (default 1600).', { minimum: 100, maximum: 7680 }),
        format: { type: 'string', enum: ['jpeg', 'png'], description: 'Image format (default jpeg).' },
      },
    },
    annotations: ann('Screenshot', true),
  },
  {
    name: 'desktop_windows',
    description: 'List visible top-level windows on the Windows desktop (title, process, position, size, minimized, foreground).',
    inputSchema: { type: 'object', properties: {} },
    annotations: ann('List Windows', true),
  },
  {
    name: 'input',
    description: 'Drive keyboard and mouse on the Windows desktop. actions: {type:"move",x,y} {type:"click",x?,y?,button?,count?} {type:"down"|"up",button?} {type:"scroll",dy,dx?,x?,y?} (dy in wheel notches, + = up) {type:"type",text} {type:"key",keys:"ctrl+shift+esc"} {type:"wait",ms} {type:"focus",hwnd?|title?} {type:"launch",path,args?}. coords "image" maps x,y from the last screenshot image; default "screen" (physical pixels). screenshot_after also needs the screen permission. With an elevated desktop helper input also needs admin.',
    inputSchema: {
      type: 'object',
      properties: {
        actions: { type: 'array', items: { type: 'object' }, description: 'Actions to perform in order.' },
        coords: { type: 'string', enum: ['screen', 'image'], description: 'Coordinate space of x/y (default screen).' },
        screenshot_after: { type: 'boolean', description: 'Take a screenshot after the actions (needs the screen permission too).' },
      },
      required: ['actions'],
    },
    annotations: ann('Keyboard and Mouse', false, { openWorldHint: true }),
  },
  {
    name: 'clipboard',
    description: 'Get or set the Windows clipboard text.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'set'] }, text: str('Text for action "set".') }, required: ['action'] },
    annotations: ann('Clipboard', false),
  },
  {
    name: 'notify',
    description: 'Show a notification (toast) to the person at this Windows machine. Refused when notifications are switched off on the machine.',
    inputSchema: { type: 'object', properties: { title: str('Title.'), message: str('Message.') }, required: ['title', 'message'] },
    annotations: ann('Notify User', false, { destructiveHint: false }),
  },
]);

const clip = (s, n = 300) => {
  const t = String(s ?? '');
  return t.length > n ? t.slice(0, n) : t;
};

/** Windows: which session `run` uses for these args ('service' | 'desktop'); POSIX: 'service'. */
export function runSession(args, ctx) {
  if (ctx.os !== 'windows') return 'service';
  const s = args?.session || 'auto';
  if (s === 'service' || s === 'desktop') return s;
  return ctx.decide('admin').mode !== 'deny' ? 'service' : 'desktop';
}

async function needDesktop(ctx) {
  const d = await ctx.desktop();
  if (!d) throw new Error(desktopUnavailableMessage(ctx.machineId));
  return d;
}

function jsonText(v) {
  return JSON.stringify(v, null, 2);
}

function clampInt(v, min, max, dflt) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, n)) : dflt;
}

// --- elevated desktop helper: what it does runs with administrator rights, so it needs `admin` ---
//
// Capabilities are computed synchronously before a call is authorized, but whether the helper
// is elevated is only known after asking it. So `caps` adds `admin` from what is known without
// asking (the machine's desktopElevated switch, or what the helper said last time in this
// session), and the handler asks the helper and authorizes `admin` itself when `caps` did not.

/** Last answer of the helper per context (one context = one session of one peer): {elevated, at}. */
const elevatedSeen = new WeakMap();
/**
 * How long that answer is used by `caps`. After it the handler asks again, so a helper that was
 * restarted without elevation does not stay "needs admin" for the rest of a long session.
 */
const ELEVATED_HINT_MS = 30000;
/** Capabilities `caps` returned for an arguments object, read back by the handler of that call. */
const capsGiven = new WeakMap();

function elevatedHint(ctx) {
  if (ctx.features?.desktopElevated === true) return true;
  const seen = elevatedSeen.get(ctx);
  return Boolean(seen && seen.elevated && Date.now() - seen.at < ELEVATED_HINT_MS);
}

function rememberCaps(args, caps) {
  if (args && typeof args === 'object') capsGiven.set(args, caps);
  return caps;
}

/** true / false, or null when a helper is there but did not say (it did not answer the ping). */
async function helperElevated(ctx) {
  if (ctx.features?.desktopElevated === true) return true;
  // `ctx.desktopInfo` lets a context supply the state itself (tests); the gate uses the helper's.
  const info = typeof ctx.desktopInfo === 'function' ? await ctx.desktopInfo() : await desktopInfo();
  if (!info?.available) return null;
  const elevated = info.elevated === true;
  elevatedSeen.set(ctx, { elevated, at: Date.now() });
  return elevated;
}

/**
 * Error text when the helper is elevated and this peer may not use `admin`, else null. Asks for
 * confirmation when `admin` is in confirm mode and the call was not authorized with it already.
 * A helper that does not answer is not assumed to be unelevated: the call fails and can be retried.
 */
async function elevatedProblem(ctx, tool, args, summary) {
  if (capsGiven.get(args)?.includes('admin')) return null;
  const elevated = await helperElevated(ctx);
  if (elevated === false) return null;
  if (elevated === null) return `The desktop helper on ${ctx.machineId} did not answer when asked whether it runs elevated; try again.`;
  const auth = await ctx.authorize({ tool, caps: ['admin'], summary });
  return auth.ok ? null : auth.error;
}

/**
 * The helper's own refusals, said in a way the AI can act on. An `input` call that was cut
 * short says how many of its actions were done: sending the whole list again would do those
 * twice.
 */
function helperProblem(ctx, err) {
  const m = String(err?.message ?? err);
  if (/^confirm-pending:/i.test(m)) {
    const got = /(\d+) of (\d+) action\(s\) were done/.exec(m);
    const part = got && Number(got[1]) > 0 ? ` ${got[1]} of ${got[2]} actions were done before the dialog opened; do not send those again.` : '';
    return `A confirmation dialog is open on ${ctx.machineId}; try again after it was answered.${part}`;
  }
  const late = /^timeout: (\d+) of (\d+) actions done/.exec(m);
  if (late) {
    // The action that was cut short does not count as done: a wait stops in the middle and a
    // long text between two batches of characters.
    return `input ran out of time on ${ctx.machineId}: ${late[1]} of ${late[2]} actions were done and the next one may be partly done (a long text can stop in the middle). Look at the screen before sending the rest.`;
  }
  return null;
}

// --- desktop session `run` ---------------------------------------------------------------------

/** Profile directory of the desktop user per helper connection (asked once). */
const desktopHome = new WeakMap();

/**
 * Working directory for the desktop session: a leading `~` means the profile of the user logged
 * in there, who need not be the account the gate runs as. `~` alone is the helper's default.
 */
async function desktopCwd(d, cwd) {
  if (typeof cwd !== 'string' || !cwd) return undefined;
  if (cwd === '~') return undefined;
  if (!/^~[\\/]/.test(cwd)) return cwd;
  let home = desktopHome.get(d);
  if (!home) {
    const r = await d.call('run', { command: 'echo %USERPROFILE%', shell: 'cmd', timeoutMs: 10000 }, { timeoutMs: 15000 });
    home = String(r?.stdout ?? '').trim().split(/\r?\n/).pop() || '';
    if (!/^[A-Za-z]:\\|^\\\\/.test(home)) throw new Error(`Cannot expand "~" in cwd: the desktop session did not report its profile directory. Give an absolute path.`);
    desktopHome.set(d, home);
  }
  return home.replace(/[\\/]+$/, '') + '\\' + cwd.slice(2).replace(/\//g, '\\');
}

async function desktopRun(ctx, a) {
  if (a.shell === 'bash' || a.shell === 'sh') {
    return errorResult(`shell "${a.shell}" is not available in the desktop session of ${ctx.machineId}: use powershell or cmd there (session "service" can run it and needs admin).`);
  }
  const d = await needDesktop(ctx);
  const denied = await elevatedProblem(ctx, 'run', a, clip(a.command));
  if (denied) return errorResult(denied);
  const timeoutMs = Math.max(1, Math.min(600, Number(a.timeout_s) || 60)) * 1000;
  try {
    const params = { command: a.command, timeoutMs };
    const cwd = await desktopCwd(d, a.cwd);
    if (cwd) params.cwd = cwd;
    if (a.shell === 'cmd' || a.shell === 'powershell') params.shell = a.shell;
    const t0 = Date.now();
    const r = await d.call('run', params, { timeoutMs: timeoutMs + 5000 });
    return textResult(formatHelperRun(r, Date.now() - t0));
  } catch (err) {
    const known = helperProblem(ctx, err);
    if (known) return errorResult(known);
    throw err;
  }
}

// --- screenshot --------------------------------------------------------------------------------

const SHOT_DEFAULT = 1600;

async function screenshotResult(ctx, d, args = {}) {
  const params = {};
  if (args.monitor !== undefined) params.monitor = args.monitor;
  if (args.region) params.region = args.region;
  params.maxWidth = clampInt(args.max_width, 100, 7680, SHOT_DEFAULT);
  params.maxHeight = clampInt(args.max_height, 100, 7680, SHOT_DEFAULT);
  params.format = args.format === 'png' ? 'png' : 'jpeg';
  let r = await d.call('screenshot', params, { timeoutMs: 20000 });
  // A helper that does not know maxHeight returns a portrait monitor or a tall region at full
  // height: take it once more, narrow enough for the height to fit.
  if (Number(r?.height) > params.maxHeight && Number(r?.width) > 0) {
    const narrower = Math.max(1, Math.floor((Number(r.width) * params.maxHeight) / Number(r.height)));
    r = await d.call('screenshot', { ...params, maxWidth: narrower }, { timeoutMs: 20000 });
  }
  const src = r?.source || { x: 0, y: 0, width: r?.width, height: r?.height };
  const scale = Number(r?.scale) || 1;
  const text = `image ${r?.width}x${r?.height} of screen region x=${src.x} y=${src.y} ${src.width}x${src.height}, scale ${scale}: `
    + `image (ix,iy) -> screen (${src.x} + ix/${scale}, ${src.y} + iy/${scale}). input with coords "image" maps this automatically.`;
  return [{ type: 'image', data: r?.data, mimeType: r?.mime || (params.format === 'png' ? 'image/png' : 'image/jpeg') }, { type: 'text', text }];
}

// --- input -------------------------------------------------------------------------------------

/** Base time for an `input` call, as before. */
const INPUT_BASE_MS = 15000;
/** The helper types 32 characters per 8 ms pause; 1 ms per character leaves a wide margin. */
const INPUT_MS_PER_CHAR = 1;
/** Moving, focusing and launching take time of their own. */
const INPUT_MS_PER_ACTION = 100;
/** No single call may hold the keyboard and mouse for longer. */
const INPUT_MAX_MS = 600000;

/** How long the gate waits for the helper to carry out `actions`. */
export function inputTimeoutMs(actions) {
  let ms = INPUT_BASE_MS;
  for (const x of Array.isArray(actions) ? actions : []) {
    ms += INPUT_MS_PER_ACTION;
    if (x?.type === 'wait') ms += Math.max(0, Math.min(10000, Number(x.ms) || 0));
    if (x?.type === 'type') ms += String(x.text ?? '').length * INPUT_MS_PER_CHAR;
  }
  return Math.min(INPUT_MAX_MS, Math.round(ms));
}

/**
 * Actions as they may be written to the audit log and shown in the tray: what was typed is
 * content (it can be a password), so only its length is kept.
 */
function redactActions(actions) {
  if (!Array.isArray(actions)) return [];
  return actions.map((x) => (x && typeof x === 'object' && x.type === 'type' ? `type <${String(x.text ?? '').length} chars>` : x));
}

// --- jobs of other accessors on Windows ----------------------------------------------------------
//
// A job on Windows was started with `admin` and runs elevated. Reading its output or stopping
// it is an administrator matter too, unless it is the caller's own job.

function foreignJob(ctx, id) {
  if (ctx.os !== 'windows') return false;
  try {
    return getJob(id).peer !== ctx.peerId;
  } catch {
    return false; // unknown or invalid id: the handler reports it
  }
}

function jobCaps(a, ctx) {
  return rememberCaps(a, foreignJob(ctx, a?.id) ? ['run', 'admin'] : ['run']);
}

/** Error result when `admin` is needed for this job and was not part of the authorization. */
async function foreignJobProblem(ctx, tool, a) {
  if (!foreignJob(ctx, a?.id) || capsGiven.get(a)?.includes('admin')) return null;
  const auth = await ctx.authorize({ tool, caps: ['admin'], summary: String(a?.id ?? '') });
  return auth.ok ? null : errorResult(auth.error);
}

/** May this peer see the jobs of other accessors in job_list? */
function seesAllJobs(ctx) {
  if (ctx.os !== 'windows') return true;
  const mode = ctx.decide('admin').mode;
  // Confirm mode: only after the person approved `admin` for this session; a list is not worth a dialog.
  return mode === 'auto' || (mode === 'confirm' && ctx.sessionAllowed?.has?.('admin') === true);
}

/** The peer that started a job has now seen it end: no separate notice is needed. */
function seenByOwner(ctx, job, status) {
  if (job.peer === ctx.peerId && (status.status === 'finished' || status.status === 'stopped')) markJobAnnounced(job.id);
}

/**
 * Rules for native tools: caps(args, ctx) -> capabilities needed (all must pass; [] = any
 * peer), summary(args) for audit and confirm dialogs, os = only on that OS, handler.
 */
const RULES = {
  run: {
    caps: (a, ctx) => {
      if (ctx.os !== 'windows') return ['run'];
      if (runSession(a, ctx) === 'service') return ['run', 'admin'];
      return rememberCaps(a, elevatedHint(ctx) ? ['run', 'admin'] : ['run']);
    },
    summary: (a) => a?.command,
    async handler(ctx, a) {
      if (typeof a?.command !== 'string' || !a.command.trim()) return errorResult('run needs a non-empty "command".');
      if (a.session === 'desktop' && ctx.os !== 'windows') return errorResult('session "desktop" is only available on Windows.');
      if (ctx.os === 'windows' && runSession(a, ctx) === 'desktop') return desktopRun(ctx, a);
      const r = await ctx.runs.start(a);
      return textResult(r.text);
    },
  },
  run_output: {
    caps: () => ['run'],
    summary: (a) => a?.id,
    async handler(ctx, a) {
      return textResult((await ctx.runs.output(a?.id, a?.wait_s, { offset: a?.offset, length: a?.length })).text);
    },
  },
  run_kill: {
    caps: () => ['run'],
    summary: (a) => a?.id,
    async handler(ctx, a) {
      return textResult((await ctx.runs.kill(a?.id)).text);
    },
  },
  job_start: {
    caps: (a, ctx) => (ctx.os === 'windows' ? ['run', 'admin'] : ['run']),
    summary: (a) => a?.command,
    async handler(ctx, a) {
      if (typeof a?.command !== 'string' || !a.command.trim()) return errorResult('job_start needs a non-empty "command".');
      const meta = await startJob({ command: a.command, cwd: a.cwd, name: a.name, peer: ctx.peerId, os: ctx.os });
      return textResult(`Started job ${meta.id} (pid ${meta.pid}). Use job_output with id "${meta.id}" to read its output.`);
    },
  },
  job_list: {
    caps: () => ['run'],
    summary: () => '',
    async handler(ctx) {
      const all = listJobs({ limit: 50 });
      const jobs = seesAllJobs(ctx) ? all : all.filter((j) => j.peer === ctx.peerId);
      const hidden = all.length - jobs.length;
      const note = hidden ? `\n(${hidden} job${hidden === 1 ? '' : 's'} started by other accessors not shown: seeing them needs admin on ${ctx.machineId}.)` : '';
      if (!jobs.length) return textResult(`No jobs.${note}`);
      for (const j of jobs) seenByOwner(ctx, j, j);
      const rows = jobs.map((j) => ({
        id: j.id, status: jobStatusText(j), started: j.started, peer: j.peer, what: clip(j.name || j.command, 80).replace(/\s+/g, ' '),
      }));
      return textResult(formatTable(rows) + note);
    },
  },
  job_output: {
    caps: jobCaps,
    summary: (a) => a?.id,
    async handler(ctx, a) {
      const denied = await foreignJobProblem(ctx, 'job_output', a);
      if (denied) return denied;
      const { meta, status, text, page } = jobOutput(a?.id, { tailLines: a?.tail_lines, offset: a?.offset, length: a?.length, os: ctx.os });
      seenByOwner(ctx, meta, status);
      const head = `job ${meta.id}: ${jobStatusText(status)}${status.ended ? ' ended ' + status.ended : ''} (started ${meta.started})`;
      // One newline separates the slice from the trailer and is never part of the slice.
      if (page) return textResult(`${head}\n${text}\n${pageTrailer(page, status.status === 'running')}`);
      return textResult(text ? `${head}\n${text}` : `${head}\n(no output yet)`);
    },
  },
  job_stop: {
    caps: jobCaps,
    summary: (a) => a?.id,
    async handler(ctx, a) {
      const denied = await foreignJobProblem(ctx, 'job_stop', a);
      if (denied) return denied;
      const st = stopJob(a?.id);
      // Not running for certain: nothing is killed on a guess (the pid may belong to another process by now).
      if (st.status === 'unknown') return errorResult(`job ${a.id} was not stopped: ${st.reason}.`);
      return textResult(`job ${a.id}: ${jobStatusText(st)}`);
    },
  },
  notes_get: {
    caps: () => [],
    summary: () => '',
    async handler() {
      const t = readNotes();
      return textResult(t.trim() ? t : '(no notes)');
    },
  },
  notes_set: {
    caps: () => ['run'],
    summary: (a) => (typeof a?.append === 'string' ? `append: ${a.append}` : 'replace notes'),
    async handler(ctx, a) {
      if (typeof a?.content === 'string') {
        writeNotes(a.content.endsWith('\n') || !a.content ? a.content : a.content + '\n');
        return textResult('Notes replaced.');
      }
      if (typeof a?.append === 'string' && a.append.trim()) {
        const date = new Date().toISOString().slice(0, 10);
        const cur = readNotes().replace(/\s+$/, '');
        writeNotes(`${cur ? cur + '\n' : ''}- ${date}: ${a.append.trim().replace(/\r?\n/g, ' ')}\n`);
        return textResult('Note appended.');
      }
      return errorResult('notes_set needs "content" (replace) or "append" (one line).');
    },
  },
  status: {
    caps: () => [],
    summary: () => '',
    async handler(ctx) {
      return textResult(jsonText(await systemStatus({ gate: ctx.gate })));
    },
  },
  screenshot: {
    caps: () => ['screen'],
    summary: (a) => `screenshot ${a?.monitor ?? ''}`.trim(),
    async handler(ctx, a) {
      const d = await needDesktop(ctx);
      return { content: await screenshotResult(ctx, d, a) };
    },
  },
  desktop_windows: {
    caps: () => ['screen'],
    summary: () => '',
    async handler(ctx) {
      const d = await needDesktop(ctx);
      return textResult(jsonText(await d.call('windows', {})));
    },
  },
  input: {
    // A screenshot is a screenshot, also when `input` takes it.
    caps: (a, ctx) => rememberCaps(a, ['input', ...(a?.screenshot_after ? ['screen'] : []), ...(elevatedHint(ctx) ? ['admin'] : [])]),
    summary: (a) => clip(JSON.stringify(redactActions(a?.actions))),
    // What the person is asked to approve may show the text; the audit log may not.
    confirmSummary: (a) => clip(JSON.stringify(a?.actions ?? [])),
    async handler(ctx, a) {
      if (!Array.isArray(a?.actions) || !a.actions.length) return errorResult('input needs a non-empty "actions" array.');
      const d = await needDesktop(ctx);
      const denied = await elevatedProblem(ctx, 'input', a, clip(JSON.stringify(redactActions(a.actions))));
      if (denied) return errorResult(denied);
      const timeoutMs = inputTimeoutMs(a.actions);
      let r;
      try {
        // budgetMs: the helper stops before the gate gives up, so nothing is typed or clicked
        // after this call has returned an error (helpers without it ignore the field).
        r = await d.call('input', { actions: a.actions, coords: a.coords === 'image' ? 'image' : 'screen', budgetMs: timeoutMs - 1000 }, { timeoutMs });
      } catch (err) {
        const known = helperProblem(ctx, err);
        if (known) return errorResult(known);
        throw err;
      }
      const content = [{ type: 'text', text: `done ${r?.done ?? a.actions.length} action(s)` }];
      if (a.screenshot_after) content.push(...(await screenshotResult(ctx, d, {})));
      return { content };
    },
  },
  clipboard: {
    caps: () => ['input'],
    summary: (a) => `clipboard ${a?.action}`,
    async handler(ctx, a) {
      const d = await needDesktop(ctx);
      if (a?.action === 'get') return textResult(String((await d.call('clipboard_get', {}))?.text ?? ''));
      if (a?.action === 'set') {
        await d.call('clipboard_set', { text: String(a.text ?? '') });
        return textResult('Clipboard set.');
      }
      return errorResult('clipboard action must be "get" or "set".');
    },
  },
  notify: {
    caps: () => ['run'],
    os: 'windows',
    summary: (a) => a?.title,
    async handler(ctx, a) {
      if (ctx.features?.notify === false) return errorResult(`Notifications are switched off on ${ctx.machineId}.`);
      const d = await needDesktop(ctx);
      const r = await d.call('notify', { title: String(a?.title ?? 'bunshin'), message: String(a?.message ?? '') });
      if (r?.shown === false) return errorResult(`The notification could not be shown on ${ctx.machineId} (the desktop helper has no tray icon to show it from).`);
      return textResult('Notification shown.');
    },
  },
};

/** Rule for a native tool, or null. */
export function nativeRule(name) {
  return Object.prototype.hasOwnProperty.call(RULES, name) ? RULES[name] : null;
}

/** Native tool definition by name (a deep copy), or null. */
export function nativeToolDef(name) {
  const d = NATIVE_TOOLS.find((t) => t.name === name);
  return d ? structuredClone(d) : null;
}
