import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { A2AError } from "../core/constants.mjs";
import { coordinatorAskEvent, createCoordinatorMcp } from "./coordinator-mcp.mjs";
import { createStdioRpc } from "./stdio-rpc.mjs";
import { isolatedWorkerEnv } from "./worker-env.mjs";
import { parseStructuredTurn, structuredTurnPrompt } from "./structured-turn.mjs";

/** Check the managed installation on each connection so reconnects can use PATH after a relocation. */
function resolveBinary(config) {
  const local = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe");
  return config.antigravity?.bin || process.env.A2A_ANTIGRAVITY_BIN || (local && existsSync(local) ? local : "agy");
}

const notImplemented = (error) => error.details?.code === -32601;
const configOption = (state, ids, category) => state.configOptions?.find((item) =>
  ids.includes(item.id) || (category && item.category === category));
const choices = (option) => (option?.options ?? []).flatMap((item) => item.options ?? [item]);

function catalog(state, identity) {
  const modelOption = configOption(state, ["model"], "model");
  const effortOption = configOption(state, ["thought_level"], "thought_level");
  const effort = effortOption?.currentValue ?? null;
  const efforts = choices(effortOption).map((item) => item.value);
  const model = modelOption?.currentValue ?? state.models?.currentModelId ?? null;
  // agy exposes effort-suffixed aliases in the legacy list and canonical IDs
  // in configOptions. Dispatch uses the canonical selector and a separate effort.
  const selectableModels = choices(modelOption);
  const models = selectableModels.length ? selectableModels :
    state.models?.availableModels ?? (Array.isArray(state.models) ? state.models : []);
  return {
    ok: true,
    authOk: true,
    transport: "acp",
    version: identity.agentInfo?.version ?? null,
    tier: state._meta?.antigravity?.tier ?? identity._meta?.antigravity?.tier ??
      identity.agentCapabilities?._meta?.antigravity?.tier ?? null,
    model,
    effort,
    models: models.map((entry) => ({
      ...entry,
      id: entry.modelId ?? entry.id ?? entry.value,
      displayName: entry.name ?? entry.displayName ?? entry.modelId ?? entry.value,
      isDefault: (entry.modelId ?? entry.id ?? entry.value) === model,
      defaultReasoningEffort: effort,
      supportedReasoningEfforts: efforts,
    })).filter((entry) => entry.id),
    modes: state.modes ?? null,
    configOptions: state.configOptions ?? [],
  };
}

// Only ACP tool identity can authorize the internal callback. Tool titles and
// arbitrary tool inputs are display data and cannot grant workspace access.
function isCoordinatorTool(tool) {
  const meta = tool._meta?.antigravity ?? tool._meta ?? {};
  const name = meta.toolName ?? tool.toolName ?? tool.name;
  const server = meta.serverName ?? meta.mcpServerName ?? tool.serverName ?? tool.mcpServerName;
  const dispatcher = name === "call_mcp_tool" ? tool.rawInput : null;
  return (server === "a2a_coordinator" && name === "ask_coordinator") ||
    name === "mcp_a2a_coordinator_ask_coordinator" ||
    name === "mcp__a2a_coordinator__ask_coordinator" ||
    (dispatcher?.ServerName === "a2a_coordinator" && dispatcher.ToolName === "ask_coordinator");
}

export function createAntigravityDriver({ config, logger = console, spawnProcess = spawn }) {
  const sessions = new Map();
  const connections = new Set();
  const active = new Map();
  const completions = new Set();
  let closed = false;

  function emit(entry, event) {
    void Promise.resolve(entry.emit(event)).catch((error) => logger.warn?.(error.message));
  }

  function createSessionCoordinator(connection) {
    return createCoordinatorMcp({
      onAsk({ id, args, reply, onClose }) {
        const entry = connection.turn;
        if (!entry || entry.interrupted) return false;
        onClose((replied) => {
          if (!replied) emit(entry, { type: "turn.request_resolved", nativeRequestId: id });
        });
        emit(entry, coordinatorAskEvent({
          nativeSessionId: connection.sessionId,
          turnId: entry.turnId,
          nativeRequestId: id,
          requestRef: { entry, reply },
        }, args));
        return true;
      },
    });
  }

  function onMessage(connection, { id, method, params = {} }) {
    const entry = connection.turn;
    const sameSession = params.sessionId === connection.sessionId;
    if (method === "session/update" && sameSession) {
      const update = params.update ?? {};
      if (update.sessionUpdate === "config_option_update") connection.state.configOptions = update.configOptions;
      if (!entry) return;
      const progress = { type: "turn.progress", turnId: entry.turnId };
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        progress.deltaText = update.content.text;
        entry.text = (entry.text + progress.deltaText).slice(-128_000);
      } else if (update.sessionUpdate === "usage_update") {
        entry.tokenUsage = progress.tokenUsage = update;
      } else if (["tool_call", "tool_call_update"].includes(update.sessionUpdate)) {
        progress.toolCall = update;
        if (update.sessionUpdate === "tool_call") entry.text = "";
      } else return;
      emit(entry, progress);
      return;
    }
    if (id === undefined) return;
    const reply = (outcome) => connection.rpc.send({ id, result: { outcome } });
    if (method !== "session/request_permission") {
      connection.rpc.send({ id, error: { code: -32601, message: "Unsupported ACP client method" } });
      return;
    }
    if (!entry || !sameSession || entry.interrupted) return reply({ outcome: "cancelled" });
    const options = Array.isArray(params.options) ? params.options : [];
    const tool = params.toolCall ?? {};
    const accepted = options.find((option) => option.kind === "allow_once");
    const denied = options.find((option) => option.kind === "reject_once") ??
      options.find((option) => option.kind === "reject_always");
    const select = (option) => reply(option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" });
    if (isCoordinatorTool(tool)) return select(accepted);
    if (entry.approvalPolicy === "never") return select(denied);
    entry.permissions.set(id, { select, accepted, denied });
    const file = Boolean(tool.locations?.length) || ["read", "edit", "delete", "move"].includes(tool.kind);
    emit(entry, {
      type: "turn.pending_request",
      kind: file ? "file_approval" : "command_approval",
      isBlocking: true,
      nativeSessionId: connection.sessionId,
      nativeRequestId: id,
      turnId: entry.turnId,
      requestRef: { entry, id },
      payload: {
        approval: {
          reason: tool.title ?? null,
          tool_name: tool.kind ?? null,
          command: tool.rawInput?.command ?? null,
          locations: tool.locations ?? [],
          available_decisions: [...(accepted ? ["accept"] : []), "decline", "cancel"],
        },
        requires_human: true,
      },
    });
  }

  /** Close the session callback and child together, including concurrent shutdown. */
  async function closeConnection(connection) {
    connection.closing ??= (async () => {
      if (sessions.get(connection.cwd) === connection) sessions.delete(connection.cwd);
      try {
        await connection.coordinator?.close();
      } finally {
        await connection.rpc.close();
        connections.delete(connection);
      }
    })();
    await connection.closing;
  }

  async function connect(cwd, existingSessionId, { probe = false } = {}) {
    if (closed) throw new A2AError("driver_shutdown", "Antigravity driver is closed");
    const connection = { cwd, state: {} };
    const child = spawnProcess(resolveBinary(config), ["acp", "--stdio", "--sandbox"], {
      cwd, env: isolatedWorkerEnv("antigravity"),
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    connection.rpc = createStdioRpc(child, (message) => onMessage(connection, message), logger);
    connections.add(connection);
    try {
      const { rpc } = connection;
      connection.identity = await rpc.call("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "a2a-core", version: "1" },
        clientCapabilities: {},
      });
      if (closed) throw new A2AError("driver_shutdown", "Antigravity driver is closed");
      if (!probe && connection.identity.agentCapabilities?.mcpCapabilities?.http === false) {
        throw new A2AError("agy_http_mcp_unsupported", "Antigravity ACP does not advertise HTTP MCP support");
      }
      const mcpServers = [];
      if (!probe) {
        const token = randomUUID();
        connection.coordinator = createSessionCoordinator(connection);
        const endpoint = await connection.coordinator.open({ token });
        mcpServers.push({ type: "http", name: "a2a_coordinator", url: endpoint.url, headers: [{ name: "Authorization", value: "Bearer " + token }] });
      }
      const params = {
        cwd, mcpServers,
        ...(probe ? {} : { _meta: { antigravity: { eagerMcpServers: ["a2a_coordinator"] } } }),
      };
      if (existingSessionId) {
        connection.sessionId = existingSessionId;
        const resume = connection.identity.agentCapabilities?.loadSession === false ? "session/resume" : "session/load";
        connection.state = await rpc.call(resume, { ...params, sessionId: existingSessionId }).catch((error) => {
          if (resume !== "session/load" || !notImplemented(error)) throw error;
          return rpc.call("session/resume", { ...params, sessionId: existingSessionId });
        }) ?? {};
      } else {
        connection.state = await rpc.call("session/new", params);
        connection.sessionId = connection.state?.sessionId;
      }
      if (!connection.sessionId) throw new A2AError("worker_session_missing", "Antigravity returned no session ID");
      return connection;
    } catch (error) {
      await closeConnection(connection);
      throw error;
    }
  }

  async function configure(connection, options) {
    const { rpc, state, sessionId } = connection;
    async function setOption(option, value) {
      if (option.currentValue === value) return;
      const response = await rpc.call("session/set_config_option", { sessionId, configId: option.id, value });
      if (response?.configOptions) state.configOptions = response.configOptions;
      else option.currentValue = value;
    }
    const mode = options.sandbox === "read-only" ? "plan" : options.approvalPolicy === "never" ? "accept-edits" : "default";
    const modeOption = configOption(state, ["mode"], "mode");
    if (modeOption) await setOption(modeOption, mode);
    else if (state.modes?.currentModeId !== mode) {
      await rpc.call("session/set_mode", { sessionId, modeId: mode });
      if (state.modes) state.modes.currentModeId = mode;
    }
    if (options.model) {
      const model = configOption(state, ["model"], "model");
      const values = choices(model).map((item) => item.value);
      if (values.includes(options.model)) await setOption(model, options.model);
      else if (state.models?.currentModelId !== options.model) {
        await rpc.call("session/set_model", { sessionId, modelId: options.model });
        if (state.models && !Array.isArray(state.models)) state.models.currentModelId = options.model;
      }
    }
    if (options.effort) {
      const effort = configOption(state, ["thought_level"], "thought_level");
      if (effort) await setOption(effort, options.effort);
      else if (!["low", "none"].includes(options.effort)) {
        await rpc.call("session/set_config_option", { sessionId, configId: "thought_level", value: options.effort });
      }
    }
    return { ...options, cwd: connection.cwd, mode };
  }

  async function interrupt(entry) {
    if (entry.interrupted) return;
    entry.interrupted = true;
    if (!entry.dispatched) return;
    for (const { select } of entry.permissions.values()) select();
    entry.permissions.clear();
    entry.connection.rpc.send({ method: "session/cancel", params: { sessionId: entry.connection.sessionId } });
  }

  return {
    name: "antigravity",
    capabilities: {
      midTurnClarification: true, midTurnApproval: true, sessionResume: true,
      turnSteer: false, sharedWorkspace: true, structuredTurnOutcome: true,
    },

    async health() {
      try {
        const result = await this.inspectBState();
        return { ok: true, authOk: true, transport: "acp", version: result.version };
      } catch (error) {
        return { ok: false, authOk: false, transport: "acp", detail: error.message };
      }
    },

    async inspectBState({ cwd = process.cwd(), nativeSessionId } = {}) {
      const current = sessions.get(cwd);
      if (nativeSessionId && current?.sessionId === nativeSessionId && !current.rpc.ended) {
        const details = catalog(current.state, current.identity);
        return { ...details, b_thread: {
          id: nativeSessionId, model: details.model, reasoningEffort: details.effort,
          status: { type: current.turn ? "active" : "idle" }, cwd,
        } };
      }
      const probe = await connect(cwd, nativeSessionId, { probe: true });
      try {
        const details = catalog(probe.state, probe.identity);
        return nativeSessionId ? { ...details, b_thread: {
          id: nativeSessionId, model: details.model, reasoningEffort: details.effort, cwd,
        } } : details;
      } finally {
        await closeConnection(probe);
      }
    },

    async ensureSession({ cwd, existingSessionId, options = {} }) {
      let connection = sessions.get(cwd);
      if (connection?.turn) throw new A2AError("task_busy", "Antigravity already has an active turn in this workspace");
      if (!existingSessionId || connection?.sessionId !== existingSessionId || connection.rpc.ended) {
        if (connection) await closeConnection(connection);
        connection = await connect(cwd, existingSessionId);
        sessions.set(cwd, connection);
      }
      try {
        const effectiveConfig = await configure(connection, options);
        return { nativeSessionId: connection.sessionId, reused: Boolean(existingSessionId), effectiveConfig };
      } catch (error) {
        await closeConnection(connection);
        throw error;
      }
    },

    async startTurn({ taskId, nativeSessionId, cwd, instruction, context, options = {}, emit: relay }) {
      const connection = sessions.get(cwd);
      if (!connection || connection.sessionId !== nativeSessionId || connection.turn) {
        throw new A2AError("worker_session_missing", "Antigravity session is unavailable for this turn");
      }
      const turnId = randomUUID();
      const entry = { connection, turnId, emit: relay, text: "", permissions: new Map(), approvalPolicy: options.approvalPolicy };
      connection.turn = entry;
      active.set(taskId, entry);
      const started = Date.now();
      try { await relay({ type: "turn.started", turnId }); } catch (error) {
        connection.turn = null;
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
            const result = await connection.rpc.call("session/prompt", {
              sessionId: nativeSessionId,
              prompt: [{ type: "text", text: structuredTurnPrompt(instruction, context, "a2a_coordinator.ask_coordinator") }],
            }, 0);
            event = entry.interrupted || result.stopReason === "cancelled" ? { status: "interrupted" } :
              parseStructuredTurn(result.structuredOutput ?? result.output ?? entry.text, { nativeSessionId, tokenUsage: entry.tokenUsage });
          }
        } catch (error) {
          event = entry.interrupted ? { status: "interrupted" } : { status: "failed", error: error.message };
        } finally {
          connection.turn = null;
          active.delete(taskId);
        }
        await relay({ type: "turn.completed", turnId, durationMs: Date.now() - started, ...event });
      })().catch((error) => logger.warn?.(error.message));
      completions.add(completion);
      void completion.finally(() => completions.delete(completion));
      return { nativeTurnId: turnId };
    },

    async resolvePendingRequest({ taskId, requestRef, reply }) {
      const entry = active.get(taskId);
      if (!entry || entry !== requestRef?.entry || entry.interrupted) {
        throw new A2AError("ask_stale", "The Antigravity request is no longer live");
      }
      if (requestRef.reply) return requestRef.reply(reply);
      const permission = entry.permissions.get(requestRef.id);
      if (!permission) throw new A2AError("ask_stale", "The Antigravity permission request is no longer live");
      if (reply.decision === "accept" && !permission.accepted) {
        throw new A2AError("approval_unavailable", "ACP did not offer a one-time approval");
      }
      permission.select(reply.decision === "accept" ? permission.accepted :
        reply.decision === "decline" ? permission.denied : undefined);
      entry.permissions.delete(requestRef.id);
    },

    async steerTurn() {
      throw new A2AError("steer_unsupported", "Antigravity ACP does not support turn steering");
    },

    async interruptTurn({ taskId, nativeTurnId }) {
      const entry = active.get(taskId);
      if (!entry || (nativeTurnId && nativeTurnId !== entry.turnId)) return { accepted: false };
      await interrupt(entry);
      return { accepted: true };
    },

    async releaseIdleSession({ nativeSessionId }) {
      const connection = [...sessions.values()].find((item) => item.sessionId === nativeSessionId && !item.turn);
      if (connection) await closeConnection(connection);
    },

    async shutdown() {
      closed = true;
      await Promise.allSettled([...active.values()].map(interrupt));
      await Promise.allSettled([...connections].map(closeConnection));
      await Promise.allSettled(completions);
    },
  };
}
