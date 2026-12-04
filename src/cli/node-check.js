// The Node.js version the tool engine needs (CONTRACTS §O). No imports: bin/bunshin.mjs loads
// this before it dispatches, also for the forced command of every ssh connection.

/** Oldest Node.js the engine (Desktop Commander) runs on: its own `engines.node`. */
export const NODE_MIN = '22.12.0';

/** Running Node.js version (BUNSHIN_FAKE_NODE_VERSION replaces it in tests). */
export function currentNodeVersion() {
  return String(process.env.BUNSHIN_FAKE_NODE_VERSION || process.versions.node).replace(/^v/, '');
}

/**
 * True when `version` is older than NODE_MIN. A version that cannot be read counts as fine:
 * this check only ever warns or refuses an install, and must not do so on a guess.
 * @param {string} [version] e.g. "20.11.0" or "v22.12.0"
 */
export function nodeTooOld(version = currentNodeVersion()) {
  const parse = (v) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v))?.slice(1).map(Number);
  const have = parse(version);
  const need = parse(NODE_MIN);
  if (!have) return false;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return have[i] < need[i];
  }
  return false;
}

/** The one line shown to a person whose Node.js is too old for the engine. */
export function nodeWarning(version = currentNodeVersion()) {
  return `bunshin: Node ${version} is older than 22.12; the tool engine needs 22.12 or newer. Re-run the installer to get it.`;
}

/** Commands whose stdout is a protocol and whose stderr is shown as a failure reason. */
const SILENT = new Set(['gate', 'gateway', 'relay-pipe']);

/**
 * Should the old-Node line be printed for this command? Never for the protocol commands, and
 * only to a terminal (a script reading stderr gets nothing new).
 * @param {string|undefined} cmd
 * @param {{isTTY?:boolean, version?:string}} [o]
 */
export function shouldWarnNode(cmd, { isTTY = Boolean(process.stderr.isTTY), version = currentNodeVersion() } = {}) {
  return Boolean(isTTY) && !SILENT.has(String(cmd)) && nodeTooOld(version);
}
