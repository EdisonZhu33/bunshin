#!/usr/bin/env node
// Loopback `ssh` for gateway tests (selected with BUNSHIN_SSH): takes ssh's argv, and instead of
// connecting runs the gate locally with SSH_ORIGINAL_COMMAND = the remote command, piping stdio
// like a real session. Exercises core's ssh transport (route fallback, stdin replay) without sshd.
//   host 192.0.2.1 -> "Connection refused", exit 255 (dead route)
//   other hosts    -> node <BUNSHIN_GATE_SCRIPT or bin/bunshin.mjs> gate --peer $LOOP_SSH_PEER --key ai
// LOOP_SSH_LOG=<file>: append the destination per invocation.
// Opt-in (nothing changes without them):
//   LOOP_SSH_REAL=<host,host>     these hosts run the real gate (bin/bunshin.mjs) whatever
//                                 BUNSHIN_GATE_SCRIPT says
//   LOOP_SSH_PEERS=<json>         {host: peer id}: who connects to that host (default LOOP_SSH_PEER)
//   LOOP_SSHD_TOKEN=<secret>      honor `-o ProxyCommand=...` like ssh does: run the command and
//       speak to a loop sshd (startLoopSshd in gw-env.mjs) through it instead of starting a gate
//       here. Used for routes with `via`, whose ProxyCommand is `bunshin relay-pipe`. Without the
//       token a ProxyCommand is ignored, as before.
// Wire format to the loop sshd: one JSON line {token, command}, then frames
// [type:1][length:4 BE][payload]: 0 = data (stdin one way, stdout the other), 1 = end of stdin,
// 2 = stderr, 3 = exit (payload: one byte, the exit code).

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const remote = argv[argv.length - 1];
const dest = argv[argv.length - 2];
const host = dest.split('@').pop();
if (process.env.LOOP_SSH_LOG) fs.appendFileSync(process.env.LOOP_SSH_LOG, dest + '\n');
if (host === '192.0.2.1') {
  process.stderr.write(`ssh: connect to host ${host} port 22: Connection refused\r\n`);
  process.exit(255);
}

function option(name) {
  for (let i = 0; i < argv.length - 2; i++) {
    if (argv[i] === '-o' && argv[i + 1]?.startsWith(name + '=')) return argv[i + 1].slice(name.length + 1);
  }
  return undefined;
}

const proxy = process.env.LOOP_SSHD_TOKEN ? option('ProxyCommand') : undefined;
if (proxy) viaProxy(proxy);
else direct();

function direct() {
  const real = String(process.env.LOOP_SSH_REAL || '').split(',').includes(host);
  const script = (!real && process.env.BUNSHIN_GATE_SCRIPT) || fileURLToPath(new URL('../../bin/bunshin.mjs', import.meta.url));
  let peer = process.env.LOOP_SSH_PEER || 'master';
  if (process.env.LOOP_SSH_PEERS) peer = JSON.parse(process.env.LOOP_SSH_PEERS)[host] || peer;
  const child = spawn(process.execPath, [script, 'gate', '--peer', peer, '--key', 'ai'], {
    env: { ...process.env, SSH_ORIGINAL_COMMAND: remote },
    stdio: 'inherit',
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  child.on('exit', (code, signal) => process.exit(signal ? 255 : code ?? 255));
}

function frame(type, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function viaProxy(command) {
  const portIdx = argv.indexOf('-p');
  const port = portIdx >= 0 ? argv[portIdx + 1] : '22';
  // ssh's own expansions in a ProxyCommand, and the way it starts one.
  const cmd = command.replace(/%(.)/g, (_, c) => ({ '%': '%', h: host, p: port }[c] ?? `%${c}`));
  const child = spawn('/bin/sh', ['-c', `exec ${cmd}`], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.on('error', () => {});
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  let exited = false;
  const leave = (code) => {
    if (exited) return;
    exited = true;
    child.kill();
    const done = () => process.exit(code);
    if (process.stdout.writableLength) process.stdout.once('drain', done);
    else done();
  };
  child.stdin.write(JSON.stringify({ token: process.env.LOOP_SSHD_TOKEN, command: remote }) + '\n');
  process.stdin.on('data', (d) => child.stdin.write(frame(0, d)));
  process.stdin.on('end', () => child.stdin.write(frame(1)));
  process.stdin.on('error', () => {});
  let buf = Buffer.alloc(0);
  child.stdout.on('data', (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(1);
      if (buf.length < 5 + len) break;
      const type = buf[0];
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      if (type === 0) process.stdout.write(payload);
      else if (type === 2) process.stderr.write(payload);
      else if (type === 3) return leave(payload[0] ?? 255);
    }
  });
  // The proxy ended without an exit status from the other side: the connection never came up
  // (the relay refused, the target is down) or broke. Its own stderr says why.
  child.on('close', () => {
    if (exited) return;
    process.stderr.write(`Connection closed by ${host} port ${port}\r\n`);
    leave(255);
  });
}
