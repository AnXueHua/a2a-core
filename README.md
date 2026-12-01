# a2a-core

Decoupled, harness-agnostic A2A core (`Node >= 24`, built-in `node:sqlite`, zero external dependencies) with pluggable **Leader Adapters** and **Worker Drivers**.

- **v1 Primary Flow:** A-side (**Antigravity**, user control plane) <-> B-side (**Codex** via `codex app-server --stdio`, engineering worker).
- **Non-occupied B-side:** By default uses `~/.codex` with per-process worker overrides (`--disable hooks`, disabled `dsh_a2a`/`node_repl`/`freecad`, `notify=[]`) and calls `thread/unsubscribe` after each turn so threads remain unlocked in Codex Desktop; syncs user-edited B-side `model`/`reasoningEffort` via `thread/read` before the next turn. Set `A2A_CODEX_HOME` or `codexHome` in `a2a.config.json` for strict home isolation.

Runtime data defaults to the private user directory `~/.a2a-core`. Set `A2A_DATA_DIR` to the previous project’s `.a2a-data` directory to reuse its existing ledger. The e2e script uses a temporary repository, consumes Codex quota, and records approval prompts and observed command exits.

## Quick Commands

```powershell
npm test
npm run e2e:codex
```

## Antigravity Wiring

1. Register in `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "a2a-core": {
      "command": "node",
      "args": ["D:\\Code\\a2a-core\\src\\adapter-mcp.mjs"],
      "timeoutSeconds": 600
    }
  }
}
```

2. Copy `rules/antigravity-a2a-core.md` to `~/.gemini/config/rules/a2a-core.md` (or `<workspace>/.agents/rules/a2a-core.md`).
