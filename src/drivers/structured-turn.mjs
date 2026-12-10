import { structuredResult } from "./claude-headless.mjs";

export function structuredTurnPrompt(instruction, context, questionTool) {
  return [
    "You are the B-side engineering worker. Follow the workspace instructions and respect all tool denials.",
    `If an ambiguity blocks progress, call ${questionTool} and wait for the answer.`,
    'End with a JSON object with "outcome" ("done", "needs_input", or "blocked"), "summary" (string), "questions" (array of {id, question, options}), and "test_runs" (empty array). Summarize any tests you actually ran in summary.',
    context,
    instruction,
  ].filter(Boolean).join("\n\n");
}

// Only a terminal JSON result is authoritative. Tools and streamed prose can
// contain JSON examples that must never be mistaken for a completed outcome.
export function parseStructuredTurn(output, metadata) {
  const text = typeof output === "string" ? output.trim() : null;
  const unwrapped = text?.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  return structuredResult(text == null ? output : JSON.parse(unwrapped), metadata);
}
