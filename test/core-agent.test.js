import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { setupTempEnv } from './fixtures/tmpenv.mjs';
import { startAgent, agentPubFiles } from '../src/core/agent.js';
import { keyFromSeed, sshString, readSshString, publicKeyFromLine, generateAdminKey, loadAdminKey } from '../src/core/keys.js';

const env = setupTempEnv('bt-agent-');
after(() => env.cleanup());

function frame(body) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}

/** Minimal agent client: send one message, read one reply. */
function rpc(sock, body) {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock);
    let buf = Buffer.alloc(0);
    c.on('connect', () => c.write(frame(body)));
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        c.end();
        resolve(buf.subarray(4, 4 + buf.readUInt32BE(0)));
      }
    });
    c.on('error', reject);
  });
}

test('agent answers REQUEST_IDENTITIES and SIGN_REQUEST; signatures verify', async () => {
  const a = keyFromSeed(crypto.randomBytes(32), 'bunshin:pair');
  const pem = generateAdminKey('pw', 'bunshin:box:admin').pem;
  const b = loadAdminKey(pem, 'pw', 'bunshin:box:admin');
  const agent = await startAgent([a, b]);
  try {
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(agent.dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(agent.sock).mode & 0o777, 0o600);
    }
    assert.equal(agent.env.SSH_AUTH_SOCK, agent.sock);
    assert.deepEqual(agentPubFiles(agent.sock), agent.pubFiles);
    assert.equal(agent.pubFiles.length, 2);
    assert.equal(fs.readFileSync(agent.pubFiles[1], 'utf8').trim(), b.publicLine);

    // identities
    const ids = await rpc(agent.sock, Buffer.from([11]));
    assert.equal(ids[0], 12);
    assert.equal(ids.readUInt32BE(1), 2);
    let off = 5;
    const blobs = [];
    const comments = [];
    for (let i = 0; i < 2; i++) {
      let blob, comment;
      [blob, off] = readSshString(ids, off);
      [comment, off] = readSshString(ids, off);
      blobs.push(blob);
      comments.push(comment.toString());
    }
    assert.deepEqual(comments, ['bunshin:pair', 'bunshin:box:admin']);
    assert.equal(blobs[1].toString('base64'), b.publicLine.split(' ')[1]);

    // sign with the second key
    const data = crypto.randomBytes(100);
    const flags = Buffer.alloc(4);
    const resp = await rpc(agent.sock, Buffer.concat([Buffer.from([13]), sshString(blobs[1]), sshString(data), flags]));
    assert.equal(resp[0], 14);
    const [sigBlob] = readSshString(resp, 1);
    const [alg, o2] = readSshString(sigBlob, 0);
    const [sig] = readSshString(sigBlob, o2);
    assert.equal(alg.toString(), 'ssh-ed25519');
    assert.equal(sig.length, 64);
    assert.ok(crypto.verify(null, data, publicKeyFromLine(b.publicLine), sig));
    assert.ok(!crypto.verify(null, data, publicKeyFromLine(a.publicLine), sig));

    // unknown key -> failure; unknown message -> failure
    const other = keyFromSeed(Buffer.alloc(32, 9)).publicLine.split(' ')[1];
    const f1 = await rpc(agent.sock, Buffer.concat([Buffer.from([13]), sshString(Buffer.from(other, 'base64')), sshString(data), flags]));
    assert.deepEqual([...f1], [5]);
    const f2 = await rpc(agent.sock, Buffer.concat([Buffer.from([27]), sshString('session-bind@openssh.com')]));
    assert.deepEqual([...f2], [5]);

    // add() at runtime
    const c = keyFromSeed(Buffer.alloc(32, 5), 'late');
    agent.add(c);
    const ids2 = await rpc(agent.sock, Buffer.from([11]));
    assert.equal(ids2.readUInt32BE(1), 3);
    assert.equal(agent.pubFiles.length, 3);
  } finally {
    await agent.close();
  }
  assert.equal(fs.existsSync(agent.dir), false);
  assert.deepEqual(agentPubFiles(agent.sock), []);
});

test('ssh-add -L lists the agent keys', { skip: spawnSync('ssh-add', ['-h'], { stdio: 'ignore' }).error !== undefined }, async () => {
  const a = keyFromSeed(Buffer.alloc(32, 2), 'bunshin:t:admin');
  const agent = await startAgent([a]);
  try {
    const r = await new Promise((resolve) => {
      import('node:child_process').then(({ execFile }) => {
        execFile('ssh-add', ['-L'], { env: { ...process.env, SSH_AUTH_SOCK: agent.sock } }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
      });
    });
    assert.equal(r.err, null, r.stderr);
    assert.equal(r.stdout.trim(), a.publicLine);
  } finally {
    await agent.close();
  }
});

test('startAgent rejects a mismatched publicLine', async () => {
  const a = keyFromSeed(Buffer.alloc(32, 1));
  const b = keyFromSeed(Buffer.alloc(32, 2));
  await assert.rejects(startAgent([{ privateKey: a.privateKey, publicLine: b.publicLine }]), /does not match/);
});

test('ssh-keygen -Y sign through the agent produces a valid signature', { skip: spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' }).error !== undefined }, async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const a = keyFromSeed(Buffer.alloc(32, 4), 'bunshin:x:admin');
  const agent = await startAgent([a]);
  const msg = `${env.root}/msg`;
  fs.writeFileSync(msg, 'hello');
  try {
    await promisify(execFile)('ssh-keygen', ['-Y', 'sign', '-f', agent.pubFiles[0], '-n', 'file', msg], { env: { ...process.env, SSH_AUTH_SOCK: agent.sock }, timeout: 10000 });
  } finally {
    await agent.close();
  }
  const r = spawnSync('ssh-keygen', ['-Y', 'check-novalidate', '-n', 'file', '-s', `${msg}.sig`], { input: 'hello', encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Good "file" signature/);
});
