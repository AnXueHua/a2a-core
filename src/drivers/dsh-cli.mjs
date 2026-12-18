import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { A2AError } from "../core/constants.mjs";
import { createStdioRpc } from "./stdio-rpc.mjs";
import { isolatedWorkerEnv } from "./worker-env.mjs";
import { parseStructuredTurn, structuredTurnPrompt } from "./structured-turn.mjs";

const worker = new URL("../dsh/a2a-dsh-worker.mjs", import.meta.url).href;

/** Discover the current CLI shim and its matching Electron runtime on each launch. */
function invocation(config) {
  const requested = config.dsh?.bin || process.env.A2A_DSH_BIN || "dsh";
  if (process.platform !== "win32") return [requested, []];
  const names = path.extname(requested) ? [requested] : [requested + ".exe", requested + ".cmd"];
  const searchPaths = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidates = names.flatMap((name) => /[\/\\]/.test(name)
    ? [path.resolve(name)]
    : searchPaths.map((dir) => path.resolve(dir, name)));
  if (requested === "dsh") candidates.push("D:\\deepseek-harness\\resources\\runtime\\cli\\bin\\dsh.cmd");

  let brokenPackage = false;
  for (const bin of candidates) {
    if (!existsSync(bin)) continue;
    const isShim = /\.(?:cmd|bat)$/i.test(bin);
    if (!isShim && !/(?:^|[\/\\])DeepSeek Harness\.exe$/i.test(bin)) return [bin, []];
    // The packaged shim and Electron runtime must come from the same installed tree.
    const root = isShim ? path.resolve(path.dirname(bin), "../../../..") : path.dirname(bin);
    const runtime = path.join(root, "DeepSeek Harness.exe");
    const asar = path.join(root, "resources", "app.asar");
    if (existsSync(runtime) && existsSync(asar)) {
      const script = path.join(asar, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
      return [runtime, ["--expose-internals", script]];
    }
    brokenPackage = true;
  }
  if (brokenPackage) {
    throw new A2AError("dsh_runtime_not_found", "Point dsh.bin to the packaged dsh.cmd or DeepSeek Harness.exe");
  }
  return [requested, []];
}

export function createDshCliDriver({ config, logger = console, spawnProcess = spawn }) {
  const sessions = new Map();
  const connections = new Set();
  const active = new Map();
  const completions = new Set();
  let closed = false;

  async function onMessage(connection, { id, method, params = {} }) {
    const entry = connection.turn;
    if (method === "turn/progress" && entry && params.turnId === entry.turnId) {
      await entry.emit({ type: "turn.progress", turnId: entry.turnId, deltaText: params.message, tokenUsage: params.tokenUsage });
      return;
    }
    if (method === "server/request_resolved" && entry && params.sessionId === connection.sessionId &&
        params.turnId === entry.turnId && entry.pending.delete(params.id)) {
      await entry.emit({ type: "turn.request_resolved", nativeRequestId: params.id });
      return;
    }
    if (id === undefined) return;
    const approval = method === "approval/request";
    if (!approval && method !== "user-questions/request") {
      connection.rpc.send({ id, error: { code: -32601, message: "Unsupported DSH worker request" } });
      return;
    }
    const questions = params.questions ?? [];
    if (!entry || entry.interrupted || params.sessionId !== connection.sessionId || params.turnId !== entry.turnId) {
      await connection.rpc.call("server/reply", { id, result: approval ? "cancelled" : { answers: [] } });
      return;
    }
    entry.pending.set(id, { approval, questions });
    await entry.emit({
      type: "turn.pending_request",
      kind: approval ? "command_approval" : "clarification",
      isBlocking: true,
      nativeSessionId: connection.sessionId,
      nativeRequestId: id,
      turnId: entry.turnId,
      requestRef: { entry, id },
      payload: approval ? {
        approval: { reason: params.reason, tool_name: params.tool_name, call_id: params.call_id,
          available_decisions: ["accept", "decline", "cancel"] },
        requires_human: true,
      } : { questions },
    });
  }

  async function createConnection(cwd) {
    if (closed) throw new A2AError("driver_shutdown", "DSH CLI driver is closed");
    const [bin, launch] = invocation(config);
    const dataDir = path.resolve(config.dataDir);
    await mkdir(dataDir, { recursive: true });
    const directory = await mkdtemp(path.join(dataDir, "dsh-worker-"));
    const overlay = path.join(directory, "worker.patch.yml");
    const cleanup = async () => {
      await unlink(overlay).catch(() => {});
      await rmdir(directory).catch(() => {});
    };
    const connection = { cwd, cleanup };
    try {
      await writeFile(overlay, JSON.stringify([
        { id: "headless-runner", disabled: true },
        { insert: [{ id: "a2a-dsh-worker", name: worker }] },
      ]));
      if (closed) throw new A2AError("driver_shutdown", "DSH CLI driver is closed");
      const child = spawnProcess(bin, [...launch, "--profile", config.dsh?.profile || "headless", "--patch", overlay], {
        cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
        env: isolatedWorkerEnv("dsh", {
          ...(launch.length ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
          DSH_HOME: config.dsh?.home || process.env.DSH_HOME || path.join(dataDir, "dsh"),
          DSH_TELEMETRY_DISABLED: "1",
        }),
      });
      connection.rpc = createStdioRpc(child, (message) => onMessage(connection, message), logger);
      connections.add(connection);
      connection.identity = await connection.rpc.call("initialize");
      if (connection.identity?.ok === false) throw new A2AError("dsh_unavailable", connection.identity.detail || "DSH runtime is unavailable");
      return connection;
    } catch (error) {
      await closeConnection(connection);
      throw error;
    }
  }

  async function closeConnection(connection) {
    connection.closing ??= (async () => {
      if (sessions.get(connection.cwd) === connection) sessions.delete(connection.cwd);
      try {
        await connection.rpc?.close();
      } finally {
        await connection.cleanup();
        connections.delete(connection);
      }
    })();
    await connection.closing;
  }

  async function inspect(cwd) {
    const connection = await createConnection(cwd);
    try {
      const result = await connection.rpc.call("models/list");
      return { ...connection.identity, ...result, transport: "cli" };
    } finally {
      await closeConnection(connection);
    }
  }

  return {
    name: "dsh",
    capabilities: {
      midTurnApproval: true, midTurnClarification: true, sessionResume: true,
      turnSteer: true, sharedWorkspace: true, structuredTurnOutcome: true,
    },

    async health() {
      try {
        const identity = await inspect(process.cwd());
        return { ok: true, authOk: identity.authOk, transport: "cli", version: identity.version };
      } catch (error) {
        return { ok: false, authOk: false, transport: "cli", detail: error.message };
      }
    },

    async inspectBState({ cwd = process.cwd(), nativeSessionId } = {}) {
      const connection = sessions.get(cwd);
      if (nativeSessionId && connection?.sessionId === nativeSessionId && !connection.rpc.ended) {
        const catalog = await connection.rpc.call("models/list");
        return { ...connection.identity, ...catalog, transport: "cli", b_thread: {
          id: nativeSessionId, model: connection.effectiveConfig.model, reasoningEffort: connection.effectiveConfig.effort,
          status: { type: connection.turn ? "active" : "idle" }, cwd,
        } };
      }
      return inspect(cwd);
    },

    async ensureSession({ cwd, existingSessionId, options = {} }) {
      const previous = sessions.get(cwd);
      if (previous?.turn) throw new A2AError("task_busy", "DSH already has an active turn in this workspace");
      if (previous) await closeConnection(previous);
      const connection = await createConnection(cwd);
      try {
        const sandbox = options.sandbox || "workspace-write";
        if (!["read-only", "workspace-write"].includes(sandbox)) throw new A2AError("dsh_unsupported_sandbox", "DSH CLI supports read-only and workspace-write");
        const approvalPolicy = options.approvalPolicy === "never" ? "never" : "ask";
        const result = await connection.rpc.call(existingSessionId ? "session/resume" : "session/start", {
          cwd, sessionId: existingSessionId || undefined, ...options, sandbox, approvalPolicy,
        });
        if (!result?.sessionId || (existingSessionId && result.sessionId !== existingSessionId)) {
          throw new A2AError("worker_session_missing", "DSH returned no matching session ID");
        }
        connection.sessionId = result.sessionId;
        connection.effectiveConfig = result.effectiveConfig ?? { ...options, cwd, sandbox, approvalPolicy };
        sessions.set(cwd, connection);
        return { nativeSessionId: connection.sessionId, reused: Boolean(existingSessionId), effectiveConfig: connection.effectiveConfig };
      } catch (error) {
        await closeConnection(connection);
        throw error;
      }
    },

    async startTurn({ taskId, nativeSessionId, cwd, instruction, context, emit }) {
      const connection = sessions.get(cwd);
      if (!connection || connection.sessionId !== nativeSessionId || connection.turn) throw new A2AError("worker_session_missing", "DSH session is unavailable for this turn");
      const turnId = randomUUID();
      const entry = { connection, turnId, emit, pending: new Map() };
      connection.turn = entry;
      active.set(taskId, entry);
      const started = Date.now();
      try { await emit({ type: "turn.started", turnId }); } catch (error) {
        active.delete(taskId);
        await closeConnection(connection);
        throw error;
      }
      const completion = (async () => {
        let event;
        try {
          if (entry.interrupted) event = { status: "interrupted" };
          else {
            entry.dispatched = true;
            const result = await connection.rpc.call("turn/start", {
              sessionId: nativeSessionId, turnId,
              prompt: structuredTurnPrompt(instruction, context, "ask_user_question"),
            }, 0);
            if (entry.interrupted || result.status === "interrupted") event = { status: "interrupted" };
            else if (result.status === "failed") event = { status: "failed", error: result.error };
            else event = parseStructuredTurn(result.output ?? result, { nativeSessionId, tokenUsage: result.tokenUsage });
          }
        } catch (error) {
          event = entry.interrupted ? { status: "interrupted" } : { status: "failed", error: error.message };
        }
        active.delete(taskId);
        await closeConnection(connection);
        await emit({ type: "turn.completed", turnId, durationMs: Date.now() - started, ...event });
      })().catch((error) => logger.warn?.(error.message));
      completions.add(completion);
      void completion.finally(() => completions.delete(completion));
      return { nativeTurnId: turnId };
    },

    async resolvePendingRequest({ taskId, requestRef, reply }) {
      const entry = active.get(taskId);
      const request = entry?.pending.get(requestRef?.id);
      if (!request || entry !== requestRef.entry || entry.interrupted) throw new A2AError("ask_stale", "The DSH CLI request is no longer live");
      const result = request.approval ? ({
        accept: "allowed-once", acceptForSession: "allowed-once", decline: "rejected", cancel: "cancelled",
      })[reply.decision] : {
        answers: request.questions.map((question) => {
          const values = reply.answers?.[question.id]?.answers ?? [];
          const labels = (question.options ?? []).map((option) => typeof option === "string" ? option : option.label);
          const selected = values.filter((value) => labels.includes(value));
          const custom = values.filter((value) => !labels.includes(value)).join("\n");
          return { id: question.id, selected, ...(custom ? { custom } : {}) };
        }),
      };
      if (!result) throw new A2AError("invalid_decision", "Invalid DSH approval decision");
      await entry.connection.rpc.call("server/reply", { id: requestRef.id, result });
      entry.pending.delete(requestRef.id);
    },

    async steerTurn({ taskId, expectedTurnId, instruction }) {
      const entry = active.get(taskId);
      if (!entry || entry.turnId !== expectedTurnId || entry.interrupted) {
        throw new A2AError("turn_stale", "The DSH turn is no longer steerable");
      }
      return entry.connection.rpc.call("turn/steer", {
        sessionId: entry.connection.sessionId, turnId: entry.turnId, text: instruction,
      });
    },

    async interruptTurn({ taskId, nativeTurnId }) {
      const entry = active.get(taskId);
      if (!entry || (nativeTurnId && nativeTurnId !== entry.turnId)) return { accepted: false };
      if (!entry.dispatched) {
        entry.interrupted = true;
        return { accepted: true };
      }
      const request = entry.connection.rpc.call("turn/interrupt", { sessionId: entry.connection.sessionId, turnId: entry.turnId });
      const result = await request;
      entry.interrupted = result.accepted === true;
      return result;
    },

    async releaseIdleSession({ nativeSessionId }) {
      const connection = [...sessions.values()].find((item) => item.sessionId === nativeSessionId && !item.turn);
      if (connection) await closeConnection(connection);
    },

    async shutdown() {
      closed = true;
      await Promise.allSettled([...connections].map(closeConnection));
      await Promise.allSettled(completions);
    },
  };
}
