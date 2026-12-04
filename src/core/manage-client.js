// Client side of `manage` mode (DESIGN §5.5): JSON-RPC over ssh with the admin key, which is
// decrypted only in memory and served through the in-process agent.

import fs from 'node:fs';
import { spawnMode } from './ssh.js';
import { JsonRpcPeer } from './mcp.js';
import { keyPaths } from './clientstore.js';
import { loadAdminKey, parsePublicLine } from './keys.js';
import { startAgent } from './agent.js';

/**
 * Open a manage session on `machine`.
 * @param {object} machine
 * @param {{agentSock?:string, timeoutMs?:number}} [opts] agentSock from unlockAdmin(); timeoutMs per call (default 30 s)
 *   A call that is waiting while the connection falls back to another route gets the time
 *   back that the failed route used up: the limit runs from the latest connection attempt.
 * @returns {Promise<{call:(method:string, params?:object)=>Promise<any>, close:()=>void, peer:JsonRpcPeer, proc:object}>}
 */
export async function openManage(machine, { agentSock, timeoutMs = 30000 } = {}) {
  const { proc } = await spawnMode(machine, 'manage', null, { key: 'admin', agentSock });
  const peer = new JsonRpcPeer(proc.stdout, proc.stdin, { closeOnEnd: false });
  let attemptAt = Number.isFinite(proc.attemptAt) ? proc.attemptAt : Date.now();
  proc.on('attempt', () => {
    const now = Date.now();
    peer.extendPending(now - attemptAt);
    attemptAt = now;
  });
  let gateError = '';
  const errs = [];
  peer.on('stray', (m) => {
    if (m && m.ok === false && m.error) gateError = String(m.error);
  });
  proc.stderr.on('data', (d) => {
    if (errs.length < 64) errs.push(d);
  });
  // Resolves once the process is gone and everything it wrote was read: only then is the
  // reason of a closed session known.
  const ended = new Promise((resolve) => {
    proc.once('close', (code) => {
      const stderr = Buffer.concat(errs).toString('utf8').trim().split(/\r?\n/).pop() || '';
      const why = gateError || (code === 255 ? `Cannot reach ${machine.id}: ${stderr || 'ssh connection failed'}` : stderr) || `Manage connection to ${machine.id} closed`;
      const err = new Error(why);
      err.code = 'ECLOSED';
      peer.close(err);
      resolve(err);
    });
  });
  let closed = false;
  return {
    peer,
    proc,
    async call(method, params) {
      try {
        return await peer.request(method, params ?? {}, { timeoutMs });
      } catch (err) {
        // The pipe to a gate that ended by itself (access withdrawn, connection lost) is gone
        // a moment before the process is reported as closed. A call made in between could not
        // be sent; it fails with the reason the session ended, not with a bare "closed".
        // The process closes right after (its pipes are gone), so the wait is short; after
        // our own close() there is nothing to wait for.
        if (err?.code !== 'ECLOSED' || closed) throw err;
        let timer;
        const late = new Promise((resolve) => {
          timer = setTimeout(() => resolve(err), 5000);
          timer.unref?.();
        });
        try {
          throw await Promise.race([ended, late]);
        } finally {
          clearTimeout(timer);
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        proc.stdin.end();
      } catch { /* ignore */ }
      const t = setTimeout(() => {
        try {
          proc.kill();
        } catch { /* ignore */ }
      }, 3000);
      t.unref?.();
      proc.once('exit', () => clearTimeout(t));
    },
  };
}

/**
 * Decrypt HOME_B/keys/admin.pem with `passphrase` and serve it from an in-process agent.
 * Throws Error('wrong passphrase') on a bad passphrase.
 * @param {string} passphrase
 * @returns {Promise<{agent:object, sock:string, publicLine:string, close:()=>Promise<void>}>}
 */
export async function unlockAdmin(passphrase) {
  const k = keyPaths();
  let pem;
  try {
    pem = fs.readFileSync(k.adminPem, 'utf8');
  } catch {
    throw new Error('No admin key on this machine; run `bunshin init` first.');
  }
  let comment = 'bunshin:admin';
  try {
    comment = parsePublicLine(fs.readFileSync(k.adminPub, 'utf8')).comment || comment;
  } catch { /* keep default */ }
  const { privateKey, publicLine } = loadAdminKey(pem, passphrase, comment);
  const agent = await startAgent([{ privateKey, publicLine }]);
  return { agent, sock: agent.sock, publicLine, close: () => agent.close() };
}
