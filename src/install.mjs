import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, REPO_ROOT } from "./config.mjs";
import { WORKER_NAMES, loadWorkerDriver } from "./drivers/registry.mjs";
import { installLeader } from "./install-leader.mjs";
import { resolveCodexBinary } from "./drivers/codex-app-server.mjs";
import { applySharedWs, planSharedWs } from "./codex-shared-ws.mjs";

const hosts = ["codex", "antigravity", "claude", "dsh"];
const usage = "npm run setup -- --a <" + hosts.join("|") + "> --b <" + WORKER_NAMES.join("|") + "> [--workspace PATH] [--worker-bin PATH] [--dsh-transport bridge|cli|auto] [--dsh-port-file PATH] [--dsh-token-file PATH] [--audit|--no-audit] [--shared-ws|--no-shared-ws] [--ws-port PORT] [--check] [--apply]";

async function main() {
  const { values } = parseArgs({ allowNegative: true, options: {
    a: { type: "string" },
    b: { type: "string" },
    workspace: { type: "string", default: process.cwd() },
    profile: { type: "string" },
    "worker-bin": { type: "string" },
    "leader-bin": { type: "string" },
    "dsh-port-file": { type: "string" },
    "dsh-token-file": { type: "string" },
    "dsh-transport": { type: "string" },
    audit: { type: "boolean" },
    "shared-ws": { type: "boolean" },
    "ws-port": { type: "string" },
    check: { type: "boolean" },
    apply: { type: "boolean" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  const { a, b } = values;
  if (!hosts.includes(a) || !WORKER_NAMES.includes(b)) throw new Error(usage);
  const sharedWs = values["shared-ws"];
  if ((sharedWs !== undefined || values["ws-port"] !== undefined) && b !== "codex") {
    throw new Error("Shared WebSocket options require --b codex");
  }
  if (values["ws-port"] !== undefined && sharedWs !== true) throw new Error("--ws-port requires --shared-ws");
  const profile = values.profile ?? a + "-" + b;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(profile)) throw new Error("Invalid profile name");
  const workspace = fs.realpathSync(values.workspace);
  if (!fs.statSync(workspace).isDirectory()) throw new Error("Workspace must be a directory");
  const profileDir = path.join(os.homedir(), ".a2a-core", "profiles", profile);
  const configPath = path.join(profileDir, "a2a.config.json");
  const existing = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};
  if (existing.defaultDriver && existing.defaultDriver !== b) throw new Error("Profile already selects a different worker");
  const auditEffectiveConfig = values.audit ?? existing.auditEffectiveConfig ?? true;
  const selected = {
    ...existing,
    workerDrivers: [b],
    defaultDriver: b,
    dataDir: path.join(profileDir, "runtime"),
    auditEffectiveConfig,
  };
  if (values["worker-bin"]) selected[b] = { ...selected[b], bin: values["worker-bin"] };
  const dshOptions = {
    portFile: values["dsh-port-file"],
    tokenFile: values["dsh-token-file"],
    transport: values["dsh-transport"],
  };
  if (Object.values(dshOptions).some((value) => value !== undefined)) {
    if (b !== "dsh") throw new Error("DSH options require --b dsh");
    if (dshOptions.transport !== undefined && !["bridge", "cli", "auto"].includes(dshOptions.transport)) {
      throw new Error("--dsh-transport must be bridge, cli, or auto");
    }
    selected.dsh = { ...selected.dsh };
    for (const [key, value] of Object.entries(dshOptions)) {
      if (value === undefined) continue;
      if (!value.trim()) throw new Error(`DSH ${key} cannot be empty`);
      selected.dsh[key] = key === "transport" ? value : path.resolve(value);
    }
  }
  const adapterPath = path.join(REPO_ROOT, "src", "adapter-mcp.mjs");
  const args = { leader: a, workspace, adapterPath, configPath, dataDir: selected.dataDir, nodePath: process.execPath, leaderBin: values["leader-bin"] };
  const plan = await installLeader({ ...args, apply: false });
  let health;
  // The shared endpoint can only be provisioned on Windows. Its preview never starts a worker.
  const apply = values.apply && (sharedWs === undefined || process.platform === "win32");
  const checkWorker = async (wsOptions = {}) => {
    const baseline = loadConfig();
    const config = {
      ...baseline,
      ...selected,
      codex: { ...baseline.codex, ...selected.codex, auditEffectiveConfig, ...wsOptions },
    };
    const driver = await loadWorkerDriver(b, config);
    try {
      const result = await driver.health();
      if (!result?.ok || result.authOk === false) throw new Error(result?.detail || "Worker health or authentication check failed");
      health = { ok: true, authOk: result.authOk, version: result.version, transport: result.transport };
    } finally {
      await driver.shutdown?.();
    }
  };
  if (sharedWs === undefined && (values.check || apply)) await checkWorker();
  let sharedWsPlan;
  if (sharedWs !== undefined) {
    const resolved = resolveCodexBinary(selected.codex?.bin || process.env.A2A_CODEX_BIN);
    const binary = fs.existsSync(resolved) ? path.resolve(resolved) : resolved;
    sharedWsPlan = planSharedWs({ enable: sharedWs, rawPort: values["ws-port"], codex: selected.codex, binary });
    if (apply) {
      const codexHome = loadConfig({ codexHome: selected.codexHome }).codex.home;
      sharedWsPlan = await applySharedWs(sharedWsPlan, {
        profile, profileDir, codex: selected.codex, binary, codexHome,
        checkWorker: (wsUrl) => checkWorker({ wsUrl, wsTaskProfile: profile }),
      });
      selected.codex = { ...selected.codex };
      delete selected.A2A_CODEX_WS_URL;
      if (sharedWs) {
        selected.codex.wsUrl = sharedWsPlan.wsUrl;
        selected.codex.wsTaskProfile = profile;
      } else {
        delete selected.codex.wsUrl;
        delete selected.codex.wsTaskProfile;
      }
    }
  }
  let leader = plan;
  if (apply) {
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const temporary = configPath + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(selected, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    try {
      fs.renameSync(temporary, configPath);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    leader = await installLeader({ ...args, apply: true });
  }
  console.log(JSON.stringify({
    profile,
    worker: b,
    mode: auditEffectiveConfig ? "audited" : "unaudited",
    auditEffectiveConfig,
    configPath,
    leader,
    health,
    sharedWs: sharedWsPlan,
    applyRequested: Boolean(values.apply),
  }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
