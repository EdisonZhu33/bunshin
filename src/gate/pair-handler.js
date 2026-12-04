// `bunshin gate --pair <token>` (DESIGN §9.2 step 4): the side of a pairing code that created
// it. The other machine connects with the ephemeral pairing key and sends `bunshin pair <b64>`.
//
// Two kinds of code, decided by the pairing record (never by the request):
// - 'join' (default): a new machine joins this master. Its info is
//   {id, name, os, user, port, addresses, hostKey, keys}; the master adds it to its client
//   machines.json + known_hosts (HOME_B, BUNSHIN_HOME honored) and, when the code grants
//   capabilities, as a peer of this gate.
// - 'accessor': the other machine only becomes an accessor (peer) of this one. Its info is
//   {kind:'accessor', id, name?, os?, keys:{ai}}; no machine entry is written here.
//
// Order (a code is single use, and a join can never change what already exists):
// validate everything -> conflict checks -> mark the code used -> write -> sync -> reply.
// A failure after "used" undoes the writes and leaves the code used.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { jsonLine } from '../core/jsonl.js';
import { sleepSync } from '../core/store.js';
import { decodeArg } from '../core/b64arg.js';
import { ID_RE, TOKEN_RE, gatePaths, getPair, getPeer, loadGate, loadPeers, savePair, savePeers, upsertPeer } from '../core/gatestore.js';
import { getMachine, loadConfig, loadMachines, pinHostKey, saveMachines, upsertMachine, validateRoute } from '../core/clientstore.js';
import { syncAuthorizedKeys } from '../core/authkeys.js';
import { appendAudit } from '../core/log.js';
import { isEd25519Line, keyBody, parsePublicLine } from '../core/keys.js';
import { CAPS, isExpired, presetCaps } from '../core/policy.js';
import { isTailscaleAddress, osName } from '../core/platform.js';
import { parseOriginalCommand } from './index.js';
import { pidAlive } from './desktop-client.js';

const OS_VALUES = ['windows', 'linux', 'macos', 'unknown'];

/**
 * Routes from a joining machine's addresses: LAN addresses first, then Tailscale ones.
 * Invalid addresses are skipped.
 * @param {string[]} addresses
 * @param {number} port
 * @param {string} user
 * @returns {object[]}
 */
export function routesFromAddresses(addresses, port, user) {
  const list = (Array.isArray(addresses) ? addresses : []).filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim());
  const ordered = [...list.filter((a) => !isTailscaleAddress(a)), ...list.filter((a) => isTailscaleAddress(a))];
  const out = [];
  for (const host of ordered) {
    try {
      const r = validateRoute({ host, port, user });
      if (!out.some((x) => x.host === r.host)) out.push(r);
    } catch { /* skip invalid */ }
  }
  return out;
}

/** At most this many routes are added by one re-join (each re-join needs a new code). */
const REJOIN_MAX_NEW_ROUTES = 8;

/**
 * The machine entry after the same machine (same host key) joined again (S7). A host key is
 * public: whoever can reach that sshd can send it, so a re-join may only add ways to reach the
 * machine, never take any away. The new routes come first (a machine that re-joins usually
 * has new addresses); every existing route stays after them as a fallback, `via` and `jump`
 * routes included. A route the master would try with a wrong user or address then just fails
 * the login or the host key check and the next one is used. Name and os stay as the master
 * has them (a code is not bound to a machine id); os is filled in only when it was unknown.
 * @param {object} before the existing machine entry
 * @param {{routes:object[], os:string}} info validated join info
 * @returns {{routes:object[], os:string}}
 */
export function rejoinedMachine(before, info) {
  const same = (r) => JSON.stringify([r.host, r.port ?? 22, r.user ?? '', r.jump ?? '', r.via ?? '']);
  const fresh = info.routes.slice(0, REJOIN_MAX_NEW_ROUTES);
  const seen = new Set(fresh.map(same));
  const kept = (Array.isArray(before.routes) ? before.routes : []).filter((r) => r && typeof r === 'object' && !seen.has(same(r)));
  return {
    routes: [...fresh, ...kept],
    os: before.os && before.os !== 'unknown' ? before.os : info.os,
  };
}

const displayName = (a) => (typeof a.name === 'string' && a.name.trim() ? a.name.trim().slice(0, 100) : a.id);

/**
 * Validate the joining machine's info. Throws a clear Error.
 * @param {any} a
 */
export function validateJoinInfo(a) {
  if (!a || typeof a !== 'object') throw new Error('Pairing request needs the joining machine info.');
  if (typeof a.id !== 'string' || !ID_RE.test(a.id)) throw new Error(`Invalid machine id "${a.id}".`);
  if (a.os !== undefined && !OS_VALUES.includes(a.os)) throw new Error(`Invalid os "${a.os}".`);
  const port = a.port === undefined ? 22 : Number(a.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ssh port "${a.port}".`);
  if (typeof a.user !== 'string' || !a.user) throw new Error('Missing ssh user of the joining machine.');
  try {
    parsePublicLine(String(a.hostKey || ''));
  } catch {
    throw new Error('Missing or invalid sshd host key of the joining machine.');
  }
  const keys = a.keys && typeof a.keys === 'object' ? a.keys : {};
  for (const k of ['ai', 'admin']) {
    if (keys[k] && !isEd25519Line(keys[k])) throw new Error(`Invalid ${k} key of the joining machine.`);
  }
  if (keys.ai && keys.admin && keyBody(keys.ai) === keyBody(keys.admin)) throw new Error('The ai key and the admin key of the joining machine must be different keys.');
  const routes = routesFromAddresses(a.addresses, port, a.user);
  if (!routes.length) throw new Error('The joining machine sent no usable address.');
  return { id: a.id, name: displayName(a), os: a.os || 'unknown', routes, hostKey: a.hostKey, keys: { ai: keys.ai || null, admin: keys.admin || null } };
}

/**
 * Validate the info of a machine that becomes an accessor only (CONTRACTS P.2): it has no
 * sshd, so there is no user, host key or address to send. Only its ai key is taken; an admin
 * key in the request is ignored (management is never handed out by a code).
 * @param {any} a
 */
export function validateAccessorInfo(a) {
  if (!a || typeof a !== 'object') throw new Error('Pairing request needs the accessing machine info.');
  if (typeof a.id !== 'string' || !ID_RE.test(a.id)) throw new Error(`Invalid machine id "${a.id}".`);
  const ai = a.keys && typeof a.keys === 'object' ? a.keys.ai : null;
  if (typeof ai !== 'string' || !isEd25519Line(ai)) throw new Error('Missing or invalid ai key of the accessing machine.');
  return { id: a.id, name: displayName(a), os: OS_VALUES.includes(a.os) ? a.os : 'unknown', keys: { ai, admin: null } };
}

/** The complete capability set a record grants (missing = deny); null when it cannot be read. */
function recordCaps(caps) {
  try {
    const obj = typeof caps === 'string' ? presetCaps(caps) : caps && typeof caps === 'object' ? caps : {};
    const out = presetCaps('none');
    for (const [cap, mode] of Object.entries(obj)) {
      if (!CAPS.includes(cap) || !['auto', 'confirm', 'deny'].includes(mode)) return null;
      out[cap] = mode;
    }
    return out;
  } catch {
    return null;
  }
}

const sameKey = (a, b) => {
  try {
    return Boolean(a && b) && keyBody(a) === keyBody(b);
  } catch {
    return false;
  }
};

/** A lock without a readable pid is someone's lock being written, unless it is this old. */
const LOCK_UNREADABLE_STALE_MS = 10000;

/**
 * One pairing at a time per token: `<token>.lock` holds `<pid> <random>`. A lock whose process
 * is gone (the gate was killed mid-pairing, a crash, a reboot) is taken over in one step, a
 * temp file renamed over it, and after a pause only the process whose content is still there
 * goes on: of two connections that find the same abandoned lock, at most one proceeds (the
 * other gets "busy"). The lock only keeps a second connection from doing the same work at the
 * same time; single use itself is the `<token>.used` marker (runPair).
 * @param {string} file
 * @returns {(() => void)|null} release (removes the lock only while it is still this one), or
 *   null when another connection holds it
 */
function lockToken(file) {
  const mine = `${process.pid} ${crypto.randomBytes(8).toString('hex')}\n`;
  const owned = () => {
    try {
      return fs.readFileSync(file, 'utf8') === mine;
    } catch {
      return false;
    }
  };
  const release = () => {
    try {
      if (owned()) fs.unlinkSync(file);
    } catch { /* ignore */ }
  };
  for (let i = 0; i < 3; i++) {
    try {
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
      return release;
    } catch (err) {
      if (err.code !== 'EEXIST') return null;
    }
    let text;
    let mtimeMs = 0;
    try {
      text = fs.readFileSync(file, 'utf8');
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch (err) {
      if (err.code === 'ENOENT') continue; // released meanwhile
      return null;
    }
    // Locks of the previous version hold the pid only.
    const pid = Number(String(text).trim().split(/\s+/)[0]);
    if (Number.isInteger(pid) && pid > 0) {
      if (pid === process.pid || pidAlive(pid)) return null;
    } else if (Date.now() - mtimeMs < LOCK_UNREADABLE_STALE_MS) {
      return null;
    }
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, mine, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch { /* not created */ }
      return null;
    }
    sleepSync(150);
    return owned() ? release : null;
  }
  return null;
}

/** `<token>.used`: created exclusively by the one connection that uses the code (runPair). */
const usedMarker = (tok) => path.join(gatePaths().pair, `${tok}.used`);

/**
 * Handle one pairing connection.
 * Refusals are `{ ok: false, error, code }` with code E_EXPIRED (unknown, cancelled or expired
 * code), E_USED, E_INFO (the request does not fit the code) or E_CONFLICT (the id or a key
 * belongs to something that exists already); they leave the code unused and change nothing.
 * @param {{token:string, stdout?:any, env?:object}} opts
 * @returns {Promise<number>} exit code (0 ok, 1 failed, 2 bad request, 3 refused)
 */
export async function runPair({ token, stdout = process.stdout, env = process.env }) {
  const t0 = Date.now();
  const tok = String(token || '');
  let who = '';
  const audit = (ok, error, summary = '') => appendAudit({
    peer: who || 'pair', key: 'pair', mode: 'pair', tool: 'pair', cap: '-', decision: ok ? 'auto' : 'deny', ok, ms: Date.now() - t0,
    summary: summary || `token ${tok.slice(0, 8)}`, ...(error ? { error } : {}),
  });
  const fail = (error, exit = 3, code) => {
    stdout.write(jsonLine({ ok: false, error, ...(code ? { code } : {}) }));
    audit(false, error);
    return exit;
  };
  if (!TOKEN_RE.test(tok)) return fail('Invalid pairing token in the forced command.');
  let gate;
  try {
    gate = loadGate();
  } catch (err) {
    return fail(err.message);
  }
  const cmd = parseOriginalCommand(env.SSH_ORIGINAL_COMMAND, ['pair']);
  if (cmd.error || cmd.mode !== 'pair' || !cmd.argText) return fail('A pairing key only accepts "bunshin pair <arg>".', 2, 'E_INFO');
  let raw;
  try {
    raw = decodeArg(cmd.argText);
  } catch (err) {
    return fail(err.message, 2, 'E_INFO');
  }
  if (raw && typeof raw === 'object' && typeof raw.id === 'string' && ID_RE.test(raw.id)) who = raw.id;

  const release = lockToken(path.join(gatePaths().pair, `${tok}.lock`));
  if (!release) return fail('This pairing code is being used by another connection right now.', 3, 'E_USED');
  const usedText = 'This pairing code was already used; create a new one on the master.';
  try {
    // 1. The code and the whole request.
    const rec = getPair(tok);
    if (!rec) return fail('Unknown or cancelled pairing code; create a new one on the master.', 3, 'E_EXPIRED');
    if (rec.used || fs.existsSync(usedMarker(tok))) return fail(usedText, 3, 'E_USED');
    if (!rec.expires || isExpired(rec.expires)) return fail('This pairing code has expired; create a new one on the master.', 3, 'E_EXPIRED');
    const kind = rec.kind === 'accessor' ? 'accessor' : 'join';
    const asked = raw && typeof raw === 'object' && raw.kind !== undefined && raw.kind !== null ? raw.kind : 'join';
    if (asked !== kind) {
      return fail(kind === 'accessor'
        ? `This code only lets another machine access ${gate.machineId}; it cannot be used to join a master. Use it with \`bunshin pair join\` of a current bunshin.`
        : `This code is for a machine that joins ${gate.machineId} as its master; it cannot be used to become an accessor.`, 2, 'E_INFO');
    }
    let info;
    try {
      info = kind === 'accessor' ? validateAccessorInfo(raw) : validateJoinInfo(raw);
    } catch (err) {
      return fail(err.message, 2, 'E_INFO');
    }
    who = info.id;
    const config = loadConfig({ optional: true });
    const masterId = kind === 'join' ? config?.machineId || gate.machineId : gate.machineId;
    if (info.id === masterId || info.id === gate.machineId) {
      return fail(kind === 'join'
        ? `"${info.id}" is the master's own id; give the joining machine another id.`
        : `"${info.id}" is this machine's own id; give the accessing machine another id.`, 2, 'E_CONFLICT');
    }
    const caps = recordCaps(rec.caps ?? 'none');
    if (!caps) return fail('This pairing code has invalid capabilities; create a new one on the master.', 3, 'E_INFO');
    if (kind === 'accessor') caps.manage = 'deny';
    const grants = Object.values(caps).some((m) => m !== 'deny') && Boolean(info.keys.ai || info.keys.admin);
    if (kind === 'accessor' && !grants) return fail('This pairing code grants nothing; create a new one.', 3, 'E_INFO');

    // 2. Conflicts, before anything is written.
    const machineBefore = kind === 'join' ? getMachine(info.id) : null;
    if (machineBefore) {
      // S7: a code adds one new machine; it must not redirect a machine the master already
      // manages (routes and pinned host key) to whoever holds the code. The same host key
      // means the same machine joining again: its new addresses are added (rejoinedMachine).
      let same = false;
      try {
        same = Boolean(machineBefore.hostKey) && keyBody(machineBefore.hostKey) === keyBody(info.hostKey);
      } catch { /* not the same */ }
      if (!same) return fail(`Machine id "${info.id}" already exists on ${masterId} with a different host key. Remove it there first or give the new machine another id.`, 3, 'E_CONFLICT');
    }
    let writePeer = grants;
    if (grants) {
      const peers = loadPeers().peers;
      const existing = peers.find((p) => p.id === info.id) || null;
      if (existing) {
        // S8: never merge into a peer that exists. With the very same keys the peer simply
        // stays as it is (no capability change); other keys would hand its record, and
        // whatever it may do, to the holder of the code.
        const sent = ['ai', 'admin'].filter((k) => info.keys[k]);
        if (!sent.every((k) => sameKey(existing.keys?.[k], info.keys[k]))) {
          return fail(`An accessor "${info.id}" already exists on ${gate.machineId} with other keys. Remove it there first or give this machine another id.`, 3, 'E_CONFLICT');
        }
        writePeer = false;
      } else {
        for (const other of peers) {
          for (const k of ['ai', 'admin']) {
            if (info.keys[k] && [other.keys?.ai, other.keys?.admin].some((x) => sameKey(x, info.keys[k]))) {
              return fail(`The ${k} key sent with this request is already registered on ${gate.machineId} for accessor "${other.id}".`, 3, 'E_CONFLICT');
            }
          }
        }
      }
    }

    // 3. The code is used from here on, whatever happens next (S10). The marker is created
    // exclusively, so of two connections that both got this far (they cannot both hold the
    // lock, but single use must not depend on that) only one goes on.
    try {
      fs.writeFileSync(usedMarker(tok), `${process.pid} ${info.id}\n`, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code === 'EEXIST') return fail(usedText, 3, 'E_USED');
      throw err;
    }
    savePair({ ...rec, used: true, usedAt: new Date().toISOString(), usedBy: info.id });

    // 4. Write; on a failure put back what was there.
    const machinesBefore = kind === 'join' ? loadMachines() : null;
    const peersBefore = writePeer ? loadPeers() : null;
    try {
      if (kind === 'join') {
        upsertMachine(machineBefore
          ? { id: info.id, ...rejoinedMachine(machineBefore, info) }
          : { id: info.id, name: info.name, os: info.os, routes: info.routes, hostKey: info.hostKey, added: new Date().toISOString() });
      }
      if (writePeer) {
        if (getPeer(info.id)) throw new Error(`an accessor "${info.id}" appeared meanwhile`);
        // A new peer only, with the code's capabilities as a complete set.
        upsertPeer({ id: info.id, name: info.name, keys: { ai: info.keys.ai, admin: info.keys.admin }, caps });
      }
      syncAuthorizedKeys();
    } catch (err) {
      const undo = [];
      if (peersBefore) undo.push(() => savePeers(peersBefore));
      if (machinesBefore) {
        undo.push(() => saveMachines(machinesBefore));
        undo.push(() => pinHostKey(info.id, machineBefore?.hostKey || null));
      }
      undo.push(() => syncAuthorizedKeys());
      for (const step of undo) {
        try {
          step();
        } catch { /* keep undoing the rest */ }
      }
      return fail(`Pairing failed on ${gate.machineId}: ${err.message}. Nothing was changed, but this code is used up; create a new one.`, 1);
    }

    // 5. Reply.
    if (kind === 'accessor') {
      stdout.write(jsonLine({ ok: true, kind, machine: { id: gate.machineId, name: gate.name || gate.machineId, os: gate.os || osName } }));
      audit(true, undefined, `accessor ${info.id} (${info.name}) ${writePeer ? 'added' : 'already registered with this key; left as it is'}`);
      return 0;
    }
    stdout.write(jsonLine({ ok: true, masterId, kind }));
    const peerNote = !grants ? '' : writePeer ? ` caps=${typeof rec.caps === 'string' ? rec.caps : 'custom'}` : ' (accessor exists with these keys; left as it is)';
    audit(true, undefined, `${machineBefore ? 'joined again' : 'paired'} ${info.id} (${info.name}) ${info.routes.map((r) => r.host).join(',')}${machineBefore ? ' (routes added, existing kept)' : ''}${peerNote}`);
    return 0;
  } catch (err) {
    return fail(`Pairing failed on ${gate.machineId}: ${err.message}`, 1);
  } finally {
    release();
  }
}
