# Configuration

`a2a-core` runs with zero config files out of the box. To customize behavior, copy `a2a.config.example.json` to `a2a.config.json` (gitignored) or set environment variables.

## Config Resolution Order

1. Explicit overrides passed to `loadConfig(overrides)`
2. Environment variables (`A2A_*`)
3. `a2a.config.json` (or `A2A_CONFIG_FILE`)
4. Built-in defaults in `src/config.mjs`

---

## Options Reference

| Key | Env Var | Default | Description |
|---|---|---|---|
| `workerDrivers` | — | `["codex"]` | Nonempty list of unique enabled worker driver names (`codex`, `antigravity`, `dsh`, `claude`). |
| `defaultDriver` | — | `workerDrivers[0]` | Default driver when omitted in `a2a_session` or `a2a_task_send`. |
| `dataDir` | `A2A_DATA_DIR` | `~/.a2a-core` | Directory for SQLite ledger, port file, and bearer token (`npm run setup` sets `~/.a2a-core/profiles/<profile>/runtime`). |
| `dbPath` | `A2A_DB_PATH` | `<dataDir>/a2a-core.db` | SQLite database path. |
| `portFile` | `A2A_PORT_FILE` | `<dataDir>/a2a-port.txt` | Loopback port published by `src/daemon.mjs`. |
| `tokenFile` | `A2A_TOKEN_FILE` | `<dataDir>/token.txt` | Auto-generated 64-hex bearer token (owner-restricted ACL on Windows). |
| `codexHome` | `A2A_CODEX_HOME` | `~/.codex` | `CODEX_HOME` passed to `codex app-server`. Defaults to shared `~/.codex` so B-side threads appear in Codex Desktop; set to a dedicated folder (logged in independently) for strict isolation. |
| `answererTimeoutMs` | `A2A_ANSWERER_TIMEOUT_MS` | `900000` | Max wait for `INPUT_REQUIRED` before failing closed (`decline` for approvals; explicit unresolved error note for clarifications). |
| `maxActiveWriters` | `A2A_MAX_ACTIVE_WRITERS` | `4` | Global concurrent active writer cap. |
| `requireSessionConfig` | — | `true` | Require `a2a_session(configure)` (or explicit `model` + `effort`) before `a2a_task_send` for drivers advertising selectable models. |
| `auditEffectiveConfig` | `A2A_AUDIT_EFFECTIVE_CONFIG` | `true` | Enforce strict sandbox/approval/hooks/policy checks on worker sessions (`false` for unaudited mode via `--no-audit`). |

### `antigravity` Driver Settings (`a2a.config.json` → `"antigravity": { ... }`)

| Key | Env Var / Default | Description |
|---|---|---|
| `bin` | `A2A_ANTIGRAVITY_BIN` / auto | Path to `agy` / `agy.exe` (falls back to `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows, then `agy`). |
| `sandbox` | `"workspace-write"` | Default ACP sandbox (`"workspace-write"` → `default` / `accept-edits`, or `"read-only"` → `plan`). |

### `dsh` Driver Settings (`a2a.config.json` → `"dsh": { ... }`)

| Key | Env Var / Default | Description |
|---|---|---|
| `transport` | `"auto"` | `"auto"`, `"bridge"`, or `"cli"`. `"auto"` uses the Desktop HTTP bridge if both `portFile` and `tokenFile` are set; otherwise runs the CLI Cordis worker. |
| `bin` | `A2A_DSH_BIN` / `"dsh"` | Path to `dsh` / `dsh.cmd` / `DeepSeek Harness.exe`. |
| `profile` | `"headless"` | DSH host profile passed to CLI worker launches (`--profile`). |
| `home` | `DSH_HOME` / `<dataDir>/dsh` | `DSH_HOME` directory for CLI worker runs. |
| `portFile` | `A2A_DSH_PORT_FILE` | Loopback port file published by the `dsh-a2a` Desktop bridge plugin. |
| `tokenFile` | `A2A_DSH_TOKEN_FILE` | Bearer token file for the `dsh-a2a` Desktop bridge plugin. |

### `codex` Driver Settings (`a2a.config.json` → `"codex": { ... }`)

| Key | Default | Description |
|---|---|---|
| `bin` | `""` | Optional stable executable path. Windows discovery checks CLI overrides, the newest Desktop binary under `%LOCALAPPDATA%\OpenAI\Codex\bin`, the OpenAI.Codex Appx package, then PATH. |
| `wsUrl` | `""` | Shared WebSocket `codex app-server` endpoint (`A2A_CODEX_WS_URL`, e.g. `ws://127.0.0.1:<PORT>` for Codex Desktop live sync); empty uses `--stdio`. |
| `wsTaskProfile` | — | Profile owning the Windows Scheduled Task (`A2A-Codex-Shared-AppServer-<SID>`) provisioned by `--shared-ws` (`--no-shared-ws` removes it). |
| `sandbox` | `"workspace-write"` | Default sandbox (`"workspace-write"` or `"read-only"`). |
| `approvalPolicy` | `"on-request"` | `"on-request"`, `"untrusted"`, or `"never"`. |
| `approvalsReviewer` | `"user"` | Routes escalated approvals back through `a2a-core`. |
| `defaultModel` | B-side | Optional override for tasks without an explicit or session model. |
| `defaultEffort` | B-side | Optional override. Use an effort advertised by the selected model in `b_state.models`. |
| `disabledMcpServers` | `[]` | Names of MCP servers in `~/.codex/config.toml` to disable in worker turns (`-c mcp_servers.<name>.enabled=false`). |
| `disableHooks` | `true` | Passes `--disable hooks` to isolate worker turns from user shell hooks. |
| `enableDefaultRequestUserInput` | `true` | Passes `--enable default_mode_request_user_input`. |
| `unsubscribeOnIdle` | `true` | Calls `thread/unsubscribe` after turns so B-side threads stay unlocked. |

When confirmation is optional, missing fields follow the worker's current configuration. The model falls back to the worker's active model, then the catalog entry marked `isDefault`. Effort falls back to the selected model's `defaultReasoningEffort`, then the worker's active effort. Unknown fields are left to the worker. These defaults do not bypass `requireSessionConfig`.

On Windows, reapply `--shared-ws --apply` with the owning profile to refresh its scheduled action and `shared-ws-launcher.ps1` while keeping the endpoint. Each launch checks stable `--worker-bin` and `A2A_CODEX_BIN` overrides before discovering Desktop, Appx and PATH binaries. Use `--no-shared-ws --apply` to remove the task and launcher.
