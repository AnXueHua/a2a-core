import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "./config.mjs";
import { A2AError } from "./core/constants.mjs";
import { createA2AEngine } from "./core/engine.mjs";
import { openLedger } from "./core/ledger.mjs";
import { createCodexAppServerDriver } from "./drivers/codex-app-server.mjs";
import { assertWorkerDriver } from "./drivers/driver.mjs";

function ensureToken(tokenFile) {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  if (fs.existsSync(tokenFile)) {
    const existing = fs.readFileSync(tokenFile, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const token = crypto.randomBytes(32).toString("hex");
  const tmp = `${tokenFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  if (process.platform === "win32" && fs.existsSync(tokenFile)) {
    try {
      execFileSync("icacls", [tokenFile, "/reset"], { stdio: "ignore", windowsHide: true });
    } catch {
      /* best effort */
    }
  }
  fs.renameSync(tmp, tokenFile);
  if (process.platform === "win32") {
    const user = process.env.USERNAME || os.userInfo().username;
    try {
      execFileSync(
        "icacls",
        [tokenFile, "/inheritance:r", "/grant:r", `${user}:M`, "/grant:r", "SYSTEM:F", "/grant:r", "Administrators:F"],
        { stdio: "ignore", windowsHide: true },
      );
    } catch {
      /* best effort */
    }
  }
  return token;
}

function writePortFile(portFile, port) {
  fs.mkdirSync(path.dirname(portFile), { recursive: true });
  const tmp = `${portFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${port}\n`, "utf8");
  fs.renameSync(tmp, portFile);
}

function timingSafeBearerMatch(authHeader, token) {
  const expected = Buffer.from(`Bearer ${token}`, "utf8");
  const actual = Buffer.from(String(authHeader || ""), "utf8");
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

export async function startDaemon(overrides = {}) {
  const config = loadConfig(overrides);
  fs.mkdirSync(config.dataDir, { recursive: true });
  const token = ensureToken(config.tokenFile);
  const ledger = openLedger(config.dbPath);
  const engine = createA2AEngine({ config, ledger });

  const codexDriver = assertWorkerDriver(createCodexAppServerDriver({ config }));
  engine.registerDriver(codexDriver);

  await engine.reconcileOnBoot();

  const methods = {
    "a2a.card": () => engine.card(),
    "a2a.session.inspect": (p) => engine.sessionInspect(p),
    "a2a.session.configure": (p) => engine.sessionConfigure(p),
    "a2a.task.send": (p) => engine.taskSend(p),
    "a2a.task.steer": (p) => engine.taskSteer(p),
    "a2a.task.get": (p) => engine.taskGet(p),
    "a2a.task.wait": (p) => engine.taskWait(p),
    "a2a.task.reply": (p) => engine.taskReply(p),
    "a2a.task.cancel": (p) => engine.taskCancel(p),
    "a2a.task.list": (p) => engine.taskList(p),
  };

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (req.method === "GET" && urlPath === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, name: "a2a-core", version: "0.1.0", pid: process.pid }));
      return;
    }
    if (req.method !== "POST" || urlPath !== "/rpc") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    const host = String(req.headers.host || "");
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "host_denied" }));
      return;
    }
    if (!timingSafeBearerMatch(req.headers.authorization, token)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "token_denied" }));
      return;
    }

    let raw = "";
    let overflow = false;
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) overflow = true;
    });
    req.on("end", async () => {
      if (overflow) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "payload_too_large" }));
        return;
      }
      let msg;
      try {
        msg = JSON.parse(raw || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
        return;
      }
      const fn = methods[msg.method];
      if (!fn) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: `method not found: ${msg.method}` } }));
        return;
      }
      try {
        const result = await fn(msg.params ?? {});
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result }));
      } catch (err) {
        const isA2A = err instanceof A2AError;
        res.writeHead(isA2A ? 400 : 500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: {
              code: isA2A ? -32000 : -32603,
              message: isA2A ? `${err.code}: ${err.message}` : String(err?.message ?? err),
              data: isA2A ? { error_code: err.code, details: err.details } : undefined,
            },
          }),
        );
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  writePortFile(config.portFile, port);

  async function stop() {
    await engine.shutdown();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  }

  return { config, port, token, ledger, engine, server, stop };
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isEntry) {
  startDaemon()
    .then((d) => {
      console.error(`[a2a-core daemon] listening on 127.0.0.1:${d.port} (pid=${process.pid})`);
      const shutdown = () => {
        void d.stop().finally(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("[a2a-core daemon] fatal:", err);
      process.exit(1);
    });
}
