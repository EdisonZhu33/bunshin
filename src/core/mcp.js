// JSON-RPC 2.0 over line-delimited JSON (MCP stdio transport). Used by gate, gateway,
// engine client and manage.

import { EventEmitter } from 'node:events';
import { jsonLine, lineReader } from './jsonl.js';

/** MCP text result. */
export function textResult(text) {
  return { content: [{ type: 'text', text: String(text) }] };
}

/** MCP error result (isError:true). */
export function errorResult(text) {
  return { content: [{ type: 'text', text: String(text) }], isError: true };
}

function closedError(reason) {
  const err = new Error(reason?.message || (typeof reason === 'string' ? reason : 'Connection closed'));
  err.code = 'ECLOSED';
  return err;
}

/**
 * A JSON-RPC endpoint on a readable/writable pair.
 * Events: 'close' (reason?), 'stray' (non-JSON-RPC object or response with unknown id),
 * 'protocol-error' (unparsable line), 'message' (msg): every well-formed inbound JSON-RPC
 * message (request, notification or response), emitted before it is dispatched.
 * `lastInboundAt` is Date.now() of the last such message (construction time until the first
 * one): the keepalive of both ends reads it to tell a silent connection from a dead one.
 */
export class JsonRpcPeer extends EventEmitter {
  /**
   * @param {import('node:stream').Readable} readable
   * @param {import('node:stream').Writable} writable
   * @param {{maxLine?:number, defaultTimeoutMs?:number, closeOnEnd?:boolean}} [opts]
   *   closeOnEnd (default true): close (and reject pending requests) when `readable` ends.
   */
  constructor(readable, writable, { maxLine, defaultTimeoutMs = 0, closeOnEnd = true } = {}) {
    super();
    this.readable = readable;
    this.writable = writable;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.closed = false;
    this.lastInboundAt = Date.now();
    this._nextId = 1;
    this._pending = new Map();
    this._requestHandlers = new Map();
    this._notificationHandlers = new Map();
    this._fallbackRequest = null;
    this._fallbackNotification = null;
    this._reader = lineReader(readable, (line) => this._onLine(line), {
      maxLine,
      onEnd: () => {
        this.readableEnded = true;
        this.emit('end');
        if (closeOnEnd) this.close();
      },
      onError: (err) => this.emit('protocol-error', err),
    });
    this._onWriteError = (err) => this.close(err);
    writable.on?.('error', this._onWriteError);
  }

  /** Register a request handler; its (awaited) return value is the result. */
  onRequest(method, handler) {
    this._requestHandlers.set(method, handler);
    return this;
  }

  /** Register a notification handler. */
  onNotification(method, handler) {
    this._notificationHandlers.set(method, handler);
    return this;
  }

  /** Handler for requests without a specific handler: fn(method, params, msg). */
  setFallbackRequestHandler(fn) {
    this._fallbackRequest = fn;
    return this;
  }

  /** Handler for notifications without a specific handler: fn(method, params, msg). */
  setFallbackNotificationHandler(fn) {
    this._fallbackNotification = fn;
    return this;
  }

  /** Write a raw message object. Returns false when the writable is gone. */
  send(msg) {
    const w = this.writable;
    if (!w || w.destroyed || w.writableEnded) return false;
    try {
      w.write(jsonLine(msg));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Send a request and await its result. Rejects with Error(.code, .data) on a JSON-RPC
   * error, code 'ETIMEDOUT' on timeout, code 'ECLOSED' when the connection closes.
   * @param {string} method
   * @param {any} [params]
   * @param {{timeoutMs?:number, onId?:(id:number)=>void}} [opts] onId: called with the id the
   *   request is sent under, before anything is written (a caller that may have to name the
   *   request to the other side later, as in `notifications/cancelled`); what it throws is ignored
   */
  request(method, params, { timeoutMs = this.defaultTimeoutMs, onId } = {}) {
    if (this.closed) return Promise.reject(closedError(this._closeReason));
    const id = this._nextId++;
    if (typeof onId === 'function') {
      try {
        onId(id);
      } catch { /* the caller's business; the request goes out */ }
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, method, timer: null, timeoutMs: 0, deadline: 0 };
      if (timeoutMs > 0) {
        entry.timeoutMs = timeoutMs;
        entry.deadline = Date.now() + timeoutMs;
        this._armTimeout(id, entry);
      }
      this._pending.set(id, entry);
      const msg = { jsonrpc: '2.0', id, method };
      if (params !== undefined) msg.params = params;
      if (!this.send(msg)) {
        this._pending.delete(id);
        clearTimeout(entry.timer);
        reject(closedError(this._closeReason));
      }
    });
  }

  _armTimeout(id, entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      this._pending.delete(id);
      const err = new Error(`${entry.method} timed out after ${entry.timeoutMs} ms`);
      err.code = 'ETIMEDOUT';
      entry.reject(err);
    }, Math.max(0, entry.deadline - Date.now()));
  }

  /**
   * Give pending requests more time: `extraMs` is added to the deadline of every pending
   * request that has a timeout (only those of `method` when given). Requests without a timeout
   * are left alone. Used while the other side waits for a person (a confirm dialog), which a
   * caller cannot do itself because the timers are private.
   * @param {number} extraMs
   * @param {{method?:string}} [opts]
   * @returns {number} how many requests were extended
   */
  extendPending(extraMs, { method } = {}) {
    const extra = Number(extraMs);
    if (!Number.isFinite(extra) || extra <= 0) return 0;
    let n = 0;
    for (const [id, entry] of this._pending) {
      if (!entry.timer || (method !== undefined && entry.method !== method)) continue;
      entry.deadline += extra;
      entry.timeoutMs += extra;
      this._armTimeout(id, entry);
      n++;
    }
    return n;
  }

  /** Send a notification. */
  notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    return this.send(msg);
  }

  /**
   * Stop reading, reject pending requests and emit 'close' (once). Does not end the writable.
   * @param {Error|string} [reason]
   */
  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this._closeReason = reason;
    this._reader.close();
    this.writable.off?.('error', this._onWriteError);
    this.writable.on?.('error', () => {});
    for (const [id, entry] of this._pending) {
      clearTimeout(entry.timer);
      entry.reject(closedError(reason));
      this._pending.delete(id);
    }
    this.emit('close', reason);
  }

  /** End the writable side (after pending writes flush). */
  end() {
    try {
      this.writable.end?.();
    } catch { /* ignore */ }
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      this.emit('protocol-error', new Error(`Invalid JSON line: ${err.message}`));
      return;
    }
    if (Array.isArray(msg)) {
      for (const m of msg) this._dispatch(m);
    } else {
      this._dispatch(msg);
    }
  }

  _dispatch(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      this.emit('stray', msg);
      return;
    }
    const isCall = typeof msg.method === 'string';
    if (isCall || msg.id !== undefined) {
      // Proof of life for keepalive: anything the other side sent in the protocol's own shape,
      // including an error reply or a response nobody waits for any more.
      this.lastInboundAt = Date.now();
      this.emit('message', msg);
    }
    if (isCall) {
      if (msg.id === undefined || msg.id === null) this._handleNotification(msg);
      else this._handleRequest(msg);
      return;
    }
    if (msg.id !== undefined) {
      const entry = this._pending.get(msg.id);
      if (!entry) {
        this.emit('stray', msg);
        return;
      }
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'JSON-RPC error');
        err.code = msg.error.code;
        if (msg.error.data !== undefined) err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    this.emit('stray', msg);
  }

  _handleNotification(msg) {
    const h = this._notificationHandlers.get(msg.method);
    try {
      const r = h ? h(msg.params, msg) : this._fallbackNotification?.(msg.method, msg.params, msg);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* notifications never produce replies */ }
  }

  _handleRequest(msg) {
    const h = this._requestHandlers.get(msg.method);
    let run;
    if (h) run = () => h(msg.params, msg);
    else if (this._fallbackRequest) run = () => this._fallbackRequest(msg.method, msg.params, msg);
    else {
      this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      return;
    }
    Promise.resolve()
      .then(run)
      .then(
        (result) => this.send({ jsonrpc: '2.0', id: msg.id, result: result === undefined ? {} : result }),
        (err) => {
          const error = { code: Number.isInteger(err?.code) ? err.code : -32000, message: err?.message || String(err) };
          if (err?.data !== undefined) error.data = err.data;
          this.send({ jsonrpc: '2.0', id: msg.id, error });
        },
      );
  }
}
