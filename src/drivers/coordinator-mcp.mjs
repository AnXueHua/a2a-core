import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { A2AError } from "../core/constants.mjs";

export const ASK_COORDINATOR_TOOL = {
  type: "function",
  name: "ask_coordinator",
  description:
    "Pause this turn and ask the coordinator (Antigravity) / human user a blocking question when specification ambiguity or two valid implementation choices would alter agreed acceptance behavior.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      question: { type: "string", description: "Clear question describing the ambiguity and why it changes acceptance behavior." },
      header: { type: "string", description: "Short topic header (<= 30 chars)." },
      options: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            label: { type: "string" },
            description: { type: "string" },
          },
          required: ["label", "description"],
        },
      },
      allow_other: { type: "boolean" },
    },
    required: ["question"],
  },
};

export function coordinatorAskEvent(base, args = {}, defaultHeader = "Worker question") {
  const q = {
    id: "ask_coordinator",
    header: String(args.header || defaultHeader),
    question: String(args.question || ""),
    options: Array.isArray(args.options) ? args.options : [],
    allow_other: args.allow_other !== false,
  };
  return {
    type: "turn.pending_request",
    ...base,
    kind: "ask_coordinator",
    isBlocking: true,
    payload: {
      questions: [q],
      reply_hint: "Call a2a_task_reply(task_id, ask_id, text=...) to answer and resume this turn.",
    },
  };
}

// Routes are scoped to a single native session. A disconnected caller cannot
// receive a late reply and must release its pending request in the engine.
export function createCoordinatorMcp({ onAsk }) {
  const routes = new Map();
  let listening;
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(400).end();
    });
  });

  async function handle(req, res) {
    const route = routes.get(req.url);
    if (!route || req.method !== "POST") {
      res.writeHead(route ? 405 : 404).end();
      return;
    }
    if (route.token && req.headers.authorization !== `Bearer ${route.token}`) {
      res.writeHead(401).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        res.writeHead(413).end();
        return;
      }
    }
    const message = JSON.parse(raw);
    const send = (payload) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id: message.id, ...payload,
    }));
    const info = {
      protocolVersion: message.params?.protocolVersion || "2025-03-26",
      serverInfo: { name: "a2a-coordinator", version: "1" },
      capabilities: { tools: {} },
    };
    const { name, description, inputSchema } = ASK_COORDINATOR_TOOL;
    const tools = [{ name, description, inputSchema }];
    if (message.id === undefined) res.writeHead(202).end();
    else if (message.method === "initialize") send({ result: info });
    else if (message.method === "server/discover") send({ result: { ...info, tools } });
    else if (message.method === "ping") send({ result: {} });
    else if (message.method === "tools/list") send({ result: { tools } });
    else if (message.method === "tools/call" && message.params?.name === name) {
      const args = message.params.arguments;
      const reply = (answer) => {
        if (res.destroyed || res.writableEnded) throw new A2AError("ask_stale", "Coordinator MCP request ended");
        send({ result: { content: [{ type: "text", text: String(answer.text ?? "") }], isError: answer.success === false } });
      };
      const accepted = typeof args?.question === "string" && args.question.trim() && onAsk({
        route, args, id: `mcp-${randomUUID()}`, reply,
        onClose(callback) { res.once("close", () => callback(res.writableEnded)); },
      });
      if (!accepted) reply({ text: "A blocking question requires an active worker turn and a question.", success: false });
    } else send({ error: { code: -32601, message: "unsupported coordinator method" } });
  }

  return {
    routes,
    async open({ token } = {}) {
      listening ??= new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", reject);
          server.unref();
          resolve();
        });
      });
      await listening;
      const routePath = `/${randomUUID()}`;
      const route = { token };
      routes.set(routePath, route);
      return { route, routePath, url: `http://127.0.0.1:${server.address().port}${routePath}` };
    },
    clear() {
      routes.clear();
      server.closeAllConnections();
    },
    async close() {
      await listening?.catch(() => {});
      this.clear();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    },
  };
}
