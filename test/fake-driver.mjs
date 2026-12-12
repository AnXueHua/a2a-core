export function createFakeDriver(name = "codex", opts = {}) {
  let seq = 0;
  let connGen = 1;
  const sessions = new Map(); // sessionId -> { model, reasoningEffort, status }
  const turns = new Map(); // taskId -> { nativeSessionId, turnId, emit, waiters: Map<reqId, fn>, canceled }
  const calls = { startTurn: [], steerTurn: [], release: [] };

  let bConfig = {
    model: opts.defaultModel ?? (name === "codex" ? "gpt-6.2-sol" : ""),
    effort: opts.defaultEffort ?? (name === "codex" ? "low" : ""),
  };

  return {
    name,
    calls,
    capabilities: {
      midTurnClarification: true,
      midTurnApproval: true,
      sessionResume: true,
      turnSteer: true,
      sharedWorkspace: true,
    },

    setBThreadState(sessionId, patch) {
      const prev = sessions.get(sessionId) || { model: bConfig.model, reasoningEffort: bConfig.effort, status: { type: "notLoaded" } };
      sessions.set(sessionId, { ...prev, ...patch });
    },

    setBConfig(next) {
      bConfig = { ...bConfig, ...next };
    },

    bumpConnGen() {
      connGen += 1;
    },

    async health() {
      return { ok: true, authOk: true, version: "fake-1.0" };
    },

    async inspectBState({ nativeSessionId = "" } = {}) {
      return {
        b_config: bConfig,
        b_thread: nativeSessionId ? sessions.get(nativeSessionId) || null : null,
        models: opts.models ?? (name === "codex" ? [
          { id: "gpt-6.2-sol", defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "medium", "high"] },
          { id: "gpt-6.2-astra", defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "medium", "high", "ultra"] },
        ] : []),
      };
    },

    async ensureSession({ existingSessionId = "", cwd, options = {} }) {
      const sid = existingSessionId || `thread-${++seq}`;
      const prev = sessions.get(sid);
      sessions.set(sid, {
        model: options.model || prev?.model || bConfig.model,
        reasoningEffort: options.effort || prev?.reasoningEffort || bConfig.effort,
        status: { type: "idle" },
      });
      return {
        nativeSessionId: sid,
        reused: Boolean(existingSessionId),
        effectiveConfig: {
          cwd,
          model: options.model || bConfig.model,
          effort: options.effort || bConfig.effort,
        },
      };
    },

    async startTurn({ taskId, nativeSessionId, instruction, context, cwd, options, emit }) {
      const turnId = `turn-${++seq}`;
      calls.startTurn.push({ taskId, nativeSessionId, instruction, context, cwd, options, turnId });
      const state = { nativeSessionId, turnId, emit, waiters: new Map(), canceled: false, replies: [] };
      turns.set(taskId, state);

      queueMicrotask(async () => {
        await emit({ type: "turn.started", turnId });
        if (opts.onTurn) {
          await opts.onTurn({
            taskId,
            nativeSessionId,
            turnId,
            instruction,
            options,
            emit,
            ask: (kind, payload, isBlocking = true) => {
              const reqId = `req-${++seq}`;
              return new Promise((resolve) => {
                state.waiters.set(reqId, resolve);
                void emit({
                  type: "turn.pending_request",
                  nativeSessionId,
                  turnId,
                  connGen,
                  nativeRequestId: reqId,
                  requestRef: { id: reqId, connGen, taskId },
                  kind,
                  isBlocking,
                  payload,
                });
              });
            },
            isCanceled: () => state.canceled,
          });
        } else {
          await emit({
            type: "turn.completed",
            status: "completed",
            lastMessage: JSON.stringify({ outcome: "done", summary: `ok:${instruction}`, questions: [], test_runs: [] }),
          });
        }
      });

      return { nativeTurnId: turnId };
    },

    async steerTurn({ taskId, expectedTurnId, instruction }) {
      calls.steerTurn.push({ taskId, expectedTurnId, instruction });
      return { accepted: true };
    },

    async resolvePendingRequest({ requestRef, reply }) {
      const state = turns.get(requestRef.taskId);
      const fn = state?.waiters.get(requestRef.id);
      if (fn) {
        state.waiters.delete(requestRef.id);
        fn(reply);
      }
    },

    async interruptTurn({ taskId }) {
      const state = turns.get(taskId);
      if (state) state.canceled = true;
      return { accepted: true };
    },

    async releaseIdleSession({ nativeSessionId }) {
      calls.release.push(nativeSessionId);
      const prev = sessions.get(nativeSessionId);
      if (prev) prev.status = { type: "notLoaded" };
    },
  };
}
