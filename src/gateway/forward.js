// Port forwarding (DESIGN §8.3 `forward`): a local TCP listener on 127.0.0.1 whose every
// connection runs the gate's `tcp` mode and pipes raw bytes both ways. Used by the gateway,
// `bunshin forward` and the UI.

import net from 'node:net';
import { getMachine as storeGetMachine } from '../core/clientstore.js';
import { spawnGate, helloMachine, collectStderr, exitReason, cannotReachText, noteConnectFailure, noteConnectSuccess, newOp, gwError } from './conn.js';

function checkPort(v, what, { allowZero = false } = {}) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < (allowZero ? 0 : 1) || n > 65535) throw new Error(`Invalid ${what} "${v}" (1-65535)`);
  return n;
}

/**
 * End one `tcp` gate process and wait until it is gone: close its stdin, kill it when it is
 * still there after `graceMs`, and SIGKILL it after the same time again. The timers are ref'd
 * on purpose: the caller is usually about to exit and must not leave the child behind.
 */
function endProc(proc, graceMs) {
  if (proc.exitCode !== null && proc.exitCode !== undefined) return Promise.resolve();
  return new Promise((resolve) => {
    let t2 = null;
    const t1 = setTimeout(() => {
      try {
        proc.kill();
      } catch { /* ignore */ }
      t2 = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch { /* ignore */ }
        resolve();
      }, Math.max(graceMs, 500));
    }, graceMs);
    proc.once('exit', () => {
      clearTimeout(t1);
      clearTimeout(t2);
      resolve();
    });
    try {
      proc.stdin.end();
    } catch { /* ignore */ }
  });
}

/** Active port forwards owned by one process. */
export class ForwardManager {
  /**
   * @param {{getMachine?:(id:string)=>object|null, spawnFn?:Function, hello?:Function, check?:boolean}} [opts]
   *   check (default true): verify with `hello` that the machine is reachable and grants forward
   */
  constructor({ getMachine = storeGetMachine, spawnFn = spawnGate, hello = helloMachine, check = true } = {}) {
    this.getMachine = getMachine;
    this.spawnFn = spawnFn;
    this.hello = hello;
    this.check = check;
    /** @type {Map<number, object>} */
    this.forwards = new Map();
    /** Every live `tcp` gate process of this manager, also of forwards already stopped. */
    this.procs = new Set();
    /** Gate processes still being started (closeAll waits for them too). */
    this.starting = new Set();
  }

  /**
   * Start forwarding 127.0.0.1:<localPort> to <machine>'s 127.0.0.1:<remotePort>.
   * @param {{machine:string|object, remotePort:number, localPort?:number, signal?:AbortSignal}} req
   *   signal: a start that is cancelled before the listener exists opens nothing
   * @returns {Promise<{localPort:number, machine:string, remotePort:number}>}
   */
  async start({ machine, remotePort, localPort = 0, signal }) {
    const m = typeof machine === 'string' ? this.getMachine(machine) : machine;
    if (!m) throw new Error(`Unknown machine "${machine}". Call machines to see the configured machines.`);
    const rp = checkPort(remotePort, 'remote port');
    const lp = checkPort(localPort ?? 0, 'local port', { allowZero: true });
    if (this.check) {
      const h = await this.hello(m);
      if (!h.ok) {
        if (h.code === 'EGATE') throw new Error(`${m.id}: ${h.error}`);
        throw new Error(cannotReachText(m.id, h.error, noteConnectFailure(m.id)));
      }
      noteConnectSuccess(m.id);
      if (h.hello?.caps?.forward === 'deny') throw new Error(`forward is not granted to you on ${m.id}; ask the user to allow it in the bunshin UI.`);
    }
    if (signal?.aborted) throw gwError('EABORT', 'cancelled');
    const fw = {
      machine: m,
      remotePort: rp,
      localPort: 0,
      // One operation id for the whole forward: every connection of it is a new gate process,
      // and one confirmation on the other side has to cover them all (CONTRACTS §E.2).
      op: newOp(),
      started: new Date().toISOString(),
      connections: 0,
      active: 0,
      bytesIn: 0,
      bytesOut: 0,
      lastError: null,
      sockets: new Set(),
      server: null,
    };
    const server = net.createServer({ allowHalfOpen: true }, (sock) => this._onConnection(fw, sock));
    fw.server = server;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(lp, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    }).catch((err) => {
      if (err.code === 'EADDRINUSE') throw new Error(`Local port ${lp} is already in use; pick another local_port or omit it.`);
      throw err;
    });
    server.on('error', (err) => {
      fw.lastError = err.message;
    });
    fw.localPort = server.address().port;
    this.forwards.set(fw.localPort, fw);
    return { localPort: fw.localPort, machine: m.id, remotePort: rp };
  }

  async _onConnection(fw, sock) {
    fw.sockets.add(sock);
    fw.connections++;
    fw.active++;
    sock.on('error', () => {});
    let proc = null;
    sock.once('close', () => {
      fw.sockets.delete(sock);
      fw.active--;
      if (proc && proc.exitCode === null) {
        try {
          proc.stdin.end();
        } catch { /* ignore */ }
        const t = setTimeout(() => {
          try {
            proc.kill();
          } catch { /* ignore */ }
        }, 2000);
        t.unref?.();
        proc.once('exit', () => clearTimeout(t));
      }
    });
    sock.pause();
    // halfClose: when the server finishes sending first, the gate passes that on (the end of
    // its stdout becomes this socket's FIN) and keeps carrying what the client still sends.
    // An older gate ignores the field and ends the connection there, as before.
    const starting = Promise.resolve().then(() => this.spawnFn(fw.machine, 'tcp', { port: fw.remotePort, host: '127.0.0.1', op: fw.op, halfClose: true }, { key: 'ai' }));
    const settled = starting.then((r) => {
      this.procs.add(r.proc);
      r.proc.once('exit', () => this.procs.delete(r.proc));
    }, () => {}).finally(() => this.starting.delete(settled));
    this.starting.add(settled);
    try {
      ({ proc } = await starting);
    } catch (err) {
      fw.lastError = err.message;
      sock.destroy();
      return;
    }
    if (sock.destroyed) {
      try {
        proc.kill();
      } catch { /* ignore */ }
      return;
    }
    const stderr = collectStderr(proc);
    proc.stdin.on?.('error', () => {});
    sock.on('data', (d) => {
      fw.bytesOut += d.length;
    });
    proc.stdout.on('data', (d) => {
      fw.bytesIn += d.length;
    });
    sock.pipe(proc.stdin);
    proc.stdout.pipe(sock);
    sock.resume();
    proc.once('close', (code, signal) => {
      if (code) fw.lastError = exitReason(code, signal, stderr());
      if (!sock.destroyed) {
        sock.end();
        const t = setTimeout(() => sock.destroy(), 1000);
        t.unref?.();
      }
    });
  }

  /**
   * Stop the forward listening on `localPort` (closes its connections).
   * @param {number} localPort
   * @returns {boolean} true when it existed
   */
  stop(localPort) {
    const fw = this.forwards.get(Number(localPort));
    if (!fw) return false;
    this.forwards.delete(fw.localPort);
    fw.server.close();
    for (const s of fw.sockets) s.destroy();
    return true;
  }

  /** Active forwards: [{machine, remotePort, localPort, started, connections, active, bytesIn, bytesOut, lastError}]. */
  list() {
    return [...this.forwards.values()].map((f) => ({
      machine: f.machine.id,
      remotePort: f.remotePort,
      localPort: f.localPort,
      started: f.started,
      connections: f.connections,
      active: f.active,
      bytesIn: f.bytesIn,
      bytesOut: f.bytesOut,
      lastError: f.lastError,
    }));
  }

  /**
   * Stop every forward and wait until its gate processes are gone. A `tcp` gate stays as long
   * as the service on the other side keeps its end open (a database, an idle websocket), so
   * closing the local sockets is not enough: a caller that exits right afterwards would leave
   * the ssh client here and the gate there running.
   * @param {number} [graceMs] time a process gets to end by itself before it is killed
   */
  async closeAll(graceMs = 1000) {
    for (const p of [...this.forwards.keys()]) this.stop(p);
    await Promise.all([...this.starting]);
    await Promise.all([...this.procs].map((proc) => endProc(proc, graceMs)));
  }
}
