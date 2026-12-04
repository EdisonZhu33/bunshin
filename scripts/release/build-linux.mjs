import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { dist, linuxName, register } from './assets.mjs';
import { packEngine } from '../../src/ops/engine-install.js';
import { sha256File } from '../../src/ops/bundle.js';

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Build on Linux x64');
await import('./build-app.mjs');
const stage = fs.mkdtempSync(path.join(dist, '.linux-'));
const tarName = linuxName + '.tar.gz';
const engineName = 'engine-linux-x64.tgz';
try {
  const dir = path.join(stage, linuxName);
  fs.mkdirSync(dir);
  fs.cpSync(path.join(dist, 'app'), path.join(dir, 'app'), { recursive: true });
  await packEngine(path.join(dist, engineName), console.error);
  fs.copyFileSync(path.join(dist, engineName), path.join(dir, engineName));
  const base = 'https://nodejs.org/dist';
  const curl = ['--fail', '--silent', '--show-error', '--location', '--retry', '2'];
  const sums = execFileSync('curl', [...curl, base + '/latest-v24.x/SHASUMS256.txt'], { encoding: 'utf8' });
  const match = /^([a-f0-9]{64})  (node-(v24\.\d+\.\d+)-linux-x64\.tar\.xz)$/m.exec(sums);
  if (!match) throw new Error('Missing Node 24 Linux x64 checksum');
  const archive = path.join(dir, 'node-linux-x64.tar.xz');
  execFileSync('curl', [...curl, '-o', archive, `${base}/${match[3]}/${match[2]}`]);
  if (sha256File(archive) !== match[1]) throw new Error('Node.js SHA-256 mismatch');
  fs.writeFileSync(path.join(dir, 'install.sh'), `#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec sh app/install/install.sh --from-dir app --engine-from engine-linux-x64.tgz --node-from node-linux-x64.tar.xz "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'README.txt'), `bunshin Linux x64 · Node ${match[3]}
Client only / 仅安装主控端: sh install.sh
Allow access to this machine / 启用本机守门程序: sh install.sh --gate
Join with a pairing code / 使用配对码加入: sh install.sh --pair CODE
Skip AI client registration / 跳过 MCP 注册: --no-mcp
Show all options / 查看全部选项: sh install.sh --help
OpenSSH server is required for incoming connections. 接收连接需要本机已运行 sshd。
`);
  const tmp = path.join(stage, tarName);
  execFileSync('tar', ['-czf', tmp, '-C', stage, linuxName]);
  fs.renameSync(tmp, path.join(dist, tarName));
  register([engineName, tarName]);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
