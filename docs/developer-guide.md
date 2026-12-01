# Developer & Extension Guide

## Directory Layout

```text
a2a-core/
├── package.json                  # ESM scripts (daemon, mcp, test, e2e:codex)
├── a2a.config.example.json       # Optional config override template
├── rules/
│   └── antigravity-a2a-core.md   # A-side delegation & model/effort governance rule
├── docs/                         # Detailed architecture, config, API & test docs
├── src/
│   ├── config.mjs                # Config loader (a2a.config.json + env overrides)
│   ├── daemon.mjs                # Loopback HTTP JSON-RPC daemon + bearer token ACL
│   ├── adapter-mcp.mjs           # Zero-dep stdio MCP server (auto-starts daemon)
│   ├── core/
│   │   ├── constants.mjs         # Task states, ask kinds, limits, A2AError
│   │   ├── ledger.mjs            # node:sqlite schema & transactional queries
│   │   ├── policy.mjs            # Workspace cwd, model/effort & sandbox validation
│   │   ├── workspace.mjs         # Git pre/post workspace status & diff helpers
│   │   └── engine.mjs            # State machine, queue, ask_id broker, reconcile
│   └── drivers/
│       ├── driver.mjs            # WorkerDriver interface validator
│       └── codex-app-server.mjs  # Codex CLI app-server --stdio driver
└── test/
    ├── fake-driver.mjs           # Harness-neutral mock WorkerDriver
    ├── core.test.mjs             # Core invariants & MCP adapter unit/integration suite
    └── codex-e2e.mjs             # Live Codex app-server E2E test
```

---

## Adding a New `WorkerDriver` (New B-Side Agent)

1. Create `src/drivers/<my-agent>.mjs` implementing the contract checked by `assertWorkerDriver()` in `src/drivers/driver.mjs`:
   - `name`: unique driver string (e.g. `"claude"`, `"antigravity"`)
   - `capabilities`: `{ midTurnClarification, midTurnApproval, sessionResume, turnSteer, sharedWorkspace }`
   - `health()` → `{ ok, authOk, version?, detail? }`
   - `ensureSession({ sessionKey, existingSessionId, cwd, options })` → `{ nativeSessionId, reused, effectiveConfig }`
   - `startTurn({ taskId, nativeSessionId, instruction, context, cwd, options, emit })` → `{ nativeTurnId }`
   - `steerTurn({ taskId, nativeSessionId, expectedTurnId, instruction })` → `{ accepted }`
   - `resolvePendingRequest({ taskId, requestRef, kind, reply })`
   - `interruptTurn({ taskId, nativeSessionId, nativeTurnId })` → `{ accepted }`
   - Optional: `inspectBState()`, `releaseIdleSession()`, `shutdown()`
2. Emit normalized core events via `emit(...)`:
   - `turn.started`
   - `turn.progress` (`plan`, `diff`, `tokenUsage`, `deltaText`)
   - `turn.pending_request` (`kind`, `isBlocking`, `nativeRequestId`, `requestRef`, `connGen`, `payload`)
   - `turn.request_resolved`
   - `turn.completed` (`status`, `lastMessage`, `diff`, `tokenUsage`, `error`)
3. Register the driver in `src/daemon.mjs` (`engine.registerDriver(...)`).
4. Verify harness-neutrality using `test/fake-driver.mjs` as a template.

---

## Adding a New `LeaderAdapter` (New A-Side Host)

- **MCP-capable hosts:** Point the client directly at `node /path/to/a2a-core/src/adapter-mcp.mjs`.
- **Non-MCP hosts (CLI / HTTP / SDK):** Connect directly to `src/daemon.mjs`:
  - Read port from `.a2a-data/a2a-port.txt` and bearer token from `.a2a-data/token.txt`.
  - `GET /health` for readiness.
  - `POST /rpc` with `Authorization: Bearer <token>` and JSON-RPC body `{"jsonrpc":"2.0","id":1,"method":"a2a.*","params":{...}}`.
