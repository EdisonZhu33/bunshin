#!/usr/bin/env node
// Fake `npm` for engine install tests (through BUNSHIN_NPM). It never touches the network:
//   FAKE_NPM_LOG=<file>     append {argv, cwd, files:{name: sha256}, env:{PUPPETEER_SKIP_DOWNLOAD}} per call
//   FAKE_NPM_ENGINE=<dir>   an engine prefix (see makeFakeEngineDir) whose node_modules is copied
//                           into the working directory, as `npm ci` would fill it
//   FAKE_NPM_EXIT=<n>       print "npm error simulated" and exit n instead

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const cwd = process.cwd();
const sha = (f) => {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(cwd, f))).digest('hex');
  } catch {
    return null;
  }
};
if (process.env.FAKE_NPM_LOG) {
  fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify({
    argv, cwd,
    files: { 'package.json': sha('package.json'), 'package-lock.json': sha('package-lock.json') },
    env: { PUPPETEER_SKIP_DOWNLOAD: process.env.PUPPETEER_SKIP_DOWNLOAD || null },
  }) + '\n');
}
if (process.env.FAKE_NPM_EXIT) {
  process.stderr.write('npm error simulated\n');
  process.exit(Number(process.env.FAKE_NPM_EXIT));
}
if (process.env.FAKE_NPM_ENGINE) {
  fs.cpSync(path.join(process.env.FAKE_NPM_ENGINE, 'node_modules'), path.join(cwd, 'node_modules'), { recursive: true });
}
process.stdout.write('added 1 package\n');
