import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline";

const outcomes = new Set(["done", "needs_input", "blocked"]);
const approvalResults = new Set(["allowed-once", "rejected", "cancelled"]);

function userMessage(text) {
  return { id: randomUUID(), role: "user", source: { kind: "user" }, content: [{ type: "text", text }] };
}

// Read only the events after this prompt, including later steps triggered by steering.
function turnResult(session, firstSeq) {
  let output = "";
  let reason;
  for (let seq = firstSeq; seq < session.seq; seq++) {
    const event = session.eventAt(seq);
    if (event.type === "turn/start") {
      reason = undefined;
      output = "";
    }
    if (event.type === "assistant/message") {
      const text = event.data.message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
      if (text.trim()) output = text;
    }
    if (event.type === "turn/end") reason = event.data.reason;
  }
  if (reason?.kind === "aborted") return { status: "interrupted" };
  if (reason?.kind !== "completed") {
    return { status: "failed", error: reason?.error?.message || "DSH did not complete the turn" };
  }
  let payload;
  try {
    payload = JSON.parse(output.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ""));
  } catch {
    return { status: "failed", error: "DSH returned invalid structured outcome JSON", output };
  }
  if (!outcomes.has(payload?.outcome)) {
    return { status: "failed", error: "DSH returned an unsupported structured outcome", output };
  }
  return { status: "completed", output: JSON.stringify({ ...payload, test_runs: [] }) };
}

function questionsOf(request) {
  return request.questions.map((question) => ({
    id: question.id,
    question: question.question,
    header: question.header,
    detail: question.detail,
    options: (question.options ?? []).map((option) => option.label ?? option),
    multi_select: question.multiSelect === true,
  }));
}

// Adopt only exact DSH sessions in this workspace so restarting a worker
// cannot silently replace or migrate a conversation.
async function activateSession(ctx, live, { cwd, sessionId, selection, reused }) {
  if (live && (!reused || live.id !== sessionId)) throw new Error("Worker already owns a different DSH session");
  if (reused && !sessionId) throw new Error("A DSH session id is required for resume");
  const controller = ctx.get("sessionController");
  let agent = live;
  if (!agent && reused) {
    const observation = await ctx.sessionQuery.observeSession(sessionId);
    try {
      if (observation.header.origin === "subagent" || !observation.header.cwd ||
          await realpath(observation.header.cwd) !== await realpath(cwd)) {
        throw new Error("DSH session belongs to a different workspace or a subagent");
      }
    } finally {
      observation[Symbol.dispose]();
    }
    if (controller) {
      const resolved = await controller.resolveAgent(sessionId);
      agent = resolved.agent ?? resolved;
    } else {
      ({ agent } = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: selection }));
    }
  }
  if (!agent) {
    const id = sessionId || `session-${randomUUID()}`;
    if (controller) {
      const created = await controller.create({ cwd, sessionId: id });
      const resolved = await controller.resolveAgent(created.sessionId);
      agent = resolved.agent ?? resolved;
    } else {
      ({ agent } = await ctx.agents.create({ sessionId: id, meta: { cwd }, agentOptions: selection }));
    }
  }
  await agent.whenIdle();
  agent.model.select(selection);
  return agent;
}

// A mounted worker owns one Agent, with one prompt in flight and independently
// serviced RPCs for steering, cancellation and answering suspended tools.
export function mountWorker(ctx, { input = process.stdin, output = process.stdout } = {}) {
  const owned = { agent: null, turn: null, opening: false };
  const pending = new Map();
  const inFlight = new Set();
  const stream = createInterface({ input, crlfDelay: Infinity });
  let closing = false;
  const send = (message) => output.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const notify = (method, params) => send({ method, params });
  const serviceReady = ctx.get("loader")?.await();

  function requestAnswer(method, request, params, cancelled, next) {
    if (!owned.agent || request.agent !== owned.agent) return next();
    const turn = owned.turn;
    if (!turn || request.signal?.aborted) return cancelled;
    return new Promise((resolve) => {
      const id = randomUUID();
      const sessionId = owned.agent.id;
      const turnId = turn.id;
      const abort = () => {
        finish(cancelled);
        notify("server/request_resolved", { id, sessionId, turnId });
      };
      function finish(answer) {
        pending.delete(id);
        request.signal?.removeEventListener("abort", abort);
        resolve(answer);
      }
      pending.set(id, { finish, abort, method });
      request.signal?.addEventListener("abort", abort, { once: true });
      send({ id, method, params: { sessionId, turnId, ...params } });
    });
  }

  ctx.on("user-questions/request", (request, next) => {
    const questions = questionsOf(request);
    const cancelled = {
      answers: questions.map(({ id }) => ({ id, selected: [], custom: "Coordinator did not answer. Stop and report the unresolved requirement." })),
    };
    return requestAnswer("user-questions/request", request, { questions }, cancelled, next);
  }, { prepend: true });
  ctx.on("approval/request", (request, next) => requestAnswer("approval/request", request, {
    reason: request.reason,
    tool_name: request.toolName,
    call_id: request.callId,
  }, "cancelled", next), { prepend: true });

  ctx.on("agent/assistant-stream", ({ agent, frame }) => {
    if (agent !== owned.agent || !owned.turn || frame.type !== "chunk") return;
    if (frame.chunk.type === "text-delta") {
      notify("turn/progress", { sessionId: agent.id, turnId: owned.turn.id, message: frame.chunk.text });
    }
    if (frame.chunk.type === "usage") owned.turn.tokenUsage = frame.chunk.usage;
  });

  const activeTurn = ({ sessionId, turnId }) => owned.agent?.id === sessionId && owned.turn?.id === turnId ? owned.turn : null;

  async function listModels() {
    const selected = ctx.agentDefaultModel.currentSelection();
    const providers = ctx.llm.listProviders();
    const catalogs = await Promise.allSettled(providers.map(({ id }) => ctx.llm.listModels(id)));
    const models = catalogs.flatMap((catalog) => catalog.status === "fulfilled" ? catalog.value : []).map((model) => ({
      id: model.id, displayName: model.name, provider: model.provider,
    }));
    return { models, model: selected.model, effort: selected.reasoningEffort || "none" };
  }

  async function openSession(params, reused) {
    if (owned.opening || owned.turn) throw new Error("DSH worker is busy");
    const { cwd, sandbox = "workspace-write", approvalPolicy = "ask", model, effort, sessionId } = params;
    owned.opening = true;
    try {
      if (await realpath(cwd) !== await realpath(process.cwd())) throw new Error("Session cwd differs from worker cwd");
      ctx.permissionPresets.resolve(sandbox);
      if (!["ask", "never"].includes(approvalPolicy)) throw new Error("Invalid DSH approval policy");
      const selected = ctx.agentDefaultModel.currentSelection();
      const listed = model && model !== selected.model ? (await listModels()).models.find((entry) => entry.id === model) : null;
      const reasoningEffort = effort === "none" ? undefined : effort || selected.reasoningEffort;
      const selection = {
        provider: listed?.provider ?? selected.provider,
        model: model || selected.model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
      const agent = await activateSession(ctx, owned.agent, { cwd, sessionId, selection, reused });
      ctx.permissionPresets.set(agent.session, sandbox);
      ctx.approval.setPolicy(agent, approvalPolicy);
      owned.agent = agent;
      return { sessionId: agent.id, reused, effectiveConfig: {
        cwd, sandbox, approvalPolicy, model: selection.model, effort: selection.reasoningEffort || "none",
      } };
    } finally {
      owned.opening = false;
    }
  }

  async function startTurn({ sessionId, turnId, prompt }) {
    const agent = owned.agent;
    if (closing || !agent || agent.id !== sessionId || owned.opening || owned.turn) {
      throw new Error("DSH session is unavailable or busy");
    }
    if (typeof turnId !== "string" || !turnId || typeof prompt !== "string" || !prompt.trim()) throw new Error("Turn id and prompt are required");
    const turn = { id: turnId };
    owned.turn = turn;
    const firstSeq = agent.session.seq;
    try {
      agent.followup(userMessage(prompt));
      for (;;) {
        await agent.whenIdle();
        const idleSeq = agent.session.seq;
        const treeHasWork = await ctx.get("subagents")?.waitForTreeWork(agent);
        if (!treeHasWork && agent.status === "idle" && agent.session.seq === idleSeq) break;
      }
      const result = turn.interrupted ? { status: "interrupted" } : turnResult(agent.session, firstSeq);
      return { ...result, tokenUsage: turn.tokenUsage };
    } finally {
      try {
        await ctx.sessions.flush(agent.session);
      } finally {
        owned.turn = null;
        for (const request of pending.values()) request.abort();
      }
    }
  }

  const methods = {
    initialize: () => ({ ok: true, transport: "cli", protocolVersion: 1 }),
    "models/list": listModels,
    "session/start": (params) => openSession(params, false),
    "session/resume": (params) => openSession(params, true),
    "turn/start": startTurn,
    "turn/steer": (params) => {
      if (!activeTurn(params)) return { accepted: false };
      if (typeof params.text !== "string" || !params.text.trim()) throw new Error("Steer text is required");
      owned.agent.steer(userMessage(params.text));
      return { accepted: true };
    },
    "turn/interrupt": (params) => {
      const turn = activeTurn(params);
      if (!turn) return { accepted: false };
      turn.interrupted = true;
      owned.agent.cancel({ kind: "user" });
      return { accepted: true };
    },
    "server/reply": ({ id, result }) => {
      const request = pending.get(id);
      if (!request) throw new Error("DSH request is no longer active");
      if (request.method === "approval/request" ? !approvalResults.has(result) : !Array.isArray(result?.answers)) {
        throw new Error("Invalid DSH server reply");
      }
      request.finish(result);
      return { accepted: true };
    },
  };

  async function dispatch(line) {
    let request;
    try {
      request = JSON.parse(line);
      if (!Object.hasOwn(methods, request.method)) {
        send({ id: request.id ?? null, error: { code: -32601, message: "Unknown DSH worker method" } });
        return;
      }
      await serviceReady;
      const result = await methods[request.method](request.params ?? {});
      if (request.id !== undefined) send({ id: request.id, result });
    } catch (error) {
      send({ id: request?.id ?? null, error: { code: request ? -32000 : -32700, message: error.message } });
    }
  }
  stream.on("line", (line) => {
    const request = dispatch(line);
    inFlight.add(request);
    void request.finally(() => inFlight.delete(request));
  });
  stream.once("close", async () => {
    closing = true;
    if (owned.turn) {
      owned.turn.interrupted = true;
      owned.agent.cancel({ kind: "user" });
    }
    for (const request of pending.values()) request.abort();
    await Promise.allSettled(inFlight);
    ctx.get("appExit")?.(0);
  });
  return stream;
}

export default {
  name: "a2a-dsh-worker",
  inject: ["agents", "sessions", "sessionQuery", "permissionPresets", "approval", "agentDefaultModel", "llm"],
  apply(ctx) { mountWorker(ctx); },
};
