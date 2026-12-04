// Minimal in-process ssh-agent (DESIGN §3.3) so `ssh` can use keys that exist only in memory
// (the decrypted admin key, the pairing key). Supports REQUEST_IDENTITIES and SIGN_REQUEST
// for ed25519; everything else gets SSH_AGENT_FAILURE.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isWindows } from './platform.js';
import { parsePublicLine, publicBlob, sshString, readSshString, toOpenSshPublic } from './keys.js';

const FAILURE = 5;
const REQUEST_IDENTITIES = 11;
const IDENTITIES_ANSWER = 12;
const SIGN_REQUEST = 13;
const SIGN_RESPONSE = 14;
const MAX_MSG = 256 * 1024;

/** sock -> agent handle, so ssh.js can find the public key files for a socket. */
const registry = new Map();
let exitHookInstalled = false;

/** Remove temp dirs of agents still open when the process exits. */
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const h of registry.values()) {
      try {
        fs.rmSync(h.dir, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  });
}

function frame(body) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}

function normalizeIdentity(id) {
  if (!id || !id.privateKey) throw new Error('Agent identity needs a privateKey');
  const privateKey = id.privateKey instanceof crypto.KeyObject ? id.privateKey : crypto.createPrivateKey(id.privateKey);
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Agent supports ed25519 keys only');
  const blob = publicBlob(privateKey);
  let publicLine = id.publicLine || toOpenSshPublic(privateKey, 'bunshin');
  const parsed = parsePublicLine(publicLine);
  if (!Buffer.from(parsed.b64, 'base64').equals(blob)) throw new Error('publicLine does not match privateKey');
  return { privateKey, blob, publicLine, comment: parsed.comment || '' };
}

function handleMessage(msg, ids) {
  const type = msg[0];
  if (type === REQUEST_IDENTITIES) {
    const n = Buffer.alloc(4);
    n.writeUInt32BE(ids.length);
    return Buffer.concat([Buffer.from([IDENTITIES_ANSWER]), n, ...ids.flatMap((id) => [sshString(id.blob), sshString(id.comment)])]);
  }
  if (type === SIGN_REQUEST) {
    try {
      let off = 1;
      let keyBlob, data;
      [keyBlob, off] = readSshString(msg, off);
      [data, off] = readSshString(msg, off);
      const id = ids.find((x) => x.blob.equals(keyBlob));
      if (!id) return Buffer.from([FAILURE]);
      const sig = crypto.sign(null, data, id.privateKey);
      const sigBlob = Buffer.concat([sshString('ssh-ed25519'), sshString(sig)]);
      return Buffer.concat([Buffer.from([SIGN_RESPONSE]), sshString(sigBlob)]);
    } catch {
      return Buffer.from([FAILURE]);
    }
  }
  return Buffer.from([FAILURE]);
}

/**
 * Start an agent serving `identities`.
 * POSIX: unix socket in a fresh 0700 temp dir. Windows: named pipe `\\.\pipe\bunshin-agent-<rand>`.
 * The temp dir also holds `id-<n>.pub` files so ssh can select agent keys with `-i <pub>`.
 * @param {{privateKey: crypto.KeyObject|string, publicLine?: string}[]} identities
 * @returns {Promise<{sock:string, dir:string, env:{SSH_AUTH_SOCK:string}, pubFiles:string[], publicLines:string[], add:(id:object)=>void, close:()=>Promise<void>}>}
 */
export async function startAgent(identities = []) {
  const ids = identities.map(normalizeIdentity);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunshin-agent-'));
  if (!isWindows) fs.chmodSync(dir, 0o700);
  const sock = isWindows ? `\\\\.\\pipe\\bunshin-agent-${crypto.randomBytes(12).toString('hex')}` : path.join(dir, 'agent.sock');
  const conns = new Set();
  const pubFiles = [];

  const writePub = (id) => {
    const f = path.join(dir, `id-${pubFiles.length}.pub`);
    fs.writeFileSync(f, id.publicLine + '\n', { mode: 0o600 });
    pubFiles.push(f);
  };
  ids.forEach(writePub);

  const server = net.createServer((conn) => {
    conns.add(conn);
    let buf = Buffer.alloc(0);
    conn.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len < 1 || len > MAX_MSG) {
          conn.destroy();
          return;
        }
        if (buf.length < 4 + len) break;
        const msg = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        conn.write(frame(handleMessage(msg, ids)));
      }
    });
    conn.on('error', () => {});
    conn.on('close', () => conns.delete(conn));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sock, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', () => {});
  if (!isWindows) fs.chmodSync(sock, 0o600);

  let closed = false;
  const handle = {
    sock,
    dir,
    env: { SSH_AUTH_SOCK: sock },
    get pubFiles() {
      return [...pubFiles];
    },
    get publicLines() {
      return ids.map((i) => i.publicLine);
    },
    /** Add another identity while running. */
    add(identity) {
      const id = normalizeIdentity(identity);
      ids.push(id);
      writePub(id);
    },
    async close() {
      if (closed) return;
      closed = true;
      registry.delete(sock);
      for (const c of conns) c.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  registry.set(sock, handle);
  installExitHook();
  return handle;
}

/**
 * Public key files (`-i` arguments) for an agent started in this process, by socket path.
 * @param {string} sock
 * @returns {string[]}
 */
export function agentPubFiles(sock) {
  return registry.get(sock)?.pubFiles || [];
}
