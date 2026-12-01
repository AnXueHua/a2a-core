export const TERMINAL_STATES = new Set([
  "COMPLETED",
  "FAILED",
  "CANCELED",
  "REJECTED",
]);

export const ALL_STATES = [
  "PENDING",
  "QUEUED",
  "STARTING",
  "WORKING",
  "INPUT_REQUIRED",
  "CANCEL_REQUESTED",
  "COMPLETED",
  "FAILED",
  "CANCELED",
  "REJECTED",
];

export const ASK_KINDS = new Set([
  "ask_coordinator",
  "clarification",
  "command_approval",
  "file_approval",
  "permissions_approval",
  "elicitation",
  "turn_end_needs_input",
]);

export const DEFAULT_MAX_WAIT_MS = 45_000;
export const DEFAULT_ANSWERER_TIMEOUT_MS = 900_000;
export const DEFAULT_MAX_ACTIVE_WRITERS = 1;
export const DEFAULT_RPC_TIMEOUT_MS = 60_000;

export function isTerminalState(state) {
  return TERMINAL_STATES.has(state);
}

export class A2AError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "A2AError";
    this.code = code;
    this.details = details;
  }
}
