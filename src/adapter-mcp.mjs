import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";

if (process.env.A2A_WORKER_ROLE) {
  console.error("A2A Leader MCP is disabled in worker subprocesses.");
  process.exit(1);
}

const PROTOCOL = "2025-06-18";
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_PATH = path.join(THIS_DIR, "daemon.mjs");
const config = loadConfig();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readPort() {
  try {
    return Number(fs.readFileSync(config.portFile, "utf8").trim());
  } catch {
    return 0;
  }
}

function readToken() {
  try {
    return fs.readFileSync(config.tokenFile, "utf8").trim();
  } catch {
    return "";
  }
}

async function readHealthyEndpoint() {
  const port = readPort();
  const token = readToken();
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(token)) return null;
  const challenge = crypto.randomBytes(32).toString("hex");
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health?challenge=${challenge}`, {
      redirect: "error", signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json?.ok || typeof json.instance !== "string" || !/^[0-9a-f]{64}$/.test(json.proof ?? "")) return null;
    const expected = crypto.createHmac("sha256", token).update("health:" + json.instance + ":" + challenge).digest();
    if (!crypto.timingSafeEqual(expected, Buffer.from(json.proof, "hex"))) return null;
    return { port, token, instance: json.instance };
  } catch {
    return null;
  }
}

let bootPromise = null;
async function ensureDaemonRunning() {
  const current = await readHealthyEndpoint();
  if (current) return current;
  if (bootPromise) return bootPromise;

  bootPromise = (async () => {
    const again = await readHealthyEndpoint();
    if (again) return again;

    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(?:CODEX_APP_SERVER_WS_URL|CODEX_APP_SERVER_FORCE_CLI|A2A_CODEX_WS_URL)$/i.test(key)) delete env[key];
    }
    const child = spawn(process.execPath, [DAEMON_PATH], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    child.on("error", () => {});
    child.unref();

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const endpoint = await readHealthyEndpoint();
      if (endpoint) return endpoint;
      await sleep(150);
    }
    throw new Error("a2a-core daemon failed to start within 10s");
  })();

  try {
    return await bootPromise;
  } finally {
    bootPromise = null;
  }
}

async function rpc(method, params) {
  const { port, token, instance } = await ensureDaemonRunning();
  const timestamp = Date.now();
  const nonce = crypto.randomBytes(32).toString("hex");
  const requestBody = JSON.stringify({ jsonrpc: "2.0", id: timestamp, method, params: params ?? {} });
  const signature = crypto.createHmac("sha256", token)
    .update("rpc:" + instance + ":" + timestamp + ":" + nonce + ":")
    .update(requestBody)
    .digest("hex");
  const res = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-a2a-signature": signature,
      "x-a2a-timestamp": String(timestamp),
      "x-a2a-nonce": nonce,
    },
    body: requestBody,
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const msg = body.error?.message || `http ${res.status}`;
    const data = body.error?.data ? ` ${JSON.stringify(body.error.data)}` : "";
    throw new Error(`${msg}${data}`);
  }
  return body.result;
}

const TOOLS = [
  {
    name: "a2a_card",
    rpc: "a2a.card",
    desc: "List live loaded worker drivers, capabilities, health/rate-limits, and state machine limits.",
    schema: {},
  },
  {
    name: "a2a_session",
    desc: "Inspect B-side live state/models/thread settings or confirm/update B-side model and reasoning effort for a session_key.",
    schema: {
      properties: {
        action: { type: "string", enum: ["inspect", "configure"] },
        driver: { type: "string", description: "Worker driver name. Omit to use the configured default." },
        cwd: { type: "string", description: "Absolute project workspace path shared with B-side." },
        session_key: { type: "string", description: "Stable session key for A->B continuity." },
        model: { type: "string", description: "Required for configure. Use a model ID from the worker's latest b_state.models." },
        effort: { type: "string", description: "Required for configure. Use an effort supported by the worker, or none when effort is unavailable." },
        confirmed_by_user: { type: "boolean" },
      },
      required: ["action", "cwd"],
    },
  },
  {
    name: "a2a_task_send",
    rpc: "a2a.task.send",
    desc: "Send a durable coding/testing task to B-side in the shared workspace cwd. Enforces idempotency_key, per-worktree write mutex, and confirmed session model/effort.",
    schema: {
      properties: {
        driver: { type: "string", description: "Worker driver name. Omit to use the configured default." },
        cwd: { type: "string", description: "Absolute project workspace path." },
        instruction: { type: "string" },
        context: { type: "string" },
        idempotency_key: { type: "string", minLength: 8, maxLength: 128 },
        session_key: { type: "string" },
        options: {
          type: "object",
          additionalProperties: false,
          properties: { model: { type: "string" }, effort: { type: "string" } },
        },
        model: { type: "string" },
        effort: { type: "string" },
        sandbox: { type: "string", enum: ["workspace-write", "read-only"] },
        approval_policy: { type: "string", enum: ["on-request", "untrusted", "never"] },
      },
      required: ["cwd", "instruction", "idempotency_key"],
    },
  },
  {
    name: "a2a_task_steer",
    rpc: "a2a.task.steer",
    desc: "Steer an active WORKING turn with expected_turn_id (does not spawn a new turn or change model/effort/sandbox).",
    schema: {
      properties: {
        task_id: { type: "string" },
        expected_turn_id: { type: "string" },
        instruction: { type: "string" },
        idempotency_key: { type: "string", minLength: 8, maxLength: 128 },
      },
      required: ["task_id", "expected_turn_id", "instruction", "idempotency_key"],
    },
  },
  {
    name: "a2a_task_get",
    rpc: "a2a.task.get",
    desc: "Non-blocking snapshot of task state, pending_input (with ask_id), non-blocking asks, workspace diff, and test runs.",
    schema: {
      properties: { task_id: { type: "string" } },
      required: ["task_id"],
    },
  },
  {
    name: "a2a_task_wait",
    rpc: "a2a.task.wait",
    desc: "Wait up to wait_ms (<=45000) for terminal state, INPUT_REQUIRED, or new non-blocking asks.",
    schema: {
      properties: {
        task_id: { type: "string" },
        wait_ms: { type: "integer", minimum: 0, maximum: 45000 },
      },
      required: ["task_id"],
    },
  },
  {
    name: "a2a_task_reply",
    rpc: "a2a.task.reply",
    desc: "Reply to a specific ask_id (blocking mid-turn ask, non-blocking ask, approval, or turn-end needs_input).",
    schema: {
      properties: {
        task_id: { type: "string" },
        ask_id: { type: "string" },
        text: { type: "string" },
        decision: { type: "string" },
        answers: {},
        permissions: { type: "object" },
        scope: { type: "string", enum: ["turn", "session"] },
      },
      required: ["task_id", "ask_id"],
    },
  },
  {
    name: "a2a_task_cancel",
    rpc: "a2a.task.cancel",
    desc: "Cancel a QUEUED or active task (interrupts worker turn; final state settles via turn completion).",
    schema: {
      properties: { task_id: { type: "string" } },
      required: ["task_id"],
    },
  },
  {
    name: "a2a_task_list",
    rpc: "a2a.task.list",
    desc: "List recent A2A tasks across sessions.",
    schema: {
      properties: { limit: { type: "integer", minimum: 1, maximum: 200 } },
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (!m || m.id === undefined || m.method === undefined) return;
  (async () => {
    switch (m.method) {
      case "initialize":
        return send({
          jsonrpc: "2.0",
          id: m.id,
          result: {
            protocolVersion: PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: { name: "a2a-core", version: "0.1.0" },
          },
        });
      case "ping":
        return send({ jsonrpc: "2.0", id: m.id, result: {} });
      case "tools/list":
        return send({
          jsonrpc: "2.0",
          id: m.id,
          result: {
            tools: TOOLS.map((t) => ({
              name: t.name,
              description: t.desc,
              inputSchema: { type: "object", additionalProperties: false, ...t.schema },
            })),
          },
        });
      case "tools/call": {
        const name = m.params?.name;
        const args = m.params?.arguments ?? {};
        const tool = TOOLS.find((t) => t.name === name);
        if (!tool) {
          return send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `unknown tool ${name}` } });
        }
        try {
          let rpcMethod = tool.rpc;
          let rpcParams = args;
          if (name === "a2a_session") {
            rpcMethod = args.action === "configure" ? "a2a.session.configure" : "a2a.session.inspect";
          }
          const result = await rpc(rpcMethod, rpcParams);
          return send({
            jsonrpc: "2.0",
            id: m.id,
            result: { content: [{ type: "text", text: JSON.stringify(result) }] },
          });
        } catch (err) {
          return send({
            jsonrpc: "2.0",
            id: m.id,
            result: { content: [{ type: "text", text: String(err?.message ?? err) }], isError: true },
          });
        }
      }
      default:
        return send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
    }
  })().catch((err) => {
    send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: String(err?.message ?? err) } });
  });
});

process.stdin.resume();
