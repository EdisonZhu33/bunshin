// features.autoUpdate (DESIGN §14), the gateway's trigger. The check itself lives in
// src/ops/autoupdate.js and is shared with the gate (CONTRACTS §J.4): at most once a day an
// installed copy compares its install stamp with the newest commit and starts a detached
// `bunshin update --auto`. This file only names the trigger and keeps the gateway independent
// of whether that module can be loaded.

/**
 * Run the auto-update check for the gateway.
 * @param {object} [opts] passed through to ops' maybeAutoUpdate (`now`, `latest`, `start`,
 *   `root`, `app`, `force`: injectable for tests)
 * @param {{load?:()=>Promise<object>}} [deps] load: imports the ops module (tests replace it)
 * @returns {Promise<{started:boolean, reason?:string, commit?:string}>} what ops answered;
 *   `{ started: false, reason: 'unavailable' }` when the module is missing or unusable
 */
export async function maybeAutoUpdate(opts = {}, { load = () => import('../ops/autoupdate.js') } = {}) {
  let mod;
  try {
    mod = await load();
  } catch {
    return { started: false, reason: 'unavailable' };
  }
  if (typeof mod?.maybeAutoUpdate !== 'function') return { started: false, reason: 'unavailable' };
  return mod.maybeAutoUpdate({ ...opts, trigger: 'gateway' });
}
