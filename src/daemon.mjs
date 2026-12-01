import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { loadConfig, normalizePathKey } from "./config.mjs";
import { A2AError } from "./core/constants.mjs";
import { createA2AEngine } from "./core/engine.mjs";
import { openLedger } from "./core/ledger.mjs";
import { createCodexAppServerDriver } from "./drivers/codex-app-server.mjs";
import { assertWorkerDriver } from "./drivers/driver.mjs";

function protectPrivatePath(filename) {
  if (process.platform !== "win32") {
    fs.chmodSync(filename, fs.statSync(filename).isDirectory() ? 0o700 : 0o600);
    return;
  }
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $target = Get-Item -LiteralPath $env:A2A_PRIVATE_PATH -Force
    $isDirectory = $target -is [System.IO.DirectoryInfo]
    $acl = if ($isDirectory) { New-Object System.Security.AccessControl.DirectorySecurity } else { New-Object System.Security.AccessControl.FileSecurity }
    $acl.SetAccessRuleProtection($true, $false)
    $inheritance = if ($isDirectory) { 'ContainerInherit,ObjectInherit' } else { 'None' }
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($sid in (@($user.Value, 'S-1-5-18', 'S-1-5-32-544') | Select-Object -Unique)) {
      $identity = New-Object System.Security.Principal.SecurityIdentifier($sid)
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', $inheritance, 'None', 'Allow')
      $acl.AddAccessRule($rule)
    }
    if ($isDirectory) {
      [System.IO.Directory]::SetAccessControl($target.FullName, $acl)
    } else {
      [System.IO.File]::SetAccessControl($target.FullName, $acl)
    }
  `], {
    env: { ...process.env, A2A_PRIVATE_PATH: filename },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
}

function ensureToken(tokenFile) {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, "", { flag: "wx", mode: 0o600 });
  protectPrivatePath(tokenFile);
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenFile, token + "\n", "utf8");
  return token;
}

function takeDaemonLock(filename) {
  // SQLite releases this separate lock even when the daemon crashes.
  const lock = new DatabaseSync(filename);
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    return lock;
  } catch (err) {
    lock.close();
    throw new Error("Cannot acquire the A2A ledger lock: " + err.message, { cause: err });
  }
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
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true, mode: 0o700 });
  const dataDirKey = normalizePathKey(config.dataDir);
  for (const root of [config.repoRoot, os.homedir()]) {
    const relative = path.relative(dataDirKey, normalizePathKey(root));
    if (relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
      throw new Error("A2A dataDir must be a dedicated runtime directory");
    }
  }
  const directoryLock = takeDaemonLock(path.join(config.dataDir, ".daemon-lock"));
  let ledgerLock;
  let ledger;
  let engine;
  let server;
  function releaseLocks() {
    try { ledgerLock?.close(); } finally { directoryLock.close(); }
  }
  try {
    ledgerLock = takeDaemonLock(config.dbPath + ".daemon-lock");
    protectPrivatePath(config.dataDir);
    const token = ensureToken(config.tokenFile);
    for (const filename of [config.dbPath, config.dbPath + "-wal", config.dbPath + "-shm"]) {
      if (fs.existsSync(filename)) protectPrivatePath(filename);
    }
    ledger = openLedger(config.dbPath);
    engine = createA2AEngine({ config, ledger });
    const instance = crypto.randomUUID();
    const seen = new Map();
    const mac = (payload) => crypto.createHmac("sha256", token).update(payload).digest("hex");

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

    server = http.createServer((req, res) => {
      const [urlPath, query] = (req.url || "").split("?", 2);
      if (req.method === "GET" && urlPath === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        const challenge = new URLSearchParams(query).get("challenge");
        const proof = /^[0-9a-f]{64}$/.test(challenge ?? "") ? mac("health:" + instance + ":" + challenge) : undefined;
        res.end(JSON.stringify({ ok: true, name: "a2a-core", version: "0.1.0", pid: process.pid, instance, proof }));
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
      const bearerOk = timingSafeBearerMatch(req.headers.authorization, token);
      const signedAt = Number(req.headers["x-a2a-timestamp"]);
      const nonce = req.headers["x-a2a-nonce"];
      const signature = req.headers["x-a2a-signature"];
      if (!bearerOk && (!Number.isSafeInteger(signedAt) || !/^[0-9a-f]{64}$/.test(nonce ?? "")
        || !/^[0-9a-f]{64}$/.test(signature ?? ""))) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "token_denied" }));
        return;
      }

      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size <= 2_000_000) chunks.push(chunk);
      });
      req.on("end", async () => {
        if (size > 2_000_000) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "payload_too_large" }));
          return;
        }
        const raw = Buffer.concat(chunks);
        if (!bearerOk) {
          const now = Date.now();
          const toSign = Buffer.concat([Buffer.from("rpc:" + instance + ":" + signedAt + ":" + nonce + ":"), raw]);
          const signed = crypto.timingSafeEqual(Buffer.from(mac(toSign), "hex"), Buffer.from(signature, "hex"));
          for (const [prior, expires] of seen) if (expires < now) seen.delete(prior);
          if (!signed || Math.abs(now - signedAt) > 60_000 || seen.has(nonce)) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "signature_denied" }));
            return;
          }
          seen.set(nonce, signedAt + 60_000);
        }
        let msg;
        try {
          msg = JSON.parse(raw.toString("utf8") || "{}");
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
          return;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }));
          return;
        }
        const fn = Object.hasOwn(methods, msg.method) ? methods[msg.method] : undefined;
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

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    writePortFile(config.portFile, port);

    let stopping;
    function stop() {
      stopping ??= (async () => {
        const closed = new Promise((resolve) => server.close(resolve));
        try {
          await engine.shutdown();
        } finally {
          await closed;
          try { ledger.close(); } finally { releaseLocks(); }
        }
      })();
      return stopping;
    }

    return { config, port, token, ledger, engine, server, stop };
  } catch (err) {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    try {
      await engine?.shutdown();
    } finally {
      try { ledger?.close(); } finally { releaseLocks(); }
    }
    throw err;
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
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
