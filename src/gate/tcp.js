// `tcp` mode (DESIGN §5.2): a raw bidirectional pipe stdin <-> TCP socket <-> stdout.
// To this machine itself it needs `forward`; to any other host it needs `relay` (this machine
// used as a jump host, e.g. for a LAN server only it can reach). Which of the two applies is
// decided by the addresses the host resolves to, never by how the host is spelled, and the
// connection goes to exactly the addresses that were checked. Because stdout carries raw
// bytes, errors (denied, bad host, connection refused) are written to stderr as one JSON
// line, never stdout.

import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { jsonLine } from '../core/jsonl.js';
import { watchAccess } from './session-watch.js';
import { useBackgroundHelperLookup } from './desktop-client.js';

const CONNECT_TIMEOUT_MS = Number(process.env.BUNSHIN_TCP_CONNECT_TIMEOUT_MS) || 20000;
/** Host names / IPv4 / IPv6 literals accepted as a target (no brackets, no zone ids). */
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$|^[0-9A-Fa-f:.]{2,45}$/;
/** Addresses of one name that are tried, in lookup order. */
const MAX_ADDRESSES = 8;

/**
 * The dotted form of an IPv4 literal in any spelling the C library accepts (`127.1`,
 * `2130706433`, `0x7f.1`, `0177.0.0.1`), or null when `host` is not such a literal. Resolvers
 * turn these into addresses without asking DNS, so they are parsed here: the address that is
 * checked must be the address that is connected to.
 * @param {string} host
 * @returns {string|null}
 */
export function looseIPv4(host) {
  const parts = String(host).split('.');
  if (parts.length > 4) return null;
  const nums = [];
  for (const p of parts) {
    let n;
    if (/^0[xX][0-9a-fA-F]{1,8}$/.test(p)) n = parseInt(p.slice(2), 16);
    else if (/^0[0-7]{0,11}$/.test(p)) n = parseInt(p, 8);
    else if (/^[1-9]\d{0,9}$/.test(p)) n = parseInt(p, 10);
    else return null;
    nums.push(n);
  }
  // The last part fills all remaining bytes; the ones before it are one byte each.
  const last = nums.pop();
  if (nums.some((n) => n > 255) || last >= 256 ** (4 - nums.length)) return null;
  const value = nums.reduce((v, n, i) => v + n * 256 ** (3 - i), last);
  return [24, 16, 8, 0].map((s) => Math.floor(value / 2 ** s) % 256).join('.');
}

/** The eight 16-bit words of an IPv6 address (zone id ignored), or null. */
function ipv6Words(addr) {
  let s = String(addr).split('%')[0];
  const v4 = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    if (!net.isIPv4(v4[2])) return null;
    const b = v4[2].split('.').map(Number);
    s = `${v4[1]}${(b[0] * 256 + b[1]).toString(16)}:${(b[2] * 256 + b[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const words = [...head, ...new Array(Math.max(0, fill)).fill('0'), ...tail].map((w) => (/^[0-9a-fA-F]{1,4}$/.test(w) ? parseInt(w, 16) : NaN));
  return words.length === 8 && words.every((w) => Number.isInteger(w)) ? words : null;
}

/** IP address in one comparable spelling (IPv4 dotted, IPv6 as eight hex words), or null. */
function canonical(addr) {
  if (net.isIPv4(addr)) return addr;
  if (!net.isIPv6(addr)) return null;
  const w = ipv6Words(addr);
  if (!w) return null;
  if (w.slice(0, 5).every((x) => x === 0)) {
    // IPv4-mapped (::ffff:a.b.c.d) reaches the IPv4 address inside it.
    if (w[5] === 0xffff) return `${w[6] >> 8}.${w[6] & 255}.${w[7] >> 8}.${w[7] & 255}`;
    if (w[5] === 0) {
      // :: and ::1 are the unspecified and the loopback address.
      if (w[6] === 0 && w[7] <= 1) return w[7] ? '127.0.0.1' : '0.0.0.0';
      // The rest of ::/96 is the withdrawn "IPv4-compatible" form (::a.b.c.d). Where such an
      // address ends depends on the system (nowhere, a tunnel, the IPv4 host inside it), so
      // it cannot be said to be this machine or another one: not usable as a target.
      return null;
    }
  }
  return w.map((x) => x.toString(16)).join(':');
}

/**
 * Where a connection to `addr` ends: 'local' (this machine: loopback 127.0.0.0/8 and ::1, the
 * unspecified addresses 0.0.0.0 and ::, which connect to the local host, and the addresses of
 * this machine's own interfaces) or 'remote'. null when `addr` is not an IP address or is an
 * IPv4-compatible IPv6 address (::a.b.c.d), which is neither for certain.
 * @param {string} addr IPv4 or IPv6 address
 * @param {{own?:string[]}} [opts] this machine's interface addresses
 * @returns {'local'|'remote'|null}
 */
export function addressKind(addr, { own = [] } = {}) {
  const c = canonical(addr);
  if (!c) return null;
  if (/^(127|0)\./.test(c)) return 'local';
  return own.some((o) => canonical(o) === c) ? 'local' : 'remote';
}

function ownAddresses(interfaces) {
  try {
    return Object.values(interfaces()).flatMap((list) => (list || []).map((a) => a.address)).filter((a) => typeof a === 'string');
  } catch {
    return [];
  }
}

function paramError(message) {
  const e = new Error(message);
  e.code = 'E_PARAMS';
  return e;
}

/**
 * Resolve a tcp target to the addresses to connect to and say whether they are this machine
 * or another host. Throws (code 'E_PARAMS') when a name leads to both: the capability would be
 * decided on one address while the connection could go to another.
 * @param {string} host
 * @param {{lookup?:Function, interfaces?:Function, timeoutMs?:number}} [opts]
 *   lookup(host, {all:true}) -> Promise<{address, family}[]> (default dns.promises.lookup)
 * @returns {Promise<{kind:'local'|'remote', addresses:string[], literal:boolean}>}
 */
export async function resolveTarget(host, { lookup = dns.promises.lookup, interfaces = os.networkInterfaces, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  let addresses;
  const literal = net.isIP(host) ? host : looseIPv4(host);
  if (literal) {
    addresses = [literal];
  } else {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error('timed out');
        e.code = 'ETIMEDOUT';
        reject(e);
      }, timeoutMs);
    });
    try {
      const found = await Promise.race([lookup(host, { all: true }), timeout]);
      addresses = (Array.isArray(found) ? found : [found]).map((a) => a?.address).filter((a) => typeof a === 'string' && a);
    } finally {
      clearTimeout(timer);
    }
    addresses = [...new Set(addresses)].slice(0, MAX_ADDRESSES);
    if (!addresses.length) {
      const e = new Error('no address');
      e.code = 'ENOTFOUND';
      throw e;
    }
  }
  const own = ownAddresses(interfaces);
  const kinds = addresses.map((a) => addressKind(a, { own }));
  if (kinds.includes(null)) throw paramError(`tcp: "${host}" leads to ${addresses[kinds.indexOf(null)]}, which is not an address bunshin connects to.`);
  const local = addresses.filter((_, i) => kinds[i] === 'local');
  const remote = addresses.filter((_, i) => kinds[i] === 'remote');
  if (local.length && remote.length) {
    throw paramError(`tcp: "${host}" resolves both to this machine (${local.join(', ')}) and to other hosts (${remote.join(', ')}); use the IP address to connect to.`);
  }
  return { kind: local.length ? 'local' : 'remote', addresses, literal: Boolean(literal) };
}

/** Connect to the first of `addresses` that accepts, sharing one time budget. */
async function connectAny(addresses, port, connect, onAbortable) {
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  let lastErr = null;
  for (let i = 0; i < addresses.length; i++) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      return await connectOne(addresses[i], port, Math.ceil(left / (addresses.length - i)), connect, onAbortable);
    } catch (err) {
      lastErr = err;
      if (err.aborted) break;
    }
  }
  if (lastErr) throw lastErr;
  const e = new Error('timed out');
  e.code = 'ETIMEDOUT';
  throw e;
}

function connectOne(host, port, timeoutMs, connect, onAbortable) {
  return new Promise((resolve, reject) => {
    // An IP address, not the name: a second lookup could answer something else.
    const sock = connect({ host, port, allowHalfOpen: true });
    sock.on('error', () => {}); // never unhandled; the listeners below decide
    const stop = (err) => {
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => {
      const e = new Error('timed out');
      e.code = 'ETIMEDOUT';
      stop(e);
    }, timeoutMs);
    onAbortable(() => {
      const e = new Error('aborted');
      e.aborted = true;
      stop(e);
    });
    sock.once('error', stop);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.off('error', stop);
      resolve(sock);
    });
  });
}

/**
 * Tell the reader of `out` that no more data follows while this process keeps running (the
 * server finished sending, the client may still send). Returns false when that cannot be done
 * here; the caller then ends the process, which is the only other way to signal it.
 */
function endOutput(out) {
  try {
    if (out !== process.stdout) {
      out.end();
      return true;
    }
    // Windows: whether ending the stream closes sshd's pipe was not verified; keep ending the process.
    if (process.platform === 'win32') return false;
    const st = fs.fstatSync(1);
    if (st.isSocket()) {
      out.end(); // shutdown(SHUT_WR)
      return true;
    }
    if (st.isFIFO()) {
      // sshd hands a command plain pipes. A pipe has no half-close and Node never closes fd 1,
      // so close it here once everything is written; the null device then takes the number so
      // that no file opened later can become "stdout".
      out.end(() => {
        try {
          fs.closeSync(1);
          fs.openSync(os.devNull, 'w');
        } catch { /* the reader sees the end when the process exits */ }
      });
      return true;
    }
  } catch { /* fall through */ }
  return false;
}

/**
 * Copy both directions until the connection is over. stdin EOF half-closes the socket and the
 * server's remaining data still reaches stdout. When the server finishes first, everything it
 * sent is flushed; with `halfClose` stdout is then ended and stdin keeps flowing to the server
 * until the client is done, without it the pipe ends there (see runTcp for why it is opt-in).
 */
function pump(ctx, sock, stats, onAbortable, halfClose) {
  return new Promise((resolve) => {
    const { stdin, stdout } = ctx;
    let finished = false;
    let inEnded = false;
    const countIn = (d) => {
      stats.bytesIn += d.length;
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      stdin.unpipe?.(sock);
      stdin.off?.('data', countIn);
      sock.destroy();
      const wait = () => (stdout.writableLength && !stdout.destroyed ? setTimeout(wait, 10) : resolve());
      wait();
    };
    onAbortable(finish);
    stdin.on('data', countIn);
    stdin.once('end', () => {
      inEnded = true;
    });
    stdin.pipe(sock); // stdin EOF -> half-close the socket
    if (stdin.readableEnded) {
      inEnded = true;
      sock.end();
    }
    sock.on('data', (d) => {
      stats.bytesOut += d.length;
      if (!stdout.write(d)) {
        sock.pause();
        stdout.once('drain', () => sock.resume());
      }
    });
    sock.on('end', () => {
      // Everything the server sent has been handed to stdout (finish() waits for it to be
      // written). When our side is done too the socket closes by itself; otherwise pass the
      // end on and keep sending, or end here.
      if (!inEnded && !(halfClose && endOutput(stdout))) finish();
    });
    sock.on('close', finish);
    sock.on('error', finish);
    stdout.on('error', finish);
    stdin.on('error', finish);
  });
}

/** Start the access watch of this session (session-watch.js); `override` replaces it (tests). */
function startWatch(ctx, opts, override) {
  return (override || watchAccess)(ctx, opts) || { stop() {} };
}

/**
 * @param {object} ctx gate context
 * @param {{port:number, host?:string, op?:string, halfClose?:boolean}} arg
 *   op: operation id of the caller (one confirmation for all connections of one forward / one
 *   gateway process, CONTRACTS E.2).
 *   halfClose: the caller handles the end of stdout while it still sends. Only then does the
 *   gate stay after the server finished sending; a caller that waits for the process to exit
 *   (an older gateway, an ssh ProxyCommand, whose own stdout cannot be half-closed) would
 *   otherwise wait forever for the end of a connection the server already closed.
 * @param {{stderr?:import('node:stream').Writable, lookup?:Function, connect?:Function, interfaces?:Function, watch?:Function}} [opts]
 *   lookup / connect / interfaces / watch replace dns.promises.lookup, net.connect,
 *   os.networkInterfaces and watchAccess (tests)
 * @returns {Promise<number>} exit code (0 ok, 1 failed, 2 bad argument, 3 denied)
 */
export async function runTcp(ctx, arg, { stderr = process.stderr, lookup, connect = net.connect, interfaces, watch: watchFn } = {}) {
  const t0 = Date.now();
  const a = arg && typeof arg === 'object' ? arg : {};
  const host = a.host === undefined || a.host === null || a.host === '' ? '127.0.0.1' : String(a.host);
  const port = Number(a.port);
  const summary = `${host}:${a.port}`;
  const stats = { bytesIn: 0, bytesOut: 0 };
  let cap = '-';
  const audit = (ok, decision, error) => ctx.audit({ tool: 'tcp', cap, decision, ok, ms: Date.now() - t0, summary, ...stats, ...(error ? { error } : {}) });
  const fail = (error, exit, decision = 'deny', code) => {
    stderr.write(jsonLine({ ok: false, error, ...(code ? { code } : {}) }));
    audit(false, decision, error);
    return exit;
  };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fail('tcp needs {port} (1-65535).', 2, 'deny', 'E_PARAMS');
  if (!HOST_RE.test(host)) return fail(`tcp: invalid host "${host}".`, 2, 'deny', 'E_PARAMS');
  // `summary` (<host>:<port> as requested) is what a remembered confirmation is bound to.
  const request = (c) => ctx.authorize({ tool: 'tcp', caps: [c], summary, op: a.op, oneShot: true });
  const literal = Boolean(net.isIP(host) || looseIPv4(host));
  const denied = (c) => typeof ctx.decide === 'function' && ctx.decide(c)?.mode === 'deny';

  // A peer that has neither capability gets its refusal before any name is looked up: the
  // gate is not a DNS probe for peers that may not open connections at all.
  if (!literal && denied('forward') && denied('relay')) {
    cap = /^localhost$/i.test(host) ? 'forward' : 'relay';
    const early = await request(cap);
    if (!early.ok) return fail(early.error, 3, 'deny', 'E_DENIED');
  }

  let target;
  try {
    target = await resolveTarget(host, { ...(lookup ? { lookup } : {}), ...(interfaces ? { interfaces } : {}) });
  } catch (err) {
    // A peer without `relay` may only reach names that resolve entirely to this machine. Every
    // other outcome (no such name, a timeout, a name that also leads elsewhere) gets the same
    // relay refusal as a name of another host, so such a peer cannot tell from the answers
    // which names exist in this machine's network.
    if (!literal && denied('relay')) {
      cap = 'relay';
      const refused = await request(cap);
      if (!refused.ok) return fail(refused.error, 3, 'deny', 'E_DENIED');
    }
    if (err.code === 'E_PARAMS') return fail(err.message, 2, 'deny', 'E_PARAMS');
    return fail(`Cannot resolve ${host} on ${ctx.machineId} (${err.code || err.message}).`, 1);
  }
  cap = target.kind === 'local' ? 'forward' : 'relay';
  const auth = await request(cap);
  if (!auth.ok) return fail(auth.error, 3, 'deny', 'E_DENIED');
  // This process exists for this one tunnel. From here on the helper is only looked for to
  // show the tray notice, a courtesy that must not hold the tunnel up: no blocking PowerShell
  // probe and no helper start; a record nobody verified recently is probed beside the data and
  // the notice follows (desktop-client.js). Not before authorization: a confirmation needs the
  // full, verified lookup (and its client is then reused for the notice).
  useBackgroundHelperLookup();

  // From here on the session ends as soon as the peer loses access or the capability
  // (suspended, removed, expired, key replaced, `until` passed).
  let lost = null;
  let abort = null;
  let stopActivity = null;
  const watch = startWatch(ctx, {
    caps: [cap],
    onLost: (message) => {
      lost = String(message || `Access to ${ctx.machineId} was withdrawn.`);
      abort?.();
    },
  }, watchFn);
  const end = (code) => {
    watch.stop();
    if (typeof stopActivity === 'function') stopActivity();
    return code;
  };
  const setAbort = (fn) => {
    abort = fn;
  };

  let sock;
  try {
    if (lost) throw new Error('aborted');
    sock = await connectAny(target.addresses, port, connect, setAbort);
  } catch (err) {
    if (lost) return end(fail(lost, 3, auth.decision, 'E_DENIED'));
    return end(fail(`Cannot connect to ${host}:${port} on ${ctx.machineId} (${err.code || err.message}).`, 1, auth.decision));
  }
  sock.setNoDelay?.(true);
  if (sock.remoteAddress && sock.remoteAddress !== host) stats.addr = sock.remoteAddress;
  // Shown once the tunnel is connected; a connection that fails shows nothing.
  stopActivity = ctx.activityWhile?.(`${cap} ${summary}`);
  await pump(ctx, sock, stats, setAbort, a.halfClose === true);
  if (lost) return end(fail(lost, 3, auth.decision, 'E_DENIED'));
  audit(true, auth.decision);
  return end(0);
}
