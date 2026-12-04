// What this machine's own SSH server looks like from outside: port, host key, login user and
// the addresses other machines can reach it on. Used by pairing codes and `init --self`.

import fs from 'node:fs';
import path from 'node:path';
import { currentUser, isWindows, localAddresses } from '../core/platform.js';
import { parsePublicLine } from '../core/keys.js';

function sshdDir() {
  return isWindows ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'ssh') : '/etc/ssh';
}

/**
 * sshd_config `Port` (first value wins, like sshd; follows `Include`; stops at `Match`), or null.
 * @param {string} file
 */
export function sshdConfigPort(file, depth = 0) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = /^(\S+)\s*(?:=\s*|\s+)(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === 'match') return null;
    if (key === 'port') {
      const n = Number(m[2].trim().split(/\s+/)[0]);
      if (Number.isInteger(n) && n > 0 && n < 65536) return n;
    }
    if (key === 'include' && depth < 4) {
      for (const pat of m[2].trim().split(/\s+/)) {
        const abs = path.isAbsolute(pat) ? pat : path.join(sshdDir(), pat);
        for (const f of globSimple(abs)) {
          const p = sshdConfigPort(f, depth + 1);
          if (p) return p;
        }
      }
    }
  }
  return null;
}

/** Expand a `dir/*.conf` style pattern (only the last component may contain `*`). */
function globSimple(pattern) {
  const base = path.basename(pattern);
  if (!base.includes('*')) return [pattern];
  const dir = path.dirname(pattern);
  const re = new RegExp('^' + base.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  try {
    return fs.readdirSync(dir).filter((n) => re.test(n)).sort().map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

/**
 * This machine's SSH server: listening port (sshd_config, default 22), ed25519 host key line
 * and the login user. BUNSHIN_SSHD_PORT and BUNSHIN_SSHD_HOST_KEY (path of a .pub file)
 * override (tests, unusual setups).
 * @returns {{port:number, hostKey:string|null, hostKeyFile:string, user:string}}
 */
export function localSshd() {
  const envPort = Number(process.env.BUNSHIN_SSHD_PORT);
  const port = Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : sshdConfigPort(path.join(sshdDir(), 'sshd_config')) || 22;
  const hostKeyFile = process.env.BUNSHIN_SSHD_HOST_KEY || path.join(sshdDir(), 'ssh_host_ed25519_key.pub');
  let hostKey = null;
  try {
    const k = parsePublicLine(fs.readFileSync(hostKeyFile, 'utf8'));
    if (k.type === 'ssh-ed25519') hostKey = `${k.type} ${k.b64}`;
  } catch { /* missing or unreadable */ }
  return { port, hostKey, hostKeyFile, user: currentUser() };
}

/** LAN addresses first, then Tailscale (DESIGN §9.2). */
export function reachableAddresses() {
  const { lan, tailscale } = localAddresses();
  return [...lan, ...tailscale];
}
