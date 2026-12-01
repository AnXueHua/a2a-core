import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { createA2AEngine } from "../src/core/engine.mjs";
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

test("7. MCP stdio adapter exposes all 9 tools and handles initialize/tools/list", async () => {
  const mcpPath = path.resolve("src/adapter-mcp.mjs");
  const child = spawn(process.execPath, [mcpPath], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const responses = [];
    child.stdout.on("data", (d) => {
      for (const line of d.toString().split(/\r?\n/)) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    await new Promise((r) => setTimeout(r, 500));
    const init = responses.find((r) => r.id === 1);
    const list = responses.find((r) => r.id === 2);
    assert.equal(init.result.serverInfo.name, "a2a-core");
    assert.equal(list.result.tools.length, 9);
    assert.ok(list.result.tools.some((t) => t.name === "a2a_session"));
    assert.ok(list.result.tools.some((t) => t.name === "a2a_task_steer"));
  } finally {
    child.kill();
  }
});
