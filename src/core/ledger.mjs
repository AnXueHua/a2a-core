import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// Limit previews to 160 code points, including the ellipsis, without splitting surrogate pairs.
function compactTaskPreview(value) {
  if (typeof value !== "string") return null;
  const line = value.replace(/\s+/g, " ").trim();
  const characters = Array.from(line);
  return characters.length > 160 ? characters.slice(0, 157).join("") + "..." : line || null;
}

export function openLedger(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      driver TEXT NOT NULL,
      session_key TEXT NOT NULL DEFAULT '',
      native_session_id TEXT NOT NULL DEFAULT '',
      active_turn_id TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      instruction TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      effort TEXT NOT NULL DEFAULT '',
      sandbox TEXT NOT NULL DEFAULT '',
      approval_policy TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      events_cursor INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      terminal_at INTEGER NOT NULL DEFAULT 0,
      pre_status_json TEXT NOT NULL DEFAULT '{}',
      post_status_json TEXT NOT NULL DEFAULT '{}',
      diff_summary TEXT NOT NULL DEFAULT '',
      plan_json TEXT NOT NULL DEFAULT '[]',
      test_runs_json TEXT NOT NULL DEFAULT '[]',
      token_usage_json TEXT NOT NULL DEFAULT '{}',
      approvals_count INTEGER NOT NULL DEFAULT 0,
      last_message TEXT NOT NULL DEFAULT '',
      outcome_json TEXT NOT NULL DEFAULT '',
      error_reason TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS submissions (
      idempotency_key TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      driver TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      session_key TEXT NOT NULL,
      cwd TEXT NOT NULL,
      native_session_id TEXT NOT NULL DEFAULT '',
      configured_model TEXT NOT NULL DEFAULT '',
      configured_effort TEXT NOT NULL DEFAULT '',
      confirmed_by_user INTEGER NOT NULL DEFAULT 0,
      last_synced_b_model TEXT NOT NULL DEFAULT '',
      last_synced_b_effort TEXT NOT NULL DEFAULT '',
      override_source TEXT NOT NULL DEFAULT '',
      effective_config_json TEXT NOT NULL DEFAULT '{}',
      task_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (driver, workspace_key, session_key)
    );

    CREATE TABLE IF NOT EXISTS asks (
      ask_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      native_session_id TEXT NOT NULL DEFAULT '',
      turn_id TEXT NOT NULL DEFAULT '',
      conn_gen INTEGER NOT NULL DEFAULT 0,
      native_request_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      is_blocking INTEGER NOT NULL DEFAULT 1,
      live INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      reply_digest TEXT NOT NULL DEFAULT '',
      reply_ack_json TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS steers (
      idempotency_key TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      expected_turn_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      ack_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
    CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_key, state);
    CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(driver, workspace_key, session_key, state);
    CREATE INDEX IF NOT EXISTS idx_asks_task ON asks(task_id, status);
    CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, seq);
  `);

  const TASK_PATCH_COLS = new Set([
    "workspace_key",
    "native_session_id",
    "active_turn_id",
    "model",
    "effort",
    "sandbox",
    "approval_policy",
    "state",
    "events_cursor",
    "started_at",
    "updated_at",
    "terminal_at",
    "pre_status_json",
    "post_status_json",
    "diff_summary",
    "plan_json",
    "test_runs_json",
    "token_usage_json",
    "approvals_count",
    "last_message",
    "outcome_json",
    "error_reason",
  ]);

  return {
    db,

    close() {
      db.close();
    },

    transaction(fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },

    getSubmission(key) {
      return db.prepare("SELECT * FROM submissions WHERE idempotency_key = ?").get(key) || null;
    },

    putSubmission({ idempotency_key, task_id, digest, created_at }) {
      db.prepare(
        "INSERT INTO submissions (idempotency_key, task_id, digest, created_at) VALUES (?, ?, ?, ?)",
      ).run(idempotency_key, task_id, digest, created_at);
    },

    getTask(taskId) {
      return db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) || null;
    },

    insertTask(task) {
      db.prepare(`
        INSERT INTO tasks (
          task_id, driver, session_key, native_session_id, active_turn_id, cwd, workspace_key,
          instruction, context, model, effort, sandbox, approval_policy, state, revision,
          events_cursor, created_at, started_at, updated_at, terminal_at, pre_status_json,
          post_status_json, diff_summary, plan_json, test_runs_json, token_usage_json,
          approvals_count, last_message, outcome_json, error_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        task.task_id,
        task.driver,
        task.session_key ?? "",
        task.native_session_id ?? "",
        task.active_turn_id ?? "",
        task.cwd,
        task.workspace_key,
        task.instruction,
        task.context ?? "",
        task.model ?? "",
        task.effort ?? "",
        task.sandbox ?? "",
        task.approval_policy ?? "",
        task.state,
        task.revision ?? 0,
        task.events_cursor ?? 0,
        task.created_at,
        task.started_at ?? 0,
        task.updated_at,
        task.terminal_at ?? 0,
        task.pre_status_json ?? "{}",
        task.post_status_json ?? "{}",
        task.diff_summary ?? "",
        task.plan_json ?? "[]",
        task.test_runs_json ?? "[]",
        task.token_usage_json ?? "{}",
        task.approvals_count ?? 0,
        task.last_message ?? "",
        task.outcome_json ?? "",
        task.error_reason ?? "",
      );
    },

    patchTask(taskId, patch) {
      const keys = Object.keys(patch).filter((k) => TASK_PATCH_COLS.has(k));
      if (keys.length === 0) return this.getTask(taskId);
      const sets = keys.map((k) => `${k} = ?`);
      sets.push("revision = revision + 1");
      if (!keys.includes("updated_at")) {
        sets.push("updated_at = ?");
      }
      const vals = keys.map((k) => patch[k]);
      if (!keys.includes("updated_at")) vals.push(Date.now());
      vals.push(taskId);
      db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE task_id = ?`).run(...vals);
      return this.getTask(taskId);
    },

    listTasks(limit = 50) {
      return db.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?").all(limit);
    },

    listNonTerminalTasks() {
      return db
        .prepare("SELECT * FROM tasks WHERE state NOT IN ('COMPLETED', 'FAILED', 'CANCELED', 'REJECTED') ORDER BY created_at ASC")
        .all();
    },

    listQueuedTasks() {
      return db.prepare("SELECT * FROM tasks WHERE state = 'QUEUED' ORDER BY created_at ASC").all();
    },

    countActiveWriters(excludeTaskId = "") {
      const row = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM tasks WHERE state IN ('STARTING', 'WORKING', 'CANCEL_REQUESTED') AND task_id != ?",
        )
        .get(excludeTaskId);
      return Number(row?.cnt ?? 0);
    },

    findActiveTaskForWorkspace(workspaceKey, excludeTaskId = "") {
      return (
        db
          .prepare(
            "SELECT * FROM tasks WHERE workspace_key = ? AND task_id != ? AND state IN ('STARTING', 'WORKING', 'INPUT_REQUIRED', 'CANCEL_REQUESTED') ORDER BY created_at ASC LIMIT 1",
          )
          .get(workspaceKey, excludeTaskId) || null
      );
    },

    findActiveTaskForSession(driver, workspaceKey, sessionKey, excludeTaskId = "") {
      if (!sessionKey) return null;
      return (
        db
          .prepare(
            "SELECT * FROM tasks WHERE driver = ? AND workspace_key = ? AND session_key = ? AND task_id != ? AND state IN ('STARTING', 'WORKING', 'INPUT_REQUIRED', 'CANCEL_REQUESTED') ORDER BY created_at ASC LIMIT 1",
          )
          .get(driver, workspaceKey, sessionKey, excludeTaskId) || null
      );
    },

    getSession(driver, workspaceKey, sessionKey) {
      if (!sessionKey) return null;
      return (
        db
          .prepare("SELECT * FROM sessions WHERE driver = ? AND workspace_key = ? AND session_key = ?")
          .get(driver, workspaceKey, sessionKey) || null
      );
    },

    upsertSession(sess) {
      db.prepare(`
        INSERT INTO sessions (
          driver, workspace_key, session_key, cwd, native_session_id,
          configured_model, configured_effort, confirmed_by_user,
          last_synced_b_model, last_synced_b_effort, override_source,
          effective_config_json, task_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(driver, workspace_key, session_key) DO UPDATE SET
          cwd = excluded.cwd,
          native_session_id = excluded.native_session_id,
          configured_model = excluded.configured_model,
          configured_effort = excluded.configured_effort,
          confirmed_by_user = excluded.confirmed_by_user,
          last_synced_b_model = excluded.last_synced_b_model,
          last_synced_b_effort = excluded.last_synced_b_effort,
          override_source = excluded.override_source,
          effective_config_json = excluded.effective_config_json,
          task_count = excluded.task_count,
          updated_at = excluded.updated_at
      `).run(
        sess.driver,
        sess.workspace_key,
        sess.session_key,
        sess.cwd,
        sess.native_session_id ?? "",
        sess.configured_model ?? "",
        sess.configured_effort ?? "",
        sess.confirmed_by_user ? 1 : 0,
        sess.last_synced_b_model ?? "",
        sess.last_synced_b_effort ?? "",
        sess.override_source ?? "",
        sess.effective_config_json ?? "{}",
        sess.task_count ?? 0,
        sess.created_at,
        sess.updated_at,
      );
      return this.getSession(sess.driver, sess.workspace_key, sess.session_key);
    },

    listSessions(limit = 50) {
      return db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?").all(limit);
    },

    // Sessions are keyed by canonical cwd. Tasks serialize by worktree, which can contain several cwds.
    listSessionsForWorkspace(driver, workspaceKey, taskWorkspaceKey = workspaceKey) {
      const rows = db.prepare(`
        SELECT s.session_key, s.native_session_id, s.configured_model, s.configured_effort,
               s.updated_at, t.task_id AS active_task_id, t.state AS active_task_state,
               latest.state AS last_task_state, latest.instruction, latest.outcome_json, latest.last_message
        FROM sessions s
        LEFT JOIN tasks t ON t.task_id = (
          SELECT task_id FROM tasks
          WHERE driver = s.driver AND workspace_key = ? AND session_key = s.session_key
            AND state IN ('STARTING', 'WORKING', 'INPUT_REQUIRED', 'CANCEL_REQUESTED')
          ORDER BY created_at ASC, task_id ASC LIMIT 1
        )
        LEFT JOIN tasks latest ON latest.task_id = (
          SELECT task_id FROM tasks
          WHERE driver = s.driver AND workspace_key = ? AND session_key = s.session_key
          ORDER BY created_at DESC, task_id DESC LIMIT 1
        )
        WHERE s.driver = ? AND s.workspace_key = ?
        ORDER BY s.updated_at DESC, s.session_key ASC
      `).all(taskWorkspaceKey, taskWorkspaceKey, driver, workspaceKey);
      return rows.map(({ instruction, outcome_json, last_message, ...session }) => {
        let summary;
        if (outcome_json) {
          try {
            summary = JSON.parse(outcome_json)?.summary;
          } catch {
            // A malformed outcome still allows a preview of the last worker message.
          }
        }
        return {
          ...session,
          last_task_instruction: compactTaskPreview(instruction),
          last_task_summary: compactTaskPreview(summary) ?? compactTaskPreview(last_message),
        };
      });
    },

    insertAsk(ask) {
      db.prepare(`
        INSERT INTO asks (
          ask_id, task_id, native_session_id, turn_id, conn_gen, native_request_id,
          kind, is_blocking, live, payload_json, status, reply_digest, reply_ack_json,
          created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        ask.ask_id,
        ask.task_id,
        ask.native_session_id ?? "",
        ask.turn_id ?? "",
        ask.conn_gen ?? 0,
        ask.native_request_id ?? "",
        ask.kind,
        ask.is_blocking ? 1 : 0,
        ask.live ? 1 : 0,
        ask.payload_json,
        ask.status ?? "OPEN",
        ask.reply_digest ?? "",
        ask.reply_ack_json ?? "",
        ask.created_at,
        ask.resolved_at ?? 0,
      );
      return this.getAsk(ask.ask_id);
    },

    getAsk(askId) {
      return db.prepare("SELECT * FROM asks WHERE ask_id = ?").get(askId) || null;
    },

    listOpenAsks(taskId) {
      return db.prepare("SELECT * FROM asks WHERE task_id = ? AND status = 'OPEN' ORDER BY created_at ASC").all(taskId);
    },

    listAllOpenAsks() {
      return db.prepare("SELECT * FROM asks WHERE status = 'OPEN' ORDER BY created_at ASC").all();
    },

    resolveAsk(askId, { status, reply_digest = "", reply_ack_json = "", resolved_at = Date.now() }) {
      db.prepare(
        "UPDATE asks SET status = ?, reply_digest = ?, reply_ack_json = ?, resolved_at = ? WHERE ask_id = ?",
      ).run(status, reply_digest, reply_ack_json, resolved_at, askId);
      return this.getAsk(askId);
    },

    hasTimedOutClarification(taskId, turnId) {
      return Boolean(db.prepare(
        "SELECT 1 FROM asks WHERE task_id = ? AND turn_id = ? AND status = 'TIMED_OUT' AND kind IN ('clarification', 'ask_coordinator') LIMIT 1"
      ).get(taskId, turnId));
    },

    setSteerAck(key, ack) {
      db.prepare("UPDATE steers SET ack_json = ? WHERE idempotency_key = ?").run(JSON.stringify(ack), key);
    },

    getSteer(key) {
      return db.prepare("SELECT * FROM steers WHERE idempotency_key = ?").get(key) || null;
    },

    putSteer({ idempotency_key, task_id, expected_turn_id, digest, ack_json, created_at }) {
      db.prepare(
        "INSERT INTO steers (idempotency_key, task_id, expected_turn_id, digest, ack_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(idempotency_key, task_id, expected_turn_id, digest, ack_json, created_at);
    },

    appendEvent(taskId, type, payload) {
      const ts = Date.now();
      const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE task_id = ?").get(taskId);
      const seq = Number(row?.max_seq ?? 0) + 1;
      db.prepare("INSERT INTO events (task_id, seq, type, payload_json, recorded_at) VALUES (?, ?, ?, ?, ?)").run(
        taskId,
        seq,
        type,
        JSON.stringify(payload ?? {}),
        ts,
      );
      db.prepare("UPDATE tasks SET events_cursor = ?, updated_at = ? WHERE task_id = ?").run(seq, ts, taskId);
      return seq;
    },

    listEvents(taskId, sinceSeq = 0) {
      return db
        .prepare("SELECT seq, type, payload_json, recorded_at FROM events WHERE task_id = ? AND seq > ? ORDER BY seq ASC")
        .all(taskId, sinceSeq)
        .map((r) => ({ seq: r.seq, type: r.type, payload: JSON.parse(r.payload_json), recorded_at: r.recorded_at }));
    },
  };
}
