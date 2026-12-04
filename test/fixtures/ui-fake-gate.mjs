#!/usr/bin/env node
// Fake `ssh` for the UI API tests (selected with BUNSHIN_SSH). It plays a minimal bunshin gate
// (DESIGN §5.2 hello/status, §5.5 manage) on the gate dir `$UI_FAKE_ROOT/<host>`, using the core
// stores, so the UI can be tested without the real gate.
//   host 192.0.2.1 -> "Connection refused", exit 255
//   admin key (agent, no `IdentityAgent=none`) -> manage allowed; ai key -> manage refused
//   (the refusal is the gate's `{ok:false, code:"E_DENIED"}` line, as the real gate writes it)
//   file `<gate dir>/fake-slow-ms` -> every manage reply is delayed that many ms (timeouts)
// The peer is $UI_FAKE_PEER (default "master"). Errors use the real gate's JSON-RPC codes and
// messages where the UI maps them (src/gate/manage.js).

import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const remote = argv[argv.length - 1];
const host = argv[argv.length - 2].split('@').pop();
const [, mode] = remote.split(' ');
const isAdmin = !argv.includes('IdentityAgent=none');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
// Exit only after stdout is flushed (process.exit drops queued pipe writes).
const exit = (code) => process.stdout.write('', () => process.exit(code));

if (host === '192.0.2.1') {
  process.stderr.write('ssh: connect to host 192.0.2.1 port 22: Connection refused\n');
  process.exit(255);
}

process.env.BUNSHIN_GATE_DIR = path.join(process.env.UI_FAKE_ROOT, host);
const gs = await import('../../src/core/gatestore.js');
const { effectiveCaps } = await import('../../src/core/policy.js');
const { appendAudit, queryAudit } = await import('../../src/core/log.js');

const { featureSupport, pairList } = await import('../../src/gate/manage.js');
const { createPairSecret } = await import('../../src/core/pairing.js');
const peerId = process.env.UI_FAKE_PEER || 'master';
const gate = gs.loadGate();
const peer = gs.getPeer(peerId);
let extra = {};
try { extra = JSON.parse(fs.readFileSync(path.join(process.env.BUNSHIN_GATE_DIR, 'fake-info.json'), 'utf8')); }
catch (err) { if (err.code !== 'ENOENT') throw err; }
if (!peer || peer.suspended) {
  out({ ok: false, error: `Peer ${peerId} is not allowed on ${gate.machineId}`, code: 'E_DENIED' });
  exit(3);
} else {
  main();
}

function main() {
  if (mode === 'hello') {
    out({
      ok: true, machineId: gate.machineId, name: gate.name, os: gate.os, version: '0.1.0', engineVersion: null,
      peer: peerId, key: isAdmin ? 'admin' : 'ai', supports: ['accessor', 'op', 'keepalive'], service: { elevated: false }, node: process.version,
      caps: effectiveCaps(peer, { os: gate.os }), desktop: extra.desktop ?? { available: gate.os === 'windows', user: 'alice', elevated: false },
      notes: gs.readNotes(), features: { protect: gate.features.protect, auditLog: gate.features.auditLog }, time: new Date().toISOString(),
    });
  } else if (mode === 'status') {
    out({
      ok: true, machineId: gate.machineId, os: gate.os, hostname: 'example', uptimeSec: 93784, time: new Date().toISOString(),
      cpu: { count: 8, load1: 0.42 }, mem: { totalMB: 16384, freeMB: 8192 },
      disks: [{ mount: '/', totalGB: 100, freeGB: 12, usedPct: 88 }, { mount: '/data', totalGB: 2000, freeGB: 15, usedPct: 99 }],
      gpus: [{ index: 0, name: 'Example GPU', util: 35, memUsedMB: 10240, memTotalMB: 24576, tempC: 61 }],
      desktop: { available: false, locked: false }, version: '0.1.0', engineVersion: null,
      warnings: ['disk /data almost full (15 GB free)'],
    });
  } else if (mode === 'mcp') {
    let pending = '';
    process.stdin.on('data', (d) => {
      pending += d;
      let i;
      while ((i = pending.indexOf('\n')) >= 0) {
        const msg = JSON.parse(pending.slice(0, i));
        pending = pending.slice(i + 1);
        if (msg.id === undefined) continue;
        const result = msg.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } }
          : { content: [{ type: 'text', text: 'id       status   started                   peer    what\nexample  unknown  2026-01-01T00:00:00.000Z  master  old job' }] };
        out({ jsonrpc: '2.0', id: msg.id, result });
      }
    });
  } else if (mode === 'manage') {
    if (!isAdmin || peer.caps?.manage !== 'auto') {
      out({ ok: false, error: `${peerId} may not manage ${gate.machineId}`, code: 'E_DENIED' });
      exit(3);
      return;
    }
    let slowMs = 0;
    try {
      slowMs = Number(fs.readFileSync(path.join(process.env.BUNSHIN_GATE_DIR, 'fake-slow-ms'), 'utf8')) || 0;
    } catch { /* not slow */ }
    const reply = (o) => (slowMs ? setTimeout(() => out(o), slowMs) : out(o));
    const handlers = {
      info: () => ({ ...gs.loadGate(), featureSupport: featureSupport({ os: gate.os }), version: '0.1.0', engineVersion: null, desktop: { available: gate.os === 'windows' }, ...extra }),
      'peers.list': () => gs.loadPeers().peers,
      'peers.upsert': (p) => gs.upsertPeer(p.peer),
      'peers.remove': (p) => {
        if (!gs.removePeer(p.id)) throw new Error(`No peer "${p.id}" on this machine`);
        return { ok: true };
      },
      'peers.suspendAll': (p) => {
        const data = gs.loadPeers();
        let count = 0;
        const kept = [];
        for (const x of data.peers) {
          if (x.suspended) continue;
          if ((p.except || []).includes(x.id) || (x.id === peerId && !p.includeSelf)) { kept.push(x.id); continue; }
          x.suspended = true;
          count++;
        }
        gs.savePeers(data);
        return { count, kept };
      },
      'features.set': (p) => {
        if (p.features.desktopElevated && fs.existsSync(path.join(process.env.BUNSHIN_GATE_DIR, 'fake-apply-error'))) throw Object.assign(new Error('Run level change failed'), { code: -32002 });
        const g = gs.loadGate();
        g.features = { ...g.features, ...p.features };
        gs.saveGate(g);
        return { ...g.features, features: g.features, applied: {} };
      },
      'pair.create': (p) => {
        const { token, publicLine, seedB64 } = createPairSecret();
        const expires = new Date(Date.now() + p.ttlSec * 1000).toISOString();
        gs.savePair({ token, publicLine, expires, caps: p.caps, kind: p.kind, used: false });
        return { token, seedB64, expires };
      },
      'pair.list': pairList,
      'pair.cancel': (p) => ({ ok: gs.removePair(p.token) }),
      'notes.get': () => ({ content: gs.readNotes() }),
      'notes.set': (p) => {
        gs.writeNotes(p.content);
        return { ok: true };
      },
      'logs.query': (p) => queryAudit(p),
    };
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        const fn = handlers[msg.method];
        if (!fn) {
          reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
          continue;
        }
        try {
          const result = fn(msg.params || {});
          if (msg.method !== 'info' && !msg.method.endsWith('.list') && !msg.method.endsWith('.get') && msg.method !== 'logs.query') {
            appendAudit({ peer: peerId, key: 'admin', mode: 'manage', tool: msg.method, cap: 'manage', decision: 'auto', ok: true, ms: 1, summary: JSON.stringify(msg.params || {}).slice(0, 100) });
          }
          reply({ jsonrpc: '2.0', id: msg.id, result });
        } catch (err) {
          reply({ jsonrpc: '2.0', id: msg.id, error: { code: Number.isInteger(err.code) ? err.code : -32602, message: err.message } });
        }
      }
    });
    process.stdin.on('end', () => process.exit(0));
  } else {
    out({ ok: false, error: `Unknown mode ${mode}` });
    exit(2);
    return;
  }
  if (mode !== 'manage' && mode !== 'mcp') exit(0);
}
