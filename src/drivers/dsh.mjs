import crypto from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { A2AError } from "../core/constants.mjs";

const ROUTE = "/integrations/dsh-a2a";
const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELED", "REJECTED"]);

export function createDshDriver({ config, logger = console }) {
  const portFile = config.dsh?.portFile || process.env.A2A_DSH_PORT_FILE;
  const tokenFile = config.dsh?.tokenFile || process.env.A2A_DSH_TOKEN_FILE;
  const active = new Map();
  const shutdown = new AbortController();
  let card;

  async function rpc(method, params = {}, timeoutMs = 30_000, signal = shutdown.signal) {
    if (!portFile || !tokenFile) {
      throw new A2AError("dsh_not_configured", "Configure DSH portFile and tokenFile for the running dsh-a2a desktop plugin");
    }
    const rawPort = (await readFile(portFile, "utf8")).trim();
    const port = Number(rawPort);
    if (!/^[0-9]{1,5}$/.test(rawPort) || port < 1 || port > 65_535) {
      throw new A2AError("invalid_dsh_port", "DSH port file did not contain a valid loopback port");
    }
    const token = (await readFile(tokenFile, "utf8")).trim();
    if (!token) throw new A2AError("invalid_dsh_token", "DSH token file is empty");
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const url = "http://127.0.0.1:" + port + ROUTE;
    const health = await fetch(url + "/health", { redirect: "error", signal: requestSignal });
    if (!health.ok || (await health.json())?.plugin !== "dsh-a2a") {
      throw new A2AError("dsh_identity_mismatch", "The configured port did not identify itself as dsh-a2a");
    }
    const response = await fetch(url + "/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ method, params }),
      redirect: "error",
      signal: requestSignal,
    });
    const payload = await response.json();
    if (!response.ok || !Object.hasOwn(payload, "result")) {
      throw new A2AError("dsh_" + (payload.error || "rpc_failed"), payload.message || "DSH rejected " + method);
    }
    return payload.result;
  }

  async function probe() {
    card = undefined;
    const result = await rpc("dsh.card", {}, 5_000);
    if (result.name !== "dsh-a2a" || result.host !== "dsh-desktop") {
      throw new A2AError("dsh_identity_mismatch", "Unexpected authenticated DSH capability response");
    }
    const worker = result.worker;
    if (worker?.permission_preset !== "workspace-write" || !worker.workspace?.path ||
        !(worker.approval_policy === "never" || (worker.approval_policy === "ask" && worker.answerer?.approvals))) {
      throw new A2AError("dsh_unsafe_worker", "Configure the DSH bridge for an explicit workspace, workspace-write, and either never or ask with its approval answerer enabled");
    }
    card = result;
    return result;
  }

  async function verifyWorkspace(cwd) {
    const result = await probe();
    const [actual, expected] = await Promise.all([realpath(result.worker.workspace.path), realpath(cwd)]);
    const key = (value) => process.platform === "win32" ? value.toLowerCase() : value;
    if (key(actual) !== key(expected)) {
      throw new A2AError("dsh_workspace_mismatch", "Task cwd must match the workspace configured in the DSH desktop plugin");
    }
    return result;
  }

  async function follow(entry) {
    let ask;
    const started = Date.now();
    try {
      while (!shutdown.signal.aborted) {
        const status = await rpc("dsh.task.get", { task_id: entry.remoteTaskId }, 10_000).catch(() => {
          if (!entry.unreachable && !shutdown.signal.aborted) {
            logger.warn?.("Cannot read the active DSH task. Keeping its worktree reserved until the bridge reports a terminal state.");
          }
          entry.unreachable = true;
          return null;
        });
        if (status) {
          entry.unreachable = false;
          const pending = status.state === "INPUT_REQUIRED" ? status.pending_input : null;
          if (pending && !pending.live && !entry.interruptRequested) {
            entry.needsHuman = true;
            await rpc("dsh.task.cancel", { task_id: entry.remoteTaskId }).then(() => {
              entry.interruptRequested = true;
            }).catch(() => {});
          }
          const nextAsk = pending?.live ? JSON.stringify([pending.kind, pending.asked_at, pending.call_id, pending.questions]) : null;
          if (ask && ask.id !== nextAsk) {
            if (!ask.approval && !ask.answered && status.state !== "CANCELED") entry.needsHuman = true;
            await entry.emit({ type: "turn.request_resolved", nativeRequestId: ask.id });
            entry.ask = ask = undefined;
          }
          if (TERMINAL.has(status.state)) {
            await entry.emit({
              type: "turn.completed",
              status: status.state === "CANCELED" ? "interrupted" :
                status.state === "COMPLETED" && !entry.needsHuman ? "completed" : "failed",
              lastMessage: typeof status.result_summary === "string" ? status.result_summary : JSON.stringify(status.result_summary ?? {}),
              error: entry.needsHuman ? "dsh_unanswered_clarification" : status.error_reason ?? undefined,
              durationMs: Date.now() - started,
            });
            return;
          }
          if (nextAsk && !ask) {
            const approval = pending.kind === "approval";
            const questions = Array.isArray(pending.questions) ? pending.questions : [];
            entry.ask = ask = { id: nextAsk, approval, questions };
            await entry.emit({
              type: "turn.pending_request",
              kind: approval ? "command_approval" : "clarification",
              isBlocking: true,
              nativeSessionId: entry.sessionId,
              nativeRequestId: ask.id,
              turnId: entry.remoteTaskId,
              requestRef: { taskId: entry.taskId, askId: ask.id },
              payload: approval ? {
                approval: { reason: pending.reason ?? null, tool_name: pending.tool_name ?? null, available_decisions: ["decline", "cancel"] },
                requires_human: true,
              } : {
                questions,
              },
            });
          }
        }
        await delay(1_000, undefined, { signal: shutdown.signal });
      }
    } catch (error) {
      if (!shutdown.signal.aborted) {
        await entry.emit({ type: "turn.completed", status: "failed", error: error.code || "dsh_connection_lost" });
        logger.warn?.("DSH worker status is unavailable; inspect the DSH bridge before submitting again.");
      }
    } finally {
      active.delete(entry.taskId);
    }
  }

  return {
    name: "dsh",
    capabilities: {
      get midTurnClarification() { return Boolean(card?.worker?.answerer?.clarifications); },
      get midTurnApproval() { return Boolean(card?.worker?.answerer?.approvals); },
      sessionResume: true,
      turnSteer: false,
      sharedWorkspace: true,
    },

    async health() {
      try {
        const result = await probe();
        return { ok: true, authOk: true, version: result.version };
      } catch (error) {
        return { ok: false, authOk: false, detail: error.message };
      }
    },

    async ensureSession({ existingSessionId, cwd, options }) {
      await verifyWorkspace(cwd);
      if (options?.sandbox && options.sandbox !== "workspace-write") {
        throw new A2AError("dsh_unsupported_sandbox", "The DSH desktop plugin uses a fixed workspace-write sandbox");
      }
      if (options?.approvalPolicy === "never" && card.worker.approval_policy !== "never") {
        throw new A2AError("dsh_approval_mismatch", "The DSH desktop plugin is configured to ask for approvals");
      }
      return {
        nativeSessionId: existingSessionId || "a2a-" + crypto.randomUUID(),
        reused: Boolean(existingSessionId),
        effectiveConfig: { cwd, sandbox: "workspace-write", approvalPolicy: card.worker.approval_policy },
      };
    },

    async startTurn({ taskId, nativeSessionId, instruction, context, cwd, emit }) {
      await verifyWorkspace(cwd);
      const submission = await rpc("dsh.task.send", {
        instruction,
        context: [context, "If a coordinator question expires without an answer, stop and report the unresolved requirement."].filter(Boolean).join("\n\n"),
        session_key: nativeSessionId,
        idempotency_key: "a2a-" + taskId,
      }, 60_000);
      if (!submission.task_id || submission.digest_match === false) {
        throw new A2AError("dsh_submission_conflict", "DSH did not accept the requested task digest");
      }
      const entry = { taskId, sessionId: nativeSessionId, remoteTaskId: submission.task_id, emit };
      active.set(taskId, entry);
      await emit({ type: "turn.started", turnId: submission.task_id });
      void follow(entry).catch((error) => logger.warn?.("Failed to record DSH status: " + error.message));
      return { nativeTurnId: submission.task_id };
    },

    async resolvePendingRequest({ taskId, requestRef, reply }) {
      const entry = active.get(taskId);
      if (!entry || requestRef?.taskId !== taskId || entry.ask?.id !== requestRef.askId) {
        throw new A2AError("ask_stale", "The DSH request is no longer live");
      }
      let params;
      const ask = entry.ask;
      if (ask.approval) {
        if (!["decline", "cancel"].includes(reply.decision)) {
          throw new A2AError("dsh_approval_denied", "The legacy bridge does not expose enough scope to approve escalation");
        }
        params = { text: "reject" };
      } else {
        params = { answers: ask.questions.map((question) => {
          const values = reply.answers?.[question.id]?.answers ?? [];
          const options = question.options ?? [];
          const selected = values.filter((value) => options.includes(value));
          const custom = values.filter((value) => !options.includes(value)).join("\n");
          return { id: question.id, selected, ...(custom ? { custom } : {}) };
        }) };
      }
      const result = await rpc("dsh.task.reply", { task_id: entry.remoteTaskId, ...params });
      if (!result.accepted) throw new A2AError("dsh_reply_not_accepted", "DSH did not accept the answer");
      ask.answered = true;
      if (reply.timedOut) entry.needsHuman = true;
    },

    async steerTurn() {
      throw new A2AError("steer_unsupported", "The DSH desktop bridge does not support steering");
    },

    async interruptTurn({ taskId, nativeTurnId }) {
      const turnId = active.get(taskId)?.remoteTaskId;
      if (!turnId || (nativeTurnId && nativeTurnId !== turnId)) return { accepted: false };
      const result = await rpc("dsh.task.cancel", { task_id: turnId });
      return { accepted: result.cancel_accepted === true || result.cancel === "dropped_from_queue" };
    },

    async inspectTurn({ nativeTurnId }) {
      if (!nativeTurnId) return null;
      const result = await rpc("dsh.task.get", { task_id: nativeTurnId }, 5_000);
      return { status: result.state, error: result.error_reason };
    },

    async shutdown() {
      await Promise.allSettled([...active.values()].map((entry) =>
        rpc("dsh.task.cancel", { task_id: entry.remoteTaskId }, 5_000)));
      shutdown.abort();
    },
  };
}
