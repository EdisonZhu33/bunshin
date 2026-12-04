// Pairing codes (DESIGN §9.2): `bunshin1.` + base64url(JSON).

import crypto from 'node:crypto';
import { keyFromSeed, isEd25519Line, parsePublicLine } from './keys.js';
import { ID_RE, TOKEN_RE } from './gatestore.js';
import { decodeArg } from './b64arg.js';

export const CODE_PREFIX = 'bunshin1.';

/**
 * New pairing secret: 16-byte hex token and a 32-byte seed for the ephemeral ed25519 key.
 * @returns {{token:string, seed:Buffer, seedB64:string, privateKey:import('node:crypto').KeyObject, publicLine:string}}
 */
export function createPairSecret() {
  const token = crypto.randomBytes(16).toString('hex');
  const seed = crypto.randomBytes(32);
  const { privateKey, publicLine } = keyFromSeed(seed, 'bunshin:pair');
  return { token, seed, seedB64: seed.toString('base64'), privateKey, publicLine };
}

/**
 * Encode a pairing payload {v, t, s, e, m, k?} as a code string.
 * `k` absent: a join code; `m` is the master, with its `keys`. `k: 'a'`: an accessor code,
 * created on the machine that will be accessed; `m` describes that machine
 * ({id, name, os, user, routes, hostKey}) and must not carry `keys`: a bunshin from before
 * accessor codes then rejects the code when it decodes it ("missing master keys") instead of
 * treating it as a join code and registering keys on the wrong side.
 * @param {object} obj
 */
export function encodeCode(obj) {
  if (obj?.k !== undefined && obj.k !== 'a') throw new Error(`Unknown pairing code kind "${obj.k}"`);
  if (obj?.k === 'a' && (obj.m?.keys?.ai || obj.m?.keys?.admin)) throw new Error('An accessor pairing code must not carry keys');
  return CODE_PREFIX + Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function bad(msg) {
  return new Error(`Invalid pairing code: ${msg}`);
}

/**
 * Decode and validate a pairing code. Whitespace (line breaks from copy/paste) is ignored.
 * Throws a clear Error when malformed or expired. The result has `seed` (Buffer) and `kind`
 * added: 'join' (`m` is the master and has `keys`) or 'accessor' (`k: 'a'`; `m` is the machine
 * to be accessed and has no `keys`).
 * @param {string} code
 * @param {{now?:number|Date}} [opts]
 * @returns {{v:1, t:string, s:string, e:number, k?:'a', kind:'join'|'accessor', m:{id:string, name:string, os:string, user?:string, routes:object[], hostKey:string, keys?:{ai?:string, admin?:string}}, seed:Buffer}}
 */
export function decodeCode(code, { now = Date.now() } = {}) {
  const s = String(code || '').replace(/\s+/g, '');
  if (!s.startsWith(CODE_PREFIX)) throw bad(`it must start with "${CODE_PREFIX}"`);
  const body = s.slice(CODE_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(body)) throw bad('unexpected characters (was it copied completely?)');
  let obj;
  try {
    obj = decodeArg(body);
  } catch {
    throw bad('cannot be decoded (was it copied completely?)');
  }
  if (!obj || typeof obj !== 'object') throw bad('not an object');
  if (obj.v !== 1) throw bad(`unsupported version ${obj.v}; update bunshin`);
  if (obj.k !== undefined && obj.k !== 'a') throw bad(`unsupported kind "${String(obj.k).slice(0, 16)}"; update bunshin`);
  const kind = obj.k === 'a' ? 'accessor' : 'join';
  // Whose details the code carries: the master (join) or the machine to be accessed (accessor).
  const who = kind === 'accessor' ? 'machine' : 'master';
  if (typeof obj.t !== 'string' || !TOKEN_RE.test(obj.t)) throw bad('bad token');
  const seed = typeof obj.s === 'string' ? Buffer.from(obj.s, 'base64') : Buffer.alloc(0);
  if (seed.length !== 32) throw bad('bad key seed');
  if (typeof obj.e !== 'number' || !Number.isFinite(obj.e)) throw bad('bad expiry');
  const m = obj.m;
  if (!m || typeof m !== 'object') throw bad(`missing ${who} info`);
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) throw bad(`bad ${who} id`);
  if (!Array.isArray(m.routes) || !m.routes.length) throw bad(`no ${who} address`);
  for (const r of m.routes) {
    if (!r || typeof r.host !== 'string' || !r.host || r.host.startsWith('-')) throw bad(`bad ${who} address`);
    if (r.port !== undefined && !(Number.isInteger(r.port) && r.port > 0 && r.port < 65536)) throw bad(`bad ${who} port`);
  }
  if (typeof m.hostKey !== 'string') throw bad(`missing ${who} host key`);
  try {
    parsePublicLine(m.hostKey);
  } catch {
    throw bad(`bad ${who} host key`);
  }
  if (kind === 'accessor') {
    // Nobody's key is registered on the machine that joins with this code.
    if (m.keys?.ai || m.keys?.admin) throw bad('an accessor code carries no keys');
    if (m.user !== undefined && (typeof m.user !== 'string' || !m.user || m.user.startsWith('-') || /[\x00-\x1f\x7f/]/.test(m.user))) throw bad('bad machine user');
  } else {
    if (!m.keys || typeof m.keys !== 'object' || (!m.keys.ai && !m.keys.admin)) throw bad('missing master keys');
    for (const k of ['ai', 'admin']) {
      if (m.keys[k] && !isEd25519Line(m.keys[k])) throw bad(`bad master ${k} key`);
    }
  }
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const expMs = obj.e * 1000;
  if (nowMs >= expMs) {
    throw new Error(`This pairing code expired at ${new Date(expMs).toLocaleString()}; create a new one on ${kind === 'accessor' ? 'that machine' : 'the master'}.`);
  }
  return { ...obj, kind, seed };
}
