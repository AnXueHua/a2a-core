import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { A2AError } from "../core/constants.mjs";
import { normalizePathKey } from "../config.mjs";

const ASK_COORDINATOR_TOOL = {
  type: "function",
  name: "ask_coordinator",
  description:
    "Pause this turn and ask the coordinator (Antigravity) / human user a blocking question when specification ambiguity or two valid implementation choices would alter agreed acceptance behavior.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      question: { type: "string", description: "Clear question describing the ambiguity and why it changes acceptance behavior." },
      header: { type: "string", description: "Short topic header (<= 30 chars)." },
      options: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            label: { type: "string" },
            description: { type: "string" },
          },
          required: ["label", "description"],
        },
      },
      allow_other: { type: "boolean" },
    },
    required: ["question"],
  },
};

const TURN_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    outcome: { type: "string", enum: ["done", "needs_input", "blocked"] },
    summary: { type: "string" },
    questions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          question: { type: "string" },
          options: { type: "array", items: { type: "string" } },
        },
        required: ["id", "question", "options"],
      },
    },
    test_runs: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          command: { type: "string" },
          exit_code: { type: "integer" },
          summary: { type: "string" },
        },
        required: ["command", "exit_code", "summary"],
      },
    },
  },
  required: ["outcome", "summary", "questions", "test_runs"],
};

const WORKER_DEVELOPER_INSTRUCTIONS = [
  "You are B-side (Codex), the engineering worker cooperating with A-side (Antigravity) and the human user in this shared repository.",
  "Follow the target repository's AGENTS.md and coding conventions.",
  "Keep package/test caches inside workspace-writable paths (e.g. .a2a-cache) when possible.",
  "If a requirement is genuinely ambiguous or two valid engineering designs would change acceptance behavior, call ask_coordinator (or request_user_input) and wait for the answer rather than guessing.",
  "Do not fabricate test results. Conclude every turn with JSON matching the required outputSchema.",
].join("\n");

export function resolveCodexBinary(configuredPath = "") {
  if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;
  if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) return process.env.CODEX_CLI_PATH;

  const userCfgPath = path.join(os.homedir(), ".codex", "config.toml");
  if (fs.existsSync(userCfgPath)) {
    try {
      const raw = fs.readFileSync(userCfgPath, "utf8");
      const m = /CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/.exec(raw);
      if (m && fs.existsSync(m[1])) return m[1];
    } catch {
      /* ignore */
    }
  }

  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const binRoot = path.join(localApp, "OpenAI", "Codex", "bin");
  if (fs.existsSync(binRoot)) {
    const candidates = [];
    for (const ent of fs.readdirSync(binRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const exe = path.join(binRoot, ent.name, process.platform === "win32" ? "codex.exe" : "codex");
      if (fs.existsSync(exe)) {
        candidates.push({ exe, mtime: fs.statSync(exe).mtimeMs });
      }
    }
    candidates.sort((a, b) => b.mtime - a.mtime);
    if (candidates.length > 0) return candidates[0].exe;
  }

  return process.platform === "win32" ? "codex.exe" : "codex";
}

function toSandboxPolicy(sandbox, cwd) {
  if (sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  return {
    type: "workspaceWrite",
    writableRoots: cwd ? [cwd] : [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

export function createCodexAppServerDriver({ config, logger = console }) {
  const codexCfg = config.codex;
  let proc = null;
  let connGen = 0;
  let nextRpcId = 1;
  let connectPromise = null;
  const pendingRpc = new Map(); // id -> { resolve, reject, timer }
  const activeByThread = new Map(); // threadId -> { taskId, turnId, emit, deltaBuffer, lastAgentMessage, diff, tokenUsage }
  const mcpByThread = new Map(); // threadId -> { [name]: status }
  const threadWarnings = new Map(); // threadId -> string[]
  let supportsDynamicTools = true;

  function buildArgs() {
    const args = ["app-server", "--stdio"];
    if (codexCfg.enableDefaultRequestUserInput) {
      args.push("--enable", "default_mode_request_user_input");
    }
    if (codexCfg.disableHooks) {
      args.push("--disable", "hooks");
    }
    args.push("-c", "notify=[]");
    args.push("-c", 'developer_instructions=""');
    for (const name of codexCfg.disabledMcpServers || []) {
      args.push("-c", `mcp_servers.${name}.enabled=false`);
    }
    return args;
  }

  function writeLine(obj) {
    if (!proc || proc.killed || !proc.stdin.writable) {
      throw new A2AError("driver_disconnected", "codex app-server stdin is not writable");
    }
    proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function rpcCall(method, params, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      const id = nextRpcId++;
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new A2AError("codex_rpc_timeout", `codex app-server RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      try {
        writeLine({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  function sendServerReply(id, result) {
    writeLine({ jsonrpc: "2.0", id, result });
  }

  function sendServerError(id, code, message) {
    writeLine({ jsonrpc: "2.0", id, error: { code, message } });
  }

  function handleNotification(method, params) {
    const threadId = params?.threadId || params?.thread?.id || "";

    if (method === "mcpServer/startupStatus/updated" && threadId) {
      const map = mcpByThread.get(threadId) || {};
      map[params.name] = params.status;
      mcpByThread.set(threadId, map);
      return;
    }

    if (method === "warning" && threadId) {
      const list = threadWarnings.get(threadId) || [];
      list.push(String(params.message || ""));
      threadWarnings.set(threadId, list);
      return;
    }

    const active = threadId ? activeByThread.get(threadId) : null;
    if (!active) return;

    if (method === "turn/started") {
      active.turnId = params?.turn?.id || active.turnId;
      void active.emit({ type: "turn.started", turnId: active.turnId });
      return;
    }
    if (method === "turn/plan/updated") {
      void active.emit({ type: "turn.progress", plan: params?.plan || [] });
      return;
    }
    if (method === "turn/diff/updated") {
      active.diff = params?.diff || "";
      void active.emit({ type: "turn.progress", diff: active.diff });
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      active.tokenUsage = params?.tokenUsage || {};
      void active.emit({ type: "turn.progress", tokenUsage: active.tokenUsage });
      return;
    }
    if (method === "item/agentMessage/delta") {
      const d = String(params?.delta || "");
      active.deltaBuffer += d;
      void active.emit({ type: "turn.progress", deltaText: d });
      return;
    }
    if (method === "item/completed") {
      if (params?.item?.type === "agentMessage" && typeof params.item.text === "string") {
        active.lastAgentMessage = params.item.text;
      }
      return;
    }
    if (method === "serverRequest/resolved") {
      void active.emit({
        type: "turn.request_resolved",
        nativeRequestId: params?.requestId,
        connGen,
      });
      return;
    }
    if (method === "turn/completed") {
      const turn = params?.turn || {};
      const itemMsg = Array.isArray(turn.items)
        ? turn.items.filter((i) => i?.type === "agentMessage" && typeof i.text === "string").at(-1)?.text
        : "";
      const lastMessage = itemMsg || active.lastAgentMessage || active.deltaBuffer || "";
      activeByThread.delete(threadId);
      void active.emit({
        type: "turn.completed",
        status: turn.status || "completed",
        lastMessage,
        diff: active.diff,
        tokenUsage: active.tokenUsage,
        error: turn.error?.message || (turn.error ? JSON.stringify(turn.error) : ""),
      });
    }
  }

  function handleServerRequest(id, method, params) {
    const threadId = params?.threadId || "";
    const active = threadId ? activeByThread.get(threadId) : null;
    if (!active) {
      sendServerError(id, -32001, `no active task for thread ${threadId}`);
      return;
    }

    const base = {
      nativeSessionId: threadId,
      turnId: params?.turnId || active.turnId,
      connGen,
      nativeRequestId: id,
      requestRef: { id, connGen, method },
    };

    if (method === "item/tool/call") {
      if (params?.tool !== "ask_coordinator") {
        sendServerReply(id, {
          contentItems: [{ type: "inputText", text: `unsupported dynamic tool: ${params?.tool}` }],
          success: false,
        });
        return;
      }
      const a = params?.arguments || {};
      const q = {
        id: "ask_coordinator",
        header: String(a.header || "Codex question"),
        question: String(a.question || ""),
        options: Array.isArray(a.options) ? a.options : [],
        allow_other: a.allow_other !== false,
      };
      void active.emit({
        type: "turn.pending_request",
        ...base,
        kind: "ask_coordinator",
        isBlocking: true,
        payload: {
          questions: [q],
          reply_hint: "Call a2a_task_reply(task_id, ask_id, text=...) to answer and resume this turn.",
        },
      });
      return;
    }

    if (method === "item/tool/requestUserInput") {
      void active.emit({
        type: "turn.pending_request",
        ...base,
        kind: "clarification",
        isBlocking: params?.isBlocking !== false,
        payload: {
          questions: Array.isArray(params?.questions) ? params.questions : [],
          auto_resolution_ms: params?.autoResolutionMs ?? null,
          reply_hint: "Call a2a_task_reply(task_id, ask_id, answers=[...]) or text=...",
        },
      });
      return;
    }

    if (method === "item/commandExecution/requestApproval") {
      void active.emit({
        type: "turn.pending_request",
        ...base,
        kind: "command_approval",
        isBlocking: true,
        payload: {
          approval: {
            kind: params?.kind || "command",
            command: params?.command || null,
            cwd: params?.cwd || null,
            reason: params?.reason || null,
            command_actions: params?.commandActions || null,
            available_decisions: params?.availableDecisions || ["accept", "acceptForSession", "decline", "cancel"],
          },
          reply_hint: "Call a2a_task_reply(task_id, ask_id, decision='accept' | 'decline' | 'cancel')",
        },
      });
      return;
    }

    if (method === "item/fileChange/requestApproval") {
      void active.emit({
        type: "turn.pending_request",
        ...base,
        kind: "file_approval",
        isBlocking: true,
        payload: {
          approval: {
            reason: params?.reason || null,
            grant_root: params?.grantRoot || null,
          },
          reply_hint: "Call a2a_task_reply(task_id, ask_id, decision='accept' | 'decline' | 'cancel')",
        },
      });
      return;
    }

    if (method === "item/permissions/requestApproval") {
      void active.emit({
        type: "turn.pending_request",
        ...base,
        kind: "permissions_approval",
        isBlocking: true,
        payload: {
          approval: {
            reason: params?.reason || null,
            cwd: params?.cwd || null,
            permissions: params?.permissions || {},
          },
          reply_hint: "Call a2a_task_reply(task_id, ask_id, permissions=..., scope='turn' | 'session')",
        },
      });
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      void active.emit({
        type: "turn.pending_request",
        ...base,
        kind: "elicitation",
        isBlocking: true,
        payload: {
          elicitation: params,
          reply_hint: "Call a2a_task_reply(task_id, ask_id, decision='accept' | 'decline', answers=...)",
        },
      });
      return;
    }

    sendServerError(id, -32601, `unsupported server request method: ${method}`);
  }

  async function ensureConnected() {
    if (proc && !proc.killed && proc.exitCode === null) return;
    if (connectPromise) return connectPromise;

    connectPromise = (async () => {
      const bin = resolveCodexBinary(codexCfg.bin);
      const args = buildArgs();
      connGen += 1;
      const myGen = connGen;

      const child = spawn(bin, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CODEX_HOME: codexCfg.home },
        windowsHide: true,
      });
      proc = child;

      child.stderr.on("data", (chunk) => {
        const txt = String(chunk).trim();
        if (txt) logger.warn?.(`[codex app-server] ${txt}`);
      });

      createInterface({ input: child.stdout }).on("line", (line) => {
        if (!line.trim()) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.method && msg.id !== undefined) {
          handleServerRequest(msg.id, msg.method, msg.params);
        } else if (msg.method) {
          handleNotification(msg.method, msg.params);
        } else if (msg.id !== undefined) {
          const entry = pendingRpc.get(msg.id);
          if (!entry) return;
          pendingRpc.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new A2AError("codex_rpc_error", msg.error.message || JSON.stringify(msg.error), msg.error));
          else entry.resolve(msg.result);
        }
      });

      child.on("exit", (code, signal) => {
        if (proc === child) proc = null;
        for (const [id, entry] of pendingRpc.entries()) {
          clearTimeout(entry.timer);
          pendingRpc.delete(id);
          entry.reject(new A2AError("driver_exited", `codex app-server exited (code=${code}, signal=${signal})`));
        }
        for (const [threadId, active] of activeByThread.entries()) {
          activeByThread.delete(threadId);
          void active.emit({
            type: "turn.completed",
            status: "failed",
            lastMessage: active.lastAgentMessage || active.deltaBuffer,
            error: `codex_app_server_exited (gen=${myGen}, code=${code})`,
          });
        }
      });

      await rpcCall("initialize", {
        clientInfo: { name: "a2a-core", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      writeLine({ jsonrpc: "2.0", method: "initialized", params: {} });
    })();

    try {
      await connectPromise;
    } finally {
      connectPromise = null;
    }
  }

  function auditEffectiveConfig(requestedCwd, res, threadId) {
    const actualCwd = String(res?.cwd || "");
    if (actualCwd && normalizePathKey(actualCwd) !== normalizePathKey(requestedCwd)) {
      throw new A2AError("effective_config_mismatch", `effective cwd "${actualCwd}" does not match requested "${requestedCwd}"`);
    }
    const sources = Array.isArray(res?.instructionSources) ? res.instructionSources : [];
    const unexpectedSources = sources.filter((s) => normalizePathKey(s).includes("\\.codex\\agents.md") || normalizePathKey(s).includes("/.codex/agents.md"));
    return {
      model: res?.model || null,
      effort: res?.reasoningEffort || null,
      cwd: actualCwd,
      sandbox: res?.sandbox || null,
      approvalPolicy: res?.approvalPolicy || null,
      approvalsReviewer: res?.approvalsReviewer || null,
      instructionSources: sources,
      sharedGlobalAgentsMd: unexpectedSources.length > 0,
      mcpServers: mcpByThread.get(threadId) || {},
      warnings: threadWarnings.get(threadId) || [],
    };
  }

  return {
    name: "codex",
    capabilities: {
      midTurnClarification: true,
      midTurnApproval: true,
      sessionResume: true,
      turnSteer: true,
      sharedWorkspace: true,
      dynamicTools: true,
    },

    async health() {
      try {
        await ensureConnected();
        const acct = await rpcCall("account/read", { refreshToken: false });
        const limits = await rpcCall("account/rateLimits/read", {}).catch(() => null);
        return {
          ok: Boolean(acct?.account),
          authOk: Boolean(acct?.account),
          version: resolveCodexBinary(codexCfg.bin),
          codexHome: codexCfg.home,
          accountType: acct?.account?.type || null,
          planType: acct?.account?.planType || null,
          rateLimits: limits,
        };
      } catch (err) {
        return { ok: false, authOk: false, detail: String(err?.message ?? err) };
      }
    },

    async inspectBState({ nativeSessionId = "" } = {}) {
      await ensureConnected();
      const [modelsRes, cfgRes] = await Promise.all([
        rpcCall("model/list", {}).catch(() => ({ data: [] })),
        rpcCall("config/read", {}).catch(() => ({ config: {} })),
      ]);
      let bThread = null;
      if (nativeSessionId) {
        const readRes = await rpcCall("thread/read", { threadId: nativeSessionId, includeTurns: false }).catch(() => null);
        if (readRes?.thread) {
          bThread = {
            id: readRes.thread.id,
            name: readRes.thread.name || null,
            model: readRes.thread.model || null,
            reasoningEffort: readRes.thread.reasoningEffort || null,
            status: readRes.thread.status || null,
            cwd: readRes.thread.cwd || null,
          };
        }
      }
      const models = Array.isArray(modelsRes?.data)
        ? modelsRes.data
            .filter((m) => !m.hidden)
            .map((m) => ({
              id: m.id,
              displayName: m.displayName,
              isDefault: Boolean(m.isDefault),
              defaultReasoningEffort: m.defaultReasoningEffort,
              supportedReasoningEfforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort),
            }))
        : [];
      return {
        codexHome: codexCfg.home,
        b_config: {
          model: cfgRes?.config?.model || null,
          effort: cfgRes?.config?.model_reasoning_effort || null,
        },
        b_thread: bThread,
        models,
      };
    },

    async ensureSession({ existingSessionId = "", cwd, options = {} }) {
      await ensureConnected();
      const approvalPolicy = options.approvalPolicy || codexCfg.approvalPolicy;
      const sandbox = options.sandbox || codexCfg.sandbox;
      const model = options.model || codexCfg.defaultModel;

      if (existingSessionId) {
        try {
          const resumed = await rpcCall("thread/resume", {
            threadId: existingSessionId,
            cwd,
            model,
            sandbox,
            approvalPolicy,
            approvalsReviewer: codexCfg.approvalsReviewer,
            developerInstructions: WORKER_DEVELOPER_INSTRUCTIONS,
            excludeTurns: true,
          });
          const tid = resumed?.thread?.id || existingSessionId;
          return {
            nativeSessionId: tid,
            reused: true,
            effectiveConfig: auditEffectiveConfig(cwd, resumed, tid),
          };
        } catch (err) {
          logger.warn?.(`thread/resume(${existingSessionId}) failed (${err?.message}); starting fresh thread`);
        }
      }

      const startParams = {
        cwd,
        model,
        sandbox,
        approvalPolicy,
        approvalsReviewer: codexCfg.approvalsReviewer,
        developerInstructions: WORKER_DEVELOPER_INSTRUCTIONS,
        ephemeral: false,
        ...(supportsDynamicTools ? { dynamicTools: [ASK_COORDINATOR_TOOL] } : {}),
      };

      let started;
      try {
        started = await rpcCall("thread/start", startParams);
      } catch (err) {
        if (supportsDynamicTools && /dynamicTools|unknown field/i.test(String(err?.message || ""))) {
          supportsDynamicTools = false;
          delete startParams.dynamicTools;
          started = await rpcCall("thread/start", startParams);
        } else {
          throw err;
        }
      }
      const tid = started?.thread?.id;
      if (!tid) throw new A2AError("thread_start_failed", "codex thread/start returned no thread.id");
      return {
        nativeSessionId: tid,
        reused: false,
        effectiveConfig: auditEffectiveConfig(cwd, started, tid),
      };
    },

    async startTurn({ taskId, nativeSessionId, instruction, context = "", cwd, options = {}, emit }) {
      await ensureConnected();
      const fullPrompt = context ? `Context:\n${context}\n\nTask:\n${instruction}` : instruction;
      activeByThread.set(nativeSessionId, {
        taskId,
        turnId: "",
        emit,
        deltaBuffer: "",
        lastAgentMessage: "",
        diff: "",
        tokenUsage: {},
      });

      try {
        const res = await rpcCall("turn/start", {
          threadId: nativeSessionId,
          input: [{ type: "text", text: fullPrompt, text_elements: [] }],
          cwd,
          model: options.model || codexCfg.defaultModel,
          effort: options.effort || codexCfg.defaultEffort,
          approvalPolicy: options.approvalPolicy || codexCfg.approvalPolicy,
          approvalsReviewer: codexCfg.approvalsReviewer,
          sandboxPolicy: toSandboxPolicy(options.sandbox || codexCfg.sandbox, cwd),
          outputSchema: TURN_OUTPUT_SCHEMA,
        });
        const turnId = res?.turn?.id || "";
        const active = activeByThread.get(nativeSessionId);
        if (active && turnId) active.turnId = turnId;
        return { nativeTurnId: turnId };
      } catch (err) {
        activeByThread.delete(nativeSessionId);
        throw err;
      }
    },

    async steerTurn({ nativeSessionId, expectedTurnId, instruction }) {
      await ensureConnected();
      await rpcCall("turn/steer", {
        threadId: nativeSessionId,
        expectedTurnId,
        input: [{ type: "text", text: instruction, text_elements: [] }],
      });
      return { accepted: true };
    },

    async resolvePendingRequest({ requestRef, kind, reply }) {
      if (!requestRef || requestRef.connGen !== connGen) {
        throw new A2AError("ask_stale", "codex app-server connection rotated before reply");
      }
      if (kind === "ask_coordinator") {
        sendServerReply(requestRef.id, {
          contentItems: [{ type: "inputText", text: String(reply.text ?? "") }],
          success: reply.success !== false,
        });
        return;
      }
      if (kind === "clarification") {
        sendServerReply(requestRef.id, { answers: reply.answers || {} });
        return;
      }
      if (kind === "command_approval" || kind === "file_approval") {
        sendServerReply(requestRef.id, { decision: reply.decision });
        return;
      }
      if (kind === "permissions_approval") {
        sendServerReply(requestRef.id, {
          permissions: reply.permissions || {},
          scope: reply.scope || "turn",
        });
        return;
      }
      if (kind === "elicitation") {
        sendServerReply(requestRef.id, {
          action: reply.action || "decline",
          content: reply.content ?? null,
        });
        return;
      }
      throw new A2AError("invalid_ask_kind", `unsupported ask kind "${kind}"`);
    },

    async interruptTurn({ nativeSessionId, nativeTurnId }) {
      await ensureConnected();
      if (!nativeSessionId || !nativeTurnId) return { accepted: false };
      await rpcCall("turn/interrupt", { threadId: nativeSessionId, turnId: nativeTurnId });
      return { accepted: true };
    },

    async releaseIdleSession({ nativeSessionId }) {
      if (!codexCfg.unsubscribeOnIdle || !nativeSessionId || !proc) return;
      await rpcCall("thread/unsubscribe", { threadId: nativeSessionId }).catch(() => {});
    },

    async archiveThread({ nativeSessionId }) {
      if (!nativeSessionId) return;
      await ensureConnected();
      await rpcCall("thread/archive", { threadId: nativeSessionId }).catch(() => {});
    },

    async shutdown() {
      if (proc && !proc.killed) {
        proc.kill();
        proc = null;
      }
    },
  };
}
