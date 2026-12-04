#!/usr/bin/env node
// Fake `ssh` (through BUNSHIN_SSH) that plays a gate for CLI tests which need a scripted
// manage server: the remote command `bunshin <mode> [b64arg]` is the last argument.
//   hello   -> one JSON line: STUB_MANAGE_REPLIES.hello, default {ok, machineId:'stub', peer:'caller', key}
//   manage  -> JSON-RPC server; each request is answered from STUB_MANAGE_REPLIES.methods[<method>]
//              ({result} or {error:{code,message}}), default result {ok:true}
//   <mode>  -> any other one-shot mode (pair, status ...): STUB_MANAGE_REPLIES[<mode>] as one JSON
//              line (exit 0, or 3 when it has ok:false); not scripted: {ok:false,error}, exit 3
// Environment:
//   STUB_MANAGE_REPLIES=<json file>   {hello?:object, <mode>?:object, methods?:{[method]:{result?:any, error?:object}}}
//   STUB_MANAGE_LOG=<file>            one JSON line per one-shot ({mode, arg, argv}) and per
//                                     manage request ({method, params})
//   STUB_MANAGE_DELAY_MS=<ms>         wait this long before a one-shot reply other than hello (a
//                                     machine that is slow to answer)
// Anything that is not a `bunshin ...` remote command (ssh -O check and the like) exits 255.

import fs from 'node:fs';

const argv = process.argv.slice(2);
const remote = argv[argv.length - 1] || '';
const log = (o) => {
  if (process.env.STUB_MANAGE_LOG) fs.appendFileSync(process.env.STUB_MANAGE_LOG, JSON.stringify(o) + '\n');
};
let script = {};
try {
  if (process.env.STUB_MANAGE_REPLIES) script = JSON.parse(fs.readFileSync(process.env.STUB_MANAGE_REPLIES, 'utf8'));
} catch { /* empty script */ }

if (!remote.startsWith('bunshin ')) process.exit(255);
const [, mode, b64] = remote.split(' ');
let arg = null;
try {
  if (b64) arg = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
} catch { /* logged as null */ }
// Which key the client offered: the ai key comes from a file with the agent switched off, the
// admin key from the in-process agent.
const key = argv.includes('IdentityAgent=none') ? 'ai' : 'admin';
const send = (o, done) => process.stdout.write(JSON.stringify(o) + '\n', done);

if (mode === 'hello') {
  log({ mode, arg, key });
  send(script.hello || { ok: true, machineId: 'stub', peer: 'caller', key }, () => process.exit(0));
} else if (mode === 'manage') {
  log({ mode, key });
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id === undefined || msg.id === null) continue;
      log({ method: msg.method, params: msg.params });
      const r = script.methods?.[msg.method];
      if (r?.error) send({ jsonrpc: '2.0', id: msg.id, error: r.error });
      else send({ jsonrpc: '2.0', id: msg.id, result: r && 'result' in r ? r.result : { ok: true } });
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else {
  log({ mode, arg, key });
  const r = script[mode];
  setTimeout(() => {
    if (r && typeof r === 'object') send(r, () => process.exit(r.ok === false ? 3 : 0));
    else send({ ok: false, error: `stub: mode ${mode} is not scripted` }, () => process.exit(3));
  }, Number(process.env.STUB_MANAGE_DELAY_MS) || 0);
}
