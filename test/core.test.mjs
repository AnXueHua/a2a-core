import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../src/daemon.mjs";
import { loadConfig } from "../src/config.mjs";
import { installLeader } from "../src/install-leader.mjs";
import { waitForSharedWs } from "../src/codex-shared-ws.mjs";
import { loadWorkerDriver, WORKER_NAMES } from "../src/drivers/registry.mjs";
import { createA2AEngine } from "../src/core/engine.mjs";
import { validateDriverPolicy, validateWorkspaceCwd } from "../src/core/policy.mjs";
import { auditEffectiveThreadSettings, createCodexAppServerDriver } from "../src/drivers/codex-app-server.mjs";
import { captureWorkspaceStatus, diffWorkspaceSnapshots } from "../src/core/workspace.mjs";
import { openLedger } from "../src/core/ledger.mjs";
import { assertWorkerDriver } from "../src/drivers/driver.mjs";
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
    assert.ok(list.result.tools.some((t) => t.name === "a2a_session"));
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
    scope: "user", name: "CODEX_APP_SERVER_WS_URL", value: enable.wsUrl, broadcast: "WM_SETTINGCHANGE",
  });
  assert.equal(enable.scheduledTask.action, "register-and-start");
  assert.equal(enable.scheduledTask.trigger, "user-logon");
  assert.deepEqual(enable.scheduledTask.command, [process.execPath, "app-server", "--listen", enable.wsUrl, "--disable", "hooks"]);
  assert.equal(preview("--shared-ws").wsUrl, "ws://127.0.0.1:<free-port>");
  const disable = preview("--no-shared-ws");
  assert.equal(disable.wsUrl, null);
  assert.equal(disable.environment.value, null);
  assert.equal(disable.scheduledTask.action, "stop-and-remove");
  assert.equal(disable.scheduledTask.name, enable.scheduledTask.name);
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

test("an absent loopback listener starts a detached app-server and waits for readiness", { timeout: 25_000 }, async (t) => {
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

  // The configured binary is Node. Its detached "app-server" entry point lives entirely in the fixture.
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
    import { createCodexAppServerDriver } from ${JSON.stringify(moduleUrl)};
    const driver = createCodexAppServerDriver({ config: { codex: {
      bin: process.execPath, home: process.cwd(), wsUrl: ${JSON.stringify(wsUrl)}
    } } });
    try {
      const health = await driver.health();
      assert.equal(health.ok, true, health.detail);
      assert.equal(health.transport, "ws");
    } finally {
      await driver.shutdown();
    }
  `], { cwd: workspace, encoding: "utf8", timeout: 19_000, windowsHide: true });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const response = await fetch(baseUrl + "/probe-count");
  assert.ok(Number(await response.text()) >= 2, "detached mock survives shutdown after readiness polling");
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
