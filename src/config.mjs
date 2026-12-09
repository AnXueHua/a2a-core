import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_ACTIVE_WRITERS } from "./core/constants.mjs";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SRC_DIR, "..");

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function parseOptionalBool(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return undefined;
}

export function loadConfig(overrides = {}) {
  const configPath = process.env.A2A_CONFIG_FILE || path.join(REPO_ROOT, "a2a.config.json");
  let fileCfg = {};
  if (fs.existsSync(configPath)) {
    fileCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  }

  const dataDir = path.resolve(
    expandHome(overrides.dataDir || process.env.A2A_DATA_DIR || fileCfg.dataDir || path.join(os.homedir(), ".a2a-core")),
  );

  // Default to ~/.codex so B-side threads stay visible and operable in Codex Desktop,
  // while per-process flags/thread-unsubscribe keep B-side isolated and unlocked.
  // Set codexHome (or A2A_CODEX_HOME) to a dedicated folder for strict profile separation.
  const codexHome = path.resolve(
    expandHome(overrides.codexHome || process.env.A2A_CODEX_HOME || fileCfg.codexHome || path.join(os.homedir(), ".codex")),
  );

  const workerDrivers = overrides.workerDrivers ?? fileCfg.workerDrivers ?? ["codex"];
  if (!Array.isArray(workerDrivers) || !workerDrivers.length ||
      workerDrivers.some((name) => typeof name !== "string" || !name.trim()) ||
      new Set(workerDrivers).size !== workerDrivers.length) {
    throw new Error("workerDrivers must be a nonempty list of unique driver names");
  }
  const defaultDriver = overrides.defaultDriver ?? fileCfg.defaultDriver ?? workerDrivers[0];
  if (!workerDrivers.includes(defaultDriver)) throw new Error("defaultDriver must be enabled in workerDrivers");

  const auditEffectiveConfig =
    overrides.auditEffectiveConfig ??
    parseOptionalBool(process.env.A2A_AUDIT_EFFECTIVE_CONFIG) ??
    fileCfg.auditEffectiveConfig ??
    fileCfg.codex?.auditEffectiveConfig ??
    true;
  const codexWsUrl = String(overrides.codexWsUrl ?? process.env.A2A_CODEX_WS_URL ??
    fileCfg.A2A_CODEX_WS_URL ?? fileCfg.codex?.wsUrl ?? "").trim();

  return {
    workerDrivers,
    defaultDriver,
    claude: fileCfg.claude ?? {},
    antigravity: fileCfg.antigravity ?? {},
    dsh: fileCfg.dsh ?? {},
    repoRoot: REPO_ROOT,
    configPath,
    dataDir,
    dbPath: path.resolve(expandHome(overrides.dbPath || process.env.A2A_DB_PATH || fileCfg.dbPath || path.join(dataDir, "a2a-core.db"))),
    portFile: path.resolve(expandHome(overrides.portFile || process.env.A2A_PORT_FILE || fileCfg.portFile || path.join(dataDir, "a2a-port.txt"))),
    tokenFile: path.resolve(expandHome(overrides.tokenFile || process.env.A2A_TOKEN_FILE || fileCfg.tokenFile || path.join(dataDir, "token.txt"))),
    answererTimeoutMs: Math.max(1000, Number(overrides.answererTimeoutMs ?? process.env.A2A_ANSWERER_TIMEOUT_MS ?? fileCfg.answererTimeoutMs ?? 900_000)),
    maxActiveWriters: Math.max(1, Number(overrides.maxActiveWriters ?? process.env.A2A_MAX_ACTIVE_WRITERS ?? fileCfg.maxActiveWriters ?? DEFAULT_MAX_ACTIVE_WRITERS)),
    requireSessionConfig: overrides.requireSessionConfig ?? fileCfg.requireSessionConfig ?? true,
    auditEffectiveConfig,
    codex: {
      ...(fileCfg.codex || {}),
      auditEffectiveConfig,
      bin: overrides.codexBin || process.env.A2A_CODEX_BIN || fileCfg.codex?.bin || "",
      wsUrl: codexWsUrl,
      wsTaskProfile: codexWsUrl === fileCfg.codex?.wsUrl ? fileCfg.codex?.wsTaskProfile : undefined,
      home: codexHome,
      sandbox: overrides.codexSandbox || fileCfg.codex?.sandbox || "workspace-write",
      approvalPolicy: overrides.codexApprovalPolicy || fileCfg.codex?.approvalPolicy || "on-request",
      approvalsReviewer: overrides.codexApprovalsReviewer || fileCfg.codex?.approvalsReviewer || "user",
      allowedModels: fileCfg.codex?.allowedModels || [
        "gpt-6.2-sol",
        "gpt-6.2-astra",
        "gpt-6.1-terra",
        "gpt-6.1-sol",
        "gpt-6-astra",
        "gpt-6-luna",
      ],
      allowedEfforts: fileCfg.codex?.allowedEfforts || ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultModel: fileCfg.codex?.defaultModel || "gpt-6.2-sol",
      defaultEffort: fileCfg.codex?.defaultEffort || "low",
      disabledMcpServers: fileCfg.codex?.disabledMcpServers || ["dsh_a2a", "node_repl", "freecad"],
      disableHooks: fileCfg.codex?.disableHooks ?? true,
      enableDefaultRequestUserInput: fileCfg.codex?.enableDefaultRequestUserInput ?? true,
      unsubscribeOnIdle: fileCfg.codex?.unsubscribeOnIdle ?? true,
    },
  };
}

export function normalizePathKey(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  let real = resolved;
  try {
    real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    /* keep resolved if path check fails later */
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}
