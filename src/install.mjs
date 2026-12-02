import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, REPO_ROOT } from "./config.mjs";
import { WORKER_NAMES, loadWorkerDriver } from "./drivers/registry.mjs";
import { installLeader } from "./install-leader.mjs";

const hosts = ["codex", "antigravity", "claude", "dsh"];
const usage = "npm run setup -- --a <" + hosts.join("|") + "> --b <" + WORKER_NAMES.join("|") + "> [--workspace PATH] [--audit|--no-audit] [--check] [--apply]";

async function main() {
  const { values } = parseArgs({ allowNegative: true, options: {
    a: { type: "string" },
    b: { type: "string" },
    workspace: { type: "string", default: process.cwd() },
    profile: { type: "string" },
    "worker-bin": { type: "string" },
    "leader-bin": { type: "string" },
    audit: { type: "boolean" },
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
  if (b === "dsh" && values["worker-bin"]) throw new Error("DSH B-side uses the existing bridge, not a worker binary");
  if (values["worker-bin"]) selected[b] = { ...selected[b], bin: values["worker-bin"] };
  const adapterPath = path.join(REPO_ROOT, "src", "adapter-mcp.mjs");
  const args = { leader: a, workspace, adapterPath, configPath, dataDir: selected.dataDir, nodePath: process.execPath, leaderBin: values["leader-bin"] };
  const plan = await installLeader({ ...args, apply: false });
  let health;
  if (values.check || values.apply) {
    const baseline = loadConfig();
    const config = {
      ...baseline,
      ...selected,
      codex: { ...baseline.codex, ...selected.codex },
    };
    const driver = await loadWorkerDriver(b, config);
    try {
      const result = await driver.health();
      if (!result?.ok || result.authOk === false) throw new Error(result?.detail || "Worker health or authentication check failed");
      health = { ok: true, authOk: result.authOk, version: result.version };
    } finally {
      await driver.shutdown?.();
    }
  }
  let leader = plan;
  if (values.apply) {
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
    applyRequested: Boolean(values.apply),
  }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
