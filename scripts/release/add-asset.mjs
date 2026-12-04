import path from 'node:path';
import { dist, register } from './assets.mjs';

const [file, ...extra] = process.argv.slice(2);
if (!file || extra.length || path.dirname(path.resolve(file)) !== dist) {
  throw new Error('Usage: node scripts/release/add-asset.mjs dist/release/<version>/<asset>');
}
register([path.basename(file)]);
