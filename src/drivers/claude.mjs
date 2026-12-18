import crypto from "node:crypto";
import { createHeadlessWorker, outcomeSchema, structuredResult } from "./claude-headless.mjs";

export function createClaudeDriver({ config, logger }) {
  return createHeadlessWorker({
    name: "claude",
    resolveBinary: () => config.claude?.bin || process.env.A2A_CLAUDE_BIN || "claude",
    authArgs: ["auth", "status"],
    newSessionId: () => "a2a-claude-new:" + crypto.randomUUID(),
    logger,
    makeInvocation({ sessionId, prompt, options = {} }) {
      const newPrefix = "a2a-claude-new:";
      const isNew = sessionId.startsWith(newPrefix);
      const args = [
        "--print", "--output-format", "json", "--safe-mode", "--no-chrome",
        "--permission-mode", options.sandbox === "read-only" ? "plan" : "dontAsk",
        "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disallowedTools", "mcp__*",
        "--json-schema", outcomeSchema,
        isNew ? "--session-id" : "--resume", isNew ? sessionId.slice(newPrefix.length) : sessionId,
      ];
      if (options.model) args.push("--model", options.model);
      if (options.effort) args.push("--effort", options.effort);
      return { args, stdin: prompt };
    },
    parseOutcome(stdout) {
      const result = JSON.parse(stdout);
      if (result?.type !== "result" || result.is_error || result.subtype !== "success" || !result.session_id) {
        throw new Error("Claude Code reported a failed turn");
      }
      if (result.permission_denials?.length && result.structured_output?.outcome === "done") {
        throw new Error("Claude Code reported denied permissions in a completed turn");
      }
      return structuredResult(result.structured_output, {
        nativeSessionId: result.session_id,
        tokenUsage: result.usage,
      });
    },
  });
}
