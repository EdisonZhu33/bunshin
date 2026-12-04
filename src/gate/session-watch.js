// Re-check access while a gate process is serving. A gate checks its peer when a request
// arrives; between requests (an idle MCP session with commands running, an open tunnel, a long
// transfer) nothing would notice that the peer was suspended, removed, expired or lost a
// capability, and sshd does not end sessions that already exist when authorized_keys changes.

/**
 * Calls onLost(message) once, then stops.
 * @param {object} ctx gate context (refresh(), decide(), denyMessage())
 * @param {{caps?:string[], watch?:string[], intervalMs?:number, onLost?:(message:string)=>void, onDenied?:(cap:string)=>void}} opts
 *   caps: capabilities this process was authorized for; when ctx.decide(cap) becomes 'deny'
 *   (cap switched off, `until` passed) the session is lost too.
 *   watch + onDenied: capabilities that do not end the session; onDenied(cap) is called each
 *   time ctx.decide(cap) changes from not-deny to 'deny' (and again after it was allowed and
 *   denied again).
 *   intervalMs: default BUNSHIN_WATCH_MS or 2000 (at least 50).
 * @returns {{stop():void}}
 */
export function watchAccess(ctx, { caps = [], watch = [], intervalMs, onLost, onDenied } = {}) {
  const ms = Math.max(50, Number(intervalMs) || Number(process.env.BUNSHIN_WATCH_MS) || 2000);
  const isDenied = (cap) => {
    try {
      return ctx.decide(cap).mode === 'deny';
    } catch {
      return true;
    }
  };
  const denied = new Map(watch.map((cap) => [cap, isDenied(cap)]));
  let timer = null;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  const tick = () => {
    if (!timer) return;
    let lost = null;
    try {
      lost = ctx.refresh();
      if (!lost) {
        for (const cap of caps) {
          const d = ctx.decide(cap);
          if (d.mode === 'deny') {
            lost = ctx.denyMessage(cap, d.reason);
            break;
          }
        }
      }
    } catch (err) {
      lost = `Access cannot be checked (${err?.message || err}); the session is closed.`;
    }
    if (lost) {
      stop();
      try {
        onLost?.(lost);
      } catch { /* the caller's cleanup must not keep the timer alive */ }
      return;
    }
    for (const cap of watch) {
      const now = isDenied(cap);
      const before = denied.get(cap);
      denied.set(cap, now);
      if (now && !before) {
        try {
          onDenied?.(cap);
        } catch { /* keep watching */ }
      }
    }
  };
  timer = setInterval(tick, ms);
  timer.unref?.();
  return { stop };
}
