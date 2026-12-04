import fs from 'node:fs';
import path from 'node:path';
import { transform } from 'esbuild';
import { VERSION } from '../../src/core/version.js';
import { makeBundle } from '../../src/ops/bundle.js';
import { appAssets, dist, register, repo } from './assets.mjs';

const app = path.join(dist, 'app');
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json')));
if (pkg.version !== VERSION) throw new Error('package.json and VERSION disagree');
fs.mkdirSync(dist, { recursive: true });
const stage = fs.mkdtempSync(path.join(dist, '.app-'));
try {
  const files = ['bin/bunshin', 'bin/bunshin.mjs', 'bin/bunshin.cmd', 'desktop/app.manifest',
    'desktop/build.ps1', 'desktop/set-run-level.ps1', 'desktop/BunshinDesktop.cs', 'desktop/README.md',
    'skills/bunshin/SKILL.md', 'LICENSE', 'NOTICE.md', 'package.json',
    ...appAssets.slice(1).map(name => 'install/' + name)];
  for (const name of fs.readdirSync(path.join(repo, 'engine'))) {
    if (/^(package(?:-lock)?|dc-tools)-[0-9][\w.-]*\.json$/.test(name)) files.push('engine/' + name);
  }
  function collectSource(dir) {
    for (const entry of fs.readdirSync(path.join(repo, dir), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) collectSource(rel);
      else if (/\.(m?js|css|html)$/.test(entry.name)) files.push(rel);
    }
  }
  collectSource('src');
  for (const rel of files) {
    const src = path.join(repo, rel);
    const dst = path.join(stage, rel);
    if (!fs.lstatSync(src).isFile()) throw new Error(`Unexpected input: ${rel}`);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (/\.(m?js|css)$/.test(rel)) {
      const css = rel.endsWith('.css');
      const { code } = await transform(fs.readFileSync(src, 'utf8'), {
        loader: css ? 'css' : 'js', minify: true, legalComments: 'inline', charset: 'utf8',
        ...(!css && { format: 'esm' }), target: 'node20',
      });
      fs.writeFileSync(dst, code, { mode: fs.statSync(src).mode });
    } else {
      fs.copyFileSync(src, dst);
    }
  }
  fs.writeFileSync(path.join(stage, 'README.txt'), `bunshin ${VERSION}\nRun bunshin help for commands. 运行 bunshin help 查看命令。\nSee LICENSE and NOTICE.md.\n`);
  fs.rmSync(app, { recursive: true, force: true });
  fs.renameSync(stage, app);
  makeBundle(path.join(dist, 'bunshin.tgz'), { srcDir: app });
  for (const file of appAssets.slice(1)) fs.copyFileSync(path.join(app, 'install', file), path.join(dist, file));
  register(appAssets);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
