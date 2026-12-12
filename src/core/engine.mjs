import crypto from "node:crypto";
import { A2AError, ALL_STATES, DEFAULT_MAX_WAIT_MS, isTerminalState } from "./constants.mjs";
import { resolveWorkerDefaults, validateDriverPolicy, validateWorkspaceCwd } from "./policy.mjs";
import { captureWorkspaceStatus, diffWorkspaceSnapshots } from "./workspace.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function canonicalDigest(obj) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.keys(v)
        .sort()
        .reduce((acc, k) => {
          Object.defineProperty(acc, k, { value: sort(v[k]), enumerable: true });
          return acc;
        }, {});
    }
    return v;
  };
  return crypto.createHash("sha256").update(JSON.stringify(sort(obj))).digest("hex");
}

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function createA2AEngine({ config, ledger, logger = console }) {
  const drivers = new Map();
  const liveAsks = new Map(); // ask_id -> { taskId, driverName, requestRef, kind, isBlocking, connGen, timer }
  const waiters = new Map(); // task_id -> Set<() => void>
  const finalizing = new Set();
  let quotaRetry;
  let startQueuePromise = Promise.resolve();

  function withStartGate(fn) {
    const run = startQueuePromise.then(fn, fn);
    startQueuePromise = run.catch(() => {});
    return run;
  }

  function wakeTask(taskId) {
    const set = waiters.get(taskId);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }

  function waitForTaskEvent(taskId, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        waiters.get(taskId)?.delete(finish);
        resolve();
      };
      if (!waiters.has(taskId)) waiters.set(taskId, new Set());
      waiters.get(taskId).add(finish);
      const timer = setTimeout(finish, timeoutMs);
    });
  }

  function getDriver(name) {
    const d = drivers.get(name);
    if (!d) throw new A2AError("unknown_driver", `worker driver "${name}" is not registered`);
    return d;
  }

  function registerDriver(driver) {
    drivers.set(driver.name, driver);
  }

  function formatAsk(row) {
    if (!row) return null;
    const payload = parseJson(row.payload_json, {});
    return {
      ask_id: row.ask_id,
      kind: row.kind,
      is_blocking: Boolean(row.is_blocking),
      live: Boolean(row.live),
      status: row.status,
      asked_at: row.created_at,
      turn_id: row.turn_id || null,
      ...payload,
    };
  }

  function formatTaskSnapshot(t) {
    if (!t) return null;
    const openAsks = ledger.listOpenAsks(t.task_id).map(formatAsk);
    const blockingAsk = openAsks.find((a) => a.is_blocking) || null;
    const nonBlockingAsks = openAsks.filter((a) => !a.is_blocking);
    const preStatus = parseJson(t.pre_status_json, {});
    const postStatus = parseJson(t.post_status_json, {});
    return {
      task_id: t.task_id,
      driver: t.driver,
      state: t.state,
      terminal: isTerminalState(t.state),
      revision: t.revision,
      cwd: t.cwd,
      session_key: t.session_key || null,
      native_session_id: t.native_session_id || null,
      active_turn_id: t.active_turn_id || null,
      model: t.model || null,
      effort: t.effort || null,
      sandbox: t.sandbox || null,
      approval_policy: t.approval_policy || null,
      pending_input: blockingAsk,
      pending_nonblocking_asks: nonBlockingAsks,
      plan: parseJson(t.plan_json, []),
      diff_summary: t.diff_summary || "",
      workspace_diff: Object.keys(postStatus).length ? diffWorkspaceSnapshots(preStatus, postStatus) : null,
      test_runs: parseJson(t.test_runs_json, []),
      token_usage: parseJson(t.token_usage_json, {}),
      approvals_count: t.approvals_count,
      last_message: t.last_message || "",
      outcome: parseJson(t.outcome_json, null),
      error_reason: t.error_reason || null,
      events_cursor: t.events_cursor,
      created_at: t.created_at,
      started_at: t.started_at || null,
      updated_at: t.updated_at,
      terminal_at: t.terminal_at || null,
    };
  }

  function clearLiveAskHandle(askId) {
    const h = liveAsks.get(askId);
    if (!h) return null;
    liveAsks.delete(askId);
    if (h.timer) clearTimeout(h.timer);
    return h;
  }

  function closeOpenAsksForTask(taskId, status) {
    const rows = ledger.listOpenAsks(taskId);
    for (const r of rows) {
      clearLiveAskHandle(r.ask_id);
      ledger.resolveAsk(r.ask_id, { status });
    }
  }

  function refreshInputState(taskId) {
    if (ledger.getTask(taskId)?.state === "INPUT_REQUIRED" &&
        !ledger.listOpenAsks(taskId).some((ask) => ask.is_blocking)) {
      ledger.patchTask(taskId, { state: "WORKING" });
    }
    wakeTask(taskId);
  }

  async function finalizeTask(taskId, finalState, extraPatch = {}) {
    const current = ledger.getTask(taskId);
    if (!current || isTerminalState(current.state) || finalizing.has(taskId)) return current;
    finalizing.add(taskId);
    closeOpenAsksForTask(taskId, finalState === "CANCELED" ? "CANCELED" : "STALE");
    const postStatus = await captureWorkspaceStatus(current.cwd);
    const updated = ledger.patchTask(taskId, {
      state: finalState,
      active_turn_id: "",
      terminal_at: Date.now(),
      post_status_json: JSON.stringify(postStatus),
      ...extraPatch,
    });
    ledger.appendEvent(taskId, "task/terminal", {
      state: finalState,
      error_reason: updated.error_reason || null,
    });
    wakeTask(taskId);
    finalizing.delete(taskId);
    void pumpQueue().catch((err) => logger.warn?.(err));
    return updated;
  }

  function makeTimeoutReply(kind, payload) {
    if (kind === "command_approval") {
      const avail = payload?.approval?.available_decisions;
      if (Array.isArray(avail) && avail.includes("decline")) return { kind, decision: "decline" };
      if (Array.isArray(avail) && avail.includes("cancel")) return { kind, decision: "cancel" };
      return { kind, decision: "decline" };
    }
    if (kind === "file_approval") return { kind, decision: "decline" };
    if (kind === "permissions_approval") return { kind, permissions: {}, scope: "turn" };
    if (kind === "elicitation") return { kind, action: "decline" };
    if (kind === "ask_coordinator") {
      return {
        kind,
        timedOut: true,
        success: false,
        text: `[a2a-core] Coordinator/user did not respond within ${config.answererTimeoutMs}ms. Do NOT guess unresolved requirements; stop and report outcome="needs_input" or "blocked".`,
      };
    }
    // Native requestUserInput: provide empty/note without telling model to mark COMPLETED
    const qs = Array.isArray(payload?.questions) ? payload.questions : [];
    const answers = {};
    for (const q of qs) {
      answers[q.id] = {
        answers: [`[a2a-core] Timed out waiting ${config.answererTimeoutMs}ms for coordinator answer; do not guess unresolved ambiguities.`],
      };
    }
    return { kind, timedOut: true, answers };
  }

  function buildTypedReply(ask, params) {
    const payload = parseJson(ask.payload_json, {});
    const kind = ask.kind;
    if (kind === "ask_coordinator" || kind === "turn_end_needs_input") {
      const text = String(params.text ?? "").trim();
      const answers = params.answers;
      if (!text && !Array.isArray(answers)) {
        throw new A2AError("invalid_reply", `${kind} requires non-empty text or answers`);
      }
      const rendered = text || JSON.stringify(answers);
      return { kind, success: true, text: rendered, answers: answers || null };
    }
    if (kind === "clarification") {
      if (params.answers && !Array.isArray(params.answers) && typeof params.answers === "object") {
        return { kind, answers: params.answers };
      }
      const qs = Array.isArray(payload.questions) ? payload.questions : [];
      const text = String(params.text ?? "").trim();
      if (Array.isArray(params.answers) && params.answers.length > 0) {
        const mapped = {};
        for (const a of params.answers) {
          const vals = Array.isArray(a.selected) ? a.selected.map(String) : [];
          if (a.custom !== undefined && String(a.custom) !== "") vals.push(String(a.custom));
          mapped[String(a.id)] = { answers: vals };
        }
        return { kind, answers: mapped };
      }
      if (!text) throw new A2AError("invalid_reply", "clarification reply requires text or answers");
      const mapped = {};
      if (qs.length === 1) {
        const q = qs[0];
        const opts = Array.isArray(q.options) ? q.options.map((o) => String(o.label ?? o)) : [];
        const idx = Number(text);
        if (Number.isInteger(idx) && idx >= 1 && idx <= opts.length) mapped[q.id] = { answers: [opts[idx - 1]] };
        else {
          const exact = opts.find((o) => o.toLowerCase() === text.toLowerCase());
          mapped[q.id] = { answers: [exact || text] };
        }
      } else {
        for (const q of qs) mapped[q.id] = { answers: [text] };
      }
      return { kind, answers: mapped };
    }
    if (kind === "command_approval") {
      const decision = normalizeCommandDecision(params.decision ?? params.text, payload?.approval?.available_decisions);
      return { kind, decision };
    }
    if (kind === "file_approval") {
      const decision = normalizeFileDecision(params.decision ?? params.text);
      return { kind, decision };
    }
    if (kind === "permissions_approval") {
      const decision = String(params.decision ?? "").trim().toLowerCase();
      if (["decline", "deny", "reject", "cancel"].includes(decision)) {
        return { kind, permissions: {}, scope: "turn" };
      }
      const requested = payload?.approval?.permissions;
      const scope = params.scope ?? "turn";
      const permissions = params.permissions ?? requested;
      if (decision !== "accept" || !requested || !["turn", "session"].includes(scope) ||
          (scope === "session" && payload.approval.scope === "turn") ||
          !permissions || typeof permissions !== "object" || Array.isArray(permissions) ||
          !permissionSubset(permissions, requested)) {
        throw new A2AError("invalid_decision", "expected an explicit decision and a valid subset of requested permissions");
      }
      return { kind, permissions, scope };
    }
    if (kind === "elicitation") {
      const action = String(params.decision ?? "").trim().toLowerCase();
      if (["decline", "cancel"].includes(action)) return { kind, action, content: null };
      if (action !== "accept") throw new A2AError("invalid_decision", "expected accept, decline, or cancel");
      return { kind, action, content: params.answers ?? params.content ?? {} };
    }
    throw new A2AError("invalid_ask_kind", `unsupported ask kind ${kind}`);
  }

  function permissionSubset(granted, requested) {
    if (Array.isArray(granted)) {
      return Array.isArray(requested) && granted.every((item) =>
        requested.some((candidate) => canonicalDigest(candidate) === canonicalDigest(item)));
    }
    if (granted && typeof granted === "object") {
      return requested && typeof requested === "object" && !Array.isArray(requested) &&
        Object.entries(granted).every(([key, value]) =>
          Object.hasOwn(requested, key) && permissionSubset(value, requested[key]));
    }
    return granted === requested;
  }

  function normalizeCommandDecision(raw, availableDecisions) {
    if (raw && typeof raw === "object") {
      if (Array.isArray(availableDecisions) && availableDecisions.some((candidate) =>
        canonicalDigest(candidate) === canonicalDigest(raw))) return raw;
      throw new A2AError("invalid_decision", "command decision was not offered by the server");
    }
    const s = String(raw ?? "").trim().toLowerCase();
    let mapped = s;
    if (["approve", "allow", "yes", "ok", "允许", "同意", "accept"].includes(s)) mapped = "accept";
    else if (["acceptforsession", "accept_session", "session", "allow_session"].includes(s)) mapped = "acceptForSession";
    else if (["reject", "deny", "no", "拒绝", "decline"].includes(s)) mapped = "decline";
    else if (["cancel", "取消"].includes(s)) mapped = "cancel";
    if (Array.isArray(availableDecisions) && availableDecisions.length > 0) {
      const allowedStrings = availableDecisions.filter((d) => typeof d === "string");
      if (!allowedStrings.includes(mapped)) {
        throw new A2AError(
          "invalid_decision",
          `decision "${mapped}" not in availableDecisions (${allowedStrings.join(", ")})`,
        );
      }
    } else if (!["accept", "acceptForSession", "decline", "cancel"].includes(mapped)) {
      throw new A2AError("invalid_decision", `invalid command approval decision "${raw}"`);
    }
    return mapped;
  }

  function normalizeFileDecision(raw) {
    const s = String(raw ?? "").trim().toLowerCase();
    if (["approve", "allow", "yes", "ok", "允许", "同意", "accept"].includes(s)) return "accept";
    if (["acceptforsession", "accept_session", "session"].includes(s)) return "acceptForSession";
    if (["reject", "deny", "no", "拒绝", "decline"].includes(s)) return "decline";
    if (["cancel", "取消"].includes(s)) return "cancel";
    throw new A2AError("invalid_decision", `invalid file approval decision "${raw}"`);
  }

  function makeDriverEmitter(taskId, driver) {
    return async (ev) => {
      const task = ledger.getTask(taskId);
      if (!task || isTerminalState(task.state) || finalizing.has(taskId)) return;

      if (ev.type === "turn.started") {
        ledger.patchTask(taskId, {
          state: task.state === "CANCEL_REQUESTED" ? "CANCEL_REQUESTED" : "WORKING",
          active_turn_id: ev.turnId || task.active_turn_id,
          started_at: task.started_at || Date.now(),
        });
        ledger.appendEvent(taskId, "turn/started", { turn_id: ev.turnId });
        wakeTask(taskId);
        if (task.state === "CANCEL_REQUESTED" && !task.active_turn_id && ev.turnId) {
          await driver.interruptTurn({ taskId, nativeSessionId: task.native_session_id, nativeTurnId: ev.turnId });
        }
        return;
      }

      if (ev.type === "turn.progress") {
        const patch = {};
        if (ev.plan !== undefined) patch.plan_json = JSON.stringify(ev.plan);
        if (ev.diff !== undefined) patch.diff_summary = String(ev.diff);
        if (ev.tokenUsage !== undefined) patch.token_usage_json = JSON.stringify(ev.tokenUsage);
        if (ev.deltaText) patch.last_message = `${task.last_message || ""}${ev.deltaText}`.slice(-32_000);
        if (Object.keys(patch).length > 0) ledger.patchTask(taskId, patch);
        return;
      }

      if (ev.type === "turn.pending_request") {
        const askId = `ask-${crypto.randomUUID()}`;
        const isBlocking = ev.isBlocking !== false;
        const payload = ev.payload || {};
        ledger.insertAsk({
          ask_id: askId,
          task_id: taskId,
          native_session_id: ev.nativeSessionId || task.native_session_id,
          turn_id: ev.turnId || task.active_turn_id,
          conn_gen: ev.connGen ?? 0,
          native_request_id: String(ev.nativeRequestId ?? ""),
          kind: ev.kind,
          is_blocking: isBlocking ? 1 : 0,
          live: 1,
          payload_json: JSON.stringify(payload),
          status: "OPEN",
          created_at: Date.now(),
        });

        const patch = {};
        if (ev.kind.endsWith("_approval")) patch.approvals_count = Number(task.approvals_count ?? 0) + 1;
        if (isBlocking && task.state !== "CANCEL_REQUESTED") patch.state = "INPUT_REQUIRED";
        if (Object.keys(patch).length > 0) ledger.patchTask(taskId, patch);

        ledger.appendEvent(taskId, "ask/opened", { ask_id: askId, kind: ev.kind, is_blocking: isBlocking });

        const timer = setTimeout(() => {
          void (async () => {
            const curAsk = ledger.getAsk(askId);
            if (!curAsk || curAsk.status !== "OPEN") return;
            const handle = clearLiveAskHandle(askId);
            if (!handle) return;
            const fallbackReply = makeTimeoutReply(ev.kind, payload);
            ledger.resolveAsk(askId, {
              status: "TIMED_OUT",
              reply_digest: "timeout",
              reply_ack_json: JSON.stringify({ ask_id: askId, timed_out: true }),
            });
            try {
              await driver.resolvePendingRequest({
                taskId,
                requestRef: handle.requestRef,
                kind: ev.kind,
                reply: fallbackReply,
              });
            } catch {
              /* ignore if driver exited */
            }
            refreshInputState(taskId);
            ledger.appendEvent(taskId, "ask/timed_out", { ask_id: askId, kind: ev.kind });
            wakeTask(taskId);
          })();
        }, config.answererTimeoutMs);

        liveAsks.set(askId, {
          taskId,
          driverName: driver.name,
          requestRef: ev.requestRef,
          kind: ev.kind,
          isBlocking,
          connGen: ev.connGen ?? 0,
          timer,
        });
        wakeTask(taskId);
        return;
      }

      if (ev.type === "turn.request_resolved") {
        // Server-side resolution (can result from interrupt/cleanup): NEVER mark as user-approved!
        for (const row of ledger.listOpenAsks(taskId)) {
          if (row.native_request_id === String(ev.nativeRequestId) && (row.conn_gen === (ev.connGen ?? row.conn_gen))) {
            clearLiveAskHandle(row.ask_id);
            ledger.resolveAsk(row.ask_id, { status: "STALE" });
            ledger.appendEvent(taskId, "ask/server_resolved", { ask_id: row.ask_id });
          }
        }
        refreshInputState(taskId);
        return;
      }

      if (ev.type === "turn.completed") {
        if (ev.nativeSessionId && ev.nativeSessionId !== task.native_session_id) {
          const { cwdKey } = validateWorkspaceCwd(task.cwd);
          const session = task.session_key && ledger.getSession(task.driver, cwdKey, task.session_key);
          ledger.transaction(() => {
            ledger.patchTask(taskId, { native_session_id: ev.nativeSessionId });
            if (session) ledger.upsertSession({ ...session, native_session_id: ev.nativeSessionId, updated_at: Date.now() });
          });
          task.native_session_id = ev.nativeSessionId;
        }
        const lastMessage = ev.lastMessage ?? task.last_message ?? "";
        let parsedOutcome = null;
        if (typeof lastMessage === "string" && lastMessage.trim().startsWith("{")) {
          parsedOutcome = parseJson(lastMessage, null);
        }
        const testRuns = [...parseJson(task.test_runs_json, []), ...(ev.testRuns ?? [])];
        const commonPatch = {
          last_message: lastMessage,
          ...(parsedOutcome ? { outcome_json: JSON.stringify(parsedOutcome) } : {}),
          test_runs_json: JSON.stringify(testRuns),
          ...(ev.diff !== undefined ? { diff_summary: String(ev.diff) } : {}),
          ...(ev.tokenUsage !== undefined ? { token_usage_json: JSON.stringify(ev.tokenUsage) } : {}),
        };

        // Release B-side thread lock whenever turn goes idle so user can open B-side UI
        if (typeof driver.releaseIdleSession === "function" && task.native_session_id) {
          try {
            await driver.releaseIdleSession({ nativeSessionId: task.native_session_id });
          } catch (err) {
            logger.warn?.(`releaseIdleSession failed: ${err?.message ?? err}`);
          }
        }

        if (ev.status === "interrupted") {
          await finalizeTask(taskId, "CANCELED", { ...commonPatch, error_reason: ev.error || "interrupted" });
          return;
        }
        if (ev.status === "failed") {
          await finalizeTask(taskId, "FAILED", { ...commonPatch, error_reason: ev.error || "turn_failed" });
          return;
        }
        if (parsedOutcome?.outcome !== "needs_input" && ledger.hasTimedOutClarification(taskId, task.active_turn_id)) {
          await finalizeTask(taskId, "FAILED", { ...commonPatch, error_reason: "needs_human" });
          return;
        }
        if (driver.capabilities?.structuredTurnOutcome &&
            (!parsedOutcome || !["done", "needs_input", "blocked"].includes(parsedOutcome.outcome) ||
             typeof parsedOutcome.summary !== "string" || !Array.isArray(parsedOutcome.questions) ||
             !Array.isArray(parsedOutcome.test_runs) ||
             (parsedOutcome.outcome === "needs_input" && (!parsedOutcome.questions.length ||
              parsedOutcome.questions.some((question) => !question?.id || !question?.question))))) {
          await finalizeTask(taskId, "FAILED", { ...commonPatch, error_reason: "invalid_turn_outcome" });
          return;
        }
        if (parsedOutcome?.outcome === "needs_input") {
          closeOpenAsksForTask(taskId, "STALE");
          const askId = `ask-${crypto.randomUUID()}`;
          const questions = Array.isArray(parsedOutcome.questions) ? parsedOutcome.questions : [];
          ledger.insertAsk({
            ask_id: askId,
            task_id: taskId,
            native_session_id: task.native_session_id,
            turn_id: task.active_turn_id,
            conn_gen: 0,
            native_request_id: "",
            kind: "turn_end_needs_input",
            is_blocking: 1,
            live: 0,
            payload_json: JSON.stringify({
              summary: parsedOutcome.summary || "",
              questions,
              reply_hint: "Call a2a_task_reply with this task_id and ask_id to start a follow-up turn on the same thread.",
            }),
            status: "OPEN",
            created_at: Date.now(),
          });
          ledger.patchTask(taskId, {
            ...commonPatch,
            state: "INPUT_REQUIRED",
            active_turn_id: "",
          });
          ledger.appendEvent(taskId, "ask/turn_end_needs_input", { ask_id: askId });
          wakeTask(taskId);
          return;
        }
        if (parsedOutcome?.outcome === "blocked") {
          await finalizeTask(taskId, "FAILED", { ...commonPatch, error_reason: "worker_blocked" });
          return;
        }
        await finalizeTask(taskId, "COMPLETED", commonPatch);
      }
    };
  }

  async function syncBSettingsIfChanged(driver, sessionRow, cwd, bState) {
    if (!sessionRow || typeof driver.inspectBState !== "function") return { session: sessionRow, bChanged: false, bActive: false };
    try {
      if (bState === undefined) bState = await driver.inspectBState({ nativeSessionId: sessionRow.native_session_id, cwd });
    } catch {
      return { session: sessionRow, bChanged: false, bActive: false };
    }
    const bThread = bState?.b_thread;
    if (bThread?.status?.type === "active") {
      return { session: sessionRow, bChanged: false, bActive: true, bState };
    }
    // Only treat B-side as externally changed when we have an established thread baseline
    // and either the thread's own setting or B-side global config changed since last sync.
    if (!sessionRow.native_session_id || !bThread) {
      return { session: sessionRow, bChanged: false, bActive: false, bState };
    }
    const bModel = bThread.model || "";
    const bEffort = bThread.reasoningEffort || "";
    const baselineModel = sessionRow.last_synced_b_model || "";
    const baselineEffort = sessionRow.last_synced_b_effort || "";
    const changed =
      Boolean(bModel && baselineModel && bModel !== baselineModel) ||
      Boolean(bEffort && baselineEffort && bEffort !== baselineEffort);
    if (!changed) {
      return { session: sessionRow, bChanged: false, bActive: false, bState };
    }
    const next = ledger.upsertSession({
      ...sessionRow,
      configured_model: bModel || sessionRow.configured_model,
      configured_effort: bEffort || sessionRow.configured_effort,
      last_synced_b_model: bModel || sessionRow.last_synced_b_model,
      last_synced_b_effort: bEffort || sessionRow.last_synced_b_effort,
      override_source: "b_direct",
      updated_at: Date.now(),
    });
    return { session: next, bChanged: true, bActive: false, bState };
  }

  async function startTaskInternal(taskId) {
    const task = ledger.getTask(taskId);
    if (task?.state !== "STARTING") return task;

    const driver = getDriver(task.driver);
    const { cwdKey } = validateWorkspaceCwd(task.cwd);
    const sessionRow = task.session_key ? ledger.getSession(task.driver, cwdKey, task.session_key) : null;
    if (sessionRow?.native_session_id && typeof driver.inspectBState === "function") {
      const sync = await syncBSettingsIfChanged(driver, sessionRow, task.cwd);
      if (sync.bActive) {
        return finalizeTask(taskId, "REJECTED", { error_reason: "thread_busy_in_b" });
      }
    }

    const preStatus = await captureWorkspaceStatus(task.cwd);
    if (ledger.getTask(taskId).state === "CANCEL_REQUESTED") {
      return finalizeTask(taskId, "CANCELED", { error_reason: "canceled_before_turn" });
    }
    ledger.patchTask(taskId, {
      state: "STARTING",
      started_at: task.started_at || Date.now(),
      pre_status_json: JSON.stringify(preStatus),
    });

    try {
      const ensured = await driver.ensureSession({
        sessionKey: task.session_key,
        existingSessionId: sessionRow?.native_session_id || task.native_session_id || "",
        cwd: task.cwd,
        options: {
          model: task.model,
          effort: task.effort,
          sandbox: task.sandbox,
          approvalPolicy: task.approval_policy,
        },
      });
      if (ledger.getTask(taskId).state === "CANCEL_REQUESTED") {
        try {
          await driver.releaseIdleSession?.({ nativeSessionId: ensured.nativeSessionId });
        } catch (error) {
          logger.warn?.(`releaseIdleSession failed: ${error?.message ?? error}`);
        }
        return finalizeTask(taskId, "CANCELED", { error_reason: "canceled_before_turn" });
      }
      const nativeSessionId = ensured.nativeSessionId;
      const now = Date.now();
      if (task.session_key) {
        const prev = ledger.getSession(task.driver, cwdKey, task.session_key);
        ledger.upsertSession({
          driver: task.driver,
          workspace_key: cwdKey,
          session_key: task.session_key,
          cwd: task.cwd,
          native_session_id: nativeSessionId,
          configured_model: task.model || prev?.configured_model || "",
          configured_effort: task.effort || prev?.configured_effort || "",
          confirmed_by_user: prev?.confirmed_by_user ?? 1,
          // Record the effective model/effort this turn is actually pushing to B-side.
          last_synced_b_model: task.model || ensured.effectiveConfig?.model || prev?.last_synced_b_model || "",
          last_synced_b_effort: task.effort || prev?.last_synced_b_effort || "",
          override_source: prev?.override_source || "a_confirmed",
          effective_config_json: JSON.stringify(ensured.effectiveConfig || {}),
          task_count: (prev?.task_count ?? 0) + 1,
          created_at: prev?.created_at ?? now,
          updated_at: now,
        });
      }
      ledger.patchTask(taskId, { native_session_id: nativeSessionId });

      const started = await driver.startTurn({
        taskId,
        nativeSessionId,
        instruction: task.instruction,
        context: task.context,
        cwd: task.cwd,
        options: {
          model: task.model,
          effort: task.effort,
          sandbox: task.sandbox,
          approvalPolicy: task.approval_policy,
        },
        emit: makeDriverEmitter(taskId, driver),
      });

      const cur = ledger.getTask(taskId);
      if (cur?.state === "CANCEL_REQUESTED" && started.nativeTurnId && !cur.active_turn_id) {
        ledger.patchTask(taskId, { active_turn_id: started.nativeTurnId });
        await driver.interruptTurn({ taskId, nativeSessionId, nativeTurnId: started.nativeTurnId });
      } else if (cur?.state === "STARTING") {
        ledger.patchTask(taskId, { state: "WORKING", active_turn_id: started.nativeTurnId || "" });
      }
      return ledger.getTask(taskId);
    } catch (err) {
      return finalizeTask(taskId, "FAILED", { error_reason: `${err?.code || "start_failed"}:${err?.message || err}` });
    }
  }

  async function pumpQueue() {
    return withStartGate(async () => {
      for (const q of ledger.listQueuedTasks()) {
        if (ledger.countActiveWriters(q.task_id) >= config.maxActiveWriters) break;
        if (ledger.findActiveTaskForWorkspace(q.workspace_key, q.task_id)) continue;
        try {
          await getDriver(q.driver).checkDispatch?.({ model: q.model });
        } catch (err) {
          if (err.code !== "quota_exhausted") {
            await finalizeTask(q.task_id, "FAILED", { error_reason: String(err.message || err) });
            continue;
          }
          ledger.patchTask(q.task_id, { error_reason: "quota_exhausted" });
          wakeTask(q.task_id);
          quotaRetry ??= setTimeout(() => {
            quotaRetry = undefined;
            void pumpQueue().catch((error) => logger.warn?.(error));
          }, 60_000).unref();
          continue;
        }
        const claimed = ledger.transaction(() => {
          if (ledger.getTask(q.task_id)?.state !== "QUEUED" ||
              ledger.countActiveWriters(q.task_id) >= config.maxActiveWriters ||
              ledger.findActiveTaskForWorkspace(q.workspace_key, q.task_id)) return false;
          ledger.patchTask(q.task_id, { state: "STARTING", error_reason: "" });
          return true;
        });
        if (claimed) {
          try {
            await startTaskInternal(q.task_id);
          } catch (err) {
            await finalizeTask(q.task_id, "FAILED", { error_reason: String(err.message || err) });
          }
        }
      }
    });
  }

  return {
    registerDriver,

    async card() {
      const driverCards = {};
      for (const [name, driver] of drivers.entries()) {
        try {
          const health = await driver.health();
          if (health?.ok && health.authOk !== false) {
            driverCards[name] = {
              ...health,
              capabilities: driver.capabilities,
            };
          }
        } catch (err) {
          logger.warn?.(`driver "${name}" excluded from card: ${err?.message ?? err}`);
        }
      }
      return {
        name: "a2a-core",
        version: "0.1.0",
        states: ALL_STATES,
        limits: {
          max_wait_ms: DEFAULT_MAX_WAIT_MS,
          answerer_timeout_ms: config.answererTimeoutMs,
          max_active_writers: config.maxActiveWriters,
          audit_effective_config: Boolean(config.auditEffectiveConfig),
        },
        default_driver: config.defaultDriver || "codex",
        drivers: driverCards,
      };
    },

    async sessionInspect(params = {}) {
      const driverName = String(params.driver || config.defaultDriver || "codex");
      const driver = getDriver(driverName);
      const { cwd, cwdKey, workspaceKey } = validateWorkspaceCwd(params.cwd);
      const sessionKey = String(params.session_key || "").trim();
      let sessionRow = sessionKey ? ledger.getSession(driverName, cwdKey, sessionKey) : null;
      let bChanged = false;
      let bActive = false;
      let bState = null;

      if (typeof driver.inspectBState === "function") {
        bState = await driver.inspectBState({ nativeSessionId: sessionRow?.native_session_id || "", cwd });
        if (sessionRow) {
          const sync = await syncBSettingsIfChanged(driver, sessionRow, cwd, bState);
          sessionRow = sync.session;
          bChanged = sync.bChanged;
          bActive = sync.bActive;
        }
      }

      return {
        driver: driverName,
        cwd,
        session_key: sessionKey || null,
        confirmed_by_user: Boolean(sessionRow?.confirmed_by_user),
        configured_model: sessionRow?.configured_model || null,
        configured_effort: sessionRow?.configured_effort || null,
        native_session_id: sessionRow?.native_session_id || null,
        override_source: sessionRow?.override_source || null,
        b_changed_externally: bChanged,
        b_thread_active: bActive,
        b_state: bState,
        workspace_sessions: ledger.listSessionsForWorkspace(driverName, cwdKey, workspaceKey),
      };
    },

    async sessionConfigure(params = {}) {
      const driverName = String(params.driver || config.defaultDriver || "codex");
      getDriver(driverName);
      const { cwd, cwdKey, workspaceKey } = validateWorkspaceCwd(params.cwd);
      const sessionKey = String(params.session_key || "").trim();
      if (!sessionKey) throw new A2AError("invalid_request", "session_key is required");

      const policy = validateDriverPolicy(config, driverName, { model: params.model, effort: params.effort });
      if (!policy.model || !policy.effort) {
        throw new A2AError("invalid_request", "both model and effort are required");
      }

      const existing = ledger.getSession(driverName, cwdKey, sessionKey);
      const now = Date.now();
      const saved = ledger.upsertSession({
        driver: driverName,
        workspace_key: cwdKey,
        session_key: sessionKey,
        cwd,
        native_session_id: existing?.native_session_id || "",
        configured_model: policy.model,
        configured_effort: policy.effort,
        confirmed_by_user: params.confirmed_by_user === false ? 0 : 1,
        // Keep last_synced_b_* at what B-side last actually held so a subsequent
        // taskSend does not confuse un-dispatched B-side state with a user edit in B.
        last_synced_b_model: existing?.last_synced_b_model || "",
        last_synced_b_effort: existing?.last_synced_b_effort || "",
        override_source: "a_confirmed",
        effective_config_json: existing?.effective_config_json || "{}",
        task_count: existing?.task_count ?? 0,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      });

      const activeTask = ledger.findActiveTaskForSession(driverName, workspaceKey, sessionKey);
      const sameCwdActive = activeTask && validateWorkspaceCwd(activeTask.cwd).cwdKey === cwdKey ? activeTask : null;
      return {
        driver: driverName,
        cwd,
        session_key: sessionKey,
        configured_model: saved.configured_model,
        configured_effort: saved.configured_effort,
        confirmed_by_user: Boolean(saved.confirmed_by_user),
        applies_from: sameCwdActive ? "next_turn" : "immediate",
        active_task_id: sameCwdActive?.task_id || null,
      };
    },

    async taskSend(params = {}) {
      const driverName = String(params.driver || config.defaultDriver || "codex");
      const driver = getDriver(driverName);
      const instruction = String(params.instruction ?? "").trim();
      const context = String(params.context ?? "");
      const idempotencyKey = String(params.idempotency_key ?? "").trim();
      const sessionKey = String(params.session_key ?? "").trim();

      if (!instruction) throw new A2AError("invalid_request", "instruction is required");
      if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
        throw new A2AError("invalid_request", "idempotency_key must be 8..128 chars");
      }
      const { cwd, cwdKey, workspaceKey } = validateWorkspaceCwd(params.cwd);
      const options = params.options ?? {};
      if (!options || typeof options !== "object" || Array.isArray(options) ||
          Object.keys(options).some((key) => !["model", "effort"].includes(key))) {
        throw new A2AError("invalid_request", "task options must contain only model and effort");
      }
      const policy = validateDriverPolicy(config, driverName, { ...options, ...params });

      const digest = canonicalDigest({
        driver: driverName,
        workspaceKey: cwdKey,
        sessionKey,
        instruction,
        context,
        model: policy.model || "",
        effort: policy.effort || "",
        sandbox: policy.sandbox,
        approvalPolicy: policy.approvalPolicy,
      });

      const existingSub = ledger.getSubmission(idempotencyKey);
      if (existingSub) {
        if (existingSub.digest !== digest) {
          throw new A2AError("idempotency_conflict", "idempotency_key already used with a different request payload", {
            task_id: existingSub.task_id,
          });
        }
        const existingTask = ledger.getTask(existingSub.task_id);
        return {
          ...formatTaskSnapshot(existingTask),
          duplicate: true,
          digest_match: true,
        };
      }

      let sessionRow = sessionKey ? ledger.getSession(driverName, cwdKey, sessionKey) : null;
      let bState;
      if (sessionRow && !ledger.findActiveTaskForSession(driverName, workspaceKey, sessionKey)) {
        const sync = await syncBSettingsIfChanged(driver, sessionRow, cwd);
        bState = sync.bState;
        if (sync.bActive) {
          throw new A2AError(
            "thread_busy_in_b",
            "B-side session is currently active in user UI; wait until it finishes before sending from A-side",
          );
        }
        sessionRow = sync.session;
      }

      const model = policy.model || sessionRow?.configured_model;
      const effort = policy.effort || sessionRow?.configured_effort;
      const confirmed = (policy.model && policy.effort) ||
        (model && effort && sessionRow?.confirmed_by_user);
      const needsConfirmation = config.requireSessionConfig && !confirmed;
      const preferredModel = model || config[driverName]?.defaultModel;
      const preferredEffort = effort || config[driverName]?.defaultEffort;
      if (!bState && typeof driver.inspectBState === "function" &&
          (needsConfirmation || !preferredModel || !preferredEffort)) {
        try {
          bState = await driver.inspectBState({ nativeSessionId: sessionRow?.native_session_id || "", cwd });
        } catch (error) {
          // Optional discovery must not prevent an offline driver from using native defaults.
          if (needsConfirmation) throw error;
        }
      }
      if (needsConfirmation && Array.isArray(bState?.models) && bState.models.length) {
        throw new A2AError(
          "session_model_unconfirmed",
          "Confirm B-side model and effort with the user via a2a_session(action='configure') or pass explicit model and effort",
          { b_state: bState },
        );
      }

      const defaults = resolveWorkerDefaults({ model: preferredModel, effort: preferredEffort }, bState);
      const { model: resolvedModel, effort: resolvedEffort } = validateDriverPolicy(config, driverName, {
        ...policy, ...defaults,
      });

      const taskId = crypto.randomUUID();
      const now = Date.now();
      const shouldQueue = Boolean(ledger.findActiveTaskForWorkspace(workspaceKey, taskId));

      const duplicate = ledger.transaction(() => {
        const doubleCheck = ledger.getSubmission(idempotencyKey);
        if (doubleCheck) return doubleCheck;
        ledger.insertTask({
          task_id: taskId,
          driver: driverName,
          session_key: sessionKey,
          native_session_id: sessionRow?.native_session_id || "",
          cwd,
          workspace_key: workspaceKey,
          instruction,
          context,
          model: resolvedModel,
          effort: resolvedEffort,
          sandbox: policy.sandbox,
          approval_policy: policy.approvalPolicy,
          state: "QUEUED",
          created_at: now,
          updated_at: now,
        });
        ledger.putSubmission({ idempotency_key: idempotencyKey, task_id: taskId, digest, created_at: now });
        ledger.appendEvent(taskId, "task/created", { queued: shouldQueue, model: resolvedModel, effort: resolvedEffort });
      });

      if (duplicate) {
        if (duplicate.digest !== digest) throw new A2AError("idempotency_conflict", "concurrent key has a different payload");
        return { ...formatTaskSnapshot(ledger.getTask(duplicate.task_id)), duplicate: true, digest_match: true };
      }
      if (!shouldQueue) await pumpQueue();
      else void pumpQueue().catch((err) => logger.warn?.(err));
      const started = ledger.getTask(taskId);
      if (started.state === "QUEUED") {
        const blocker = ledger.findActiveTaskForWorkspace(workspaceKey, taskId);
        return {
          ...formatTaskSnapshot(ledger.getTask(taskId)),
          queued: true,
          behind_task_id: blocker?.task_id || null,
        };
      }

      return formatTaskSnapshot(started);
    },

    async taskSteer(params = {}) {
      const taskId = String(params.task_id ?? "").trim();
      const expectedTurnId = String(params.expected_turn_id ?? "").trim();
      const instruction = String(params.instruction ?? "").trim();
      const idempotencyKey = String(params.idempotency_key ?? "").trim();
      if (!taskId || !expectedTurnId || !instruction || idempotencyKey.length < 8) {
        throw new A2AError("invalid_request", "task_id, expected_turn_id, instruction, and idempotency_key (>=8 chars) are required");
      }

      const digest = canonicalDigest({ taskId, expectedTurnId, instruction });
      const prevSteer = ledger.getSteer(idempotencyKey);
      if (prevSteer) {
        if (prevSteer.digest !== digest) {
          throw new A2AError("idempotency_conflict", "steer idempotency_key reused with different payload");
        }
        if (!prevSteer.ack_json) throw new A2AError("steer_delivery_unknown", "steer was already submitted");
        return { ...JSON.parse(prevSteer.ack_json), duplicate: true };
      }

      const task = ledger.getTask(taskId);
      if (!task) throw new A2AError("task_not_found", taskId);
      if (task.state === "INPUT_REQUIRED") {
        throw new A2AError("task_waiting_reply", "task is waiting on INPUT_REQUIRED; use a2a_task_reply instead of steer");
      }
      if (task.state !== "WORKING") {
        throw new A2AError("task_not_active", `cannot steer task in state ${task.state}`);
      }
      if (task.active_turn_id !== expectedTurnId) {
        throw new A2AError(
          "turn_mismatch",
          `expected_turn_id "${expectedTurnId}" does not match active turn "${task.active_turn_id}"`,
        );
      }

      const driver = getDriver(task.driver);
      ledger.putSteer({
        idempotency_key: idempotencyKey,
        task_id: taskId,
        expected_turn_id: expectedTurnId,
        digest,
        ack_json: "",
        created_at: Date.now(),
      });
      const res = await driver.steerTurn({
        taskId,
        nativeSessionId: task.native_session_id,
        expectedTurnId,
        instruction,
      });
      const ack = {
        task_id: taskId,
        turn_id: expectedTurnId,
        accepted: Boolean(res?.accepted),
        note: "steer input accepted into active turn; does not switch model, effort, or sandbox",
      };
      ledger.setSteerAck(idempotencyKey, ack);
      ledger.appendEvent(taskId, "turn/steered", { expected_turn_id: expectedTurnId });
      return ack;
    },

    async taskGet(params = {}) {
      const taskId = String(params.task_id ?? "").trim();
      const task = ledger.getTask(taskId);
      if (!task) throw new A2AError("task_not_found", taskId);
      return formatTaskSnapshot(task);
    },

    async taskWait(params = {}) {
      const taskId = String(params.task_id ?? "").trim();
      const waitMs = Math.min(Math.max(Number(params.wait_ms ?? 15_000), 0), DEFAULT_MAX_WAIT_MS);
      const initial = ledger.getTask(taskId);
      if (!initial) throw new A2AError("task_not_found", taskId);

      const initialAskIds = new Set(ledger.listOpenAsks(taskId).map((ask) => ask.ask_id));
      const deadline = Date.now() + waitMs;
      for (;;) {
        const cur = ledger.getTask(taskId);
        const curAsks = ledger.listOpenAsks(taskId);
        const hasNewAsk = curAsks.some((ask) => !initialAskIds.has(ask.ask_id));
        if (
          isTerminalState(cur.state) ||
          cur.state === "INPUT_REQUIRED" ||
          hasNewAsk ||
          Date.now() >= deadline
        ) {
          const snap = formatTaskSnapshot(cur);
          if (!snap.terminal && snap.state !== "INPUT_REQUIRED" && !hasNewAsk) {
            snap.wait_expired = true;
          }
          return snap;
        }
        const remain = Math.max(50, Math.min(2000, deadline - Date.now()));
        await waitForTaskEvent(taskId, remain);
      }
    },

    async taskReply(params = {}) {
      const taskId = String(params.task_id ?? "").trim();
      const askId = String(params.ask_id ?? "").trim();
      if (!taskId || !askId) throw new A2AError("invalid_request", "task_id and ask_id are required");

      const ask = ledger.getAsk(askId);
      if (!ask) throw new A2AError("ask_not_found", askId);
      if (ask.task_id !== taskId) throw new A2AError("ask_task_mismatch", `ask ${askId} belongs to task ${ask.task_id}`);

      const typedReply = buildTypedReply(ask, params);
      const replyDigest = canonicalDigest(typedReply);

      if (ask.status === "ANSWERED") {
        if (ask.reply_digest === replyDigest) {
          return { ...parseJson(ask.reply_ack_json, { task_id: taskId, ask_id: askId, accepted: true }), duplicate: true };
        }
        throw new A2AError("ask_conflict", `ask ${askId} was already answered with a different payload`);
      }
      if (ask.status === "SENDING") {
        const code = ask.reply_digest === replyDigest ? "ask_delivery_unknown" : "ask_conflict";
        throw new A2AError(code, "a reply was already submitted");
      }
      if (ask.status !== "OPEN") {
        throw new A2AError("ask_stale", `ask ${askId} is no longer open (status=${ask.status})`);
      }

      const task = ledger.getTask(taskId);
      if (!task) throw new A2AError("task_not_found", taskId);
      if (isTerminalState(task.state) || task.state === "CANCEL_REQUESTED" || finalizing.has(taskId)) {
        clearLiveAskHandle(askId);
        ledger.resolveAsk(askId, { status: "STALE" });
        throw new A2AError("ask_stale", `cannot reply while task is ${task.state}`);
      }

      const driver = getDriver(task.driver);

      if (ask.live) {
        const handle = clearLiveAskHandle(askId);
        if (!handle) {
          ledger.resolveAsk(askId, { status: "STALE" });
          throw new A2AError("ask_stale", `live ask ${askId} connection is no longer active`);
        }
        ledger.resolveAsk(askId, { status: "SENDING", reply_digest: replyDigest });
        try {
          await driver.resolvePendingRequest({
            taskId,
            requestRef: handle.requestRef,
            kind: ask.kind,
            reply: typedReply,
          });
        } catch (err) {
          refreshInputState(taskId);
          throw new A2AError("ask_delivery_unknown", String(err.message || err));
        }
        const ack = { task_id: taskId, ask_id: askId, kind: ask.kind, accepted: true, resumed: "same_turn" };
        ledger.resolveAsk(askId, {
          status: "ANSWERED",
          reply_digest: replyDigest,
          reply_ack_json: JSON.stringify(ack),
        });
        refreshInputState(taskId);
        ledger.appendEvent(taskId, "ask/answered", { ask_id: askId, kind: ask.kind, live: true });
        wakeTask(taskId);
        return ack;
      }

      // Turn-end synthetic ask (live: false) -> resume same threadId with new turn
      ledger.resolveAsk(askId, { status: "SENDING", reply_digest: replyDigest });
      ledger.patchTask(taskId, { state: "STARTING" });
      try {
        const ensured = await driver.ensureSession({
          sessionKey: task.session_key,
          existingSessionId: task.native_session_id,
          cwd: task.cwd,
          options: {
            model: task.model,
            effort: task.effort,
            sandbox: task.sandbox,
            approvalPolicy: task.approval_policy,
          },
        });
        const ack = { task_id: taskId, ask_id: askId, kind: ask.kind, accepted: true, resumed: "next_turn" };
        if (ensured.nativeSessionId !== task.native_session_id) {
          throw new A2AError("thread_mismatch", "cannot resume the original Codex thread");
        }
        if (ledger.getTask(taskId).state === "CANCEL_REQUESTED") {
          await finalizeTask(taskId, "CANCELED", { error_reason: "canceled_before_turn" });
          throw new A2AError("ask_stale", "task canceled before follow-up turn");
        }
        const started = await driver.startTurn({
          taskId,
          nativeSessionId: ensured.nativeSessionId,
          instruction: `Coordinator/user reply to your pending questions:\n${typedReply.text}`,
          context: "",
          cwd: task.cwd,
          options: {
            model: task.model,
            effort: task.effort,
            sandbox: task.sandbox,
            approvalPolicy: task.approval_policy,
          },
          emit: makeDriverEmitter(taskId, driver),
        });
        const cur = ledger.getTask(taskId);
        if (cur.state === "CANCEL_REQUESTED" && started.nativeTurnId && !cur.active_turn_id) {
          ledger.patchTask(taskId, { active_turn_id: started.nativeTurnId });
          await driver.interruptTurn({ taskId, nativeSessionId: ensured.nativeSessionId, nativeTurnId: started.nativeTurnId });
        } else if (cur.state === "STARTING") {
          ledger.patchTask(taskId, { state: "WORKING", active_turn_id: started.nativeTurnId || "" });
        }
        ledger.resolveAsk(askId, {
          status: "ANSWERED",
          reply_digest: replyDigest,
          reply_ack_json: JSON.stringify(ack),
        });
        ledger.appendEvent(taskId, "ask/answered", { ask_id: askId, kind: ask.kind, live: false });

        wakeTask(taskId);
        return ack;
      } catch (err) {
        await finalizeTask(taskId, "FAILED", { error_reason: String(err.message || err) });
        throw err;
      }
    },

    async taskCancel(params = {}) {
      const taskId = String(params.task_id ?? "").trim();
      const task = ledger.getTask(taskId);
      if (!task) throw new A2AError("task_not_found", taskId);
      if (isTerminalState(task.state) || finalizing.has(taskId)) {
        return { task_id: taskId, state: task.state, cancel: finalizing.has(taskId) ? "settling" : "already_terminal" };
      }
      if (task.state === "INPUT_REQUIRED" && !task.active_turn_id) {
        await finalizeTask(taskId, "CANCELED", { error_reason: "canceled_while_waiting_for_input" });
        return { task_id: taskId, state: "CANCELED", cancel_accepted: true };
      }
      if (task.state === "QUEUED") {
        await finalizeTask(taskId, "CANCELED", { error_reason: "canceled_from_queue" });
        return { task_id: taskId, state: "CANCELED", cancel: "dropped_from_queue" };
      }

      closeOpenAsksForTask(taskId, "CANCELED");
      ledger.patchTask(taskId, { state: "CANCEL_REQUESTED" });
      ledger.appendEvent(taskId, "task/cancel_requested", {});
      wakeTask(taskId);

      const driver = getDriver(task.driver);
      if (!task.active_turn_id && task.state === "STARTING") {
        return { task_id: taskId, state: "CANCEL_REQUESTED", cancel_accepted: true };
      }
      const res = await driver.interruptTurn({
        taskId,
        nativeSessionId: task.native_session_id,
        nativeTurnId: task.active_turn_id,
      });
      return {
        task_id: taskId,
        state: ledger.getTask(taskId)?.state || "CANCEL_REQUESTED",
        cancel_accepted: Boolean(res?.accepted),
      };
    },

    async taskList(params = {}) {
      const limit = Math.min(Math.max(Number(params.limit ?? 30), 1), 200);
      return {
        tasks: ledger.listTasks(limit).map((t) => ({
          task_id: t.task_id,
          driver: t.driver,
          state: t.state,
          revision: t.revision,
          cwd: t.cwd,
          session_key: t.session_key || null,
          native_session_id: t.native_session_id || null,
          model: t.model || null,
          effort: t.effort || null,
          created_at: t.created_at,
          updated_at: t.updated_at,
        })),
      };
    },

    async reconcileOnBoot() {
      let reconciled = 0;
      for (const task of ledger.listNonTerminalTasks()) {
        try {
          const { workspaceKey } = validateWorkspaceCwd(task.cwd);
          if (workspaceKey !== task.workspace_key) ledger.patchTask(task.task_id, { workspace_key: workspaceKey });
        } catch (err) {
          closeOpenAsksForTask(task.task_id, "STALE");
          ledger.patchTask(task.task_id, { state: "FAILED", active_turn_id: "", terminal_at: Date.now(), error_reason: String(err.message || err) });
          reconciled++;
          continue;
        }
        if (task.state === "QUEUED") continue;
        // Turn-end INPUT_REQUIRED (live: false) survives daemon restarts cleanly
        const openAsks = ledger.listOpenAsks(task.task_id);
        if (task.state === "INPUT_REQUIRED" && openAsks.some((a) => !a.live)) {
          continue;
        }
        for (const a of openAsks) {
          ledger.resolveAsk(a.ask_id, { status: "STALE" });
        }
        const postStatus = await captureWorkspaceStatus(task.cwd);
        let observedTurn = null;
        try {
          const driver = getDriver(task.driver);
          observedTurn = await driver.inspectTurn?.({
            nativeSessionId: task.native_session_id, nativeTurnId: task.active_turn_id,
          }) ?? null;
        } catch (error) {
          logger.warn?.(String(error.message || error));
        }
        ledger.patchTask(task.task_id, {
          state: "FAILED",
          active_turn_id: "",
          error_reason: "daemon_restarted",
          terminal_at: Date.now(),
          post_status_json: JSON.stringify(postStatus),
        });
        ledger.appendEvent(task.task_id, "task/reconciled_failed", { reason: "daemon_restarted", observed_turn: observedTurn });
        reconciled++;
      }
      await pumpQueue();
      return reconciled;
    },

    async shutdown() {
      clearTimeout(quotaRetry);
      for (const askId of [...liveAsks.keys()]) {
        clearLiveAskHandle(askId);
      }
      for (const driver of drivers.values()) {
        if (typeof driver.shutdown === "function") {
          await driver.shutdown().catch(() => {});
        }
      }
    },
  };
}
