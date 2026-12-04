export const RELEASE_BASE = 'https://github.com/EdisonZhu33/bunshin/releases/latest/download';

function parseVersion(version) {
  const match = typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match || match[4]?.split('.').some(id => /^0\d+$/.test(id))) throw new Error(`Invalid SemVer: ${version}`);
  return { core: match.slice(1, 4), pre: match[4]?.split('.') };
}

function compareIds(a, b) {
  if (a === b) return 0;
  const numA = /^\d+$/.test(a);
  const numB = /^\d+$/.test(b);
  if (numA && numB && a.length !== b.length) return a.length - b.length;
  if (numA !== numB) return numA ? -1 : 1;
  return a < b ? -1 : 1;
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let i = 0; i < 3; i++) {
    const cmp = compareIds(a.core[i], b.core[i]);
    if (cmp) return cmp;
  }
  if (!a.pre || !b.pre) return Number(!a.pre) - Number(!b.pre);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const cmp = compareIds(a.pre[i], b.pre[i]);
    if (cmp) return cmp;
  }
  return a.pre.length - b.pre.length;
}

export async function latestRelease() {
  const source = new URL(process.env.BUNSHIN_UPDATE_URL || RELEASE_BASE + '/latest.json');
  const archiveOverride = /\.(tgz|tar\.gz)$/.test(source.pathname);
  const manifest = archiveOverride ? new URL('latest.json', source) : source;
  const res = await fetch(manifest, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Release manifest: HTTP ${res.status} for ${manifest}`);
  const { version, assets } = await res.json();
  parseVersion(version);
  const asset = assets?.['bunshin.tgz'];
  if (typeof asset?.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(asset.sha256) || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
    throw new Error('Invalid release manifest entry for bunshin.tgz');
  }
  return { version, sha256: asset.sha256.toLowerCase(), size: asset.size, url: archiveOverride ? source.href : new URL('bunshin.tgz', manifest).href };
}

export async function latestVersion() {
  return (await latestRelease()).version;
}
