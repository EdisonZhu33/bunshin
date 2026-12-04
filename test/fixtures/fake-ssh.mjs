#!/usr/bin/env node
// Fake `ssh` for transport tests. Destination host decides behavior:
//   192.0.2.1   -> "Connection refused", exit 255 (dead route)
//   192.0.2.99  -> hang (timeout tests)
//   192.0.2.97  -> connected but silent; exits 255 on SIGTERM (what a real ssh does once its
//                  session is up)
//   192.0.2.98  -> blackhole: nothing until ssh's own ConnectTimeout (the `-o ConnectTimeout=<s>`
//                  in argv, or FAKE_SSH_BLACKHOLE_MS), then "Connection timed out", exit 255
//   192.0.2.50  -> gate refuses: {"ok":false,"error":"Peer x is suspended"}, exit 3 (any mode)
//   other       -> run the remote command `bunshin <mode> [b64arg]`:
//     hello   -> one JSON line {ok, host, mode, arg, authSock, argv}; arg {delayMs} waits first
//     confirm -> the gate's "a dialog is open" line on stderr at once
//                ({"bunshin":"confirm","timeoutSec":arg.timeoutSec ?? 60}), the reply
//                {ok, host, mode} after arg.delayMs
//     (hello and confirm: arg.confirmEveryMs repeats that line at this interval, a faulty gate)
//     echo    -> read stdin to EOF, reply {ok, host, size, sha256, input} (input only if < 64 KB);
//                arg {delayMs} waits before reading (a slow link: data queues in the parent)
//     refused -> the confirm line, then "denied by the person at the machine" and a second
//                {"bunshin":...} line on stderr, exit 3 without a reply
//     manage  -> JSON-RPC echo server: result {method, params, host}; method "fail" -> error;
//                FAKE_SSH_MANAGE_DELAY_MS delays every reply
//     gateerr -> {"ok":false,"error":"Peer x is suspended"}, exit 3
//     silent  -> stderr "boom", exit 7
// FAKE_SSH_LOG=<file>: append argv JSON per invocation.

import crypto from 'node:crypto';
import fs from 'node:fs';

const argv = process.argv.slice(2);
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(argv) + '\n');
const remote = argv[argv.length - 1];
const dest = argv[argv.length - 2];
const host = dest.split('@').pop();
const [, mode, b64] = remote.split(' ');
const arg = b64 ? JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) : null;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

if (host === '192.0.2.1') {
  process.stderr.write('ssh: connect to host 192.0.2.1 port 22: Connection refused\r\n');
  process.exit(255);
}
if (host === '192.0.2.50') {
  out({ ok: false, error: 'Peer x is suspended' });
  process.exit(3);
}
if (host === '192.0.2.98') {
  const opt = argv.find((a) => a.startsWith('ConnectTimeout='));
  const ms = Number(process.env.FAKE_SSH_BLACKHOLE_MS) || Number(opt?.split('=')[1] || 8) * 1000;
  setTimeout(() => {
    process.stderr.write('ssh: connect to host 192.0.2.98 port 22: Connection timed out\r\n');
    process.exit(255);
  }, ms);
} else if (host === '192.0.2.97') {
  process.on('SIGTERM', () => process.exit(255));
  setInterval(() => {}, 1000);
} else if (host === '192.0.2.99') {
  setInterval(() => {}, 1000);
} else {
  run();
}

function run() {
  if (arg?.confirmEveryMs && (mode === 'hello' || mode === 'confirm')) {
    const line = JSON.stringify({ bunshin: 'confirm', timeoutSec: arg?.timeoutSec ?? 60 }) + '\n';
    setInterval(() => process.stderr.write(line), arg.confirmEveryMs).unref();
  }
  switch (mode) {
    case 'hello':
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ ok: true, host, mode, arg, authSock: process.env.SSH_AUTH_SOCK || null, argv }) + '\n', () => process.exit(0));
      }, arg?.delayMs || 0);
      break;
    case 'confirm':
      process.stderr.write(JSON.stringify({ bunshin: 'confirm', timeoutSec: arg?.timeoutSec ?? 60 }) + '\n');
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ ok: true, host, mode }) + '\n', () => process.exit(0));
      }, arg?.delayMs || 0);
      break;
    case 'refused':
      process.stderr.write('{"bunshin":"confirm","timeoutSec":1}\n');
      setTimeout(() => {
        process.stderr.write('denied by the person at the machine\n{"bunshin":"other"}\n', () => process.exit(3));
      }, 100);
      break;
    case 'echo': {
      const chunks = [];
      if (arg?.delayMs) {
        process.stdin.pause();
        setTimeout(() => process.stdin.resume(), arg.delayMs);
      }
      process.stdin.on('data', (d) => chunks.push(d));
      process.stdin.on('end', () => {
        const buf = Buffer.concat(chunks);
        const reply = { ok: true, host, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
        if (buf.length < 65536) reply.input = buf.toString('utf8');
        // exit only after the reply is flushed (process.exit drops queued pipe writes)
        process.stdout.write(JSON.stringify(reply) + '\n', () => process.exit(0));
      });
      break;
    }
    case 'manage': {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          const reply = msg.method === 'fail'
            ? { jsonrpc: '2.0', id: msg.id, error: { code: -32010, message: 'manage needs the admin key' } }
            : { jsonrpc: '2.0', id: msg.id, result: { method: msg.method, params: msg.params, host } };
          const delay = Number(process.env.FAKE_SSH_MANAGE_DELAY_MS) || 0;
          if (delay) setTimeout(() => out(reply), delay);
          else out(reply);
        }
      });
      process.stdin.on('end', () => process.exit(0));
      break;
    }
    case 'gateerr':
      out({ ok: false, error: 'Peer x is suspended' });
      process.exit(3);
      break;
    case 'silent':
      process.stderr.write('boom\n');
      process.exit(7);
      break;
    default:
      out({ ok: false, error: `unknown mode ${mode}` });
      process.exit(2);
  }
}
