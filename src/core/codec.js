// Decoding of command output to text (DESIGN §5.8).

const utf8Fatal = new TextDecoder('utf-8', { fatal: true });

function tryDecode(label, buf) {
  try {
    return new TextDecoder(label, { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

/**
 * Looks like UTF-16LE text: a BOM, or (Windows only, e.g. `wsl.exe` output) many zero high
 * bytes. The BOM-less heuristic is not used elsewhere because NUL-separated UTF-8 output
 * (`find -print0`, `xargs -0` lists of short names) would match it.
 */
function looksUtf16le(buf, os) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return true;
  if (os !== 'windows' || buf.length < 4 || buf.length % 2) return false;
  const n = Math.min(buf.length, 4096) & ~1;
  let zeroOdd = 0;
  let zeroEven = 0;
  for (let i = 0; i < n; i += 2) {
    if (buf[i] === 0) zeroEven++;
    if (buf[i + 1] === 0) zeroOdd++;
  }
  const pairs = n / 2;
  return zeroOdd / pairs > 0.4 && zeroEven / pairs < 0.1;
}

/**
 * Decode process output bytes to a string.
 * UTF-16LE (BOM, or heuristic on Windows) -> utf16le; valid UTF-8 -> utf8; else on Windows gbk, then
 * windows-1252; else latin1. A leading BOM is removed.
 * @param {Buffer|Uint8Array} buf
 * @param {{os?:string}} [opts]
 * @returns {string}
 */
export function decodeOutput(buf, { os = process.platform === 'win32' ? 'windows' : 'linux' } = {}) {
  if (!buf || !buf.length) return '';
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  let text = null;
  if (looksUtf16le(buf, os)) {
    text = buf.toString('utf16le');
  } else {
    try {
      text = utf8Fatal.decode(buf);
    } catch {
      text = null;
    }
  }
  if (text === null && os === 'windows') text = tryDecode('gbk', buf) ?? tryDecode('windows-1252', buf);
  if (text === null) text = buf.toString('latin1');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

function decodePsXml(s) {
  return s
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}

// Stream names are matched case-insensitively: PowerShell 5.1 writes `S="Error"` but
// `S="warning"` / `S="verbose"` / `S="debug"` in lowercase. Like the console, those three get a
// `WARNING: ` / `VERBOSE: ` / `DEBUG: ` prefix (the desktop helper does the same).
const CLIXML_PREFIX = { error: '', information: '', warning: 'WARNING: ', verbose: 'VERBOSE: ', debug: 'DEBUG: ' };

/**
 * Remove PowerShell `#< CLIXML` serialization from stderr text: progress records are dropped,
 * error/warning/verbose/debug/information strings are kept as plain text.
 * @param {string} text
 * @returns {string}
 */
export function stripClixml(text) {
  if (!text || !text.includes('#< CLIXML')) return text;
  return text
    .replace(/#< CLIXML\r?\n?/g, '')
    .replace(/<Objs\b[\s\S]*?<\/Objs>/g, (objs) => {
      const msgs = [];
      objs.replace(/<S S="(error|warning|verbose|debug|information)">([\s\S]*?)<\/S>/gi, (_, stream, s) => {
        const prefix = CLIXML_PREFIX[stream.toLowerCase()];
        const body = decodePsXml(s);
        // A message split over several <S> elements carries the prefix only on its first part.
        const atLineStart = !msgs.length || /\n$/.test(msgs[msgs.length - 1]);
        msgs.push(prefix && atLineStart ? prefix + body : body);
        return '';
      });
      return msgs.join('');
    });
}
