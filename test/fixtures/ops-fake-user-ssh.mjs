#!/usr/bin/env node
// Fake `ssh` for push / update tests: the "remote" machine is a temp directory tree on this host.
// FAKE_TARGET_ENV = JSON env of the target account (HOME, BUNSHIN_*, PATH ...).
// FAKE_TARGET_HOSTKEY = file that stands in for /etc/ssh/ssh_host_ed25519_key.pub.
// FAKE_SSH_LOG = file: one JSON line per invocation {argv}.
// FAKE_SSH_G = JSON answer to `ssh -G` (default: the host as given, port 22).
//
// - bunshin connections (`-o HostKeyAlias=bunshin-*`): behaves like sshd with forced commands:
//   the `-i` key's public half must be in the target's authorized_keys (BUNSHIN_AUTHORIZED_KEYS
//   or ~/.ssh/authorized_keys); its command="..." runs with SSH_ORIGINAL_COMMAND = the remote
//   command. Unknown key -> "Permission denied (publickey)", exit 255.
// - other connections (the user's own ssh): run the remote command with `sh -c` as the target.
// Commands run detached (no controlling terminal). The target launcher lives on a possibly
// noexec temp mount, so forced commands are run as `sh <command>` (the launcher is a sh script).

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ argv }) + '\n');
// `ssh -G [user@]host`: print the effective configuration. FAKE_SSH_G = JSON
// {hostname?, port?, user?, proxyjump?} overrides what a plain ssh would say for the target.
if (argv.includes('-G')) {
  const spec = argv[argv.length - 1];
  const at = spec.lastIndexOf('@');
  const g = { hostname: spec.slice(at + 1), port: 22, ...(at > 0 ? { user: spec.slice(0, at) } : {}), ...JSON.parse(process.env.FAKE_SSH_G || '{}') };
  process.stdout.write(Object.entries(g).map(([k, v]) => `${k} ${v}\n`).join(''));
  process.exit(0);
}
const target = JSON.parse(process.env.FAKE_TARGET_ENV || '{}');
const opts = [];
const idFiles = [];
let i = 0;
for (; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-o') opts.push(argv[++i]);
  else if (a === '-i') idFiles.push(argv[++i]);
  else if (a === '-p' || a === '-J' || a === '-F' || a === '-l') i++;
  else if (a.startsWith('-')) continue;
  else break;
}
const rest = argv.slice(i + 1);
let remote = rest.join(' ');
if (process.env.FAKE_TARGET_HOSTKEY) remote = remote.split('/etc/ssh/ssh_host_ed25519_key.pub').join(process.env.FAKE_TARGET_HOSTKEY);

function run(cmd, extraEnv = {}) {
  const env = { ...target, ...extraEnv };
  const child = spawn('sh', ['-c', cmd], { env, cwd: target.HOME || process.cwd(), stdio: ['pipe', 'inherit', 'inherit'], detached: true });
  process.stdin.pipe(child.stdin);
  child.stdin.on('error', () => {});
  child.on('exit', (code) => process.exit(code ?? 255));
}

if (opts.some((o) => /^HostKeyAlias=bunshin-/.test(o))) {
  const ak = target.BUNSHIN_AUTHORIZED_KEYS || path.join(target.HOME || '/nonexistent', '.ssh', 'authorized_keys');
  let lines = [];
  try {
    lines = fs.readFileSync(ak, 'utf8').split(/\r?\n/);
  } catch { /* none */ }
  let forced = null;
  for (const f of idFiles) {
    let pub;
    try {
      pub = fs.readFileSync(f.endsWith('.pub') ? f : f + '.pub', 'utf8').trim().split(/\s+/)[1];
    } catch {
      continue;
    }
    const line = lines.find((l) => !l.startsWith('#') && l.includes(` ${pub} `));
    if (line) {
      const m = /command="((?:[^"\\]|\\.)*)"/.exec(line);
      forced = m ? m[1].replace(/\\"/g, '"') : '';
      break;
    }
  }
  if (forced === null) {
    process.stderr.write('alice@192.0.2.20: Permission denied (publickey).\r\n');
    process.exit(255);
  }
  run(forced ? `sh ${forced}` : remote, { SSH_ORIGINAL_COMMAND: remote });
} else {
  run(remote);
}
