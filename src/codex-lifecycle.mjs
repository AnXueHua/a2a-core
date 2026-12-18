/** Hold the stdio worker across RPC gaps and active turns, including approval
 * waits. Retire stale builds only after the last operation has released it. */
export function lifecycle({ idleMs, busy, release, latest, running }) {
  let timer, calls = 0, stale = false, closed = false;
  function retire() {
    clearTimeout(timer);
    stale = false;
    release();
  }
  function touch() {
    clearTimeout(timer);
    if (closed || calls || !running()) return;
    timer = setTimeout(() => {
      if (busy()) touch();
      else retire();
    }, stale ? Math.min(250, idleMs) : idleMs).unref();
  }
  return {
    touch,
    update() {
      stale = true;
      if (!calls && !busy()) retire();
      else touch();
    },
    enter(dispatch) {
      if (closed) throw new Error("Codex driver is closed");
      clearTimeout(timer);
      if (dispatch && running() && !calls && !busy()) {
        try {
          if (stale || latest() !== running()) retire();
        } catch (err) {
          retire();
          throw err;
        }
      }
      calls++;
    },
    leave() { calls--; touch(); },
    shutdown() { closed = true; retire(); },
  };
}
