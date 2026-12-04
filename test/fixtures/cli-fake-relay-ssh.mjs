#!/usr/bin/env node
// Fake `ssh` (through BUNSHIN_SSH) that plays a relay machine's gate in `tcp` mode for
// test/cli-relay.test.js. The remote command `bunshin tcp <b64url json>` is the last argument.
// Environment:
//   FAKE_RELAY_LOG=<file>      one JSON line per call: {mode, arg}
//   FAKE_RELAY_CONFIRM=<sec>   write the gate's confirm signal line to stderr first
//   FAKE_RELAY_DENY=<text>     then answer {ok:false,error:<text>} on stderr and exit 3
// Otherwise stdin is echoed to stdout until it ends (exit 0).

import fs from 'node:fs';

const argv = process.argv.slice(2);
const remote = argv[argv.length - 1] || '';
if (!remote.startsWith('bunshin ')) process.exit(255);
const [, mode, b64] = remote.split(' ');
let arg = null;
try {
  if (b64) arg = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
} catch { /* logged as null */ }
if (process.env.FAKE_RELAY_LOG) fs.appendFileSync(process.env.FAKE_RELAY_LOG, JSON.stringify({ mode, arg }) + '\n');
if (mode !== 'tcp') {
  process.stderr.write(JSON.stringify({ ok: false, error: `fake relay: mode ${mode} is not played` }) + '\n', () => process.exit(3));
} else {
  if (process.env.FAKE_RELAY_CONFIRM) process.stderr.write(JSON.stringify({ bunshin: 'confirm', timeoutSec: Number(process.env.FAKE_RELAY_CONFIRM) }) + '\n');
  if (process.env.FAKE_RELAY_DENY) {
    setTimeout(() => process.stderr.write(JSON.stringify({ ok: false, error: process.env.FAKE_RELAY_DENY, code: 'E_DENIED' }) + '\n', () => process.exit(3)), 200);
  } else {
    process.stdin.pipe(process.stdout);
    process.stdin.on('end', () => process.exit(0));
  }
}
