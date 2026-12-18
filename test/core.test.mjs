import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startDaemon } from "../src/daemon.mjs";
import { loadConfig } from "../src/config.mjs";
import { installLeader } from "../src/install-leader.mjs";
import { waitForSharedWs } from "../src/codex-shared-ws.mjs";
import { loadWorkerDriver, WORKER_NAMES } from "../src/drivers/registry.mjs";
import { createA2AEngine } from "../src/core/engine.mjs";
import { validateDriverPolicy, validateWorkspaceCwd } from "../src/core/policy.mjs";
import { auditEffectiveThreadSettings, createCodexAppServerDriver, resolveCodexBinary } from "../src/drivers/codex-app-server.mjs";
import "./antigravity-update.test.mjs";
import "./launcher.test.mjs";
import { captureWorkspaceStatus, diffWorkspaceSnapshots } from "../src/core/workspace.mjs";
import { openLedger } from "../src/core/ledger.mjs";
import { assertWorkerDriver } from "../src/drivers/driver.mjs";
import { mountWorker } from "../src/dsh/a2a-dsh-worker.mjs";
import { createFakeDriver } from "./fake-driver.mjs";

function makeTempSetup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-core-test-"));
  const repoA = path.join(dir, "repoA");
  const repoB = path.join(dir, "repoB");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  const cfg = loadConfig({
    dataDir: path.join(dir, "data"),
    dbPath: path.join(dir, "data", "test.db"),
    portFile: path.join(dir, "data", "port.txt"),
    tokenFile: path.join(dir, "data", "token.txt"),
    answererTimeoutMs: 5000,
    auditEffectiveConfig: true,
    codexWsUrl: "",
  });
  const ledger = openLedger(cfg.dbPath);
  const engine = createA2AEngine({ config: cfg, ledger });
  return { dir, repoA, repoB, cfg, ledger, engine, cleanup: () => { ledger.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

// Minimal text/close WebSocket fixture. The driver uses Node's real client and upgrade handshake.
function mockWebSocketServer(onRpc) {
  const peers = new Set();
  const http = createServer((req, res) => res.writeHead(req.url === "/readyz" ? 200 : 404).end());
  http.on("upgrade", (req, socket, head) => {
    const accept = createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const peer = {
      socket,
      send(message) {
        const body = Buffer.from(JSON.stringify(message));
        const header = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
        socket.write(Buffer.concat([header, body]));
      },
    };
    peers.add(peer);
    socket.on("error", () => {});
    socket.on("close", () => peers.delete(peer));
    let buffer = Buffer.alloc(0);
    function readFrames(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 15;
        let length = buffer[1] & 127;
        const offset = length === 126 ? 4 : 2;
        assert.ok(length < 127, "fixture only handles frames up to 65535 bytes");
        if (buffer.length < offset) return;
        if (offset === 4) length = buffer.readUInt16BE(2);
        assert.ok(buffer[1] & 128, "client frames must be masked");
        if (buffer.length < offset + 4 + length) return;
        const key = buffer.subarray(offset, offset + 4);
        const body = buffer.subarray(offset + 4, offset + 4 + length);
        buffer = buffer.subarray(offset + 4 + length);
        for (let i = 0; i < body.length; i += 1) body[i] ^= key[i % 4];
        if (opcode === 8) {
          socket.end(Buffer.concat([Buffer.from([0x88, body.length]), body]));
          return;
        }
        assert.equal(opcode, 1);
        onRpc(peer, JSON.parse(body));
      }
    }
    socket.on("data", readFrames);
    if (head.length) readFrames(head);
  });
  return {
    http,
    peers,
    broadcast(message) { for (const peer of peers) peer.send(message); },
    async listen(port = 0) {
      await new Promise((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, "127.0.0.1", resolve);
      });
      return http.address().port;
    },
    async close() {
      for (const peer of peers) peer.socket.destroy();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}

test("1. Pluggable non-Codex driver works with zero Codex coupling", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  try {
    const custom = assertWorkerDriver(createFakeDriver("mock-harness"));
    engine.registerDriver(custom);
    const card = await engine.card();
    assert.ok(card.drivers["mock-harness"]);
    await engine.sessionConfigure({ driver: "mock-harness", cwd: repoA, session_key: "s1", model: "x", effort: "low" });
    const sent = await engine.taskSend({
      driver: "mock-harness",
      cwd: repoA,
      session_key: "s1",
      instruction: "run custom harness task",
      idempotency_key: "key-mock-001",
    });
    const done = await engine.taskWait({ task_id: sent.task_id, wait_ms: 5000 });
    assert.equal(done.state, "COMPLETED");
    assert.equal(done.outcome.summary, "ok:run custom harness task");
  } finally {
    cleanup();
  }
});

test("2. Session model confirmation guard, B-side sync, and busy lock detection", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  try {
    const driver = createFakeDriver("codex");
    engine.registerDriver(driver);

    await assert.rejects(
      () => engine.taskSend({ cwd: repoA, session_key: "ses-1", instruction: "init", idempotency_key: "key-unconf-1" }),
      (e) => e.code === "session_model_unconfirmed",
    );

    const conf = await engine.sessionConfigure({
      driver: "codex",
      cwd: repoA,
      session_key: "ses-1",
      model: "gpt-6.2-sol",
      effort: "low",
    });
    assert.equal(conf.confirmed_by_user, true);

    const t1 = await engine.taskSend({ cwd: repoA, session_key: "ses-1", instruction: "task 1", idempotency_key: "key-conf-001" });
    const done1 = await engine.taskWait({ task_id: t1.task_id, wait_ms: 5000 });
    assert.equal(done1.state, "COMPLETED");

    // Reconfiguring via A-side while B-side thread still holds old effort must NOT revert
    await engine.sessionConfigure({
      driver: "codex",
      cwd: repoA,
      session_key: "ses-1",
      model: "gpt-6.2-sol",
      effort: "medium",
    });
    const tMid = await engine.taskSend({ cwd: repoA, session_key: "ses-1", instruction: "task mid", idempotency_key: "key-conf-001b" });
    const doneMid = await engine.taskWait({ task_id: tMid.task_id, wait_ms: 5000 });
    assert.equal(doneMid.state, "COMPLETED");
    assert.equal(driver.calls.startTurn[1].options.effort, "medium");

    // Simulate user switching model/effort directly in B-side UI
    driver.setBThreadState(done1.native_session_id, { model: "gpt-6.2-astra", reasoningEffort: "high" });
    const inspected = await engine.sessionInspect({ driver: "codex", cwd: repoA, session_key: "ses-1" });
    assert.equal(inspected.b_changed_externally, true);
    assert.equal(inspected.configured_model, "gpt-6.2-astra");
    assert.equal(inspected.configured_effort, "high");

    // Next turn adopts B-side's direct update
    const t2 = await engine.taskSend({ cwd: repoA, session_key: "ses-1", instruction: "task 2", idempotency_key: "key-conf-002" });
    const done2 = await engine.taskWait({ task_id: t2.task_id, wait_ms: 5000 });
    assert.equal(done2.state, "COMPLETED");
    assert.equal(driver.calls.startTurn[2].options.model, "gpt-6.2-astra");
    assert.equal(driver.calls.startTurn[2].options.effort, "high");

    // Simulate user actively running a turn inside B-side UI
    driver.setBThreadState(done1.native_session_id, { status: { type: "active" } });
    await assert.rejects(
      () => engine.taskSend({ cwd: repoA, session_key: "ses-1", instruction: "task 3", idempotency_key: "key-conf-003" }),
      (e) => e.code === "thread_busy_in_b",
    );
  } finally {
    cleanup();
  }
});

test("3. Idempotency replay/conflict and per-worktree write mutex across session keys", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  try {
    let releaseTurn1;
    const driver = createFakeDriver("codex", {
      onTurn: async ({ instruction, emit }) => {
        if (instruction === "slow-1") {
          await new Promise((r) => { releaseTurn1 = r; });
        }
        await emit({
          type: "turn.completed",
          status: "completed",
          lastMessage: JSON.stringify({ outcome: "done", summary: instruction, questions: [], test_runs: [] }),
        });
      },
    });
    engine.registerDriver(driver);

    const t1 = await engine.taskSend({
      cwd: repoA,
      session_key: "writer-A",
      model: "gpt-6.2-sol",
      effort: "low",
      instruction: "slow-1",
      idempotency_key: "key-idem-001",
    });
    const replay = await engine.taskSend({
      cwd: repoA,
      session_key: "writer-A",
      model: "gpt-6.2-sol",
      effort: "low",
      instruction: "slow-1",
      idempotency_key: "key-idem-001",
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.task_id, t1.task_id);

    await assert.rejects(
      () =>
        engine.taskSend({
          cwd: repoA,
          session_key: "writer-A",
          model: "gpt-6.2-sol",
          effort: "low",
          instruction: "different!",
          idempotency_key: "key-idem-001",
        }),
      (e) => e.code === "idempotency_conflict",
    );

    // Different session_key on SAME cwd must queue behind writer-A
    const t2 = await engine.taskSend({
      cwd: repoA,
      session_key: "writer-B",
      model: "gpt-6.2-sol",
      effort: "low",
      instruction: "fast-2",
      idempotency_key: "key-idem-002",
    });
    assert.equal(t2.state, "QUEUED");
    assert.equal(t2.behind_task_id, t1.task_id);

    releaseTurn1();
    const d1 = await engine.taskWait({ task_id: t1.task_id, wait_ms: 5000 });
    const d2 = await engine.taskWait({ task_id: t2.task_id, wait_ms: 5000 });
    assert.equal(d1.state, "COMPLETED");
    assert.equal(d2.state, "COMPLETED");
  } finally {
    cleanup();
  }
});

test("4. Blocking ask_id, non-blocking ask, duplicate/conflict reply, and turn-end needs_input", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  try {
    let phase = 0;
    const driver = createFakeDriver("codex", {
      onTurn: async ({ instruction, ask, emit }) => {
        phase += 1;
        if (instruction === "block-and-nonblock") {
          const nbPromise = ask("clarification", { questions: [{ id: "q_nb", question: "style?", options: [] }] }, false);
          await emit({ type: "turn.progress", diff: "diff --git a/x b/x" });
          const ansBlock = await ask("ask_coordinator", { questions: [{ id: "ask_coordinator", question: "port?", options: [] }] }, true);
          const ansNb = await nbPromise;
          await emit({
            type: "turn.completed",
            status: "completed",
            lastMessage: JSON.stringify({
              outcome: "done",
              summary: `block=${ansBlock.text};nb=${ansNb.answers.q_nb.answers[0]}`,
              questions: [],
              test_runs: [{ command: "npm test", exit_code: 0, summary: "pass" }],
            }),
          });
          return;
        }
        if (instruction === "end-needs-input" && phase === 2) {
          await emit({
            type: "turn.completed",
            status: "completed",
            lastMessage: JSON.stringify({
              outcome: "needs_input",
              summary: "Need DB choice",
              questions: [{ id: "db", question: "SQLite or Postgres?", options: ["SQLite", "Postgres"] }],
              test_runs: [],
            }),
          });
          return;
        }
        await emit({
          type: "turn.completed",
          status: "completed",
          lastMessage: JSON.stringify({ outcome: "done", summary: `resumed:${instruction}`, questions: [], test_runs: [] }),
        });
      },
    });
    engine.registerDriver(driver);

    const t1 = await engine.taskSend({
      cwd: repoA,
      session_key: "ask-ses",
      model: "gpt-6.2-sol",
      effort: "medium",
      instruction: "block-and-nonblock",
      idempotency_key: "key-ask-001",
    });

    // Wait until blocking ask triggers INPUT_REQUIRED (non-blocking ask stays visible too)
    let snap = await engine.taskWait({ task_id: t1.task_id, wait_ms: 5000 });
    while (snap.state !== "INPUT_REQUIRED") {
      snap = await engine.taskWait({ task_id: t1.task_id, wait_ms: 5000 });
    }
    assert.equal(snap.pending_input.kind, "ask_coordinator");
    assert.equal(snap.pending_nonblocking_asks.length, 1);

    const blockAskId = snap.pending_input.ask_id;
    const nbAskId = snap.pending_nonblocking_asks[0].ask_id;

    // Reply to non-blocking ask first while blocking ask is still open
    const nbAck = await engine.taskReply({ task_id: t1.task_id, ask_id: nbAskId, text: "strict" });
    assert.equal(nbAck.accepted, true);

    // Reply to blocking ask -> duplicate same reply succeeds; conflicting reply fails
    const blkAck = await engine.taskReply({ task_id: t1.task_id, ask_id: blockAskId, text: "8080" });
    assert.equal(blkAck.resumed, "same_turn");
    const blkDup = await engine.taskReply({ task_id: t1.task_id, ask_id: blockAskId, text: "8080" });
    assert.equal(blkDup.duplicate, true);
    await assert.rejects(
      () => engine.taskReply({ task_id: t1.task_id, ask_id: blockAskId, text: "9090" }),
      (e) => e.code === "ask_conflict",
    );

    const done1 = await engine.taskWait({ task_id: t1.task_id, wait_ms: 5000 });
    assert.equal(done1.state, "COMPLETED");
    assert.equal(done1.outcome.summary, "block=8080;nb=strict");

    // Path 3: turn-end needs_input -> live: false -> resume same threadId
    const t2 = await engine.taskSend({
      cwd: repoA,
      session_key: "ask-ses",
      model: "gpt-6.2-sol",
      effort: "low",
      instruction: "end-needs-input",
      idempotency_key: "key-ask-002",
    });
    const wait2 = await engine.taskWait({ task_id: t2.task_id, wait_ms: 5000 });
    assert.equal(wait2.state, "INPUT_REQUIRED");
    assert.equal(wait2.pending_input.live, false);
    const ack2 = await engine.taskReply({ task_id: t2.task_id, ask_id: wait2.pending_input.ask_id, text: "Use SQLite" });
    assert.equal(ack2.resumed, "next_turn");

    const done2 = await engine.taskWait({ task_id: t2.task_id, wait_ms: 5000 });
    assert.equal(done2.state, "COMPLETED");
    assert.match(done2.outcome.summary, /Use SQLite/);
  } finally {
    cleanup();
  }
});

test("5. Cancel races late reply, steer checks expected_turn_id, and model/effort resets across turns", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  try {
    let cancelEmit = null;
    const driver = createFakeDriver("codex", {
      onTurn: async ({ instruction, ask, emit, isCanceled }) => {
        if (instruction === "cancelable") {
          cancelEmit = emit;
          void ask("command_approval", { approval: { command: "rm -rf /tmp/x", available_decisions: ["accept", "decline", "cancel"] } }, true);
          while (!isCanceled()) await new Promise((r) => setTimeout(r, 20));
          await emit({ type: "turn.completed", status: "interrupted", error: "interrupted" });
          return;
        }
        if (instruction === "steerable") {
          await new Promise((r) => setTimeout(r, 120));
          await emit({
            type: "turn.completed",
            status: "completed",
            lastMessage: JSON.stringify({ outcome: "done", summary: "steered", questions: [], test_runs: [] }),
          });
          return;
        }
        await emit({
          type: "turn.completed",
          status: "completed",
          lastMessage: JSON.stringify({ outcome: "done", summary: instruction, questions: [], test_runs: [] }),
        });
      },
    });
    engine.registerDriver(driver);

    const t1 = await engine.taskSend({
      cwd: repoA,
      session_key: "race-ses",
      model: "gpt-6.2-astra",
      effort: "high",
      instruction: "cancelable",
      idempotency_key: "key-race-001",
    });
    const wait1 = await engine.taskWait({ task_id: t1.task_id, wait_ms: 5000 });
    assert.equal(wait1.state, "INPUT_REQUIRED");
    const askId = wait1.pending_input.ask_id;

    await engine.taskCancel({ task_id: t1.task_id });
    await assert.rejects(
      () => engine.taskReply({ task_id: t1.task_id, ask_id: askId, decision: "accept" }),
      (e) => e.code === "ask_stale",
    );
    const done1 = await engine.taskWait({ task_id: t1.task_id, wait_ms: 5000 });
    assert.equal(done1.state, "CANCELED");
    assert.ok(cancelEmit);

    // Steer with wrong vs right expected_turn_id
    const t2 = await engine.taskSend({
      cwd: repoA,
      session_key: "race-ses",
      model: "gpt-6.2-sol",
      effort: "low",
      instruction: "steerable",
      idempotency_key: "key-race-002",
    });
    const snap2 = await engine.taskGet({ task_id: t2.task_id });
    await assert.rejects(
      () => engine.taskSteer({ task_id: t2.task_id, expected_turn_id: "turn-wrong", instruction: "nudge", idempotency_key: "steer-001" }),
      (e) => e.code === "turn_mismatch",
    );
    const steerAck = await engine.taskSteer({
      task_id: t2.task_id,
      expected_turn_id: snap2.active_turn_id,
      instruction: "also check edge case",
      idempotency_key: "steer-002",
    });
    assert.equal(steerAck.accepted, true);
    const done2 = await engine.taskWait({ task_id: t2.task_id, wait_ms: 5000 });
    assert.equal(done2.state, "COMPLETED");

    // Verify explicit model/effort fell back to sol/low after astra/high turn
    assert.equal(driver.calls.startTurn[0].options.model, "gpt-6.2-astra");
    assert.equal(driver.calls.startTurn[0].options.effort, "high");
    assert.equal(driver.calls.startTurn[1].options.model, "gpt-6.2-sol");
    assert.equal(driver.calls.startTurn[1].options.effort, "low");
  } finally {
    cleanup();
  }
});

test("6. Boot reconcile fails interrupted live tasks while preserving turn-end needs_input", async () => {
  const { dir, repoA, cfg, ledger, engine, cleanup } = makeTempSetup();
  try {
    const driver = createFakeDriver("codex");
    engine.registerDriver(driver);

    const now = Date.now();
    ledger.insertTask({
      task_id: "task-live-dead",
      driver: "codex",
      session_key: "rec-1",
      native_session_id: "thread-live",
      cwd: repoA,
      workspace_key: repoA.toLowerCase(),
      instruction: "x",
      state: "INPUT_REQUIRED",
      created_at: now,
      updated_at: now,
    });
    ledger.insertAsk({
      ask_id: "ask-live-dead",
      task_id: "task-live-dead",
      kind: "ask_coordinator",
      is_blocking: 1,
      live: 1,
      payload_json: "{}",
      status: "OPEN",
      created_at: now,
    });

    ledger.insertTask({
      task_id: "task-turnend-keep",
      driver: "codex",
      session_key: "rec-2",
      native_session_id: "thread-end",
      cwd: repoA,
      workspace_key: repoA.toLowerCase(),
      instruction: "y",
      model: "gpt-6.2-sol",
      effort: "low",
      state: "INPUT_REQUIRED",
      created_at: now + 1,
      updated_at: now + 1,
    });
    ledger.insertAsk({
      ask_id: "ask-turnend-keep",
      task_id: "task-turnend-keep",
      kind: "turn_end_needs_input",
      is_blocking: 1,
      live: 0,
      payload_json: JSON.stringify({ questions: [{ id: "q1", question: "next?" }] }),
      status: "OPEN",
      created_at: now + 1,
    });

    const reconciled = await engine.reconcileOnBoot();
    assert.equal(reconciled, 1);
    assert.equal(ledger.getTask("task-live-dead").state, "FAILED");
    assert.equal(ledger.getTask("task-live-dead").error_reason, "daemon_restarted");
    assert.equal(ledger.getAsk("ask-live-dead").status, "STALE");

    // Turn-end INPUT_REQUIRED survives restart and completes when replied
    assert.equal(ledger.getTask("task-turnend-keep").state, "INPUT_REQUIRED");
    const ack = await engine.taskReply({ task_id: "task-turnend-keep", ask_id: "ask-turnend-keep", text: "go ahead" });
    assert.equal(ack.resumed, "next_turn");
    const done = await engine.taskWait({ task_id: "task-turnend-keep", wait_ms: 5000 });
    assert.equal(done.state, "COMPLETED");
    assert.ok(cfg && dir);
  } finally {
    cleanup();
  }
});

test("7. MCP stdio adapter exposes all 9 tools and handles initialize/tools/list", { timeout: 5000 }, async (t) => {
  const { userHome, workspace } = fixture(t);
  const mcpPath = path.resolve("src/adapter-mcp.mjs");
  const env = {
    ...process.env, A2A_CONFIG_FILE: path.join(userHome, "test.config.json"),
    A2A_DATA_DIR: userHome,
  };
  // This fixture represents A-side even when npm test itself is delegated by A2A.
  delete env.A2A_WORKER_ROLE;
  const child = spawn(process.execPath, [mcpPath], { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    const responses = [];
    const ready = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => reject(new Error(`MCP adapter exited before responding (code=${code})`)));
      createInterface({ input: child.stdout }).on("line", (line) => {
        responses.push(JSON.parse(line));
        if (responses.length === 2) resolve();
      });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    await ready;
    const init = responses.find((r) => r.id === 1);
    const list = responses.find((r) => r.id === 2);
    assert.equal(init.result.serverInfo.name, "a2a-core");
    assert.equal(list.result.tools.length, 9);
    const effort = list.result.tools.find((tool) => tool.name === "a2a_session").inputSchema.properties.effort;
    assert.equal(effort.type, "string");
    assert.equal(effort.enum, undefined, "Effort choices come from the selected worker");
    assert.ok(list.result.tools.some((t) => t.name === "a2a_task_steer"));
  } finally {
    child.kill();
    await closed;
  }
});

test("8. Permissions and elicitation require explicit decisions", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  const requested = { network: { enabled: true } };
  const replies = [];
  engine.registerDriver(createFakeDriver("codex", {
    async onTurn({ ask, emit }) {
      replies.push(await ask("permissions_approval", { approval: { permissions: requested } }));
      replies.push(await ask("elicitation", { approval: { reason: "Test fixture" } }));
      await emit({
        type: "turn.completed",
        status: "completed",
        lastMessage: JSON.stringify({ outcome: "done", summary: "exercised explicit decisions", questions: [], test_runs: [] }),
      });
    },
  }));
  try {
    const task = await engine.taskSend({
      cwd: repoA, instruction: "exercise approval mapping", idempotency_key: "key-approve-8",
      model: "gpt-6.2-sol", effort: "low",
    });
    const start = await engine.taskWait({ task_id: task.task_id, wait_ms: 1000 });
    const reply = (ask, params) => engine.taskReply({ task_id: task.task_id, ask_id: ask.ask_id, ...params });
    await assert.rejects(() => reply(start.pending_input, {}));
    await assert.rejects(() => reply(start.pending_input, { decision: "typo" }));
    await reply(start.pending_input, { decision: "cancel" });
    assert.deepEqual(replies[0].permissions, {});
    const next = await engine.taskWait({ task_id: task.task_id, wait_ms: 1000 });
    assert.equal(next.pending_input.kind, "elicitation");
    await assert.rejects(() => reply(next.pending_input, {}));
    await reply(next.pending_input, { decision: "decline" });
    const done = await engine.taskWait({ task_id: task.task_id, wait_ms: 1000 });
    assert.equal(done.state, "COMPLETED");
    assert.equal(replies[1].action, "decline");
  } finally {
    await engine.shutdown();
    cleanup();
  }
});

test("9. Simultaneous submissions share one workspace writer and replay an identical key", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  let release;
  const waitForRelease = new Promise((resolve) => { release = resolve; });
  const driver = createFakeDriver("codex", {
    async onTurn({ emit }) {
      await waitForRelease;
      await emit({
        type: "turn.completed",
        status: "completed",
        lastMessage: JSON.stringify({ outcome: "done", summary: "ok", questions: [], test_runs: [] }),
      });
    },
  });
  engine.registerDriver(driver);
  try {
    const first = {
      cwd: repoA, session_key: "writer-A", idempotency_key: "key-first-9",
      instruction: "first writer", model: "gpt-6.2-sol", effort: "low",
    };
    const next = { ...first, session_key: "writer-B", idempotency_key: "key-next-9", instruction: "next writer" };
    const [submitted, duplicate, queued] = await Promise.all([
      engine.taskSend(first), engine.taskSend(first), engine.taskSend(next),
    ]);
    assert.equal(submitted.task_id, duplicate.task_id);
    assert.equal(Number(Boolean(submitted.duplicate)) + Number(Boolean(duplicate.duplicate)), 1);
    assert.equal(queued.state, "QUEUED");
    assert.equal(driver.calls.startTurn.length, 1);
    release();
    for (const task of [submitted, queued]) {
      assert.equal((await engine.taskWait({ task_id: task.task_id, wait_ms: 1000 })).state, "COMPLETED");
    }
  } finally {
    await engine.shutdown();
    cleanup();
  }
});

test("10. Canceling a turn-end question releases the workspace without interrupting an idle thread", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  const driver = createFakeDriver("codex", {
    async onTurn({ emit, instruction }) {
      const questions = [{ id: "choice", question: "Which option?" }];
      const outcome = instruction === "first" ? "needs_input" : "done";
      await emit({
        type: "turn.completed",
        status: "completed",
        lastMessage: JSON.stringify({ outcome, summary: instruction, questions, test_runs: [] }),
      });
    },
  });
  let interrupts = 0;
  driver.interruptTurn = async () => {
    interrupts++;
    return { accepted: false };
  };
  engine.registerDriver(driver);
  try {
    const base = { cwd: repoA, model: "gpt-6.2-sol", effort: "low" };
    const first = await engine.taskSend({ ...base, instruction: "first", idempotency_key: "key-first-10" });
    const ask = await engine.taskWait({ task_id: first.task_id, wait_ms: 1000 });
    assert.equal(ask.pending_input.live, false);
    const next = await engine.taskSend({ ...base, instruction: "next", idempotency_key: "key-next-10" });
    assert.equal(next.state, "QUEUED");
    const canceled = await engine.taskCancel({ task_id: first.task_id });
    assert.equal(canceled.state, "CANCELED");
    assert.equal(interrupts, 0);
    await assert.rejects(
      () => engine.taskReply({ task_id: first.task_id, ask_id: ask.pending_input.ask_id, text: "late answer" }),
      (error) => error.code === "ask_stale",
    );
    assert.equal((await engine.taskWait({ task_id: next.task_id, wait_ms: 1000 })).state, "COMPLETED");
  } finally {
    await engine.shutdown();
    cleanup();
  }
});

test("11. Codex completion requires a valid outcome and records observed command exits", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  const driver = createFakeDriver("codex", {
    async onTurn({ instruction, emit }) {
      await emit({
        type: "turn.completed",
        status: "completed",
        lastMessage: instruction === "invalid" ? "No result" : JSON.stringify({
          outcome: "done", summary: "one observed command", questions: [],
          test_runs: [{ command: "unobserved test", cwd: repoA, exit_code: 0, summary: "model report" }],
        }),
        testRuns: instruction === "invalid" ? [] : [
          { command: "observed test", cwd: repoA, exit_code: 0, status: "completed" },
        ],
      });
    },
  });
  driver.capabilities.structuredTurnOutcome = true;
  engine.registerDriver(driver);
  try {
    const base = { cwd: repoA, model: "gpt-6.2-sol", effort: "low" };
    const invalid = await engine.taskSend({ ...base, instruction: "invalid", idempotency_key: "key-invalid-11" });
    assert.equal((await engine.taskWait({ task_id: invalid.task_id, wait_ms: 1000 })).state, "FAILED");
    const verified = await engine.taskSend({ ...base, instruction: "verified", idempotency_key: "key-verified-11" });
    const done = await engine.taskWait({ task_id: verified.task_id, wait_ms: 1000 });
    assert.equal(done.state, "COMPLETED");
    assert.deepEqual(done.test_runs.map(({ command, exit_code }) => [command, exit_code]), [["observed test", 0]]);
  } finally {
    await engine.shutdown();
    cleanup();
  }
});

test("12. Worktree subdirectories share a lock and snapshots detect edits to already dirty files", async () => {
  const { repoA, cleanup } = makeTempSetup();
  try {
    const subdir = path.join(repoA, "nested");
    fs.mkdirSync(subdir);
    const file = path.join(subdir, "tracked.txt");
    const untracked = path.join(subdir, "untracked.txt");
    const git = (...args) => execFileSync("git", ["-C", repoA, ...args], { stdio: "ignore", windowsHide: true });
    git("init");
    fs.writeFileSync(file, "baseline");
    git("add", "nested/tracked.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", "Baseline");
    assert.equal(validateWorkspaceCwd(repoA).workspaceKey, validateWorkspaceCwd(subdir).workspaceKey);

    fs.writeFileSync(file, "staged before");
    git("add", "nested/tracked.txt");
    fs.writeFileSync(file, "dirty before");
    fs.writeFileSync(untracked, "untracked before");
    const before = await captureWorkspaceStatus(subdir);
    fs.writeFileSync(file, "staged after");
    git("add", "nested/tracked.txt");
    fs.writeFileSync(file, "dirty after");
    fs.writeFileSync(untracked, "untracked after");
    const after = await captureWorkspaceStatus(repoA);
    assert.equal(before.available, true);
    assert.equal(after.available, true);
    assert.deepEqual(after.staged, before.staged);
    assert.deepEqual(after.unstaged, before.unstaged);
    assert.deepEqual(after.untracked, before.untracked);
    assert.deepEqual(diffWorkspaceSnapshots(before, after).newly_changed_entries.sort(),
      ["M nested/tracked.txt", "M nested/tracked.txt", "nested/untracked.txt"]);
  } finally {
    cleanup();
  }
});

test("13. A second daemon cannot open or recover a live daemon's ledger", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-daemon-test-"));
  const dataDir = path.join(dir, "data");
  const overrides = {
    dataDir,
    dbPath: path.join(dataDir, "test.db"),
    portFile: path.join(dataDir, "port.txt"),
    tokenFile: path.join(dataDir, "token.txt"),
  };
  let daemon;
  try {
    daemon = await startDaemon(overrides);
    const endpoint = fs.readFileSync(overrides.portFile, "utf8");
    await assert.rejects(() => startDaemon(overrides), /ledger lock/i);
    assert.equal(fs.readFileSync(overrides.portFile, "utf8"), endpoint);
    await daemon.stop();
    daemon = await startDaemon(overrides);
    assert.ok(daemon.port > 0);
  } finally {
    await daemon?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("14. Concurrent reply and steer retries each submit once and cache their acknowledgments", async () => {
  const { engine, repoA, cleanup } = makeTempSetup();
  const requestAsk = Promise.withResolvers();
  const allowSteer = Promise.withResolvers();
  const allowReply = Promise.withResolvers();
  const driver = createFakeDriver("codex", {
    async onTurn({ ask, emit }) {
      await requestAsk.promise;
      await ask("ask_coordinator", { questions: [{ id: "choice", question: "Which option?" }] });
      await emit({
        type: "turn.completed",
        status: "completed",
        lastMessage: JSON.stringify({ outcome: "done", summary: "answered", questions: [], test_runs: [] }),
      });
    },
  });
  const steer = driver.steerTurn;
  driver.steerTurn = async (params) => {
    await allowSteer.promise;
    return steer(params);
  };
  let replies = 0;
  const resolvePending = driver.resolvePendingRequest;
  driver.resolvePendingRequest = async (params) => {
    replies++;
    await allowReply.promise;
    return resolvePending(params);
  };
  engine.registerDriver(driver);
  try {
    const task = await engine.taskSend({
      cwd: repoA, instruction: "ask after steering", idempotency_key: "key-active-14",
      model: "gpt-6.2-sol", effort: "low",
    });
    const active = await engine.taskGet({ task_id: task.task_id });
    const update = {
      task_id: task.task_id, expected_turn_id: active.active_turn_id,
      instruction: "updated input", idempotency_key: "key-steer-14",
    };
    const firstSteer = engine.taskSteer(update);
    await assert.rejects(() => engine.taskSteer(update), (error) => error.code === "steer_delivery_unknown");
    allowSteer.resolve();
    assert.equal((await firstSteer).accepted, true);
    assert.equal((await engine.taskSteer(update)).duplicate, true);
    assert.equal(driver.calls.steerTurn.length, 1);

    requestAsk.resolve();
    const waiting = await engine.taskWait({ task_id: task.task_id, wait_ms: 1000 });
    const reply = { task_id: task.task_id, ask_id: waiting.pending_input.ask_id, text: "answer" };
    const firstReply = engine.taskReply(reply);
    await assert.rejects(() => engine.taskReply(reply), (error) => error.code === "ask_delivery_unknown");
    await assert.rejects(() => engine.taskReply({ ...reply, text: "conflict" }), (error) => error.code === "ask_conflict");
    allowReply.resolve();
    assert.equal((await firstReply).accepted, true);
    assert.equal((await engine.taskReply(reply)).duplicate, true);
    assert.equal(replies, 1);
    assert.equal((await engine.taskWait({ task_id: task.task_id, wait_ms: 1000 })).state, "COMPLETED");
  } finally {
    await engine.shutdown();
    cleanup();
  }
});

const installer = fileURLToPath(new URL("../src/install.mjs", import.meta.url));
const hosts = ["codex", "antigravity", "claude", "dsh"];

function fixture(t, registerCleanup = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-installer-test-"));
  if (registerCleanup) t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userHome = path.join(root, "isolated home");
  const workspace = path.join(root, "shared workspace");
  fs.mkdirSync(userHome);
  fs.mkdirSync(workspace);
  return { root, userHome, workspace };
}

test("Codex selects the newest complete Desktop runtime across local builds and Appx", { skip: process.platform !== "win32" }, (t) => {
  const { userHome } = fixture(t);
  const original = process.env;
  process.env = { ...original, HOME: userHome, USERPROFILE: userHome, LOCALAPPDATA: userHome };
  t.after(() => { process.env = original; });
  delete process.env.A2A_CODEX_BIN;
  delete process.env.CODEX_CLI_PATH;
  const appx = () => path.join(userHome, "OpenAI.Codex_26.1215.2850.0_test");
  const writeRuntime = (dir, mtime) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const file of ["codex.exe", "codex-code-mode-host.exe", "codex-command-runner.exe", "codex-windows-sandbox-setup.exe"]) {
      const target = path.join(dir, file);
      fs.writeFileSync(target, file);
      fs.utimesSync(target, mtime, mtime);
    }
    return path.join(dir, "codex.exe");
  };
  const localBuild = (hash, mtime) => writeRuntime(path.join(userHome, "OpenAI", "Codex", "bin", hash), mtime);
  assert.equal(resolveCodexBinary("", appx), "codex.exe");
  const packaged = writeRuntime(path.join(appx(), "app", "resources"), 200);
  assert.equal(resolveCodexBinary("", appx), packaged);
  const older = localBuild("79f2a96ec42073e9", 100);
  assert.equal(resolveCodexBinary(older, appx), packaged);
  const newer = localBuild("0c5c13f43ecf19fd", 300);
  assert.equal(resolveCodexBinary(packaged, appx), newer);
  const incomplete = localBuild("7a2a96ec420730bc", 400);
  fs.rmSync(path.join(path.dirname(incomplete), "codex-code-mode-host.exe"));
  assert.equal(resolveCodexBinary(incomplete, appx), newer);
  fs.truncateSync(path.join(path.dirname(newer), "codex-code-mode-host.exe"));
  assert.equal(resolveCodexBinary("", appx), packaged);
  fs.rmSync(path.join(path.dirname(packaged), "codex-command-runner.exe"));
  assert.equal(resolveCodexBinary("", appx), older);
  fs.rmSync(path.join(path.dirname(older), "codex-windows-sandbox-setup.exe"));
  assert.throws(() => resolveCodexBinary("", appx), /no complete codex desktop runtime/i);
  assert.equal(resolveCodexBinary(process.execPath, appx), process.execPath);
});

test("Codex discovers later model pages and forwards the default model and effort to the wire", async (t) => {
  const { cfg, engine, repoA, cleanup } = makeTempSetup();
  const cursors = [];
  const requests = {};
  const server = mockWebSocketServer((peer, { id, method, params }) => {
    if (id === undefined) return;
    requests[method] = params;
    let result = {};
    if (method === "account/read") result = { account: { type: "apiKey" } };
    if (method === "model/list") {
      cursors.push(params.cursor);
      result = params.cursor ? { data: [{ id: "gpt-6.3-astra", isDefault: true,
        defaultReasoningEffort: "persistent", supportedReasoningEfforts: ["high", { reasoningEffort: "persistent" }] }],
        nextCursor: "second" } : { data: [{ id: "hidden", hidden: true }, { id: "first" }], nextCursor: "second" };
    }
    if (method === "thread/start") result = { thread: { id: "catalog-thread" } };
    if (method === "turn/start") result = { turn: { id: "catalog-turn" } };
    peer.send({ id, result });
  });
  cfg.requireSessionConfig = false;
  cfg.auditEffectiveConfig = cfg.codex.auditEffectiveConfig = false;
  cfg.codex.wsUrl = "ws://127.0.0.1:" + await server.listen();
  const driver = createCodexAppServerDriver({ config: cfg });
  engine.registerDriver(driver);
  t.after(async () => {
    await engine.shutdown();
    await server.close();
    cleanup();
  });
  const { models } = await driver.inspectBState();
  assert.deepEqual(models.map((m) => m.id), ["first", "gpt-6.3-astra"]);
  assert.deepEqual(models[1].supportedReasoningEfforts, ["high", "persistent"]);
  assert.deepEqual(cursors, [undefined, "second"]);
  await engine.taskSend({ cwd: repoA, instruction: "discover", idempotency_key: "catalog-default" });
  assert.equal(requests["thread/start"].model, "gpt-6.3-astra");
  assert.equal(requests["turn/start"].model, "gpt-6.3-astra");
  assert.equal(requests["turn/start"].effort, "persistent");
  delete requests["thread/start"];
  delete requests["turn/start"];
  const direct = await driver.ensureSession({ cwd: repoA });
  await driver.startTurn({ taskId: "direct", nativeSessionId: direct.nativeSessionId, cwd: repoA,
    instruction: "direct discovery", emit() {} });
  assert.equal(requests["thread/start"].model, "gpt-6.3-astra");
  assert.equal(requests["turn/start"].effort, "persistent");
});

test("implicit dispatch resolves each field by driver and validates discovered defaults", async (t) => {
  const { cfg, engine, repoA, dir, cleanup } = makeTempSetup();
  cfg.requireSessionConfig = false;
  const driver = createFakeDriver();
  engine.registerDriver(driver);
  t.after(async () => { await engine.shutdown(); cleanup(); });
  const state = {
    b_config: { model: "configured", effort: "persistent" }, model: "active", effort: "native",
    models: [{ id: "active", defaultReasoningEffort: "medium" }, { id: "catalog", isDefault: true }],
  };
  driver.inspectBState = async () => state;
  let count = 0;
  const send = async (model, effort) => {
    const sent = await engine.taskSend({ cwd: repoA, instruction: "resolve", idempotency_key: "defaults-" + ++count });
    await engine.taskWait({ task_id: sent.task_id, wait_ms: 3000 });
    const options = driver.calls.startTurn.at(-1).options;
    assert.deepEqual([options.model, options.effort], [model, effort]);
  };
  assert.equal(cfg.codex.defaultModel, undefined);
  assert.equal(cfg.codex.defaultEffort, undefined);
  await send("configured", "persistent");
  state.b_config = {};
  await send("active", "medium");
  state.model = "";
  await send("catalog", "native");
  cfg.codex.allowedModels = ["other"];
  await assert.rejects(send(), { code: "policy_denied" });
  delete cfg.codex.allowedModels;

  const configPath = path.join(dir, "config.json");
  const previous = process.env.A2A_CONFIG_FILE;
  try {
    process.env.A2A_CONFIG_FILE = configPath;
    fs.writeFileSync(configPath, JSON.stringify({ codex: { defaultModel: "active" } }));
    cfg.codex = loadConfig().codex;
    await send("active", "medium");
    fs.writeFileSync(configPath, JSON.stringify({ codex: { defaultModel: "explicit", defaultEffort: "custom" } }));
    cfg.codex = loadConfig().codex;
  } finally {
    if (previous === undefined) delete process.env.A2A_CONFIG_FILE;
    else process.env.A2A_CONFIG_FILE = previous;
  }
  driver.inspectBState = async () => { throw new Error("offline"); };
  await send("explicit", "custom");
  delete cfg.codex.defaultModel;
  delete cfg.codex.defaultEffort;
  await send("", "");
});

function runSetup({ userHome, workspace }, args) {
  return spawnSync(process.execPath, [installer, "--workspace", workspace, ...args], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
    env: {
      ...process.env,
      HOME: userHome,
      USERPROFILE: userHome,
      CODEX_HOME: path.join(userHome, ".codex"),
      A2A_CONFIG_FILE: path.join(userHome, "test.config.json"),
    },
  });
}

test("setup accepts every leader and worker independently without writing in plan mode", async (t) => {
  const context = fixture(t);
  for (const leader of hosts) {
    for (const worker of hosts) {
      await t.test(leader + " → " + worker, () => {
        const result = runSetup(context, ["--a", leader, "--b", worker]);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        const plan = JSON.parse(result.stdout);
        assert.equal(plan.profile, leader + "-" + worker);
        assert.equal(plan.worker, worker);
        assert.equal(plan.applyRequested, false);
        assert.equal(path.basename(plan.configPath), "a2a.config.json");
        assert.equal(path.relative(context.userHome, plan.configPath).split(path.sep)[0], ".a2a-core");
        assert.ok(plan.leader && typeof plan.leader === "object");
      });
    }
  }
  assert.deepEqual(fs.readdirSync(context.userHome), []);
  assert.deepEqual(fs.readdirSync(context.workspace), []);
});

test("setup rejects invalid host, worker, and traversal profile without writing", (t) => {
  const context = fixture(t);
  for (const args of [
    ["--a", "unknown", "--b", "codex"],
    ["--a", "codex", "--b", "unknown"],
    ["--a", "codex", "--b", "dsh", "--profile", "../outside"],
  ]) {
    const result = runSetup(context, args);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /npm run setup|invalid profile/i);
  }
  assert.deepEqual(fs.readdirSync(context.userHome), []);
  assert.deepEqual(fs.readdirSync(context.workspace), []);
});

test("setup accepts DSH transport and worker paths in plan mode", (t) => {
  const context = fixture(t);
  const flags = ["--a", "antigravity", "--b", "dsh"];
  const preview = runSetup(context, [...flags, "--worker-bin", process.execPath,
    "--dsh-transport", "cli", "--dsh-port-file", path.join(context.root, "port"),
    "--dsh-token-file", path.join(context.root, "token")]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).worker, "dsh");
  assert.match(runSetup(context, [...flags, "--dsh-transport", "unknown"]).stderr, /must be bridge, cli, or auto/);
  assert.match(runSetup(context, ["--a", "dsh", "--b", "codex", "--dsh-transport", "bridge"]).stderr, /require --b dsh/);
  assert.deepEqual(fs.readdirSync(context.userHome), []);
  assert.deepEqual(fs.readdirSync(context.workspace), []);
});

test("shared WebSocket setup previews both directions without starting a worker or writing files", (t) => {
  const context = fixture(t);
  const base = ["--a", "antigravity", "--b", "codex", "--check", "--worker-bin", process.execPath];
  const preview = (...args) => {
    const result = runSetup(context, [...base, ...args]);
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.applyRequested, false);
    assert.equal(plan.leader.applied, false);
    assert.equal(plan.health, undefined);
    assert.equal(plan.sharedWs.applied, false);
    return plan.sharedWs;
  };
  const enable = preview("--shared-ws", "--ws-port", "23456");
  assert.equal(enable.wsUrl, "ws://127.0.0.1:23456");
  assert.deepEqual(enable.environment, {
    scope: "viewer-process", name: "CODEX_APP_SERVER_WS_URL",
  });
  assert.equal(enable.startup, "on-demand");
  assert.equal(enable.scheduledTask, undefined);
  assert.equal(preview("--shared-ws").wsUrl, "ws://127.0.0.1:<free-port>");
  const disable = preview("--no-shared-ws");
  assert.equal(disable.wsUrl, null);
  assert.equal(disable.environment.value, undefined);
  assert.equal(disable.scheduledTask, undefined);
  for (const args of [["--shared-ws", "--ws-port", "65536"], ["--no-shared-ws", "--ws-port", "23456"]]) {
    const result = runSetup(context, [...base, ...args]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--ws-port/);
  }
  assert.deepEqual(fs.readdirSync(context.userHome), []);
  assert.deepEqual(fs.readdirSync(context.workspace), []);
});

test("session inspection reports worktree task blockers and compact latest-task previews", async () => {
  const { engine, ledger, repoA, repoB, cleanup } = makeTempSetup();
  try {
    engine.registerDriver(createFakeDriver("codex"));
    execFileSync("git", ["init", "-q"], { cwd: repoA, windowsHide: true });
    const subdir = path.join(repoA, "subdir");
    fs.mkdirSync(subdir);
    const { cwdKey, workspaceKey } = validateWorkspaceCwd(subdir);
    assert.notEqual(cwdKey, workspaceKey);
    for (const [driver, cwd, key, updatedAt] of [
      ["codex", subdir, "a2a-core-ws-sync", 100],
      ["codex", subdir, "configured-only", 150],
      ["codex", subdir, "newer", 200],
      ["codex", repoA, "root-only", 300],
      ["codex", repoB, "other-worktree", 400],
      ["claude", subdir, "other-driver", 500],
    ]) {
      ledger.upsertSession({
        driver, cwd, workspace_key: validateWorkspaceCwd(cwd).cwdKey, session_key: key,
        native_session_id: key === "configured-only" ? "" : "native-" + key,
        configured_model: "gpt-6.2-sol", configured_effort: "low", confirmed_by_user: 1,
        created_at: updatedAt, updated_at: updatedAt,
      });
    }
    for (const task of [
      { task_id: "task-completed-a", session_key: "a2a-core-ws-sync", created_at: 1, updated_at: 3,
        state: "FAILED", instruction: "Earlier task with the same creation time" },
      { task_id: "task-completed-z", session_key: "a2a-core-ws-sync", created_at: 1, updated_at: 2,
        state: "COMPLETED", instruction: "  Review\n\tWS " + "x".repeat(180),
        outcome_json: JSON.stringify({ summary: "  Passed\r\n\t" + "🙂".repeat(180) }), last_message: "Raw worker output" },
      { task_id: "task-newer", session_key: "newer", created_at: 1, updated_at: 1,
        state: "INPUT_REQUIRED", instruction: " Await\n   approval ",
        outcome_json: '{"summary":', last_message: "  Pending\r\n\tuser approval  " },
    ]) {
      ledger.insertTask({
        driver: "codex", cwd: subdir, workspace_key: workspaceKey, ...task,
      });
    }
    const result = await engine.sessionInspect({ cwd: subdir });
    assert.equal(result.session_key, null);
    assert.ok("b_state" in result);
    assert.deepEqual(result.workspace_sessions.map((row) => ({ ...row })), [
      { session_key: "newer", native_session_id: "native-newer", configured_model: "gpt-6.2-sol", configured_effort: "low",
        updated_at: 200, active_task_id: "task-newer", active_task_state: "INPUT_REQUIRED",
        last_task_state: "INPUT_REQUIRED", last_task_instruction: "Await approval", last_task_summary: "Pending user approval" },
      { session_key: "configured-only", native_session_id: "", configured_model: "gpt-6.2-sol", configured_effort: "low",
        updated_at: 150, active_task_id: null, active_task_state: null,
        last_task_state: null, last_task_instruction: null, last_task_summary: null },
      { session_key: "a2a-core-ws-sync", native_session_id: "native-a2a-core-ws-sync", configured_model: "gpt-6.2-sol", configured_effort: "low",
        updated_at: 100, active_task_id: null, active_task_state: null,
        last_task_state: "COMPLETED", last_task_instruction: "Review WS " + "x".repeat(147) + "...",
        last_task_summary: "Passed " + "🙂".repeat(150) + "..." },
    ]);
  } finally {
    cleanup();
  }
});

test("shared Codex WebSocket isolates threads, resolves asks, and reconnects after server loss", { timeout: 15_000 }, async (t) => {
  const { cfg, engine, ledger, repoA, repoB, dir, cleanup } = makeTempSetup();
  let threadCount = 0;
  let initialized = 0;
  let auditedHooks = 0;
  const turns = new Map();
  const workerReplies = [];
  const onRpc = (peer, { id, method, params, result, error }) => {
    if (id === undefined) {
      assert.equal(method, "initialized");
      return;
    }
    if (!method) {
      workerReplies.push({ id, result, error });
      return;
    }
    let response = {};
    if (method === "initialize") initialized++;
    if (method === "account/read") response = { account: { type: "apiKey" } };
    if (method === "thread/start" || method === "thread/resume") {
      assert.equal(params.config["features.hooks"], false);
      assert.equal(params.config["mcp_servers.a2a-core"].enabled, false);
      response = {
        thread: { id: params.threadId || "mock-thread-" + ++threadCount },
        cwd: params.cwd, sandbox: { type: "workspaceWrite", networkAccess: false },
        approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
      };
    }
    if (method === "hooks/list") auditedHooks++;
    if (["mcpServerStatus/list", "hooks/list", "model/list"].includes(method)) response = { data: [] };
    if (method === "turn/start") {
      const turn = { id: "turn-" + (turns.size + 1) };
      turns.set(params.threadId, { peer, turn });
      response = { turn };
    }
    peer.send({ id, result: response });
  };
  let server = mockWebSocketServer(onRpc);
  const port = await server.listen();
  const config = {
    ...cfg, auditEffectiveConfig: true,
    codex: { ...cfg.codex, auditEffectiveConfig: true, home: dir, wsUrl: `ws://127.0.0.1:${port}`, wsTaskProfile: undefined },
  };
  const driver = createCodexAppServerDriver({ config });
  const second = createCodexAppServerDriver({ config });
  t.after(async () => {
    await engine.shutdown();
    await second.shutdown();
    await server.close();
    cleanup();
  });
  engine.registerDriver(driver);
  const card = await engine.card();
  assert.equal(card.drivers.codex.transport, "ws");
  assert.ok(!Object.values(card.drivers.codex).includes(config.codex.wsUrl));
  const task = await engine.taskSend({
    cwd: repoA, session_key: "reuse", instruction: "test primary client", idempotency_key: "ws-task-primary",
    model: "gpt-6.2-sol", effort: "low",
  });
  const { nativeSessionId: otherThread } = await second.ensureSession({ cwd: repoB });
  const otherEvents = [];
  await second.startTurn({ taskId: "other", nativeSessionId: otherThread, cwd: repoB, instruction: "test second client",
    emit: (event) => otherEvents.push(event) });
  const threadId = ledger.getTask(task.task_id).native_session_id;
  assert.ok(turns.has(threadId));
  assert.equal(auditedHooks, 2);
  const notify = (method, params) => server.broadcast({ method, params });
  notify("item/agentMessage/delta", { threadId, delta: "primary" });
  notify("item/agentMessage/delta", { threadId: otherThread, delta: "secondary" });
  notify("turn/completed", { threadId: "desktop-untracked", turn: { status: "completed" } });
  server.broadcast({
    id: 42, method: "item/tool/call", params: {
      threadId, tool: "ask_coordinator", arguments: { question: "Continue?" },
    },
  });
  const blocked = await engine.taskWait({ task_id: task.task_id, wait_ms: 3000 });
  assert.equal(blocked.state, "INPUT_REQUIRED");
  const askId = blocked.pending_input.ask_id;
  assert.equal(ledger.getTask(task.task_id).last_message, "primary");
  await second.health();
  assert.deepEqual(otherEvents.map((event) => event.deltaText), ["secondary"]);
  assert.deepEqual(workerReplies, [], "the second client does not answer a request for a foreign thread");
  notify("serverRequest/resolved", { threadId: otherThread, requestId: 42 });
  await driver.health();
  assert.equal(ledger.getAsk(askId).status, "OPEN");
  notify("serverRequest/resolved", { requestId: 42 });
  await driver.health();
  assert.equal(ledger.getAsk(askId).status, "STALE");
  assert.equal(ledger.getTask(task.task_id).state, "WORKING");
  notify("turn/completed", { threadId: otherThread, turn: { status: "completed" } });
  await second.health();
  await second.shutdown();
  assert.equal((await driver.health()).ok, true);
  assert.equal((await fetch(`http://127.0.0.1:${port}/readyz`)).status, 200);
  assert.equal(initialized, 2);

  await server.close();
  const failed = await engine.taskWait({ task_id: task.task_id, wait_ms: 3000 });
  assert.equal(failed.state, "FAILED");
  assert.match(ledger.getTask(task.task_id).error_reason, /codex_app_server_exited/);
  server = mockWebSocketServer(onRpc);
  await server.listen(port);
  const next = await engine.taskSend({
    cwd: repoA, session_key: "reuse", instruction: "continue on recovered socket", idempotency_key: "ws-reconnect",
  });
  assert.equal(initialized, 3);
  assert.equal(ledger.getTask(next.task_id).native_session_id, threadId);
  const summary = { outcome: "done", summary: "Recovered", questions: [], test_runs: [] };
  notify("item/completed", { threadId, item: { type: "agentMessage", phase: "final_answer", text: JSON.stringify(summary) } });
  notify("turn/completed", { threadId, turn: { ...turns.get(threadId).turn, status: "completed" } });
  assert.equal((await engine.taskWait({ task_id: next.task_id, wait_ms: 3000 })).state, "COMPLETED");
});

test("shared WebSocket readiness still polls after the first 15 seconds", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const fetchProbe = t.mock.method(globalThis, "fetch", async () => {
    now += 20_000;
    return new Response(null, { status: now === 20_000 ? 503 : 200 });
  });
  await waitForSharedWs("ws://127.0.0.1:23456");
  assert.equal(fetchProbe.mock.callCount(), 2);
  assert.equal(fetchProbe.mock.calls[1].arguments[0].pathname, "/readyz");
});

test("an absent loopback listener starts an owned app-server, waits for readiness, and releases it on idle and shutdown", { timeout: 25_000 }, async (t) => {
  const { root, workspace } = fixture(t, false);
  let stopUrl;
  t.after(async () => {
    if (stopUrl) {
      const response = await fetch(stopUrl, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      await response?.text();
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  const probe = mockWebSocketServer(() => {});
  const port = await probe.listen();
  await probe.close();
  const wsUrl = `ws://127.0.0.1:${port}`;
  const stopPath = "/stop-" + crypto.randomUUID();
  const baseUrl = `http://127.0.0.1:${port}`;
  stopUrl = baseUrl + stopPath;

  // Node runs the fake app-server from the fixture, without starting a real Codex process.
  fs.writeFileSync(path.join(workspace, "app-server"), `
    import assert from "node:assert/strict";
    import { createHash } from "node:crypto";
    import { createServer } from "node:http";
    ${mockWebSocketServer.toString()}
    assert.deepEqual(process.argv.slice(2), ["--listen", ${JSON.stringify(wsUrl)}, "--disable", "hooks"]);
    const mock = mockWebSocketServer((peer, { id, method }) => {
      if (id !== undefined) peer.send({ id, result: method === "account/read" ? { account: { type: "apiKey" } } : {} });
    });
    mock.http.removeAllListeners("request");
    let probes = 0;
    mock.http.on("request", (req, res) => {
      if (req.url === "/readyz") return res.writeHead(++probes === 1 ? 503 : 200).end();
      if (req.url === ${JSON.stringify(stopPath)}) {
        res.end("stopping", () => process.exit(0));
        return;
      }
      res.end(String(probes));
    });
    await mock.listen(${port});
    setTimeout(() => process.exit(1), 22000).unref();
  `);
  const moduleUrl = new URL("../src/drivers/codex-app-server.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { setTimeout as delay } from "node:timers/promises";
    import { createCodexAppServerDriver } from ${JSON.stringify(moduleUrl)};
    const driver = createCodexAppServerDriver({ config: { codex: {
      bin: process.execPath, home: process.cwd(), wsUrl: ${JSON.stringify(wsUrl)}, wsTaskProfile: "test-profile", idleMs: 300
    } } });
    try {
      const health = await driver.health();
      assert.equal(health.ok, true, health.detail);
      assert.equal(health.transport, "ws");
      const countUrl = ${JSON.stringify(baseUrl + "/probe-count")};
      const response = await fetch(countUrl);
      assert.ok(Number(await response.text()) >= 2, "the driver waited for a successful readiness check");
      const deadline = Date.now() + 5000;
      for (;;) {
        try {
          const response = await fetch(countUrl, { signal: AbortSignal.timeout(1000) });
          await response.text();
        } catch (err) {
          if (err.cause?.code === "ECONNREFUSED") break;
          // A pooled connection can reset while the child exits. Require a fresh refusal.
          if (!["ECONNRESET", "UND_ERR_SOCKET"].includes(err.cause?.code)) throw err;
        }
        assert.ok(Date.now() < deadline, "idle driver released the listener");
        await delay(50);
      }
      const restarted = await driver.health();
      assert.equal(restarted.ok, true, restarted.detail);
    } finally {
      await driver.shutdown();
    }
  `], { cwd: workspace, encoding: "utf8", timeout: 19_000, windowsHide: true });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const rebound = mockWebSocketServer(() => {});
  assert.equal(await rebound.listen(port), port);
  await rebound.close();
});

test("built-in workers load independently and selection validates the configured default", async () => {
  assert.deepEqual(WORKER_NAMES, hosts);
  assert.equal(loadConfig({ workerDrivers: ["codex"] }).defaultDriver, "codex");
  const config = loadConfig({ workerDrivers: ["dsh", "claude"], defaultDriver: "claude" });
  assert.equal(config.defaultDriver, "claude");
  assert.throws(() => loadConfig({ workerDrivers: ["dsh"], defaultDriver: "codex" }), /defaultDriver/);
  assert.throws(() => loadConfig({ workerDrivers: ["dsh", "dsh"] }), /workerDrivers/);
  await assert.rejects(loadWorkerDriver("constructor", config), /unknown/i);
  for (const host of hosts) {
    const driver = await loadWorkerDriver(host, config);
    try {
      assert.equal(driver.name, host);
    } finally {
      await driver.shutdown?.();
    }
  }
});


test("the core routes an omitted driver to the configured worker without Codex defaults", async (t) => {
  const { root, workspace } = fixture(t, false);
  const config = loadConfig({ workerDrivers: ["antigravity"], requireSessionConfig: true });
  const ledger = openLedger(path.join(workspace, "test.sqlite"));
  const engine = createA2AEngine({ config, ledger });
  t.after(async () => {
    await engine.shutdown();
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const worker = createFakeDriver("antigravity", {
    async onTurn({ emit }) {
      await emit({
        type: "turn.completed",
        status: "completed",
        nativeSessionId: "native-worker-conversation",
        lastMessage: JSON.stringify({ outcome: "done", summary: "ok", questions: [], test_runs: [] }),
      });
    },
  });
  engine.registerDriver(worker);
  const card = await engine.card();
  assert.equal(card.default_driver, "antigravity");
  assert.deepEqual(Object.keys(card.drivers), ["antigravity"]);

  const submit = (key) => engine.taskSend({
    cwd: workspace,
    session_key: "default-worker",
    instruction: "test the default worker",
    idempotency_key: key,
  });
  const first = await submit("try-default-first");
  const done = await engine.taskWait({ task_id: first.task_id, wait_ms: 5_000 });
  assert.equal(done.state, "COMPLETED");
  assert.equal(done.driver, "antigravity");
  assert.equal(done.native_session_id, "native-worker-conversation");
  assert.equal(worker.calls.startTurn[0].options.model, "");
  assert.equal(worker.calls.startTurn[0].options.effort, "");
  const second = await submit("try-default-second");
  assert.equal((await engine.taskWait({ task_id: second.task_id, wait_ms: 5_000 })).state, "COMPLETED");
  assert.equal(worker.calls.startTurn[1].nativeSessionId, "native-worker-conversation");
});


test("workspace leader installs merge MCP entries and repeat safely", async (t) => {
  const { workspace, userHome } = fixture(t);
  const requests = {
    antigravity: path.join(workspace, ".agents", "mcp_config.json"),
    claude: path.join(workspace, ".mcp.json"),
  };
  const adapterPath = path.join(workspace, "adapter.mjs");
  const configPath = path.join(userHome, "profile.json");
  for (const [leader, destination] of Object.entries(requests)) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const unrelated = { command: "test-only", args: ["unchanged"] };
    fs.writeFileSync(destination, JSON.stringify({ mcpServers: { existing: unrelated } }));
    const request = { leader, workspace, adapterPath, configPath, apply: true };
    const installed = await installLeader(request);
    assert.equal(installed.applied, true);
    const after = JSON.parse(fs.readFileSync(destination, "utf8"));
    assert.deepEqual(after.mcpServers.existing, unrelated);
    assert.equal(after.mcpServers["a2a-core"].env.A2A_CONFIG_FILE, configPath);
    assert.equal((await installLeader(request)).changed, false);
    const otherProfile = path.join(userHome, "other-profile.json");
    assert.equal((await installLeader({ ...request, configPath: otherProfile })).changed, true);
    const switched = JSON.parse(fs.readFileSync(destination, "utf8"));
    assert.deepEqual(switched.mcpServers.existing, unrelated);
    assert.equal(switched.mcpServers["a2a-core"].env.A2A_CONFIG_FILE, otherProfile);
  }
});


test("DSH leader emits a reusable overlay bound to the selected profile", async (t) => {
  const { workspace, userHome } = fixture(t);
  const configPath = path.join(userHome, "profile.json");
  const request = {
    leader: "dsh",
    workspace,
    adapterPath: path.join(workspace, "adapter.mjs"),
    configPath,
    apply: true,
  };
  const installed = await installLeader(request);
  assert.equal(installed.applied, true);
  assert.ok(installed.command.includes(installed.destination));
  const overlay = JSON.parse(fs.readFileSync(installed.destination, "utf8"));
  assert.equal(overlay[0].insert[0].config.env.A2A_CONFIG_FILE, configPath);
  assert.equal((await installLeader(request)).changed, false);
});

test("15. INPUT_REQUIRED in one workspace does not block tasks in another workspace", async () => {
  const { engine, repoA, repoB, cleanup } = makeTempSetup();
  const driver = createFakeDriver("codex", {
    async onTurn({ instruction, emit }) {
      const outcome = instruction === "pause-A" ? "needs_input" : "done";
      const questions = outcome === "needs_input" ? [{ id: "q1", question: "Continue?" }] : [];
      await emit({
        type: "turn.completed",
        status: "completed",
        lastMessage: JSON.stringify({ outcome, summary: instruction, questions, test_runs: [] }),
      });
    },
  });
  engine.registerDriver(driver);
  try {
    const tA = await engine.taskSend({ cwd: repoA, session_key: "sA", model: "gpt-6.2-sol", effort: "low", instruction: "pause-A", idempotency_key: "key-iso-a1" });
    const wA = await engine.taskWait({ task_id: tA.task_id, wait_ms: 1000 });
    assert.equal(wA.state, "INPUT_REQUIRED");

    // Different workspace/conversation runs immediately without waiting on repoA's INPUT_REQUIRED
    const tB = await engine.taskSend({ cwd: repoB, session_key: "sB", model: "gpt-6.2-sol", effort: "low", instruction: "run-B", idempotency_key: "key-iso-b1" });
    const wB = await engine.taskWait({ task_id: tB.task_id, wait_ms: 1000 });
    assert.equal(wB.state, "COMPLETED");

    // Same workspace still queues behind repoA's INPUT_REQUIRED task
    const tA2 = await engine.taskSend({ cwd: repoA, session_key: "sA", model: "gpt-6.2-sol", effort: "low", instruction: "run-A2", idempotency_key: "key-iso-a2" });
    assert.equal(tA2.state, "QUEUED");
    assert.equal(tA2.behind_task_id, tA.task_id);

    // Clearing the blocked task unblocks the queued task in repoA
    assert.equal((await engine.taskCancel({ task_id: tA.task_id })).state, "CANCELED");
    assert.equal((await engine.taskWait({ task_id: tA2.task_id, wait_ms: 1000 })).state, "COMPLETED");
  } finally {
    await engine.shutdown();
    cleanup();
  }
});

test("16. Setup --no-audit disables sandbox/approval/policy auditing while --audit enforces it", (t) => {
  const context = fixture(t);
  const auditedPlan = JSON.parse(runSetup(context, ["--a", "antigravity", "--b", "codex"]).stdout);
  assert.equal(auditedPlan.mode, "audited");
  assert.equal(auditedPlan.auditEffectiveConfig, true);

  const unauditedPlan = JSON.parse(runSetup(context, ["--a", "antigravity", "--b", "codex", "--no-audit"]).stdout);
  assert.equal(unauditedPlan.mode, "unaudited");
  assert.equal(unauditedPlan.auditEffectiveConfig, false);

  const strictCfg = loadConfig({ dataDir: context.root, auditEffectiveConfig: true });
  const relaxedCfg = loadConfig({ dataDir: context.root, auditEffectiveConfig: false });

  assert.throws(
    () => validateDriverPolicy(strictCfg, "codex", { model: "custom-model", sandbox: "danger-full-access", approval_policy: "never" }),
    (e) => e.code === "policy_denied",
  );
  const relaxedPolicy = validateDriverPolicy(relaxedCfg, "codex", { model: "custom-model", sandbox: "danger-full-access", approval_policy: "never" });
  assert.equal(relaxedPolicy.model, "custom-model");
  assert.equal(relaxedPolicy.sandbox, "danger-full-access");
  assert.equal(relaxedPolicy.approvalPolicy, "never");

  const driftedThreadRes = {
    cwd: context.workspace,
    sandbox: { type: "dangerFullAccess", networkAccess: true, writableRoots: [context.root] },
    approvalPolicy: "never",
    approvalsReviewer: "guardian_subagent",
  };
  assert.throws(
    () => auditEffectiveThreadSettings(strictCfg.codex, context.workspace, driftedThreadRes, "workspace-write", "on-request"),
    (e) => e.code === "effective_config_mismatch",
  );
  const relaxedThread = auditEffectiveThreadSettings(relaxedCfg.codex, context.workspace, driftedThreadRes, "workspace-write", "on-request");
  assert.equal(relaxedThread.audited, false);
  assert.equal(relaxedThread.approvalPolicy, "never");
});

test("DSH Desktop driver supports legacy bridge approvals and manifest completion", { timeout: 12_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-dsh-legacy-"));
  const portFile = path.join(dir, "port");
  const tokenFile = path.join(dir, "token");
  const route = "/integrations/dsh-a2a";
  const answers = [];
  const decisions = ["accept", "acceptForSession", "decline", "cancel"];
  const statuses = [
    ...decisions.map((_, i) => ({ kind: "approval", live: true, call_id: String(i), reason: "Workspace tool" })),
    { kind: "clarification", live: true, call_id: "q", questions: [{ id: "choice", question: "Select?", options: ["A", "B"] }] },
  ];
  const card = {
    name: "dsh-a2a", host: "dsh-desktop", version: "legacy",
    worker: {
      workspace: { path: dir }, permission_preset: "danger-full-access", approval_policy: "ask",
      answerer: { approvals: true, clarifications: true },
    },
  };
  const server = createServer(async (req, res) => {
    if (req.url === route + "/health") return res.end(JSON.stringify({ plugin: "dsh-a2a" }));
    assert.equal(req.url, route + "/rpc");
    assert.equal(req.headers.authorization, "Bearer legacy-token");
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, params } = JSON.parse(body);
    let result;
    switch (method) {
      case "dsh.card": result = card; break;
      case "dsh.task.send":
        assert.equal(params.cwd, undefined);
        result = { task_id: "remote-dsh-task" };
        break;
      case "dsh.task.get":
        result = statuses[answers.length]
          ? { state: "INPUT_REQUIRED", pending_input: statuses[answers.length] }
          : { state: "COMPLETED", result_summary: { artifacts: ["result.txt"] } };
        break;
      case "dsh.task.reply":
        answers.push(params);
        result = { accepted: true };
        break;
      default: assert.fail("Unexpected bridge method " + method);
    }
    res.end(JSON.stringify({ result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  fs.writeFileSync(portFile, String(server.address().port));
  fs.writeFileSync(tokenFile, "legacy-token");
  const config = { dsh: { transport: "bridge", portFile, tokenFile }, auditEffectiveConfig: false };
  const driver = await loadWorkerDriver("dsh", config);
  const audited = await loadWorkerDriver("dsh", { ...config, auditEffectiveConfig: true });
  try {
    assert.equal((await audited.health()).ok, false);
    assert.equal((await driver.health()).transport, "bridge");
    assert.deepEqual(await driver.inspectBState(), {
      ok: true, authOk: true, transport: "bridge", version: "legacy",
      sandbox: "danger-full-access", approvalPolicy: "ask", models: [],
    });
    const options = { sandbox: "workspace-write", approvalPolicy: "never" };
    const session = await driver.ensureSession({ cwd: dir, options });
    assert.equal(session.effectiveConfig.sandbox, "danger-full-access");
    const { promise, resolve, reject } = Promise.withResolvers();
    await driver.startTurn({
      taskId: "local-dsh-task", nativeSessionId: session.nativeSessionId,
      instruction: "Deliver an artifact.", cwd: dir, options,
      async emit(event) {
        try {
          if (event.type === "turn.pending_request") {
            const reply = event.kind === "command_approval" ? { decision: decisions[answers.length] } :
              { answers: { choice: { answers: ["A", "custom"] } } };
            if (event.kind === "command_approval") {
              assert.deepEqual(event.payload.approval.available_decisions, ["accept", "decline", "cancel"]);
            }
            await driver.resolvePendingRequest({ taskId: "local-dsh-task", requestRef: event.requestRef, reply });
          } else if (event.type === "turn.completed") resolve(event);
        } catch (error) {
          reject(error);
        }
      },
    });
    const result = await promise;
    assert.equal(result.status, "completed");
    assert.deepEqual(JSON.parse(result.lastMessage), { artifacts: ["result.txt"] });
    assert.deepEqual(answers.map(({ text }) => text).slice(0, 4), ["approve", "approve", "reject", "reject"]);
    assert.deepEqual(answers[4].answers, [{ id: "choice", selected: ["A"], custom: "custom" }]);
  } finally {
    await driver.shutdown();
    await audited.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bundled DSH Desktop bridge dispatches distinct workspaces and returns a direct outcome", { timeout: 8_000 }, async () => {
  const { default: plugin } = await import("../src/dsh/a2a-dsh-desktop-bridge.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-dsh-desktop-"));
  const workspace = path.join(dir, "worktree");
  fs.mkdirSync(workspace);
  const handlers = new Map();
  const signals = new Map();
  const agents = new Map();
  let dispose;
  const calls = [];
  const server = createServer((req, res) => handlers.get(req.url)(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const portFile = path.join(dir, "port");
  const tokenFile = path.join(dir, "token");
  fs.writeFileSync(tokenFile, "desktop-test-token");
  const outcome = { outcome: "done", summary: "Complete", questions: [], test_runs: [] };
  plugin.apply({
    agents,
    webServer: {
      port: server.address().port,
      register({ path: route, handler }) { handlers.set(route, handler); return () => handlers.delete(route); },
    },
    on(name, listener) { signals.set(name, listener); },
    effect(setup) { dispose = setup(); },
    logger: console,
    permissionPresets: { set(session, mode) { calls.push([session.header.cwd, mode]); } },
    approval: { setPolicy(_agent, policy) { assert.equal(policy, "ask"); } },
    sessionController: {
      create({ sessionId, cwd }) {
        const events = [];
        agents.set(sessionId, {
          status: "idle", events,
          session: { id: sessionId, header: { cwd }, get seq() { return events.length; }, eventAt(i) { return events[i]; } },
          whenIdle() { return this.idle; },
        });
        return {};
      },
      prompt({ sessionId }) {
        const agent = agents.get(sessionId);
        agent.status = "active";
        agent.idle = (async () => {
          const decision = await signals.get("approval/request")({ agent, reason: "Workspace change" }, () => assert.fail("Not forwarded"));
          assert.equal(decision, "allowed-once");
          agent.events.push({ type: "turn/start" },
            { type: "assistant/message", data: { message: { content: [{ type: "text", text: JSON.stringify(outcome) }] } } },
            { type: "turn/end", data: { reason: { kind: "completed" } } });
          agent.status = "idle";
        })();
        return { accepted: true };
      },
      cancel() { return { accepted: true }; },
    },
  }, { tokenFile, portFile });
  const driver = await loadWorkerDriver("dsh", { dsh: { portFile, tokenFile } });
  try {
    const session = await driver.ensureSession({ cwd: dir });

    for (const [taskId, cwd] of [["one", dir], ["two", workspace], ["three", dir]]) {
      const { promise, resolve, reject } = Promise.withResolvers();
      await driver.startTurn({
        taskId, nativeSessionId: session.nativeSessionId, cwd, instruction: "Finish this task.",
        async emit(event) {
          try {
            if (event.type === "turn.pending_request") {
              await driver.resolvePendingRequest({ taskId, requestRef: event.requestRef, reply: { decision: "accept" } });
            } else if (event.type === "turn.completed") resolve(event);
          } catch (error) {
            reject(error);
          }
        },
      });
      const result = await promise;
      assert.equal(result.status, "completed");
      assert.deepEqual(JSON.parse(result.lastMessage), outcome);
    }
    assert.equal(driver.capabilities.structuredTurnOutcome, true);
    assert.equal(agents.size, 2);
    assert.deepEqual(calls, [[dir, "workspace-write"], [workspace, "workspace-write"], [dir, "workspace-write"]]);
    assert.equal((await driver.inspectBState({ nativeSessionId: session.nativeSessionId, cwd: dir })).b_thread.status.type, "idle");
  } finally {
    await driver.shutdown();
    dispose();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});



test("sandbox, approval policy, and optional allowlists apply uniformly to workers", () => {
  const config = loadConfig({
    workerDrivers: ["antigravity", "codex", "dsh"],
    auditEffectiveConfig: true,
    antigravity: { sandbox: "read-only", allowedModels: ["agy-model"], allowedEfforts: ["low", "none"] },
  });
  for (const driver of config.workerDrivers) {
    assert.throws(() => validateDriverPolicy(config, driver, { sandbox: "danger-full-access" }), { code: "policy_denied" });
    assert.throws(() => validateDriverPolicy(config, driver, { approval_policy: "ask" }), { code: "policy_denied" });
    assert.deepEqual(
      validateDriverPolicy({ ...config, auditEffectiveConfig: false }, driver, {
        model: "custom", effort: "custom", sandbox: "danger-full-access", approvalPolicy: "ask",
      }),
      { model: "custom", effort: "custom", sandbox: "danger-full-access", approvalPolicy: "ask" },
    );
  }
  assert.throws(() => validateDriverPolicy(config, "antigravity", { model: "unknown" }), { code: "policy_denied" });
  assert.throws(() => validateDriverPolicy(config, "antigravity", { effort: "high" }), { code: "policy_denied" });
  assert.deepEqual(validateDriverPolicy(config, "antigravity", { model: "agy-model", effort: "none" }), {
    model: "agy-model", effort: "none", sandbox: "read-only", approvalPolicy: "on-request",
  });
  assert.equal(validateDriverPolicy(config, "codex", { model: "new-codex-model" }).model, "new-codex-model");
  assert.equal(validateDriverPolicy(config, "dsh", { model: "dynamic-dsh-model" }).model, "dynamic-dsh-model");
});

test("drivers with selectable models require confirmation and expose per-driver reuse summaries", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-tri-policy-"));
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    dataDir: root,
    workerDrivers: ["antigravity", "codex", "dsh", "no-inspect", "no-models"],
    requireSessionConfig: true,
  });
  const ledger = openLedger(config.dbPath);
  const engine = createA2AEngine({ config, ledger });
  t.after(async () => {
    await engine.shutdown();
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const blocked = Promise.withResolvers();
  const drivers = config.workerDrivers.map((name) => {
    const models = name === "no-models" ? [] : [{ id: name + "-model" }];
    const driver = createFakeDriver(name, {
      models,
      async onTurn({ instruction, emit }) {
        if (instruction === "review antigravity hold") await blocked.promise;
        await emit({
          type: "turn.completed", status: "completed",
          lastMessage: JSON.stringify({ outcome: "done", summary: `ok:${instruction}`, questions: [], test_runs: [] }),
        });
      },
    });
    if (name === "no-inspect") delete driver.inspectBState;
    engine.registerDriver(driver);
    return driver;
  });
  const submit = (driver, suffix, extra = {}) => engine.taskSend({
    driver,
    cwd,
    session_key: "shared-key",
    instruction: `review ${driver} ${suffix}`,
    idempotency_key: `${driver}-${suffix}`,
    ...extra,
  });
  const complete = async (sent) => {
    const result = await engine.taskWait({ task_id: sent.task_id, wait_ms: 5000 });
    assert.equal(result.state, "COMPLETED");
    return result.native_session_id;
  };
  for (const driver of drivers.slice(0, 3)) {
    const model = driver.name + "-model";
    const effort = driver.name === "codex" ? "low" : "none";
    await assert.rejects(submit(driver.name, "missing"), (error) =>
      error.code === "session_model_unconfirmed" && error.details?.b_state?.models?.[0].id === model);
    await engine.sessionConfigure({ driver: driver.name, cwd, session_key: "shared-key", model, effort, confirmed_by_user: false });
    await assert.rejects(submit(driver.name, "unconfirmed"), { code: "session_model_unconfirmed" });
    const configured = await engine.sessionConfigure({ driver: driver.name, cwd, session_key: "shared-key", model, effort });
    assert.equal(configured.configured_effort, effort);
    const first = await complete(await submit(driver.name, "first"));
    assert.equal(await complete(await submit(driver.name, "second")), first);
    assert.equal(driver.calls.startTurn[1].options.model, model);
    const inspected = await engine.sessionInspect({ driver: driver.name, cwd, session_key: "shared-key" });
    assert.deepEqual(inspected.workspace_sessions.map((session) => [
      session.last_task_state, session.last_task_instruction, session.last_task_summary,
    ]), [["COMPLETED", `review ${driver.name} second`, `ok:review ${driver.name} second`]]);
  }
  for (const driver of drivers.slice(3)) {
    await complete(await submit(driver.name, "implicit"));
    assert.equal(driver.calls.startTurn[0].options.model, "");
  }

  const active = await submit("antigravity", "hold");
  let queued;
  try {
    queued = await submit("dsh", "queued");
    assert.equal(queued.state, "QUEUED");
    assert.equal(queued.behind_task_id, active.task_id);
  } finally {
    blocked.resolve();
  }
  await complete(active);
  await complete(queued);
});

async function mockTriAgentStdio(kind, scenario) {
  const { default: assert } = await import("node:assert/strict");
  const { createInterface } = await import("node:readline");
  const { readFileSync } = await import("node:fs");
  const sessionId = kind + "-persistent-session";
  const terminal = { outcome: "done", summary: "Worker finished", questions: [], test_runs: [] };
  let promptId;
  let mcp;
  let activeTurn;
  let nativeId = 0;
  let loaded = false;
  const replies = new Map();
  const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const respond = (id, result) => send({ id, result });
  const notify = (method, params) => send({ method, params });
  const ask = (method, params) => new Promise((resolve) => {
    const id = "server-" + ++nativeId;
    replies.set(id, resolve);
    send({ id, method, params });
  });
  const settle = (id, result) => {
    const resolve = replies.get(id);
    assert.ok(resolve, "Expected a matching native ask");
    replies.delete(id);
    resolve(result);
  };
  const update = (sessionUpdate, props) => notify("session/update", { sessionId, update: { sessionUpdate, ...props } });
  const outcome = (result) => ({ outcome: result });
  const options = [
    { kind: "allow_once", optionId: "allow-one" },
    { kind: "reject_once", optionId: "reject-one" },
  ];
  const state = {
    sessionId,
    models: { currentModelId: "agy-default-low", availableModels: [{ modelId: "agy-model-high", name: "AGY Model (High)" }] },
    modes: { currentModeId: "default", availableModes: [{ id: "plan" }, { id: "default" }] },
    configOptions: [
      { id: "model", currentValue: "agy-default", options: [{ value: "agy-default" }, { value: "agy-model", name: "AGY Model" }] },
      { id: "thought_level", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
    ],
  };

  if (kind === "cli") {
    const patch = JSON.parse(readFileSync(scenario.overlay, "utf8"));
    assert.equal(patch[0].disabled, true);
    assert.match(patch[1].insert[0].name, /a2a-dsh-worker\.mjs$/);
  }
  async function acpCall(message) {
    const { method, id, params } = message;
    if (method === "initialize") return respond(id, {
      protocolVersion: 1, agentInfo: { version: "1.5.27-test" }, _meta: { antigravity: { tier: "test-tier" } },
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
    });
    if (["session/new", "session/load", "session/resume"].includes(method)) {
      loaded = method !== "session/new";
      assert.equal(params.cwd, scenario.cwd);
      if (loaded) assert.equal(params.sessionId, sessionId);
      mcp = params.mcpServers[0];
      return respond(id, state);
    }
    if (method === "session/set_mode") {
      assert.equal(params.modeId, "plan");
      return respond(id, {});
    }
    if (method === "session/set_config_option") {
      assert.equal(params.value, { model: "agy-model", thought_level: "high" }[params.configId]);
      return respond(id, {});
    }
    if (method === "session/cancel") {
      assert.equal(params.sessionId, sessionId);
      return respond(promptId, { stopReason: "cancelled" });
    }
    if (method !== "session/prompt") throw new Error("Unexpected ACP method " + method);
    assert.equal(params.sessionId, sessionId);
    assert.match(params.prompt[0].text, /ask_coordinator/);
    promptId = id;
    if (loaded) {
      update("agent_message_chunk", { content: { type: "text", text: "Resumed, ready to cancel." } });
      return;
    }
    assert.equal(mcp.type, "http");
    assert.equal(mcp.name, "a2a_coordinator");
    const permission = (toolCall) => ask("session/request_permission", { sessionId, toolCall, options });
    assert.deepEqual(await permission({ toolName: "ask_coordinator", serverName: mcp.name }),
      outcome({ outcome: "selected", optionId: "allow-one" }));
    assert.deepEqual(await permission({
      name: "call_mcp_tool",
      rawInput: { ServerName: mcp.name, ToolName: "ask_coordinator" },
    }),
      outcome({ outcome: "selected", optionId: "allow-one" }));
    assert.deepEqual(await permission({
      name: "mcp_a2a_coordinator_ask_coordinator", kind: "other",
      title: "Run mcp_a2a_coordinator_ask_coordinator",
    }), outcome({ outcome: "selected", optionId: "allow-one" }));
    assert.deepEqual(await permission({ title: "Run mcp_a2a_coordinator_ask_coordinator", kind: "execute" }),
      outcome({ outcome: "selected", optionId: "allow-one" }));
    assert.deepEqual(await permission({ kind: "edit", locations: [{ path: "file" }] }),
      outcome({ outcome: "selected", optionId: "reject-one" }));
    assert.deepEqual(await permission({ kind: "execute" }), outcome({ outcome: "cancelled" }));

    const headers = Object.fromEntries(mcp.headers.map(({ name, value }) => [name, value]));
    const mcpRpc = (method, params, { auth = true, signal, notification = false } = {}) => fetch(mcp.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? headers : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: notification ? undefined : 1, method, params }),
      signal,
    });
    assert.equal((await mcpRpc("initialize", {}, { auth: false })).status, 401);
    assert.equal((await (await mcpRpc("initialize")).json()).result.serverInfo.name, "a2a-coordinator");
    assert.equal((await mcpRpc("notifications/initialized", {}, { notification: true })).status, 202);
    for (const method of ["server/discover", "tools/list"]) {
      assert.equal((await (await mcpRpc(method)).json()).result.tools[0].name, "ask_coordinator");
    }
    const askTool = (question, control) => mcpRpc("tools/call", { name: "ask_coordinator", arguments: { question } }, control);
    const abort = new AbortController();
    const abandoned = askTool("Close my connection", { signal: abort.signal });
    update("tool_call", { toolCallId: "callback", title: "asking" });
    // The parent acknowledges the open request by steering this fixture via a
    // test-only notification written to stdin, then we close the HTTP request.
    replies.set("disconnect", () => abort.abort());
    await assert.rejects(abandoned, { name: "AbortError" });
    const callback = await askTool("Which workspace?").then((response) => response.json());
    assert.equal(callback.result.content[0].text, "Use repo A");
    update("usage_update", { used: 7 });
    update("agent_message_chunk", { content: { type: "text", text: JSON.stringify(terminal) } });
    respond(id, { stopReason: "end_turn" });
  }

  async function cliCall({ id, method, params }) {
    if (method === "initialize") return respond(id, { ok: true, transport: "cli", version: "test" });
    if (method === "models/list") return respond(id, { models: [{ id: "deepseek-test" }], model: "deepseek-test", effort: "none" });
    if (["session/start", "session/resume"].includes(method)) {
      loaded = method === "session/resume";
      assert.equal(params.cwd, scenario.cwd);
      if (loaded) assert.equal(params.sessionId, sessionId);
      assert.deepEqual([params.sandbox, params.approvalPolicy], loaded ? ["workspace-write", "never"] : ["read-only", "ask"]);
      return respond(id, { sessionId, effectiveConfig: { cwd: params.cwd, sandbox: params.sandbox, approvalPolicy: params.approvalPolicy } });
    }
    if (method === "server/reply") {
      respond(id, {});
      settle(params.id, params.result);
      return;
    }
    if (method === "turn/steer") {
      assert.deepEqual(params, { sessionId, turnId: activeTurn, text: "Proceed" });
      notify("turn/progress", { sessionId, turnId: activeTurn, message: "Steered" });
      return respond(id, { accepted: true });
    }
    if (method === "turn/interrupt") {
      assert.equal(params.turnId, activeTurn);
      respond(id, { accepted: true });
      return respond(promptId, { status: "interrupted" });
    }
    if (method !== "turn/start") throw new Error("Unexpected DSH method " + method);
    assert.equal(params.sessionId, sessionId);
    activeTurn = params.turnId;
    promptId = id;
    const scope = { sessionId, turnId: activeTurn };
    notify("turn/progress", { ...scope, message: "Started" });
    if (loaded) return;
    assert.match(params.prompt, /ask_user_question/);
    assert.deepEqual(await ask("user-questions/request", {
      ...scope, questions: [{ id: "q1", question: "Which option?", options: ["A"] }],
    }), { answers: [{ id: "q1", selected: ["A"], custom: "Other" }] });
    for (const decision of ["allowed-once", "rejected", "cancelled"]) {
      assert.equal(await ask("approval/request", { ...scope, reason: "Demo", tool_name: "shell" }), decision);
    }
    respond(id, { status: "completed", output: JSON.stringify(terminal) });
  }

  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    if (!message.method) settle(message.id, message.result);
    else Promise.resolve(kind === "acp" ? acpCall(message) : cliCall(message)).catch((error) => {
      console.error(error);
      process.exitCode = 1;
      respond(message.id, { status: "failed", error: error.message });
    });
  });
}

function mockWorkerEvents() {
  const events = [];
  let signal;
  return {
    emit(event) {
      events.push(event);
      signal?.();
    },
    async next(predicate) {
      for (;;) {
        const index = events.findIndex(predicate);
        if (index !== -1) return events.splice(index, 1)[0];
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Missing worker event. Observed: " + JSON.stringify(events.map((event) => event.type)))), 4000);
          signal = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    },
  };
}

function mockWorkerSpawn(kind, onSpawn) {
  return (bin, args, options) => {
    const input = { cwd: options.cwd, overlay: args[args.indexOf("--patch") + 1] };
    const processCode = "(" + mockTriAgentStdio.toString() + ")(" + JSON.stringify(kind) + ", " + JSON.stringify(input) + ")";
    const child = spawn(process.execPath, ["--input-type=module", "-e", processCode], options);
    onSpawn(bin, args, options, child);
    return child;
  };
}

test("Antigravity ACP inspects, isolates HTTP asks, forwards permissions, resumes, and cancels", { timeout: 15_000 }, async (t) => {
  const { createAntigravityDriver } = await import("../src/drivers/antigravity.mjs");
  const { dir, repoA: cwd, cfg, cleanup } = makeTempSetup();
  let child;
  const parameters = {
    config: { ...cfg, antigravity: { bin: path.join(dir, "agy.exe") } },
    spawnProcess: mockWorkerSpawn("acp", (bin, args, options, proc) => {
      assert.equal(bin, parameters.config.antigravity.bin);
      assert.deepEqual(args, ["acp", "--stdio", "--sandbox"]);
      assert.equal(options.env.A2A_WORKER_ROLE, "antigravity");
      child = proc;
    }),
  };
  const driver = createAntigravityDriver(parameters);
  let restarted;
  t.after(async () => {
    await restarted?.shutdown();
    await driver.shutdown();
    cleanup();
  });
  const catalog = await driver.inspectBState({ cwd });
  assert.equal(catalog.transport, "acp");
  assert.equal(catalog.tier, "test-tier");
  assert.deepEqual(catalog.models.map(({ id, isDefault }) => ({ id, isDefault })), [
    { id: "agy-default", isDefault: true },
    { id: "agy-model", isDefault: false },
  ]);
  assert.deepEqual(catalog.models[0].supportedReasoningEfforts, ["low", "high"]);
  assert.equal(catalog.modes.availableModes[0].id, "plan");
  const previousProbe = child;
  await driver.inspectBState({ cwd });
  assert.notEqual(child, previousProbe, "new inspections must refresh the ACP catalog");
  const options = { model: "agy-model", effort: "high", sandbox: "read-only", approvalPolicy: "on-request" };
  const session = await driver.ensureSession({ cwd, options });
  assert.equal(session.effectiveConfig.mode, "plan");
  const events = mockWorkerEvents();
  const { nativeSessionId } = session;
  await driver.startTurn({ taskId: "acp", nativeSessionId, cwd, instruction: "Perform the work", options, emit: events.emit });
  const request = () => events.next((event) => event.type === "turn.pending_request");
  for (const [kind, decision] of [["command_approval", "accept"], ["file_approval", "decline"], ["command_approval", "cancel"]]) {
    const ask = await request();
    assert.equal(ask.kind, kind);
    assert.deepEqual(ask.payload.approval.available_decisions, ["accept", "decline", "cancel"]);
    await driver.resolvePendingRequest({ taskId: "acp", requestRef: ask.requestRef, reply: { decision } });
  }
  const abandoned = await request();
  assert.equal(abandoned.kind, "ask_coordinator");
  assert.equal(abandoned.payload.questions[0].question, "Close my connection");
  child.stdin.write(JSON.stringify({ id: "disconnect", result: {} }) + "\n");
  assert.equal((await events.next((event) => event.type === "turn.request_resolved")).nativeRequestId, abandoned.nativeRequestId);
  assert.throws(() => abandoned.requestRef.reply({ text: "late" }), { code: "ask_stale" });
  const ask = await request();
  await driver.resolvePendingRequest({ taskId: "acp", requestRef: ask.requestRef, reply: { text: "Use repo A" } });
  assert.equal((await events.next((event) => event.toolCall)).toolCall.title, "asking");
  assert.equal((await events.next((event) => event.tokenUsage)).tokenUsage.used, 7);
  const complete = await events.next((event) => event.type === "turn.completed");
  assert.equal(complete.status, "completed", complete.error);
  assert.equal(JSON.parse(complete.lastMessage).summary, "Worker finished");
  await driver.shutdown();

  restarted = createAntigravityDriver(parameters);
  const resumed = await restarted.ensureSession({ cwd, options, existingSessionId: nativeSessionId });
  assert.equal(resumed.reused, true);
  assert.equal(resumed.nativeSessionId, nativeSessionId);
  const resumedEvents = mockWorkerEvents();
  const turn = await restarted.startTurn({ taskId: "resume", nativeSessionId, cwd, instruction: "Continue", emit: resumedEvents.emit });
  await resumedEvents.next((event) => event.deltaText?.startsWith("Resumed"));
  assert.deepEqual(await restarted.interruptTurn({ taskId: "resume", nativeTurnId: turn.nativeTurnId }), { accepted: true });
  assert.equal((await resumedEvents.next((event) => event.type === "turn.completed")).status, "interrupted");

  const earlyEvents = mockWorkerEvents();
  await restarted.startTurn({
    taskId: "early-cancel", nativeSessionId, cwd, instruction: "Do not dispatch",
    async emit(event) {
      if (event.type === "turn.started") {
        assert.deepEqual(await restarted.interruptTurn({ taskId: "early-cancel", nativeTurnId: event.turnId }), { accepted: true });
      }
      earlyEvents.emit(event);
    },
  });
  assert.equal((await earlyEvents.next((event) => event.type === "turn.completed")).status, "interrupted");

  const shutdownEvents = mockWorkerEvents();
  let recorded = false;
  await restarted.startTurn({
    taskId: "shutdown", nativeSessionId, cwd, instruction: "Continue",
    async emit(event) {
      if (event.type === "turn.completed") {
        await new Promise((resolve) => setTimeout(resolve, 30));
        recorded = true;
      }
      shutdownEvents.emit(event);
    },
  });
  await shutdownEvents.next((event) => event.deltaText?.startsWith("Resumed"));
  await restarted.shutdown();
  assert.equal(recorded, true, "Shutdown must finish recording the canceled turn before closing the ledger");
});

test("DSH CLI stdio inspects, applies sandbox, handles live replies and steer, and resumes a canceled turn", { timeout: 15_000 }, async (t) => {
  const { createDshCliDriver } = await import("../src/drivers/dsh-cli.mjs");
  const { repoA: cwd, cfg, cleanup } = makeTempSetup();
  let probes = 0;
  const driver = createDshCliDriver({
    config: { ...cfg, dsh: { profile: "headless-test", bin: process.execPath } },
    spawnProcess: mockWorkerSpawn("cli", (bin, args, options) => {
      probes++;
      assert.equal(bin, process.execPath);
      assert.deepEqual(args.slice(0, 3), ["--profile", "headless-test", "--patch"]);
      assert.ok(args[3].startsWith(cfg.dataDir));
      assert.equal(options.env.DSH_HOME, process.env.DSH_HOME || path.join(cfg.dataDir, "dsh"));
      assert.equal(options.cwd, cwd);
    }),
  });
  t.after(async () => {
    await driver.shutdown();
    cleanup();
  });
  assert.equal((await driver.inspectBState({ cwd })).models[0].id, "deepseek-test");
  await driver.inspectBState({ cwd });
  assert.equal(probes, 2, "new inspections must refresh the DSH catalog");
  const session = await driver.ensureSession({ cwd, options: { sandbox: "read-only", approvalPolicy: "on-request" } });
  assert.equal(session.effectiveConfig.approvalPolicy, "ask");
  const { nativeSessionId } = session;
  const events = mockWorkerEvents();
  const { nativeTurnId } = await driver.startTurn({ taskId: "cli", nativeSessionId, cwd, instruction: "Do the work", emit: events.emit });
  const request = () => events.next((event) => event.type === "turn.pending_request");
  const ask = await request();
  assert.equal(ask.kind, "clarification");
  assert.deepEqual(await driver.steerTurn({ taskId: "cli", expectedTurnId: nativeTurnId, instruction: "Proceed" }), { accepted: true });
  assert.equal((await events.next((event) => event.deltaText === "Steered")).turnId, nativeTurnId);
  await driver.resolvePendingRequest({ taskId: "cli", requestRef: ask.requestRef, reply: { answers: { q1: { answers: ["A", "Other"] } } } });
  for (const decision of ["accept", "decline", "cancel"]) {
    const approval = await request();
    assert.equal(approval.kind, "command_approval");
    await driver.resolvePendingRequest({ taskId: "cli", requestRef: approval.requestRef, reply: { decision } });
  }
  const complete = await events.next((event) => event.type === "turn.completed");
  assert.equal(complete.status, "completed", complete.error);
  assert.equal(JSON.parse(complete.lastMessage).outcome, "done");
  const resumed = await driver.ensureSession({ cwd, existingSessionId: nativeSessionId, options: { sandbox: "workspace-write", approvalPolicy: "never" } });
  assert.equal(resumed.reused, true);
  const resumedEvents = mockWorkerEvents();
  const turn = await driver.startTurn({ taskId: "cli-second", nativeSessionId, cwd, instruction: "Continue", emit: resumedEvents.emit });
  await resumedEvents.next((event) => event.deltaText === "Started");
  assert.deepEqual(await driver.interruptTurn({ taskId: "cli-second", nativeTurnId: turn.nativeTurnId }), { accepted: true });
  assert.equal((await resumedEvents.next((event) => event.type === "turn.completed")).status, "interrupted");
});


test("Antigravity and DSH install workspace MCP and preserve unrelated workspace rules", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-leader-"));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const args = { workspace, adapterPath: path.join(workspace, "adapter.mjs"), apply: true };
  const agyRule = path.join(workspace, ".agents", "rules", "a2a-core.md");
  const agyPrefix = "---\ntrigger: always_on\n---\n# Existing Antigravity rule\n";
  fs.mkdirSync(path.dirname(agyRule), { recursive: true });
  fs.writeFileSync(agyRule, agyPrefix);
  const agy = await installLeader({ ...args, leader: "antigravity" });
  assert.equal(agy.rulePath, agyRule);
  assert.ok(fs.readFileSync(agyRule, "utf8").startsWith(agyPrefix));
  assert.match(fs.readFileSync(agyRule, "utf8"), /<!-- a2a-core:start -->[\s\S]*ask_question[\s\S]*<!-- a2a-core:end -->/);
  assert.equal((await installLeader({ ...args, leader: "antigravity" })).changed, false);

  const agents = path.join(workspace, "AGENTS.md");
  fs.writeFileSync(agents, "# Existing rule\r\n<!-- a2a-core:start -->\r\nOld rule\r\n<!-- a2a-core:end -->\r\n# Trailing rule\r\n");
  const overlay = path.join(workspace, ".a2a-dsh.patch.yml");
  const unrelated = { insert: [{ id: "other", name: "other-plugin" }] };
  fs.writeFileSync(overlay, JSON.stringify([unrelated]));
  const dsh = await installLeader({ ...args, leader: "dsh" });
  const visible = dsh.desktopSettingsEntry["a2a-core"];
  assert.equal(visible.toolCallTimeoutMs, 120_000);
  assert.equal(visible.alwaysVisible, true);
  const [kept, added] = JSON.parse(fs.readFileSync(overlay, "utf8"));
  assert.deepEqual(kept, unrelated);
  assert.deepEqual(added.insert[0].config, { serverName: "a2a-core", ...visible });
  assert.equal(dsh.dshRulePath, agents);
  const instructions = fs.readFileSync(agents, "utf8");
  assert.ok(instructions.startsWith("# Existing rule\r\n"));
  assert.ok(instructions.endsWith("# Trailing rule\r\n"));
  assert.match(instructions, /<!-- a2a-core:start -->[\s\S]*ask_user_question[\s\S]*<!-- a2a-core:end -->/);
  assert.doesNotMatch(instructions, /Old rule/);
  assert.equal((await installLeader({ ...args, leader: "dsh" })).changed, false);
});

test("Codex leader uses the active isolated CODEX_HOME and preserves timeout settings across profile changes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-codex-leader-"));
  const previousHome = process.env.CODEX_HOME;
  const previousOptions = process.env.NODE_OPTIONS;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    if (previousOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousOptions;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const workspace = path.join(root, "workspace");
  const codexHome = path.join(root, "codex-home");
  fs.mkdirSync(workspace);
  fs.mkdirSync(codexHome);
  process.env.CODEX_HOME = codexHome;
  const toml = path.join(codexHome, "config.toml");
  const preload = path.join(root, "codex-cli.mjs");
  process.env.NODE_OPTIONS = "--import=" + pathToFileURL(preload).href;
  // The Node executable stands in for Codex on every platform. The preload
  // records registration and exposes the corresponding list/get JSON responses.
  fs.writeFileSync(preload, String.raw`
import fs from "node:fs";
import path from "node:path";
const file = path.join(process.env.CODEX_HOME, "config.toml");
const current = fs.readFileSync(file, "utf8");
const [, operation, ...input] = process.argv.slice(1).map((arg, i) => i === 0 ? path.basename(arg) : arg);
const read = (key) => {
  const value = current.match(new RegExp("^" + key + " = (.*)$", "m"))?.[1];
  return value?.startsWith("'") ? value.slice(1, -1) : value ? JSON.parse(value) : undefined;
};
const existing = current.includes("[mcp_servers.a2a-core]");
if (operation === "list") console.log(JSON.stringify(existing ? [{ name: "a2a-core", enabled: true }] : []));
else if (operation === "get") {
  const section = current.slice(current.indexOf("[mcp_servers.a2a-core]"));
  console.log(JSON.stringify({
    transport: { type: "stdio", command: section.match(/^command = (.*)$/m) && JSON.parse(section.match(/^command = (.*)$/m)[1]), args: JSON.parse(section.match(/^args = (.*)$/m)[1]), env: { A2A_CONFIG_FILE: read("A2A_CONFIG_FILE") } },
    tool_timeout_sec: read("tool_timeout_sec"),
  }));
} else if (operation === "add" && !existing) {
  const [, , pair, separator, command, ...args] = input;
  if (separator !== "--" || !pair.startsWith("A2A_CONFIG_FILE=")) process.exit(2);
  fs.appendFileSync(file, "\n[mcp_servers.a2a-core]\ncommand = " + JSON.stringify(command) + "\nargs = " + JSON.stringify(args) + "\ntool_timeout_sec = 137\n\n[mcp_servers.a2a-core.env]\nA2A_CONFIG_FILE = '" + pair.slice(16) + "'\n");
} else process.exit(2);
process.exit(0);
`);
  const existingToml = "# Existing global settings\n[mcp_servers.other]\ncommand = \"other\"\n";
  fs.writeFileSync(toml, existingToml);
  const rules = path.join(workspace, "AGENTS.md");
  fs.writeFileSync(rules, "# OMX rules\n");
  const request = {
    leader: "codex", leaderBin: process.execPath, workspace,
    adapterPath: path.join(workspace, "adapter.mjs"), configPath: path.join(root, "one.json"), apply: true,
  };
  assert.equal((await installLeader(request)).changed, true);
  assert.equal((await installLeader(request)).changed, false);
  const next = { ...request, configPath: path.join(root, "two.json") };
  assert.equal((await installLeader(next)).changed, true);
  assert.equal((await installLeader(next)).changed, false);
  const config = fs.readFileSync(toml, "utf8");
  assert.ok(config.startsWith(existingToml));
  assert.ok(config.includes("A2A_CONFIG_FILE = " + JSON.stringify(next.configPath)));
  assert.match(config, /^tool_timeout_sec = 137$/m);
  const installedRules = fs.readFileSync(rules, "utf8");
  assert.ok(installedRules.startsWith("# OMX rules\n"));
  assert.match(installedRules, /<!-- a2a-core:start -->[\s\S]*request_user_input[\s\S]*<!-- a2a-core:end -->/);
});


test("Bundled DSH Cordis worker relays live tool requests, steering, and interruption", { timeout: 5_000 }, async (t) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = createInterface({ input: output });
  const lines = reader[Symbol.asyncIterator]();
  t.after(() => {
    input.end();
    reader.close();
  });

  const handlers = new Map();
  const events = [];
  let revision;
  let idle = Promise.resolve();
  let flushed = 0;
  const agent = {
    id: "session-worker",
    status: "idle",
    session: { get seq() { return events.length; }, eventAt: (i) => events[i] },
    model: { select() {} },
    whenIdle: () => idle,
    steer(message) { revision = message.content[0].text; },
    cancel() { this.abort.abort(); },
    followup() {
      this.status = "running";
      this.abort = new AbortController();
      const request = { agent: this, signal: this.abort.signal };
      idle = (async () => {
        events.push({ type: "turn/start" });
        const approved = await handlers.get("approval/request")({ ...request, toolName: "bash" }, () => assert.fail());
        if (approved === "cancelled") return;
        assert.equal(approved, "allowed-once");
        const reply = await handlers.get("user-questions/request")({
          ...request,
          questions: [{ id: "q", question: "Which option?", options: [{ label: "A" }] }],
        }, () => assert.fail());
        assert.equal(reply.answers[0].selected[0], "A");
        const text = JSON.stringify({ outcome: "done", summary: revision, questions: [] });
        events.push(
          { type: "assistant/message", data: { message: { content: [{ type: "text", text }] } } },
          { type: "turn/end", data: { reason: { kind: "completed" } } },
        );
      })().finally(() => { this.status = "idle"; });
    },
  };
  const ctx = {
    on: (key, fn) => handlers.set(key, fn),
    get() {},
    agents: { create: async () => ({ agent }) },
    approval: { setPolicy() {} },
    permissionPresets: { resolve() {}, set() {} },
    sessions: { async flush() { flushed++; } },
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "test" }) },
  };
  mountWorker(ctx, { input, output });
  const read = async () => JSON.parse((await lines.next()).value);
  const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");

  send(1, "session/start", { cwd: process.cwd(), sandbox: "read-only", approvalPolicy: "ask" });
  assert.equal((await read()).result.sessionId, agent.id);
  const first = { sessionId: agent.id, turnId: "turn-1" };
  send(2, "turn/start", { ...first, prompt: "Proceed" });
  const approval = await read();
  assert.equal(approval.method, "approval/request");
  assert.equal(approval.params.tool_name, "bash");
  send(3, "turn/steer", { ...first, text: "Use the revised requirement" });
  assert.equal((await read()).result.accepted, true);
  send(4, "server/reply", { id: approval.id, result: "allowed-once" });
  const replies = [await read(), await read()];
  assert.equal(replies.find((message) => message.id === 4).result.accepted, true);
  const clarification = replies.find((message) => message.method === "user-questions/request");
  assert.deepEqual(clarification.params.questions[0].options, ["A"]);
  send(5, "server/reply", { id: clarification.id, result: { answers: [{ id: "q", selected: ["A"] }] } });
  const result = [await read(), await read()].find((message) => message.id === 2).result;
  assert.equal(result.status, "completed");
  assert.equal(JSON.parse(result.output).summary, "Use the revised requirement");
  assert.equal(flushed, 1);

  const second = { ...first, turnId: "turn-2" };
  send(6, "turn/start", { ...second, prompt: "Start again" });
  const pending = await read();
  assert.equal(pending.method, "approval/request");
  send(7, "turn/interrupt", second);
  const interrupted = [await read(), await read(), await read()];
  assert.deepEqual(interrupted.find((message) => message.method === "server/request_resolved").params, { ...second, id: pending.id });
  assert.equal(interrupted.find((message) => message.id === 7).result.accepted, true);
  assert.equal(interrupted.find((message) => message.id === 6).result.status, "interrupted");
  assert.equal(flushed, 2);
});
