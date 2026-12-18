import crypto from "node:crypto";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { A2AError } from "../core/constants.mjs";
import { isolatedWorkerEnv } from "./worker-env.mjs";

const runFile = promisify(execFile);

export const outcomeSchema = JSON.stringify({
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
    test_runs: { type: "array", items: { type: "string" } },
  },
  required: ["outcome", "summary", "questions", "test_runs"],
});

const workerInstructions = [
  "You are the B-side coding worker. Work only in this repository and follow the runtime's active permission policy.",
  "A denied tool action is a boundary. Do not try other paths to obtain the same prohibited effect.",
  "Return a structured outcome. If blocked by permissions or incomplete work, return blocked.",
  "If coordinator input is needed, return needs_input and explicit questions before taking the dependent action.",
  "Keep test_runs empty. Summarize any tests you ran in summary and distinguish unverified results.",
].join("\n");

function stopTree(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === "win32") {
    const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    return runFile(taskkill, ["/PID", String(child.pid), "/T", "/F"], { timeout: 5000, windowsHide: true })
      .catch(() => { child.kill(); });
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
  }
}

export function createHeadlessWorker({ name, resolveBinary, authArgs, newSessionId, makeInvocation, parseOutcome, logger = console }) {
  const activeTurns = new Map();

  async function checkDispatch() {
    try {
      const { stdout } = await runFile(resolveBinary(), authArgs, { timeout: 15_000, maxBuffer: 256_000, windowsHide: true, env: isolatedWorkerEnv(name) });
      if (!stdout.trim() || /authentication required|not logged in|not signed in/i.test(stdout)) {
        throw new Error("authentication check did not confirm a login");
      }
    } catch (err) {
      if (err.code === "ENOENT") {
        throw new A2AError("worker_not_installed", name + " CLI was not found. Install its native executable or configure its absolute path.");
      }
      throw new A2AError("worker_not_ready", name + " CLI could not verify its login. Check the CLI and authenticate outside A2A.");
    }
  }

  return {
    name,
    capabilities: {
      midTurnClarification: false,
      midTurnApproval: false,
      sessionResume: true,
      turnSteer: false,
      sharedWorkspace: true,
      structuredTurnOutcome: true,
    },

    async health() {
      try {
        await checkDispatch();
        return { ok: true, authOk: true };
      } catch (err) {
        return { ok: false, authOk: false, detail: err.message };
      }
    },
    checkDispatch,

    async ensureSession({ existingSessionId, cwd }) {
      return {
        nativeSessionId: existingSessionId || newSessionId(),
        reused: Boolean(existingSessionId),
        effectiveConfig: { cwd, mode: "headless", approvalsReviewer: null },
      };
    },

    async startTurn({ taskId, nativeSessionId, instruction, context, cwd, options, emit }) {
      if (activeTurns.has(taskId)) throw new A2AError("task_busy", "headless worker already has an active turn");
      const turnId = crypto.randomUUID();
      const prompt = [workerInstructions, context, instruction].filter(Boolean).join("\n\n");
      const { args, stdin } = makeInvocation({ sessionId: nativeSessionId, prompt, options });
      const child = spawn(resolveBinary(), args, {
        cwd,
        env: isolatedWorkerEnv(name),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      const turn = { child, turnId, interrupted: false, stdout: "", stderr: "", error: null };
      activeTurns.set(taskId, turn);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdin.on("error", () => {});
      const collect = (field) => (text) => {
        if (turn.error) return;
        if (turn[field].length + text.length > 8_000_000) {
          turn.error = new Error("headless worker output exceeded the limit");
          void Promise.resolve(stopTree(child)).catch((err) => logger.warn?.(err.message));
          return;
        }
        turn[field] += text;
      };
      child.stdout.on("data", collect("stdout"));
      child.stderr.on("data", collect("stderr"));
      child.on("error", (err) => { turn.error = err; });
      turn.done = new Promise((resolve) => {
        child.once("close", async (code) => {
          activeTurns.delete(taskId);
          let event;
          try {
            if (turn.interrupted) event = { status: "interrupted", error: "interrupted" };
            else if (turn.error) throw turn.error;
            else if (code !== 0) throw new Error(name + " CLI failed with exit code " + code);
            else event = parseOutcome(turn.stdout, turn.stderr);
          } catch (err) {
            event = { status: "failed", error: err.message };
          }
          try {
            await emit({ type: "turn.completed", turnId, ...event });
          } catch (err) {
            logger.warn?.(err.message);
          } finally {
            resolve();
          }
        });
      });
      await once(child, "spawn");
      try {
        await emit({ type: "turn.started", turnId });
      } catch (error) {
        turn.interrupted = true;
        await stopTree(child);
        throw error;
      }
      child.stdin.end(stdin);
      return { nativeTurnId: turnId };
    },

    async steerTurn() {
      throw new A2AError("unsupported_operation", name + " headless runs support follow-up turns");
    },

    async resolvePendingRequest() {
      throw new A2AError("unsupported_operation", name + " headless runs surface clarifications at turn end");
    },

    async interruptTurn({ taskId, nativeTurnId }) {
      const turn = activeTurns.get(taskId);
      if (!turn || (nativeTurnId && turn.turnId !== nativeTurnId)) return { accepted: false };
      turn.interrupted = true;
      await stopTree(turn.child);
      return { accepted: true };
    },

    async shutdown() {
      await Promise.allSettled([...activeTurns.values()].map(async (turn) => {
        turn.interrupted = true;
        await stopTree(turn.child);
        await turn.done;
      }));
    },
  };
}

export function structuredResult(payload, { nativeSessionId, tokenUsage } = {}) {
  if (!payload || typeof payload !== "object" || !["done", "needs_input", "blocked"].includes(payload.outcome)) {
    throw new Error("headless worker returned no structured result");
  }
  return {
    status: "completed",
    lastMessage: JSON.stringify({ ...payload, test_runs: [] }),
    nativeSessionId,
    tokenUsage,
  };
}
