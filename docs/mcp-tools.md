# MCP Tools Reference

`src/adapter-mcp.mjs` exposes 9 tools over MCP (`2025-06-18`) and auto-starts `src/daemon.mjs` on first call.

| Tool | Required Args | Optional Args | Purpose |
|---|---|---|---|
| `a2a_card` | — | — | List healthy loaded `WorkerDriver`s, capabilities, account/rate-limit status, and limits. |
| `a2a_session` | `action` (`inspect` \| `configure`), `cwd` | `driver`, `session_key`, `model`, `effort`, `confirmed_by_user` | Inspect B-side models/config/thread status and `workspace_sessions`, or confirm/update `(model, effort)` for a `session_key`. |
| `a2a_task_send` | `cwd`, `instruction`, `idempotency_key` | `driver`, `context`, `session_key`, `model`, `effort`, `sandbox`, `approval_policy` | Submit a durable task (idempotent, worktree-serialized). |
| `a2a_task_steer` | `task_id`, `expected_turn_id`, `instruction`, `idempotency_key` | — | Inject guidance into an active `WORKING` turn without creating a new turn or changing model/effort/sandbox. |
| `a2a_task_get` | `task_id` | — | Non-blocking snapshot (`state`, `pending_input`, `pending_nonblocking_asks`, `plan`, `diff_summary`, `workspace_diff`, `test_runs`, `outcome`). |
| `a2a_task_wait` | `task_id` | `wait_ms` (`0..45000`) | Block until terminal state, `INPUT_REQUIRED`, or new non-blocking ask. |
| `a2a_task_reply` | `task_id`, `ask_id` | `text`, `decision`, `answers`, `permissions`, `scope` | Reply to a specific `ask_id` (clarification, approval, `ask_coordinator`, or turn-end `needs_input`). |
| `a2a_task_cancel` | `task_id` | — | Drop a `QUEUED` task or interrupt an active turn. |
| `a2a_task_list` | — | `limit` (`1..200`) | List recent tasks across sessions. |

---

## Standard A-Side Workflow

1. **Session Start:** Call `a2a_session(action="inspect", cwd, session_key)` to check `workspace_sessions` (including `last_task_state`, `last_task_instruction`, and `last_task_summary` previews for semantic reuse), available models, and B-side state, confirm session choice and `(model, effort)` with the user (using `"none"` when a worker exposes no reasoning efforts), then call `a2a_session(action="configure", ...)`. If a queued submission hits `behind_task_id` on an unresolved `INPUT_REQUIRED` blocker in the same workspace, ask the user whether to answer the blocked ask or cancel it before retrying.
2. **Dispatch:** Call `a2a_task_send(...)` with a unique `idempotency_key` (`>= 8` chars).
3. **Wait & Feedback Loop:** Poll `a2a_task_wait(task_id, wait_ms=45000)`:
   - On `INPUT_REQUIRED` (or `pending_nonblocking_asks`), reply autonomously via `a2a_task_reply(task_id, ask_id, ...)` only when settled by the agreed spec/safe workspace scope; otherwise ask the user first.
   - To refine an active `WORKING` turn without canceling, call `a2a_task_steer`.
4. **Verify:** Inspect `workspace_diff`, `test_runs`, and actual files on `COMPLETED`.
