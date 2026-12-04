// Mode arguments travel inside SSH_ORIGINAL_COMMAND as base64url(JSON) (DESIGN §5.1).

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

/**
 * Encode a JSON-serializable value as base64url without padding.
 * @param {any} obj
 * @returns {string}
 */
export function encodeArg(obj) {
  const json = JSON.stringify(obj);
  if (json === undefined) throw new Error('Argument is not JSON-serializable');
  return Buffer.from(json, 'utf8').toString('base64url');
}

/**
 * Decode a base64url(JSON) argument. Empty/missing -> undefined. Throws on malformed input:
 * characters outside base64url, non-canonical encodings (Node's decoder would silently drop
 * stray trailing characters), invalid UTF-8, or text that is not JSON.
 * @param {string} str
 */
export function decodeArg(str) {
  if (str === undefined || str === null || str === '') return undefined;
  const s = String(str).trim().replace(/={1,2}$/, '');
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('Invalid argument encoding (expected base64url JSON)');
  const buf = Buffer.from(s, 'base64url');
  if (buf.toString('base64url') !== s) throw new Error('Invalid argument encoding (malformed base64url)');
  let text;
  try {
    text = utf8Strict.decode(buf);
  } catch {
    throw new Error('Invalid argument encoding (not UTF-8)');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Invalid argument encoding (not JSON)');
  }
}
