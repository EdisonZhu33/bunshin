// Line-delimited JSON framing (DESIGN §8.1). Output is ASCII-only so it survives any
// console code page and line splitting on '\n' is always safe.

const DEFAULT_MAX_LINE = 64 * 1024 * 1024;

/**
 * Serialize `obj` as one ASCII-safe JSON line: every char > 0x7e becomes \uXXXX; ends with '\n'.
 * @param {any} obj
 * @returns {string}
 */
export function jsonLine(obj) {
  return asciiJson(obj) + '\n';
}

/** ASCII-safe JSON.stringify without the trailing newline. */
export function asciiJson(obj) {
  const s = JSON.stringify(obj);
  if (s === undefined) return 'null';
  return s.replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/**
 * Call `onLine(text)` for every complete line read from `stream`. Splits on '\n', strips a
 * trailing '\r', skips empty lines, decodes UTF-8 at line boundaries, handles partial chunks.
 * A final unterminated line is delivered at end of stream.
 * @param {import('node:stream').Readable} stream
 * @param {(line:string)=>void} onLine
 * @param {{maxLine?:number, onEnd?:()=>void, onError?:(err:Error)=>void}} [opts]
 *   maxLine: bytes; an over-long line is discarded and reported via onError.
 * @returns {{close:()=>void}} detach from the stream
 */
export function lineReader(stream, onLine, { maxLine = DEFAULT_MAX_LINE, onEnd, onError } = {}) {
  let parts = [];
  let size = 0;
  let skipping = false;
  let closed = false;

  const emit = (buf) => {
    let s = buf.toString('utf8');
    if (s.endsWith('\r')) s = s.slice(0, -1);
    if (s.length) onLine(s);
  };

  const onData = (chunk) => {
    if (closed) return;
    if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8');
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(10, start);
      if (nl === -1) {
        const piece = chunk.subarray(start);
        if (!skipping) {
          size += piece.length;
          if (size > maxLine) {
            skipping = true;
            parts = [];
            size = 0;
            onError?.(new Error(`Line longer than ${maxLine} bytes discarded`));
          } else {
            parts.push(piece);
          }
        }
        return;
      }
      const piece = chunk.subarray(start, nl);
      start = nl + 1;
      if (skipping) {
        skipping = false;
        continue;
      }
      if (size + piece.length > maxLine) {
        parts = [];
        size = 0;
        onError?.(new Error(`Line longer than ${maxLine} bytes discarded`));
        continue;
      }
      const line = parts.length ? Buffer.concat([...parts, piece]) : piece;
      parts = [];
      size = 0;
      if (closed) return;
      emit(line);
    }
  };

  const onStreamEnd = () => {
    if (closed) return;
    if (parts.length && !skipping) emit(Buffer.concat(parts));
    parts = [];
    detach();
    onEnd?.();
  };
  const onStreamError = (err) => {
    if (closed) return;
    onError?.(err);
  };

  function detach() {
    closed = true;
    stream.off('data', onData);
    stream.off('end', onStreamEnd);
    stream.off('close', onStreamEnd);
    stream.off('error', onStreamError);
  }

  stream.on('data', onData);
  stream.on('end', onStreamEnd);
  stream.on('close', onStreamEnd);
  stream.on('error', onStreamError);
  return { close: detach };
}

/**
 * Read the first line of `stream` (e.g. the JSON header of `get` mode) and leave the rest
 * unread in the stream (unshifted), so the caller can pipe the raw bytes that follow.
 * @param {import('node:stream').Readable} stream
 * @param {{maxLine?:number}} [opts]
 * @returns {Promise<string|null>} the line without '\n' / '\r'; at end of stream (or when the
 *   stream had already ended / was destroyed) the partial line, or null when nothing was read
 */
export function readFirstLine(stream, { maxLine = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    const cleanup = () => {
      stream.off('readable', onReadable);
      stream.off('end', onEnd);
      stream.off('close', onEnd);
      stream.off('error', onErr);
    };
    const onEnd = () => {
      cleanup();
      resolve(parts.length ? Buffer.concat(parts).toString('utf8').replace(/\r$/, '') : null);
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    function onReadable() {
      let chunk;
      while ((chunk = stream.read()) !== null) {
        if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8');
        const nl = chunk.indexOf(10);
        if (nl >= 0) {
          parts.push(chunk.subarray(0, nl));
          const rest = chunk.subarray(nl + 1);
          cleanup();
          if (rest.length) stream.unshift(rest);
          resolve(Buffer.concat(parts).toString('utf8').replace(/\r$/, ''));
          return;
        }
        parts.push(chunk);
        size += chunk.length;
        if (size > maxLine) {
          cleanup();
          reject(new Error(`Header line longer than ${maxLine} bytes`));
          return;
        }
      }
    }
    if (stream.readableEnded || stream.destroyed) {
      resolve(null);
      return;
    }
    stream.on('readable', onReadable);
    stream.on('end', onEnd);
    stream.on('close', onEnd);
    stream.on('error', onErr);
  });
}
