// Internal command `bunshin relay-pipe VIA HOST PORT`: the ssh ProxyCommand of a route with
// `via` (see relayProxyCommand in core/ssh.js). It opens VIA's gate in `tcp` mode toward
// HOST:PORT (VIA must grant this machine `relay`) and pipes stdin/stdout through it, so ssh
// talks to HOST end-to-end while VIA only sees encrypted bytes. stdout is the raw stream:
// nothing else may be written there.

import { getMachine, validateRoute } from '../core/clientstore.js';
import { spawnMode } from '../core/ssh.js';

/** Operation ids the gate accepts (CONTRACTS §E.2); anything else is treated as absent. */
const OP_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** Lines the gate writes for the client, not for a person (CONTRACTS §E.4). */
const SIGNAL_PREFIX = '{"bunshin":';

/**
 * The operation id of this process tree (set once by the process that started ssh: the gateway,
 * or bin/bunshin.mjs for a CLI command), or undefined.
 * @param {Record<string,string|undefined>} [env]
 */
export function relayOp(env = process.env) {
  const op = env.BUNSHIN_OP;
  return typeof op === 'string' && OP_RE.test(op) ? op : undefined;
}

/** The `tcp` argument for the relay's gate. */
export function tcpArg(target, env = process.env) {
  const op = relayOp(env);
  return { host: target.host, port: target.port, ...(op ? { op } : {}) };
}

/** The line shown while the relay machine's owner is being asked (CONTRACTS §E.4). */
export function waitingLine(via) {
  return `bunshin: waiting for approval on ${via} (about 30 s)`;
}

/** The gate's error text: its JSON error line when there is one, without signal lines. */
export function errorText(raw) {
  const lines = String(raw).split(/\r?\n/).filter((l) => !l.startsWith(SIGNAL_PREFIX));
  for (const line of lines) {
    try {
      const j = JSON.parse(line);
      if (j && j.ok === false && j.error) return String(j.error);
    } catch { /* not JSON */ }
  }
  return lines.join('\n').trim();
}

/**
 * @param {string[]} args [via, host, port]
 * @returns {Promise<number>}
 */
export async function main(args = []) {
  const [via, host, portText] = args;
  const say = (msg) => process.stderr.write(`bunshin relay: ${msg}\n`);
  let target;
  try {
    target = validateRoute({ host, port: portText });
  } catch (err) {
    say(err.message);
    return 255;
  }
  const m = via ? getMachine(via) : null;
  if (!m) {
    say(`relay machine "${via}" is not in machines.json`);
    return 255;
  }
  if ((m.routes || []).some((r) => r.via)) {
    say(`${via} is itself reached through a relay; chained relays are not supported`);
    return 255;
  }
  let proc;
  try {
    ({ proc } = await spawnMode(m, 'tcp', tcpArg(target), { key: 'ai' }));
  } catch (err) {
    say(`cannot reach ${via}: ${err.message}`);
    return 255;
  }
  let errText = '';
  let lineBuf = '';
  let waiting = false;
  // The gate tells the client when it opens a confirm dialog. The outer ssh gives this
  // ProxyCommand about 30 s (its ConnectTimeout), whatever the dialog's own limit is, so say
  // where the approval is needed while there is still time to give it.
  const onLine = (line) => {
    if (!line.startsWith(SIGNAL_PREFIX)) return;
    let j = null;
    try {
      j = JSON.parse(line);
    } catch { /* not a signal after all */ }
    if (j?.bunshin === 'confirm' && !waiting) {
      waiting = true;
      process.stderr.write(waitingLine(via) + '\n');
    }
  };
  proc.stderr.on('data', (d) => {
    const text = d.toString('utf8');
    if (errText.length < 65536) errText += text;
    lineBuf += text;
    let nl;
    while ((nl = lineBuf.indexOf('\n')) >= 0) {
      onLine(lineBuf.slice(0, nl).replace(/\r$/, ''));
      lineBuf = lineBuf.slice(nl + 1);
    }
    if (lineBuf.length > 4096) lineBuf = '';
  });
  proc.stdin.on?.('error', () => {});
  process.stdin.pipe(proc.stdin);
  proc.stdout.pipe(process.stdout);
  return new Promise((resolve) => {
    proc.once('close', (code) => {
      if (code) {
        const reason = errorText(errText) || `exit ${code}`;
        say(`${via} → ${target.host}:${target.port}: ${reason}${waiting ? ` (the approval on ${via} has to be given within about 30 seconds)` : ''}`);
      }
      process.stdin.unpipe(proc.stdin);
      process.stdin.pause();
      const done = () => resolve(code ? 255 : 0);
      if (process.stdout.writableLength) process.stdout.once('drain', done);
      else done();
    });
  });
}
