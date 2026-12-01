import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { createA2AEngine } from "../src/core/engine.mjs";
import { openLedger } from "../src/core/ledger.mjs";
import { createCodexAppServerDriver } from "../src/drivers/codex-app-server.mjs";
import { assertWorkerDriver } from "../src/drivers/driver.mjs";

async function driveUntilTerminal(engine, taskId, maxMs = 180_000) {
  const deadline = Date.now() + maxMs;
  const seenAsks = [];
  while (Date.now() < deadline) {
    const snap = await engine.taskWait({ task_id: taskId, wait_ms: 20_000 });
    if (snap.terminal) return { snap, seenAsks };
    if (snap.state === "INPUT_REQUIRED" && snap.pending_input) {
      const ask = snap.pending_input;
      seenAsks.push({ ask_id: ask.ask_id, kind: ask.kind, live: ask.live, payload: ask });
      console.log("[ASK]", ask.kind, "live=", ask.live, JSON.stringify(ask.questions || ask.approval || ask));
      if (ask.kind === "ask_coordinator" || ask.kind === "clarification" || ask.kind === "turn_end_needs_input") {
        const ack = await engine.taskReply({ task_id: taskId, ask_id: ask.ask_id, text: "HELLO" });
        console.log("[REPLY]", JSON.stringify(ack));
      } else if (ask.kind === "command_approval" || ask.kind === "file_approval") {
        const ack = await engine.taskReply({ task_id: taskId, ask_id: ask.ask_id, decision: "accept" });
        console.log("[APPROVAL_REPLY]", JSON.stringify(ack));
      } else {
        throw new Error(`Unexpected ask kind: ${ask.kind}`);
      }
    }
  }
  throw new Error(`timeout waiting for task ${taskId}`);
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-codex-e2e-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.name", "test"], { cwd: repo, windowsHide: true });
  fs.writeFileSync(
    path.join(repo, "app.test.mjs"),
    'import assert from "node:assert/strict";\nimport fs from "node:fs";\nassert.equal(fs.readFileSync("greeting.txt","utf8").trim(), "HELLO A2A");\nconsole.log("TEST_OK");\n',
  );
  execFileSync("git", ["add", "."], { cwd: repo, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, windowsHide: true });

  const cfg = loadConfig({
    dataDir: path.join(root, "data"),
    dbPath: path.join(root, "data", "e2e.db"),
    portFile: path.join(root, "data", "port.txt"),
    tokenFile: path.join(root, "data", "token.txt"),
    answererTimeoutMs: 120_000,
  });
  const ledger = openLedger(cfg.dbPath);
  const engine = createA2AEngine({ config: cfg, ledger });
  const driver = assertWorkerDriver(createCodexAppServerDriver({ config: cfg }));
  engine.registerDriver(driver);

  try {
    const card = await engine.card();
    console.log("[1] card:", JSON.stringify({ ok: card.drivers.codex?.ok, planType: card.drivers.codex?.planType }));
    assert.equal(card.drivers.codex?.ok, true);

    const ses = await engine.sessionInspect({ driver: "codex", cwd: repo, session_key: "e2e-main" });
    console.log("[2] models:", ses.b_state?.models?.map((m) => m.id));
    assert.ok(ses.b_state?.models?.some((m) => m.id === "gpt-6.2-sol"));

    await engine.sessionConfigure({
      driver: "codex",
      cwd: repo,
      session_key: "e2e-main",
      model: "gpt-6.2-sol",
      effort: "low",
      confirmed_by_user: true,
    });

    const t1 = await engine.taskSend({
      driver: "codex",
      cwd: repo,
      session_key: "e2e-main",
      idempotency_key: `e2e-ask-${Date.now()}`,
      instruction: [
        "We need `greeting.txt` in this repo so `node app.test.mjs` passes, EXCEPT there is a specification ambiguity you must resolve before editing:",
        "First, call the `ask_coordinator` tool to ask whether the greeting prefix should be `HELLO` or `HI`.",
        "After you receive the coordinator's answer, write `greeting.txt` containing `<PREFIX> A2A`, run `node app.test.mjs`, and return the structured JSON output.",
      ].join("\n"),
    });
    console.log("[3] taskSend t1:", t1.task_id);

    const res1 = await driveUntilTerminal(engine, t1.task_id);
    console.log("[4] final t1:", res1.snap.state, "model=", res1.snap.model, "effort=", res1.snap.effort, "asks=", res1.seenAsks.length, "approvals=", res1.snap.approvals_count, "outcome=", JSON.stringify(res1.snap.outcome));
    assert.equal(res1.snap.state, "COMPLETED");
    assert.equal(res1.snap.model, "gpt-6.2-sol");
    assert.equal(res1.snap.effort, "low");
    assert.ok(res1.seenAsks.some((a) => a.kind === "ask_coordinator" && a.live === true), "expected live mid-turn ask_coordinator");
    assert.equal(fs.readFileSync(path.join(repo, "greeting.txt"), "utf8").trim(), "HELLO A2A");

    // Verify B-side thread is not active/occupied after turn (idle or notLoaded)
    const midInspect = await engine.sessionInspect({ driver: "codex", cwd: repo, session_key: "e2e-main" });
    console.log("[5] B-thread status after idle:", JSON.stringify(midInspect.b_state?.b_thread));
    assert.ok(["idle", "notLoaded"].includes(midInspect.b_state?.b_thread?.status?.type));

    // Turn 2 on same session_key with changed effort -> verifies resume + per-turn override
    await engine.sessionConfigure({
      driver: "codex",
      cwd: repo,
      session_key: "e2e-main",
      model: "gpt-6.2-sol",
      effort: "medium",
      confirmed_by_user: true,
    });
    const t2 = await engine.taskSend({
      driver: "codex",
      cwd: repo,
      session_key: "e2e-main",
      idempotency_key: `e2e-t2-${Date.now()}`,
      instruction: "Re-run `node app.test.mjs` and report the result without modifying files.",
    });
    const res2 = await driveUntilTerminal(engine, t2.task_id);
    console.log("[6] final t2:", res2.snap.state, "model=", res2.snap.model, "effort=", res2.snap.effort, "sameThread=", res2.snap.native_session_id === res1.snap.native_session_id, "approvals=", res2.snap.approvals_count);
    assert.equal(res2.snap.state, "COMPLETED");
    assert.equal(res2.snap.model, "gpt-6.2-sol");
    assert.equal(res2.snap.effort, "medium");
    assert.equal(res2.snap.native_session_id, res1.snap.native_session_id);

    // Clean up test thread in Codex sessions so we don't leave test clutter
    await driver.archiveThread?.({ nativeSessionId: res1.snap.native_session_id });

    console.log("CODEX_E2E_ALL_PASS");
  } finally {
    await engine.shutdown();
    ledger.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
