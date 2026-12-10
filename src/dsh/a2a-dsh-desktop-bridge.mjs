import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ROUTE = "/integrations/dsh-a2a";
const VERSION = "0.2.0";
const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELED", "REJECTED"]);
const OUTCOME_INSTRUCTIONS = [
  "Follow the workspace instructions. If a coordinator decision blocks progress, call ask_user_question and wait for the answer.",
  'Finish with a JSON object containing outcome ("done", "needs_input", or "blocked"), summary, questions (each with id, question, and options), and test_runs. Use empty arrays when applicable.',
].join("\n");

function jsonResponse(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
}

/** Resolve the task transcript by reading only events created after its prompt. */
function summarize(session, firstSeq) {
  let text = "";
  let reason;
  for (let seq = firstSeq; seq < session.seq; seq++) {
    const event = session.eventAt(seq);
    if (event?.type === "turn/start") ({ text, reason } = { text: "", reason: undefined });
    if (event?.type === "assistant/message") {
      const message = event.data.message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
      if (message) text = message;
    }
    if (event?.type === "turn/end") reason = event.data.reason.kind;
  }
  return { text, reason };
}

// Config is injected by the Desktop profile. Token and port paths are explicit
// so a fresh install can use any private directory without claiming a live bridge's files.
export default {
  name: "@local/a2a-core-dsh-bridge",
  inject: ["agents", "webServer", "sessionController", "permissionPresets", "approval"],

  apply(ctx, config = {}) {
    const {
      tokenFile, portFile, workerCwd, agentPreset,
      workerPermissionPreset = "workspace-write",
      workerApprovalPolicy = "ask",
      answererTimeoutMs = 900_000,
    } = config;
    const token = String(tokenFile ? fs.readFileSync(tokenFile, "utf8").trim() : config.token ?? "");
    if (token.length < 16 || !path.isAbsolute(portFile ?? "")) {
      throw new Error("DSH A2A bridge requires a bearer token and an absolute portFile");
    }
    if (!["read-only", "workspace-write", "danger-full-access"].includes(workerPermissionPreset) ||
        !["ask", "never"].includes(workerApprovalPolicy)) {
      throw new Error("DSH A2A bridge received an unsupported permission preset or approval policy");
    }
    const fixedCwd = workerCwd ? fs.realpathSync(workerCwd) : null;
    // shortcut: task IDs and submissions survive only for the plugin lifetime;
    // DSH itself persists the native sessions used by subsequent tasks.
    const tasks = new Map();
    const submissions = new Map();
    const busy = new Map();

    // Derive identity from both the workspace and caller key, so the Desktop
    // session remains resumable across bridge restarts without crossing cwd.
    const sessionIdFor = (cwd, key) => {
      const scopedCwd = process.platform === "win32" ? cwd.toLowerCase() : cwd;
      return "session-" + createHash("sha256").update(JSON.stringify(["a2a-core", scopedCwd, key])).digest("hex").slice(0, 32);
    };

    function getTask(id) {
      const task = tasks.get(id);
      if (!task) throw new Error("Unknown DSH task");
      return task;
    }

    function settle(task, value) {
      const ask = task.ask;
      if (!ask) return;
      task.ask = null;
      task.state = "WORKING";
      ask.resolve(value);
    }

    // Intercept only the turns the bridge owns. Other sessions continue to
    // use the Desktop UI's original question and permission handlers.
    function ask(kind, request, next) {
      const task = busy.get(request.agent?.session?.id);
      if (!task) return next();
      const questions = (request.questions ?? []).map((question) => ({
        ...question,
        options: (question.options ?? []).map((option) => String(option.label ?? option)),
        multi_select: question.multiSelect === true,
      }));
      const unanswered = kind === "approval" ? "cancelled" : {
        answers: questions.map(({ id }) => ({ id, selected: [], custom: "Coordinator unavailable. Stop and report the unresolved decision." })),
      };
      if (task.ask || task.cancelRequested || request.signal?.aborted) return unanswered;
      task.state = "INPUT_REQUIRED";
      const payload = kind === "approval"
        ? { reason: request.reason, tool_name: request.toolName, call_id: request.callId ?? randomUUID() }
        : { questions, call_id: randomUUID() };
      const abort = () => settle(task, unanswered);
      const answer = new Promise((resolve) => {
        task.ask = {
          info: { kind, live: true, asked_at: Date.now(), ...payload },
          resolve,
        };
      });
      const timer = setTimeout(abort, answererTimeoutMs);
      request.signal?.addEventListener("abort", abort, { once: true });
      return answer.finally(() => {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", abort);
      });
    }

    const handlers = {
      "dsh.card": () => ({
        name: "dsh-a2a", host: "dsh-desktop", version: VERSION,
        features: ["task.send", "task.get", "task.reply", "task.cancel", "session.inspect"],
        worker: {
          dynamic_cwd: !fixedCwd, structured_outcome: true,
          workspace: fixedCwd ? { path: fixedCwd } : null,
          permission_preset: workerPermissionPreset, approval_policy: workerApprovalPolicy,
          answerer: { clarifications: true, approvals: workerApprovalPolicy === "ask" },
        },
      }),

      "dsh.session.inspect": ({ session_key, cwd }) => {
        const workspace = cwd ? fs.realpathSync(cwd) : fixedCwd;
        if (!session_key || !workspace) return {};
        const id = sessionIdFor(workspace, session_key);
        const agent = ctx.agents.get(id);
        return { b_thread: agent ? {
          id, cwd: workspace, status: { type: agent.status === "idle" ? "idle" : "active" },
        } : null };
      },

      // Reserve the slot before the first await so a duplicate send can never
      // start a second prompt, even if the first HTTP request has timed out.
      async "dsh.task.send"({ cwd = fixedCwd, instruction, context = "", session_key, idempotency_key }) {
        if (!path.isAbsolute(cwd ?? "") || typeof instruction !== "string" || !instruction.trim() ||
            typeof context !== "string" || typeof idempotency_key !== "string" || !idempotency_key ||
            (session_key != null && typeof session_key !== "string")) {
          throw new Error("DSH task requires absolute cwd, instruction, and idempotency_key");
        }
        cwd = fs.realpathSync(cwd);
        if (!fs.statSync(cwd).isDirectory() || (fixedCwd && cwd !== fixedCwd)) throw new Error("DSH task cwd is unavailable");
        const digest = createHash("sha256").update(JSON.stringify([cwd, instruction, context, session_key])).digest("hex");
        const existing = submissions.get(idempotency_key);
        if (existing) return { task_id: existing.id, state: existing.state, duplicate: true, digest_match: existing.digest === digest };
        const id = randomUUID();
        const sessionId = sessionIdFor(cwd, session_key || id);
        if (busy.has(sessionId)) throw new Error("DSH session already has a bridge task");
        const task = { id, digest, sessionId, state: "PENDING" };
        tasks.set(id, task);
        submissions.set(idempotency_key, task);
        busy.set(sessionId, task);
        void (async () => {
          try {
            let agent = ctx.agents.get(sessionId);
            if (!agent) {
              const created = await ctx.sessionController.create({ sessionId, cwd, ...(agentPreset ? { agentPreset } : {}) });
              if (created?.error && created.error.code !== "session/already-exists") throw new Error(created.error.code);
              agent = ctx.agents.get(sessionId) ?? (await ctx.sessionController.resolveAgent(sessionId))?.agent;
            }
            if (!agent || agent.session.header.cwd !== cwd || agent.status !== "idle") throw new Error("DSH session is busy or has a different cwd");
            if (task.cancelRequested) {
              task.state = "CANCELED";
              return;
            }
            ctx.permissionPresets.set(agent.session, workerPermissionPreset);
            ctx.approval.setPolicy(agent, workerApprovalPolicy);
            const firstSeq = agent.session.seq;
            const prompt = [context, instruction, OUTCOME_INSTRUCTIONS].filter(Boolean).join("\n\n");
            task.state = "WORKING";
            const submitted = await ctx.sessionController.prompt({
              sessionId, requestId: id, content: [{ type: "text", text: prompt }],
            }, AbortSignal.timeout(30_000));
            if (!submitted?.accepted) throw new Error("DSH rejected the prompt");
            await agent.whenIdle();
            const { text, reason } = summarize(agent.session, firstSeq);
            if (task.cancelRequested && ["aborted", "interrupted"].includes(reason)) {
              task.state = "CANCELED";
            } else if (reason === "completed") {
              task.summary = text.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i, "$1");
              task.state = "COMPLETED";
            } else {
              task.error = reason || "turn_end_missing";
              task.state = "FAILED";
            }
          } catch (error) {
            task.error = error.message;
            task.state = "FAILED";
          } finally {
            busy.delete(sessionId);
          }
        })();
        return { task_id: id, session_id: sessionId, state: task.state };
      },

      "dsh.task.get": ({ task_id }) => {
        const task = getTask(task_id);
        return {
          task_id, session_id: task.sessionId, state: task.state,
          pending_input: task.ask?.info ?? null, result_summary: task.summary ?? null,
          error_reason: task.error ?? null,
        };
      },

      "dsh.task.reply": ({ task_id, text, answers }) => {
        const task = getTask(task_id);
        const kind = task.ask?.info.kind;
        if (kind === "approval" && ["approve", "reject"].includes(text)) {
          settle(task, text === "approve" ? "allowed-once" : "rejected");
        } else if (kind === "clarification" && Array.isArray(answers)) {
          settle(task, { answers });
        } else {
          return { accepted: false };
        }
        return { accepted: true };
      },

      async "dsh.task.cancel"({ task_id }) {
        const task = getTask(task_id);
        if (TERMINAL.has(task.state)) return { cancel_accepted: false };
        task.cancelRequested = true;
        if (task.state === "PENDING") return { cancel_accepted: true };
        const result = await ctx.sessionController.cancel({ sessionId: task.sessionId }, AbortSignal.timeout(15_000));
        return { cancel_accepted: result?.accepted === true };
      },
    };

    ctx.on("approval/request", (request, next) => ask("approval", request, next), { prepend: true });
    ctx.on("user-questions/request", (request, next) => ask("clarification", request, next), { prepend: true });

    const routes = [
      ctx.webServer.register({
        kind: "exact", path: ROUTE + "/health",
        handler: (_req, res) => jsonResponse(res, 200, { ok: true, plugin: "dsh-a2a", version: VERSION }),
      }),
      ctx.webServer.register({
        kind: "exact", path: ROUTE + "/rpc",
        handler: async (req, res) => {
          if (req.method !== "POST") return jsonResponse(res, 405, { error: "method_not_allowed" });
          if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? "") ||
              req.headers.authorization !== "Bearer " + token) {
            return jsonResponse(res, 401, { error: "unauthorized" });
          }
          try {
            let body = "";
            for await (const chunk of req) {
              body += chunk;
              if (body.length > 2_000_000) return jsonResponse(res, 413, { error: "body_too_large" });
            }
            const { method, params = {} } = JSON.parse(body);
            if (!Object.hasOwn(handlers, method)) return jsonResponse(res, 404, { error: "unknown_method" });
            jsonResponse(res, 200, { result: await handlers[method](params) });
          } catch (error) {
            jsonResponse(res, 400, { error: "invalid_request", message: error.message });
          }
        },
      }),
    ];

    ctx.effect(() => {
      let publishedPort;
      const publishPort = () => {
        const port = ctx.webServer.port;
        if (!port || port === publishedPort) return;
        const temporary = portFile + "." + process.pid + ".tmp";
        try {
          fs.writeFileSync(temporary, String(port), { mode: 0o600 });
          fs.renameSync(temporary, portFile);
          publishedPort = port;
        } catch (error) {
          ctx.logger.warn("DSH A2A bridge port file: " + error.message);
        }
      };
      publishPort();
      const timer = setInterval(publishPort, 1_000);
      timer.unref();
      return () => {
        clearInterval(timer);
        for (const dispose of routes) dispose();
        for (const task of busy.values()) {
          void handlers["dsh.task.cancel"]({ task_id: task.id }).catch(() => {});
          if (task.ask?.info.kind === "approval") settle(task, "cancelled");
          else settle(task, { answers: [] });
        }
      };
    });
  },
};
