import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

export const LEADER_IDS = Object.freeze(["codex", "antigravity", "claude", "dsh"]);

const SERVER = "a2a-core";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : undefined;
}

function writeConfig(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  try {
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function managedRegistration(existing, expected, location) {
  if (existing === undefined) return expected;
  if (existing?.command !== expected.command || !isDeepStrictEqual(existing.args, expected.args) ||
      (existing.env !== undefined && !isObject(existing.env))) {
    throw new Error(`A different ${SERVER} registration already exists in ${location}`);
  }
  const env = { ...existing.env };
  delete env.A2A_CONFIG_FILE;
  delete env.A2A_DATA_DIR;
  return { ...existing, env: { ...env, ...expected.env } };
}

function runCodex(binary, args, workspace) {
  const result = spawnSync(binary, args, { cwd: workspace, encoding: "utf8", timeout: 15_000, windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`Codex MCP configuration failed (${result.error?.code || result.status}). Verify the installed Codex CLI and configuration.`);
  }
  return result.stdout;
}

export async function installLeader({
  leader, workspace = process.cwd(), adapterPath, configPath, dataDir,
  nodePath = process.execPath, leaderBin, apply = false,
} = {}) {
  if (!LEADER_IDS.includes(leader)) throw new Error(`Unknown A-side host: ${leader}`);
  const cwd = path.resolve(workspace);
  if (apply && !fs.statSync(cwd).isDirectory()) throw new Error(`A-side workspace must be a directory: ${cwd}`);
  const env = {
    ...(configPath ? { A2A_CONFIG_FILE: path.resolve(configPath) } : {}),
    ...(dataDir ? { A2A_DATA_DIR: path.resolve(dataDir) } : {}),
  };
  const command = nodePath;
  const args = [path.resolve(adapterPath)];
  const stdio = { command, args, env };

  if (leader === "codex") {
    const binary = leaderBin || process.env.CODEX_CLI_PATH || "codex";
    const envArgs = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    const addArgs = ["mcp", "add", SERVER, ...envArgs, "--", command, ...args];
    const result = { leader, mode: "codex-cli", scope: "current CODEX_HOME", command: [binary, ...addArgs], applied: false };
    if (!apply) return result;
    const servers = JSON.parse(runCodex(binary, ["mcp", "list", "--json"], cwd));
    const existing = servers.find((server) => server.name === SERVER);
    if (existing) {
      const current = JSON.parse(runCodex(binary, ["mcp", "get", SERVER, "--json"], cwd));
      const transport = current.transport;
      if (!existing.enabled || transport?.type !== "stdio" || transport.cwd || transport.env_vars?.length) {
        throw new Error(`A different ${SERVER} registration already exists in Codex`);
      }
      const previous = { command: transport.command, args: transport.args, env: transport.env ?? {} };
      const updated = managedRegistration(previous, stdio, "Codex");
      if (isDeepStrictEqual(previous, updated)) return { ...result, applied: true, changed: false };
      if (current.enabled_tools || current.disabled_tools || current.startup_timeout_sec != null || current.tool_timeout_sec != null ||
          Object.keys(previous.env).some((key) => !["A2A_CONFIG_FILE", "A2A_DATA_DIR"].includes(key))) {
        throw new Error(`Codex ${SERVER} has custom MCP settings. Update its A2A_CONFIG_FILE and A2A_DATA_DIR manually.`);
      }
      const updatedEnvArgs = Object.entries(updated.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
      runCodex(binary, ["mcp", "add", SERVER, ...updatedEnvArgs, "--", command, ...args], cwd);
      return { ...result, applied: true, changed: true };
    }
    runCodex(binary, addArgs, cwd);
    return { ...result, applied: true, changed: true };
  }

  if (leader === "dsh") {
    const destination = path.join(cwd, ".a2a-dsh.patch.yml");
    const desktopSettingsEntry = { transport: "stdio", ...stdio, toolCallTimeoutMs: 60_000 };
    const entry = { serverName: SERVER, ...desktopSettingsEntry };
    const overlay = [{ insert: [{ id: "a2a-core-mcp", name: "@deepseek-ai/dsh-mcp-client", config: entry }] }];
    const result = {
      leader, mode: "dsh-overlay", destination, applied: false,
      command: [leaderBin || "dsh", "--profile", "web", "--patch", destination],
      desktopSettingsEntry: { [SERVER]: desktopSettingsEntry },
    };
    if (!apply) return result;
    const current = readJson(destination);
    if (current !== undefined) {
      const insertion = current?.[0]?.insert?.[0];
      const previous = insertion?.config;
      if (!isObject(previous) || !isDeepStrictEqual(current, [{ insert: [{ ...overlay[0].insert[0], config: previous }] }])) {
        throw new Error(`A different DSH overlay already exists in ${destination}`);
      }
      overlay[0].insert[0].config = managedRegistration(previous, entry, destination);
    }
    const changed = !isDeepStrictEqual(current, overlay);
    if (changed) writeConfig(destination, overlay);
    return { ...result, applied: true, changed };
  }

  const destination = leader === "antigravity" ? path.join(cwd, ".agents", "mcp_config.json") : path.join(cwd, ".mcp.json");
  const entry = leader === "antigravity" ? { ...stdio, timeoutSeconds: 600 } : { type: "stdio", ...stdio, timeout: 60_000 };
  const result = { leader, mode: "workspace-config", destination, entry, applied: false };
  if (!apply) return result;
  const current = readJson(destination) ?? {};
  if (!isObject(current) || (current.mcpServers !== undefined && !isObject(current.mcpServers))) {
    throw new Error(`Invalid MCP configuration structure in ${destination}`);
  }
  const mcpServers = current.mcpServers ?? {};
  const updated = managedRegistration(mcpServers[SERVER], entry, destination);
  const changed = !isDeepStrictEqual(mcpServers[SERVER], updated);
  if (changed) writeConfig(destination, { ...current, mcpServers: { ...mcpServers, [SERVER]: updated } });
  return { ...result, applied: true, changed };
}
