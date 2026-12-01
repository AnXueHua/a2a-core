# a2a-core

A decoupled, zero-dependency Agent-to-Agent (**A2A**) orchestration core built on **Node.js (`node:sqlite`)** with pluggable **Leader Adapters** (A-side control plane) and **Worker Drivers** (B-side execution plane).

It enables long-lived, bidirectional human-in-the-loop collaboration between an orchestrating agent (e.g., **Antigravity**) and an engineering worker (e.g., **Codex** via `codex app-server`), supporting mid-turn questions, approval routing, session affinity, and shared-workspace safety.

---

## Prerequisites

- **Node.js `>= 24`** (uses built-in `node:sqlite`; zero third-party `npm` dependencies)
- **Git** (for workspace pre/post diff tracking)
- **Codex CLI** authenticated with your OpenAI / ChatGPT account (for the built-in `codex` driver)

---

## Installation

### 1. Clone the Repository

```bash
git clone <your-repo-url> a2a-core
cd a2a-core
```

### 2. Verify Locally

```bash
npm test
```

### 3. Register in Your MCP Client (Antigravity)

Add `a2a-core` to `~/.gemini/config/mcp_config.json` (or `<workspace>/.agents/mcp_config.json`):

```json
{
  "mcpServers": {
    "a2a-core": {
      "command": "node",
      "args": ["/path/to/a2a-core/src/adapter-mcp.mjs"],
      "timeoutSeconds": 600
    }
  }
}
```

### 4. Install the A-Side Delegation Rule

Copy [`rules/antigravity-a2a-core.md`](rules/antigravity-a2a-core.md) to `~/.gemini/config/rules/a2a-core.md` (global) or `<workspace>/.agents/rules/a2a-core.md` (project-scoped), then refresh **MCP Servers** in Antigravity.

*(Optional)* Copy [`a2a.config.example.json`](a2a.config.example.json) to `a2a.config.json` to customize `codexHome`, sandbox defaults, or model allowlists.

---

## Documentation

- [Architecture & Protocol](docs/architecture.md) — 3-layer design, task state machine, `INPUT_REQUIRED` / `ask_id` lifecycle, non-occupied B-side
- [Configuration](docs/configuration.md) — `a2a.config.json`, environment variables, `codexHome` isolation vs shared desktop mode
- [MCP Tools Reference](docs/mcp-tools.md) — All 9 `a2a_*` tools and the A/B model-confirmation workflow
- [Developer & Extension Guide](docs/developer-guide.md) — Directory layout and how to implement a new `WorkerDriver` or `LeaderAdapter`
- [Testing & Verification](docs/testing.md) — Offline suite (`npm test`) and live Codex E2E (`npm run e2e:codex`)
