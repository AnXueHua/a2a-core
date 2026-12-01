import crypto from "node:crypto";
import { createHeadlessWorker, outcomeSchema, structuredResult } from "./claude-headless.mjs";

export function createAntigravityDriver({ config, logger }) {
  return createHeadlessWorker({
    name: "antigravity",
    bin: config.antigravity?.bin || process.env.A2A_ANTIGRAVITY_BIN || "agy",
    authArgs: ["--print", "/usage", "--print-timeout", "10s"],
    newSessionId: () => "a2a-agy-new:" + crypto.randomUUID(),
    logger,
    makeInvocation({ sessionId, prompt, options = {} }) {
      const args = [
        "--input-format", "stream-json", "--output-format", "stream-json",
        "--mode", options.sandbox === "read-only" ? "plan" : "accept-edits",
        "--sandbox", "--disable-slash-commands", "--json-schema", outcomeSchema,
      ];
      if (!sessionId.startsWith("a2a-agy-new:")) args.push("--conversation", sessionId);
      if (options.model) args.push("--model", options.model);
      if (options.effort) args.push("--effort", options.effort);
      return { args, stdin: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n" };
    },
    parseOutcome(stdout, stderr) {
      const events = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
      const result = events.findLast((entry) => entry.event === "result")?.result;
      if (result?.status !== "SUCCESS" || !result.conversation_id) {
        throw new Error("Antigravity reported a failed turn");
      }
      if (/soft.denied|permission denied|requires approval/i.test(stderr) && result.structured_output?.outcome === "done") {
        throw new Error("Antigravity reported denied permissions in a completed turn");
      }
      return structuredResult(result.structured_output ?? JSON.parse(result.response), {
        nativeSessionId: result.conversation_id,
        tokenUsage: result.usage,
      });
    },
  });
}
