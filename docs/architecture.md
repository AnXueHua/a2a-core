# Architecture & Protocol

`a2a-core` separates **Leader Adapters** (A-side control plane), the **invariant A2A Core Daemon**, and **Worker Drivers** (B-side execution plane) so either side can be swapped or extended independently.

```text
Leader Client (Antigravity / Cursor / Claude Code / Custom CLI)
   │  stdio MCP (src/adapter-mcp.mjs)  ──or──  HTTP JSON-RPC (/rpc)
   ▼
a2a-core Daemon (src/daemon.mjs + src/core/engine.mjs + node:sqlite)
   │  Task state machine, idempotency, per-worktree write mutex,
   │  session_key affinity, ask_id broker (INPUT_REQUIRED <-> reply)
   ▼
WorkerDriver Plugin (src/drivers/driver.mjs)
   └─ codex-app-server (src/drivers/codex-app-server.mjs)
      (persistent threads, ask_coordinator dynamicTool, native approvals,
       turn/steer, outputSchema, thread/unsubscribe when idle)
```

---

## Task State Machine

`PENDING` → `QUEUED` *(if worktree write lock or `maxActiveWriters` is busy)* → `STARTING` → `WORKING` ⇄ `INPUT_REQUIRED` → `CANCEL_REQUESTED` → Terminal (`COMPLETED` | `FAILED` | `CANCELED` | `REJECTED`).

- **Idempotency (`idempotency_key`):** Replaying the same key with the same canonical digest returns the existing task (`duplicate: true, digest_match: true`). Reusing a key with a different payload throws `idempotency_conflict` without dispatching.
- **Per-Worktree Write Mutex:** Tasks targeting the same canonical `cwd` serialize automatically even across different `session_key`s. Use separate Git worktrees for parallel writes.
- **Crash Reconcile:** On daemon boot, interrupted live turns (`STARTING`, `WORKING`, `INPUT_REQUIRED` with `live: true`, `CANCEL_REQUESTED`) settle as `FAILED` (`daemon_restarted`) while preserving `sessions.native_session_id` for thread resumption. Turn-end `INPUT_REQUIRED` (`live: false`) survives daemon restarts.

---

## Bidirectional Feedback (`INPUT_REQUIRED` & `ask_id`)

| Incoming Worker Signal | External State | How `a2a_task_reply(task_id, ask_id, ...)` Resumes |
|---|---|---|
| `ask_coordinator` (`dynamicTools`), `requestUserInput` (`isBlocking: true`), or native `*requestApproval` | `INPUT_REQUIRED` (`live: true`) | Replies to the held native `request_id`; **same turn** continues. |
| Native `requestUserInput` (`isBlocking: false`) | Remains `WORKING` (exposed in `pending_nonblocking_asks[]`) | Answers the open request while continuing to stream progress. |
| `turn/completed` with `outputSchema.outcome === "needs_input"` | `INPUT_REQUIRED` (`live: false`) | Resumes the **same `threadId`** with a new turn carrying the answer. |

- Every pending ask gets an `ask_id` bound to `(task_id, thread_id, turn_id, conn_gen, native_request_id)`.
- Identical retries on `a2a_task_reply` return the cached ack (`duplicate: true`); conflicting replies throw `ask_conflict`; late replies after cancel/timeout/disconnect throw `ask_stale`.

---

## Non-Occupied B-Side & Shared Workspace Ordering

- **Thread Release:** After each turn completes, `codex-app-server` calls `thread/unsubscribe` so B-side threads return to an idle/unloaded state and remain accessible in Codex Desktop.
- **External B-Side Sync:** Before starting a turn or inspecting a session, `a2a-core` checks `thread/read` (`b_thread`). If B-side is actively running in UI (`status.type === "active"`), dispatch rejects with `thread_busy_in_b`; if the user updated B-side's `model` or `reasoningEffort` directly, `a2a-core` adopts it (`b_changed_externally: true`).
- **Write Ordering:** A-side saves specs/baseline before dispatch, avoids editing repo files while B-side is active, and verifies `workspace_diff` + `test_runs` after `COMPLETED`.
