// Confirmation of `confirm`-mode capabilities by the person at the machine (DESIGN §4.5),
// through the desktop helper's `confirm` dialog. One dialog at a time per gate process.
// - `mcp` mode: "本次连接都允许" caches the capabilities for the rest of this gate process.
// - one-shot modes (transfer steps, tcp tunnels) are one process per request: when the request
//   carries an operation id, the answer is remembered across processes (confirm-grants.js) and
//   only one process of the operation shows a dialog.

import { capLabelZh } from '../core/policy.js';
import { breakDialogLock, findGrant, grantLimits, holderAlive, recordGrant, touchGrant, tryDialogLock, validOp } from './confirm-grants.js';

const MESSAGE_MAX = 300;
const LOCK_POLL_MS = 200;

function clip(s, n = MESSAGE_MAX) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

/** How long a dialog waits for an answer on this machine (features.confirmTimeoutSec, 5-600 s). */
export function confirmTimeoutSec(features) {
  return Math.max(5, Math.min(600, Number(features?.confirmTimeoutSec) || 60));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Ask the person at the machine to allow `caps` for one action.
 * @param {object} ctx gate context: {machineId, peerName, features, sessionAllowed:Set, desktop():Promise<client|null>,
 *   signalConfirm?(info)}
 * @param {string[]} caps capabilities in `confirm` mode for this action
 * @param {string} summary the action (command text or path), shown in the dialog
 * @param {{oneShot?:boolean, op?:string, target?:object, grantTarget?:object, dialogCaps?:string[]}} [opts]
 *   oneShot: a one-shot gate process (no in-process memory; with a valid `op` the answer is
 *   remembered in the grants file). target: what this request touches; grantTarget: what an
 *   "allow" covers (defaults to target); dialogCaps: the capabilities the dialog names and the
 *   grant records (defaults to caps).
 * @returns {Promise<{allowed:boolean, decision:string, error?:string}>}
 *   decision: allow | allow_session | session (cached) | grant (remembered) | deny | timeout | unavailable
 */
export async function confirmCaps(ctx, caps, summary, opts = {}) {
  if (!caps.length) return { allowed: true, decision: 'session' };
  if (opts.oneShot) return confirmOneShot(ctx, caps, summary, opts);
  if (caps.every((c) => ctx.sessionAllowed.has(c))) return { allowed: true, decision: 'session' };
  // Serialize dialogs: a second request waits for the first (and may then hit the cache).
  const prev = ctx._confirmChain || Promise.resolve();
  let release;
  ctx._confirmChain = new Promise((r) => {
    release = r;
  });
  try {
    await prev;
    if (caps.every((c) => ctx.sessionAllowed.has(c))) return { allowed: true, decision: 'session' };
    const r = await ask(ctx, caps, summary);
    if (r.decision === 'allow_session') for (const c of caps) ctx.sessionAllowed.add(c);
    return r;
  } finally {
    release();
  }
}

function unavailable(ctx, caps) {
  return {
    allowed: false,
    decision: 'unavailable',
    error: `This action needs confirmation at ${ctx.machineId} but nobody is there to confirm. Ask the user to switch ${caps.join('+')} to auto, or to be at the machine.`,
  };
}

function deniedText(ctx, caps) {
  return `The user at ${ctx.machineId} denied this ${caps.join('+')} request.`;
}

/**
 * Show one dialog. `signal` tells the client that a dialog is open (so it can extend its
 * deadline) and is sent only once a helper is there to show it.
 */
async function ask(ctx, caps, summary, { desktop, labelCaps = caps, message, signal = true } = {}) {
  const d = desktop || await ctx.desktop();
  if (!d) return unavailable(ctx, caps);
  const timeoutSec = confirmTimeoutSec(ctx.features);
  if (signal) {
    try {
      ctx.signalConfirm?.({ timeoutSec, caps: labelCaps });
    } catch { /* the signal is a courtesy */ }
  }
  let r;
  try {
    r = await d.call('confirm', {
      title: `bunshin：${ctx.peerName} 请求${labelCaps.map(capLabelZh).join('、')}`,
      message: message ?? clip(summary),
      timeoutSec,
    }, { timeoutMs: (timeoutSec + 5) * 1000 });
  } catch {
    return unavailable(ctx, caps);
  }
  const decision = String(r?.decision || 'deny');
  if (decision === 'allow' || decision === 'allow_session') return { allowed: true, decision };
  if (decision === 'timeout') {
    return { allowed: false, decision, error: `Nobody confirmed this ${caps.join('+')} request at ${ctx.machineId} within ${timeoutSec} s, so it was denied.` };
  }
  return { allowed: false, decision: 'deny', error: deniedText(ctx, caps) };
}

/**
 * Dialog text of a one-shot request: the request, then what each of the two allow buttons
 * covers (the helper's buttons are 允许一次 / 本次连接都允许 / 拒绝).
 */
function oneShotMessage(ctx, summary, grantTarget) {
  const minutes = Math.max(1, Math.round(grantLimits().sessionMs / 60000));
  const once = grantTarget?.path !== undefined
    ? `本次传输中 ${clip(grantTarget.path, 80)} 下的全部请求`
    : `这一条隧道（${clip(grantTarget?.text, 80)}）的全部连接`;
  return `${clip(summary, 110)} ｜「允许一次」＝${once}；「本次连接都允许」＝${clip(ctx.peerName, 30)} 的这类请求 ${minutes} 分钟内不再询问。`;
}

async function confirmOneShot(ctx, caps, summary, opts) {
  const op = validOp(opts.op);
  // No operation id (an older gateway): no memory, one dialog per process, as before.
  if (!op) return ask(ctx, caps, summary, { signal: false });

  const target = opts.target;
  const fromGrant = (g) => {
    if (g.scope === 'deny') return { allowed: false, decision: 'deny', error: `${deniedText(ctx, caps)} (The answer applies to the whole operation.)` };
    touchGrant(ctx, { op });
    ctx._grantOp = op;
    return { allowed: true, decision: 'grant' };
  };
  let g = findGrant(ctx, { caps, op, target });
  if (g) return fromGrant(g);
  // Without a helper there is nobody to ask and nothing to remember.
  const desktop = await ctx.desktop();
  if (!desktop) return unavailable(ctx, caps);

  // One dialog at a time per (accessor, key, operation): the others wait for its answer.
  const timeoutSec = confirmTimeoutSec(ctx.features);
  let lock = null;
  let waitedFor = null;
  let waitStart = 0;
  for (;;) {
    let t;
    try {
      t = tryDialogLock(ctx, op);
    } catch {
      // The lock directory cannot be written: ask without serializing.
      break;
    }
    if (t.release) {
      lock = t;
      break;
    }
    if (t.holder !== waitedFor || !waitStart) {
      waitedFor = t.holder;
      waitStart = Date.now();
    }
    const tooLong = Date.now() - waitStart > (timeoutSec + 5) * 1000;
    // `filling`: another process created the lock this instant and is about to ask; it has
    // only not written its pid yet. Taking that for "no holder" gave two dialogs for processes
    // that started together.
    if (!t.filling && (!holderAlive(t.holder) || tooLong)) {
      // The holder died without an answer or is stuck: its answer will not come. Read the
      // grants once more, then take over and ask. Never continue without a grant or an answer.
      g = findGrant(ctx, { caps, op, target });
      if (g) return fromGrant(g);
      breakDialogLock(ctx, op, t.holder);
      waitStart = 0;
      continue;
    }
    await sleep(LOCK_POLL_MS);
    g = findGrant(ctx, { caps, op, target });
    if (g) return fromGrant(g);
  }
  try {
    // The holder before us may have answered between our last look and our lock.
    g = findGrant(ctx, { caps, op, target });
    if (g) return fromGrant(g);
    const dialogCaps = [...new Set([...caps, ...(opts.dialogCaps || [])])];
    const grantTarget = opts.grantTarget || target;
    const r = await ask(ctx, caps, summary, { desktop, labelCaps: dialogCaps, message: oneShotMessage(ctx, summary, grantTarget) });
    if (r.decision === 'allow') {
      recordGrant(ctx, { scope: 'op', caps: dialogCaps, op, target: grantTarget });
      ctx._grantOp = op;
    } else if (r.decision === 'allow_session') {
      recordGrant(ctx, { scope: 'session', caps: dialogCaps });
    } else if (r.decision === 'deny' || r.decision === 'timeout') {
      recordGrant(ctx, { scope: 'deny', caps: dialogCaps, op });
    }
    return r;
  } finally {
    lock?.release();
  }
}
