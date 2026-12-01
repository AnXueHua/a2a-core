# Testing & Verification

## 1. Offline Core & MCP Suite (`npm test`)

Runs `node --test test/core.test.mjs` with zero Codex API/quota usage. Covers:

1. Non-Codex pluggable `WorkerDriver` (`test/fake-driver.mjs`) end-to-end.
2. Session model/effort confirmation gate, B-side external sync, and `thread_busy_in_b` rejection.
3. `idempotency_key` replay/conflict and per-worktree write mutex across different `session_key`s.
4. Blocking `ask_coordinator`, non-blocking `isBlocking: false`, duplicate/conflicting `ask_id` replies, and turn-end `needs_input` (`live: false`).
5. Cancel racing late reply (`ask_stale`), `a2a_task_steer` (`expected_turn_id` mismatch), and explicit per-turn model/effort reset.
6. Daemon boot reconcile (`daemon_restarted` vs preserved turn-end `INPUT_REQUIRED`).
7. MCP stdio adapter `initialize` and `tools/list` (9 tools).

```bash
npm test
```

## 2. Live Codex App-Server E2E (`npm run e2e:codex`)

Runs `node test/codex-e2e.mjs` against an authenticated local `codex app-server`:

- Verifies `a2a_card`, `model/list`, and `sessionConfigure`.
- Triggers a live mid-turn `ask_coordinator` dynamic tool call → `INPUT_REQUIRED` (`live: true`) → `taskReply` → same-turn resume + file creation + workspace test execution.
- Verifies idle thread release (`thread/unsubscribe`) and multi-turn `thread/resume` with updated `effort`.

```bash
npm run e2e:codex
```
