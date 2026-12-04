import { parseArgs } from 'node:util';
import { packEngine } from '../../src/ops/engine-install.js';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
if (!values.out) throw new Error('Usage: node scripts/release/build-engine.mjs --out FILE');
await packEngine(values.out, console.error);
