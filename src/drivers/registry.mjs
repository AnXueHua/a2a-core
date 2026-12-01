import { assertWorkerDriver } from "./driver.mjs";

const factories = {
  codex: () => import("./codex-app-server.mjs").then((m) => m.createCodexAppServerDriver),
  antigravity: () => import("./antigravity.mjs").then((m) => m.createAntigravityDriver),
  claude: () => import("./claude.mjs").then((m) => m.createClaudeDriver),
  dsh: () => import("./dsh.mjs").then((m) => m.createDshDriver),
};

export const WORKER_NAMES = Object.keys(factories);

export async function loadWorkerDriver(name, config) {
  if (!Object.hasOwn(factories, name)) throw new Error("Unknown A2A worker: " + name);
  const factory = await factories[name]();
  const driver = assertWorkerDriver(factory({ config }));
  if (driver.name !== name) throw new Error("Worker name mismatch: " + name);
  return driver;
}
