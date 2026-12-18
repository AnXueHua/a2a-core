import { setTimeout as delay } from "node:timers/promises";
import * as desktop from "./codex-viewer.mjs";

/** Serialize retirement against incoming driver calls. A turn may outlive the
 * RPC that started it; the driver tracks those separately, including approvals. */
export function lifecycle({idleMs, busy, release, latest, running, remoteIdle, logger,
  viewer = desktop, graceMs = 6000, intervalMs = Math.min(15000, idleMs)}) {
  let timer, closing, opening, pid, calls = 0, last = Date.now(), stale = false;
  const occupied = () => calls > 0 || busy();
  function touch() {
    last = Date.now();
    if (!timer) timer = setInterval(() => {
      if (occupied()) { last = Date.now(); return; }
      if (closing) return;
      if (stale || Date.now() - last >= idleMs) void retire().catch(err => logger.warn?.(err.message));
    }, intervalMs).unref();
  }
  /** Avoid terminating a viewer with an independently started Desktop turn.
   * Failure to inspect the server is not evidence that it is safe to force quit. */
  async function drain() {
    if (occupied()) return;
    if (viewer.isViewerRunning(pid)) {
      if (!await remoteIdle() || occupied()) return;
      await viewer.requestViewerClose(pid).catch(err => logger.warn?.(err.message));
      const deadline = Date.now() + graceMs;
      while (viewer.isViewerRunning(pid) && Date.now() < deadline) await delay(100);
      if (viewer.isViewerRunning(pid)) {
        if (occupied() || !await remoteIdle() || occupied()) return;
        if (!viewer.forceCloseViewer(pid) && viewer.isViewerRunning(pid)) return;
        const exitDeadline = Date.now() + 3000;
        while (viewer.isViewerRunning(pid) && Date.now() < exitDeadline) await delay(100);
        if (viewer.isViewerRunning(pid)) return;
      }
    }
    if (occupied()) return;
    await release();
    clearInterval(timer);
    timer = pid = undefined;
    stale = false;
  }
  function retire() {
    closing ??= drain().finally(() => { closing = undefined; });
    return closing;
  }
  return {
    touch,
    update() {
      stale = true;
      if (!occupied() && !closing) void retire().catch(err => logger.warn?.(err.message));
    },
    async show(url, options) {
      if (viewer.isViewerRunning(pid)) return;
      opening ??= viewer.launchViewer(url, options).then(result => { pid = result.pid; })
        .finally(() => { opening = undefined; });
      await opening;
    },
    async enter(dispatch) {
      while (closing) await closing;
      if (dispatch && running() && !occupied() && (stale || latest() !== running())) {
        stale = true;
        await retire();
        if (running() && stale) throw new Error("Codex update pending; wait for active Desktop turns to finish");
      }
      calls++;
      touch();
    },
    leave() { calls--; touch(); },
    async shutdown() {
      clearInterval(timer);
      timer = undefined;
      await opening?.catch(() => {});
      await retire();
    },
  };
}
