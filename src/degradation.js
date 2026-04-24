function createDegradationTracker({
  windowMs = 60_000,
  minEvents = 10,
  maxErrorRatio = 0.5,
  maxConsecutiveErrors = 5,
} = {}) {
  /** @type {{t:number, ok:boolean}[]} */
  let events = [];
  let consecutiveErrors = 0;

  function prune(now) {
    const cutoff = now - windowMs;
    if (events.length === 0) return;
    if (events[0].t >= cutoff) return;
    events = events.filter((e) => e.t >= cutoff);
  }

  function note(ok) {
    const now = Date.now();
    events.push({ t: now, ok: Boolean(ok) });
    prune(now);
    if (ok) consecutiveErrors = 0;
    else consecutiveErrors += 1;
  }

  function snapshot() {
    const now = Date.now();
    prune(now);
    const total = events.length;
    const errors = events.reduce((acc, e) => acc + (e.ok ? 0 : 1), 0);
    const errorRatio = total === 0 ? 0 : errors / total;
    const criticallyDegraded =
      (total >= minEvents && errorRatio >= maxErrorRatio) ||
      consecutiveErrors >= maxConsecutiveErrors;

    return {
      windowMs,
      total,
      errors,
      errorRatio,
      consecutiveErrors,
      criticallyDegraded,
    };
  }

  return { note, snapshot };
}

module.exports = { createDegradationTracker };

