import { createInterface } from "node:readline";
import { A2AError } from "../core/constants.mjs";

// The two workers speak newline-delimited JSON-RPC on a dedicated child process.
// Timed-out setup calls are distinct from turns, which may wait for human input.
export function createStdioRpc(child, onMessage, logger) {
  const pending = new Map();
  let sequence = 0;
  let ended;
  let closing;
  const closed = new Promise((resolve) => child.once("close", resolve));
  function fail(error) {
    ended ??= error;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(ended);
    }
    pending.clear();
  }
  child.once("error", fail);
  child.once("close", (code, signal) => fail(new A2AError("driver_exited", `Worker stdio ended (${code ?? signal})`)));
  child.stdin.on("error", fail);
  child.stderr.resume();

  function send(message) {
    if (ended) throw ended;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // Some hosts write startup diagnostics to stdout.
    }
    if (!message || typeof message !== "object") return;
    if (message.method) {
      Promise.resolve().then(() => onMessage(message)).catch((error) => {
        logger.warn?.(error.message);
        if (message.id !== undefined && !ended) {
          send({ id: message.id, error: { code: -32603, message: "Worker request failed" } });
        }
      });
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new A2AError("worker_rpc_error", message.error.message, message.error));
    else request.resolve(message.result);
  });

  return {
    get ended() { return Boolean(ended); },
    send,
    call(method, params = {}, timeoutMs = 30_000) {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = timeoutMs && setTimeout(() => {
          pending.delete(id);
          reject(new A2AError("worker_rpc_timeout", method + " timed out"));
        }, timeoutMs).unref();
        pending.set(id, { resolve, reject, timer });
        try {
          send({ id, method, params });
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    },
    close() {
      closing ??= (async () => {
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
        try { await closed; } finally { clearTimeout(stop); }
      })();
      return closing;
    },
  };
}
