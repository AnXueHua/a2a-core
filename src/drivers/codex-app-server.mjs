import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { A2AError } from "../core/constants.mjs";
import { resolveWorkerDefaults } from "../core/policy.mjs";
import { normalizePathKey } from "../config.mjs";
import { ASK_COORDINATOR_TOOL, coordinatorAskEvent, createCoordinatorMcp } from "./coordinator-mcp.mjs";
import { completeRuntime, stageRuntime, startOwnedServer, watchUpdates } from "../codex-runtime.mjs";
import { lifecycle } from "../codex-lifecycle.mjs";
import { isolatedWorkerEnv } from "./worker-env.mjs";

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

/** Query the current user's package each time so Desktop updates cannot leave a stale path. */
function codexAppxLocation() {
  if (process.platform !== "win32") return "";
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation",
    ], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** Prefer stable overrides. Desktop-managed builds are selected by mtime on each launch. */
export function resolveCodexBinary(configuredPath = "", appxLocation = codexAppxLocation) {
  const usable = file => file && !/[\\/](?:OpenAI[\\/]Codex[\\/]bin[\\/][\da-f]{8,}|OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources)[\\/]codex\.exe$/i.test(file) &&
    fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  for (const candidate of [configuredPath, process.env.A2A_CODEX_BIN, process.env.CODEX_CLI_PATH]) {
    if (usable(candidate)) return candidate;
  }

  const userCfgPath = path.join(os.homedir(), ".codex", "config.toml");
  if (fs.existsSync(userCfgPath)) {
    try {
      const raw = fs.readFileSync(userCfgPath, "utf8");
      const m = /CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/.exec(raw);
      if (usable(m?.[1])) return m[1];
    } catch {
      /* ignore */
    }
  }

  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const binRoot = path.join(localApp, "OpenAI", "Codex", "bin");
  const command = process.platform === "win32" ? "codex.exe" : "codex";
  const location = appxLocation();
  const candidates = [];
  if (fs.existsSync(binRoot)) {
    for (const ent of fs.readdirSync(binRoot, {withFileTypes:true})) {
      if (ent.isDirectory()) candidates.push(path.join(binRoot, ent.name, command));
    }
  }
  if (location) candidates.push(path.join(location, "app", "resources", "codex.exe"));
  const installed = candidates.map(exe => ({exe, stat:fs.statSync(exe, {throwIfNoEntry:false})}))
    .filter(item => item.stat?.isFile()).sort((a,b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const selected = installed.find(({exe}) => process.platform !== "win32" || completeRuntime(exe));
  if (selected) return selected.exe;
  if (installed.length) throw new Error("No complete Codex Desktop runtime; finish updating Desktop before retrying");
  return command;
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

export function auditEffectiveThreadSettings(codexCfg, requestedCwd, res, sandbox, approvalPolicy) {
  const sources = Array.isArray(res?.instructionSources) ? res.instructionSources : [];
  if (codexCfg?.auditEffectiveConfig === false) {
    return {
      audited: false,
      cwd: String(res?.cwd || requestedCwd),
      sandbox: res?.sandbox || null,
      approvalPolicy: res?.approvalPolicy || null,
      approvalsReviewer: res?.approvalsReviewer || null,
      instructionSources: sources,
    };
  }

  const actualCwd = String(res?.cwd || "");
  if (!actualCwd || normalizePathKey(actualCwd) !== normalizePathKey(requestedCwd)) {
    throw new A2AError("effective_config_mismatch", "Codex worker returned a different or missing working directory");
  }
  const effectiveSandbox = res?.sandbox;
  const expectedType = sandbox === "read-only" ? "readOnly" : "workspaceWrite";
  const unexpectedRoots = (effectiveSandbox?.writableRoots || []).some(
    (root) => normalizePathKey(root) !== normalizePathKey(requestedCwd),
  );
  if (effectiveSandbox?.type !== expectedType || effectiveSandbox.networkAccess !== false || unexpectedRoots
    || res.approvalPolicy !== approvalPolicy || res.approvalsReviewer !== codexCfg.approvalsReviewer) {
    throw new A2AError("effective_config_mismatch", "Codex worker sandbox or approval settings differ from the configured policy");
  }

  return {
    audited: true,
    cwd: actualCwd,
    sandbox: effectiveSandbox,
    approvalPolicy: res.approvalPolicy,
    approvalsReviewer: res.approvalsReviewer,
    instructionSources: sources,
  };
}

export function createCodexAppServerDriver({ config, logger = console }) {
  const codexCfg = config.codex;
  const transport = codexCfg.wsUrl ? "ws" : "stdio";
  let proc = null;
  let socket = null;
  let connGen = 0;
  let nextRpcId = 1;
  let connectPromise = null;
  let connectAbort;
  const pendingRpc = new Map(); // id -> { resolve, reject, timer }
  const activeByThread = new Map(); // threadId -> { taskId, turnId, emit, deltaBuffer, lastAgentMessage, diff, tokenUsage }
  const threadWarnings = new Map(); // threadId -> string[]
  let supportsDynamicTools = true;
  let confirmedDynamicTools = false;

  function emitCoordinatorAsk(active, base, args) {
    emitPendingRequest(active, coordinatorAskEvent(base, args, "Codex question"));
  }

  // Only requests forwarded to the engine may resolve an ask on this connection.
  function emitPendingRequest(active, event) {
    active.pendingRequests.add(event.nativeRequestId);
    void active.emit(event);
  }

  const coordinator = createCoordinatorMcp({
    onAsk({ route, id, args, reply, onClose }) {
      const threadId = route.threadId;
      const active = activeByThread.get(threadId);
      if (!active) return false;
      const gen = connGen;
      onClose((replied) => {
        if (active.pendingRequests.delete(id) && !replied) {
          void active.emit({ type: "turn.request_resolved", nativeRequestId: id, connGen: gen });
        }
      });
      emitCoordinatorAsk(active, {
        nativeSessionId: threadId, turnId: active.turnId, nativeRequestId: id, connGen: gen,
        requestRef: { id, connGen: gen, mcpReply: reply },
      }, args);
      return true;
    },
  });
  const coordinatorRoutes = coordinator.routes;

  // The shared server also serves Desktop. Apply worker-specific settings to its threads only.
  function workerOverrides() {
    const overrides = {};
    if (codexCfg.enableDefaultRequestUserInput) overrides["features.default_mode_request_user_input"] = true;
    if (codexCfg.disableHooks) overrides["features.hooks"] = false;
    if (process.platform === "win32") overrides["windows.sandbox"] = codexCfg.windowsSandbox || "unelevated";
    overrides.notify = [];
    overrides.developer_instructions = "";
    for (const name of new Set(["dsh_a2a", "a2a-core", ...(codexCfg.disabledMcpServers || [])])) {
      if (!/^[A-Za-z0-9_-]+$/.test(name)) {
        throw new A2AError("invalid_worker_config", "Disabled MCP server names must be unquoted TOML keys");
      }
      overrides[`mcp_servers.${name}`] = { enabled: false, command: process.execPath, args: ["--version"] };
    }
    return overrides;
  }

  function buildArgs() {
    const args = ["app-server", "--stdio"];
    const overrides = workerOverrides();
    for (const [key, value] of Object.entries(overrides)) {
      if (key.startsWith("features.")) {
        args.push(value ? "--enable" : "--disable", key.slice("features.".length));
        continue;
      }
      const toml = key.startsWith("mcp_servers.")
        ? `{enabled=false,command=${JSON.stringify(value.command)},args=["--version"]}`
        : JSON.stringify(value);
      args.push("-c", `${key}=${toml}`);
    }
    return args;
  }

  function writeLine(obj) {
    if (transport === "ws") {
      if (socket?.readyState !== WebSocket.OPEN) {
        throw new A2AError("driver_disconnected", "codex app-server WebSocket is not open");
      }
      socket.send(JSON.stringify(obj));
      return;
    }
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
    const active = threadId ? activeByThread.get(threadId) : null;
    if (method === "serverRequest/resolved") {
      const id = params?.requestId;
      const matches = threadId ? [active] : [...activeByThread.values()];
      const owners = matches.filter((entry) => entry?.pendingRequests.has(id));
      if (owners.length === 1) {
        owners[0].pendingRequests.delete(id);
        void owners[0].emit({ type: "turn.request_resolved", nativeRequestId: id, connGen });
      }
      return;
    }
    if (method === "warning" && threadId && (active || transport === "stdio")) {
      const list = threadWarnings.get(threadId) || [];
      list.push(String(params.message || ""));
      threadWarnings.set(threadId, list);
      return;
    }

    if (!active) return;
    const eventTurnId = params?.turnId || params?.turn?.id;
    if (eventTurnId && active.turnId && eventTurnId !== active.turnId) return;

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
    if (method === "item/started" && params?.item?.type === "mcpToolCall") {
      active.mcpItems.add(params.item.id);
      return;
    }
    if (method === "item/completed") {
      const item = params?.item;
      if (item?.type === "agentMessage" && typeof item.text === "string") {
        if (item.phase === "final_answer") active.finalAgentMessage = item.text;
        active.lastAgentMessage = item.text;
      } else if (item?.type === "commandExecution") {
        active.commandRuns.set(item.id, {
          command: item.command,
          cwd: item.cwd,
          exit_code: item.exitCode ?? null,
          status: item.status,
        });
      }
      return;
    }
    if (method === "turn/completed") {
      const turn = params?.turn || {};
      const itemMsg = Array.isArray(turn.items)
        ? turn.items.filter((i) => i?.type === "agentMessage" && typeof i.text === "string").at(-1)?.text
        : "";
      const lastMessage = active.finalAgentMessage || itemMsg || active.lastAgentMessage || active.deltaBuffer || "";
      activeByThread.delete(threadId);
      life.touch();
      if (transport === "ws") threadWarnings.delete(threadId);
      void active.emit({
        type: "turn.completed",
        status: turn.status || "failed",
        testRuns: [...active.commandRuns.values()],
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
    if (!active || (params?.turnId && active.turnId && params.turnId !== active.turnId)) {
      if (transport === "stdio") sendServerError(id, -32001, `no active task for thread ${threadId}`);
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
      emitCoordinatorAsk(active, base, params?.arguments);
      return;
    }

    if (method === "item/tool/requestUserInput") {
      emitPendingRequest(active, {
        type: "turn.pending_request",
        ...base,
        kind: "clarification",
        isBlocking: params?.isBlocking !== false,
        payload: {
          questions: Array.isArray(params?.questions) ? params.questions : [],
          auto_resolution_ms: params?.autoResolutionMs ?? null,
          requires_human: active.mcpItems.has(params?.itemId) || params?.questions?.some((question) => question.isSecret) === true,
          reply_hint: "Inspect the question source and any authorization/secret requirements before answering.",
        },
      });
      return;
    }

    if (method === "item/commandExecution/requestApproval") {
      emitPendingRequest(active, {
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
            additional_permissions: params?.additionalPermissions || null,
            network_context: params?.networkApprovalContext || null,
            available_decisions: params?.availableDecisions || ["accept", "acceptForSession", "decline", "cancel"],
          },
          reply_hint: "Call a2a_task_reply(task_id, ask_id, decision='accept' | 'decline' | 'cancel')",
        },
      });
      return;
    }

    if (method === "item/fileChange/requestApproval") {
      emitPendingRequest(active, {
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
      emitPendingRequest(active, {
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
      emitPendingRequest(active, {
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

  function handleMessage(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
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
  }

  // A lost connection retires every in-flight RPC, turn, and reply handle before reconnecting.
  function onDisconnect(code, signal) {
    const deadGen = connGen++;
    threadWarnings.clear();
    coordinator.clear();
    for (const [id, entry] of pendingRpc) {
      clearTimeout(entry.timer);
      pendingRpc.delete(id);
      entry.reject(new A2AError("driver_exited", `codex app-server connection ended (code=${code}, signal=${signal})`));
    }
    for (const [threadId, active] of activeByThread) {
      activeByThread.delete(threadId);
      life.touch();
      void active.emit({
        type: "turn.completed",
        status: "failed",
        lastMessage: active.lastAgentMessage || active.deltaBuffer,
        error: `codex_app_server_exited (gen=${deadGen}, code=${code})`,
      });
    }
  }

  // Every callback checks socket identity because a failed handshake can close after a retry starts.
  async function openSocket(url, signal) {
    signal.throwIfAborted();
    const client = new WebSocket(url);
    socket = client;
    client.addEventListener("message", ({ data }) => {
      if (socket === client && typeof data === "string") handleMessage(data);
    });
    client.addEventListener("close", ({ code }) => {
      if (socket !== client) return;
      socket = null;
      onDisconnect(code, null);
    });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    try {
      await new Promise((resolve, reject) => {
        const fail = () => reject(new A2AError("driver_disconnected", "Could not open Codex app-server WebSocket"));
        deadline.addEventListener("abort", fail, { once: true });
        client.addEventListener("open", () => {
          deadline.removeEventListener("abort", fail);
          resolve();
        }, { once: true });
        client.addEventListener("error", fail, { once: true });
        client.addEventListener("close", fail, { once: true });
      });
    } catch (err) {
      if (socket === client) socket = null;
      client.close();
      throw err;
    }
  }

  const managed = Boolean(codexCfg.wsTaskProfile && transport === "ws");
  const runtimeRoot = path.join(config.dataDir || os.tmpdir(), "codex-runtime");
  let owned, source, unwatch;
  const latest = () => resolveCodexBinary(codexCfg.bin);

  // Other Desktop clients can start work independently of the engine.
  async function remoteIdle() {
    if (!owned || owned.child.exitCode !== null) return true;
    let cursor;
    const seen = new Set();
    do {
      if (seen.has(cursor)) return false;
      seen.add(cursor);
      const page = await rpcCall("thread/loaded/list", { cursor, limit: 100 }, 5000);
      if (!Array.isArray(page.data)) return false;
      for (const threadId of page.data) {
        const {thread} = await rpcCall("thread/read", { threadId, includeTurns: false }, 5000);
        if (!["idle", "notLoaded", "systemError"].includes(thread?.status?.type)) return false;
      }
      cursor = page.nextCursor;
    } while (cursor);
    return true;
  }

  const life = lifecycle({
    idleMs: Number.isSafeInteger(codexCfg.idleMs) && codexCfg.idleMs > 0 ? codexCfg.idleMs : 300000,
    busy: () => Boolean(activeByThread.size || pendingRpc.size || connectPromise),
    logger, remoteIdle, latest, running: () => source,
    async release() {
      unwatch?.();
      unwatch = undefined;
      closeConnection();
      await owned?.stop();
      owned = source = undefined;
    },
  });

  async function connectWs(signal) {
    const url = new URL(codexCfg.wsUrl);
    if (!managed) {
      try { return await openSocket(url, signal); }
      catch (err) {
        if (url.hostname !== "127.0.0.1") throw err;
      }
    }
    if (!owned || owned.child.exitCode !== null || owned.child.killed) {
      source = latest();
      fs.mkdirSync(codexCfg.home, {recursive:true, mode:0o700});
      const runtime = stageRuntime(source, runtimeRoot);
      owned = await startOwnedServer(url, runtime, codexCfg.home, signal, logger);
      unwatch?.();
      unwatch = watchUpdates(life.update);
    }
    await openSocket(url, signal);
  }

  function connectStdio() {
    const bin = source = latest();
    unwatch?.();
    unwatch = watchUpdates(life.update);
    const args = buildArgs();
    const cacheKey = createHash("sha256").update(codexCfg.home).digest("hex").slice(0, 16);
    const cacheRoot = path.join(os.tmpdir(), `a2a-codex-cache-${cacheKey}`);
    const temp = cacheRoot;
    fs.mkdirSync(temp, { recursive: true, mode: 0o700 });
    const pytestCache = path.join(cacheRoot, "pytest").split(path.sep).join("/");
    const runtime = stageRuntime(bin, runtimeRoot);
    const child = spawn(runtime.exe, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...isolatedWorkerEnv("codex"),
        CODEX_HOME: codexCfg.home,
        A2A_WORKER_ROLE: "codex",
        TEMP: temp,
        TMP: temp,
        TMPDIR: temp,
        npm_config_cache: path.join(cacheRoot, "npm"),
        PIP_CACHE_DIR: path.join(cacheRoot, "pip"),
        PYTEST_CACHE_DIR: pytestCache,
        PYTEST_ADDOPTS: [process.env.PYTEST_ADDOPTS, `-o cache_dir="${pytestCache}"`].filter(Boolean).join(" "),
      },
      windowsHide: true,
    });
    child.once("close", () => {
      try { runtime.dispose(); } catch (err) { logger.warn?.(err.message); }
    });
    proc = child;

    child.stderr.on("data", (chunk) => {
      const txt = String(chunk).trim();
      if (txt) logger.warn?.(`[codex app-server] ${txt}`);
    });

    createInterface({ input: child.stdout }).on("line", (line) => {
      if (proc === child) handleMessage(line);
    });

    const disconnectChild = (code, signal) => {
      if (proc !== child) return;
      proc = null;
      onDisconnect(code, signal);
    };
    child.once("exit", disconnectChild);
    child.once("error", (err) => disconnectChild(err.code || err.message, null));
    child.stdin.on("error", (err) => {
      disconnectChild(err.code || err.message, null);
      child.kill();
    });
  }

  function closeConnection() {
    const client = socket;
    const child = proc;
    socket = null;
    proc = null;
    // Engine shutdown owns task persistence. Unexpected exits use onDisconnect.
    if (client || child) {
      connGen += 1;
      activeByThread.clear();
      threadWarnings.clear();
      for (const entry of pendingRpc.values()) {
        clearTimeout(entry.timer);
        entry.reject(new A2AError("driver_disconnected", "codex app-server connection closed"));
      }
      pendingRpc.clear();
    }
    client?.close();
    child?.kill();
  }

  /** Keep completed pages if an older server fails mid-list or repeats a cursor. */
  async function listModels() {
    const models = [];
    const seen = new Set();
    let cursor;
    do {
      const page = await rpcCall("model/list", cursor ? { cursor } : {}).catch(() => null);
      if (!Array.isArray(page?.data)) break;
      models.push(...page.data);
      cursor = page.nextCursor;
      if (seen.has(cursor)) break;
      seen.add(cursor);
    } while (cursor);
    return models;
  }

  /** Direct callers can omit fields. The engine already resolved both, including empty offline values. */
  async function dispatchDefaults(driver, options, forTurn) {
    const model = options.model || codexCfg.defaultModel;
    const effort = options.effort || codexCfg.defaultEffort;
    const discover = (options.model == null && !model) || (forTurn && options.effort == null && !effort);
    return resolveWorkerDefaults({ model, effort }, discover ? await driver.inspectBState() : null);
  }

  async function ensureConnected() {
    if (connectPromise) return connectPromise;
    // Wait for a closing socket to retire its active turns before assigning a new generation.
    if (socket?.readyState === WebSocket.CLOSING) {
      await new Promise((resolve) => socket.addEventListener("close", resolve, { once: true }));
      return ensureConnected();
    }
    if (socket?.readyState === WebSocket.OPEN || (proc && !proc.killed && proc.exitCode === null)) return;

    connectAbort = new AbortController();
    connectPromise = (async () => {
      connGen += 1;
      if (transport === "ws") await connectWs(connectAbort.signal);
      else connectStdio();
      await rpcCall("initialize", {
        clientInfo: { name: "a2a-core", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      writeLine({ jsonrpc: "2.0", method: "initialized", params: {} });
    })();

    try {
      await connectPromise;
    } catch (err) {
      closeConnection();
      throw err;
    } finally {
      connectAbort = null;
      connectPromise = null;
    }
  }

  async function auditEffectiveConfig(requestedCwd, res, threadId, sandbox, approvalPolicy) {
    const base = auditEffectiveThreadSettings(codexCfg, requestedCwd, res, sandbox, approvalPolicy);
    if (!base.audited) {
      return {
        model: res?.model || null,
        effort: res?.reasoningEffort || null,
        ...base,
        warnings: threadWarnings.get(threadId) || [],
      };
    }

    const disabledServers = new Set(["dsh_a2a", "a2a-core", ...(codexCfg.disabledMcpServers || [])].map((name) => name.toLowerCase()));
    const servers = [];
    let cursor = null;
    do {
      const page = await rpcCall("mcpServerStatus/list", { threadId, cursor, detail: "toolsAndAuthOnly" });
      if (!Array.isArray(page?.data)) {
        throw new A2AError("effective_config_mismatch", "Codex worker returned no MCP inventory");
      }
      for (const server of page.data) {
        if (server.runtimeStatus === "disabled") continue;
        const name = server.name.toLowerCase();
        const recursiveTools = Object.keys(server.tools || {}).some((key) => /(?:^|__)(?:a2a_task_send|dsh_task_send)$/i.test(key));
        if (disabledServers.has(name) || /^a2a(?:[-_]core)?$/.test(name) || recursiveTools) {
          throw new A2AError("effective_config_mismatch", `recursive or disabled MCP server is active: ${server.name}`);
        }
        servers.push(server.name);
      }
      cursor = page.nextCursor || null;
    } while (cursor);

    const hookList = codexCfg.disableHooks ? await rpcCall("hooks/list", { threadId }) : null;
    if (hookList && (!Array.isArray(hookList.data) || hookList.data.some((entry) => entry.hooks?.some((hook) => hook.enabled)))) {
      throw new A2AError("effective_config_mismatch", "Codex worker hooks are enabled despite the worker policy");
    }

    return {
      model: res.model || null,
      effort: res.reasoningEffort || null,
      ...base,
      mcpServers: servers,
      warnings: threadWarnings.get(threadId) || [],
    };
  }

  const driver = {
    name: "codex",
    capabilities: {
      midTurnClarification: true,
      midTurnApproval: true,
      sessionResume: true,
      turnSteer: true,
      sharedWorkspace: true,
      get dynamicTools() { return confirmedDynamicTools && supportsDynamicTools; },
      get coordinatorMcpFallback() { return !supportsDynamicTools; },
      structuredTurnOutcome: true,
    },

    async health() {
      try {
        await ensureConnected();
        const acct = await rpcCall("account/read", { refreshToken: false });
        const limits = await rpcCall("account/rateLimits/read", {}).catch(() => null);
        return {
          transport,
          ok: Boolean(acct?.account),
          authOk: Boolean(acct?.account),
          version: source || latest(),
          codexHome: codexCfg.home,
          accountType: acct?.account?.type || null,
          planType: acct?.account?.planType || null,
          rateLimits: limits,
        };
      } catch (err) {
        return { transport, ok: false, authOk: false, detail: String(err?.message ?? err) };
      }
    },

    async checkDispatch({ model } = {}) {
      await ensureConnected();
      const acct = await rpcCall("account/read", { refreshToken: false });
      if (!acct?.account) throw new A2AError("worker_not_authenticated", "Codex worker account is not authenticated");
      if (acct.account.type !== "chatgpt") return;
      const limits = await rpcCall("account/rateLimits/read", {}, 5_000).catch((err) => {
        logger.warn?.(`Codex account quota check unavailable: ${err.message}`);
        return null;
      });
      if (!limits) return;
      const buckets = Object.values(limits.rateLimitsByLimitId || {});
      const snapshots = [limits.rateLimits, ...buckets.filter((bucket) => bucket?.normalModelSlug === model)].filter(Boolean);
      const now = Date.now() / 1000;
      const exhausted = snapshots.some((bucket) => bucket.spendControlReached || bucket.rateLimitReachedType
        || [bucket.primary, bucket.secondary].some((window) => window?.usedPercent >= 100 && (!window.resetsAt || window.resetsAt > now)));
      if (limits.ordinaryUsageAllowed === false || exhausted) {
        const resets = snapshots.flatMap((bucket) => [bucket.primary?.resetsAt, bucket.secondary?.resetsAt]).filter((reset) => reset > now);
        throw new A2AError("quota_exhausted", "Codex ChatGPT usage is exhausted", { reset_at: resets.length ? Math.max(...resets) : null });
      }
    },

    async inspectTurn({ nativeSessionId, nativeTurnId }) {
      if (!nativeSessionId || !nativeTurnId) return null;
      await ensureConnected();
      let cursor = null;
      for (let page = 0; page < 4; page++) {
        const result = await rpcCall("thread/turns/list", { threadId: nativeSessionId, cursor, limit: 25 }, 5_000);
        const turn = result?.data?.find((item) => item.id === nativeTurnId);
        if (turn) return { status: turn.status, error: turn.error?.message || null };
        cursor = result?.nextCursor;
        if (!cursor) break;
      }
      return null;
    },

    async inspectBState({ nativeSessionId = "" } = {}) {
      await ensureConnected();
      const [catalog, cfgRes] = await Promise.all([
        listModels(),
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
      const models = catalog.filter((m) => !m.hidden).map((m) => ({
        id: m.id,
        displayName: m.displayName,
        isDefault: Boolean(m.isDefault),
        defaultReasoningEffort: m.defaultReasoningEffort,
        supportedReasoningEfforts: (m.supportedReasoningEfforts || []).map((e) =>
          typeof e === "string" ? e : e.reasoningEffort),
      }));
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
      // Connect before thread/start so Desktop can observe the initial notification.
      if (managed && process.platform === "win32") {
        await life.show(codexCfg.wsUrl, {codexHome:codexCfg.home, userDataDir:path.join(runtimeRoot, "viewer")});
      }
      const approvalPolicy = options.approvalPolicy || codexCfg.approvalPolicy;
      const sandbox = options.sandbox || codexCfg.sandbox;
      const { model } = await dispatchDefaults(this, options, false);
      const params = {
        cwd, model, sandbox, approvalPolicy,
        approvalsReviewer: codexCfg.approvalsReviewer,
        developerInstructions: WORKER_DEVELOPER_INSTRUCTIONS,
      };
      if (transport === "ws") params.config = workerOverrides();
      const method = existingSessionId ? "thread/resume" : "thread/start";
      if (existingSessionId) {
        params.threadId = existingSessionId;
        params.excludeTurns = true;
      } else {
        params.ephemeral = false;
        if (supportsDynamicTools) params.dynamicTools = [ASK_COORDINATOR_TOOL];
      }

      const useCoordinatorMcp = async () => {
        const endpoint = await coordinator.open();
        params.config = {
          ...params.config,
          "mcp_servers.a2a_coordinator": {
            url: endpoint.url,
            tool_timeout_sec: Math.ceil(config.answererTimeoutMs / 1000) + 15,
            required: true,
          },
        };
        try {
          const result = await rpcCall(method, params);
          if (!result?.thread?.id) throw new A2AError("worker_thread_missing", "Codex returned no worker thread");
          for (const [routePath, route] of coordinatorRoutes) {
            if (route.threadId === result.thread.id) coordinatorRoutes.delete(routePath);
          }
          endpoint.route.threadId = result.thread.id;
          return result;
        } catch (err) {
          coordinatorRoutes.delete(endpoint.routePath);
          throw err;
        }
      };

      let result;
      if (!supportsDynamicTools) {
        result = await useCoordinatorMcp();
      } else {
        try {
          result = await rpcCall(method, params);
          if (params.dynamicTools && result?.thread?.id) confirmedDynamicTools = true;
        } catch (err) {
          if (!params.dynamicTools || !/dynamic\s*_?\s*tools/i.test(String(err?.message || ""))) throw err;
          supportsDynamicTools = false;
          logger.warn?.("Codex rejected dynamic tools. Using the blocking coordinator MCP tool.");
          delete params.dynamicTools;
          result = await useCoordinatorMcp();
        }
      }
      const tid = result?.thread?.id;
      if (!tid || (existingSessionId && tid !== existingSessionId)) {
        throw new A2AError("worker_thread_mismatch", "Codex did not return the requested worker thread");
      }
      return {
        nativeSessionId: tid,
        reused: Boolean(existingSessionId),
        effectiveConfig: await auditEffectiveConfig(cwd, result, tid, sandbox, approvalPolicy),
      };
    },

    async startTurn({ taskId, nativeSessionId, instruction, context = "", cwd, options = {}, emit }) {
      await ensureConnected();
      const { model, effort } = await dispatchDefaults(this, options, true);
      if (managed && process.platform === "win32") {
        await life.show(codexCfg.wsUrl, {codexHome:codexCfg.home, userDataDir:path.join(runtimeRoot, "viewer")});
      }
      const fullPrompt = context ? `Context:\n${context}\n\nTask:\n${instruction}` : instruction;
      activeByThread.set(nativeSessionId, {
        taskId,
        turnId: "",
        emit,
        deltaBuffer: "",
        lastAgentMessage: "",
        finalAgentMessage: "",
        commandRuns: new Map(),
        mcpItems: new Set(),
        pendingRequests: new Set(),
        diff: "",
        tokenUsage: {},
      });

      try {
        const res = await rpcCall("turn/start", {
          threadId: nativeSessionId,
          input: [{ type: "text", text: fullPrompt, text_elements: [] }],
          cwd,
          model,
          effort,
          approvalPolicy: options.approvalPolicy || codexCfg.approvalPolicy,
          approvalsReviewer: codexCfg.approvalsReviewer,
          sandboxPolicy: toSandboxPolicy(options.sandbox || codexCfg.sandbox, cwd),
          outputSchema: TURN_OUTPUT_SCHEMA,
        });
        const turnId = res?.turn?.id || "";
        const active = activeByThread.get(nativeSessionId);
        if (!turnId) throw new A2AError("turn_start_failed", "Codex returned no active turn ID");
        if (active) active.turnId = turnId;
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
        if (requestRef.mcpReply) return requestRef.mcpReply(reply);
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
      if (!codexCfg.unsubscribeOnIdle || !nativeSessionId || (!proc && socket?.readyState !== WebSocket.OPEN)) return;
      if (transport === "ws") {
        for (const [routePath, route] of coordinatorRoutes) {
          if (route.threadId === nativeSessionId) coordinatorRoutes.delete(routePath);
        }
      }
      await rpcCall("thread/unsubscribe", { threadId: nativeSessionId }).catch(() => {});
    },

    async archiveThread({ nativeSessionId }) {
      if (!nativeSessionId) return;
      await ensureConnected();
      await rpcCall("thread/archive", { threadId: nativeSessionId }).catch(() => {});
    },

    async shutdown() {
      connectAbort?.abort();
      await connectPromise?.catch(() => {});
      await life.shutdown();
      closeConnection();
      unwatch?.();
      await owned?.stop();
      await coordinator.close();
    },
  };
  // Keep the entire public operation leased across gaps between RPCs.
  for (const [name, operation] of Object.entries(driver)) {
    if (typeof operation !== "function" || name === "shutdown") continue;
    driver[name] = async function (...args) {
      await life.enter(name === "checkDispatch" || name === "ensureSession");
      try { return await operation.apply(driver, args); }
      finally { life.leave(); }
    };
  }
  return driver;
}
