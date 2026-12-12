import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveCodexBinary } from "./drivers/codex-app-server.mjs";

export const LEADER_IDS = Object.freeze(["codex", "antigravity", "claude", "dsh"]);

const SERVER = "a2a-core";
const RULE_START = "<!-- a2a-core:start -->";
const RULE_END = "<!-- a2a-core:end -->";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : undefined;
}

/** Replace the destination atomically after preparing its full contents. */
function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : undefined;
  fs.writeFileSync(temp, text, { flag: "wx", mode });
  try {
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function writeConfig(file, value) {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Prepare the managed rule update before changing the host MCP registration. */
function prepareRule(leader, destination) {
  const current = fs.existsSync(destination) ? fs.readFileSync(destination, "utf8") : "";
  const source = fs.readFileSync(new URL(`../rules/${leader}-a2a-core.md`, import.meta.url), "utf8").trim();
  const frontMatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(source)?.[0] || "";
  const rule = source.slice(frontMatter.length).trim();
  const starts = [...current.matchAll(new RegExp(`^${RULE_START}(?=\\r?$)`, "gm"))];
  const ends = [...current.matchAll(new RegExp(`^${RULE_END}(?=\\r?$)`, "gm"))];
  const start = starts[0]?.index;
  const end = ends[0]?.index;
  if ((starts.length || ends.length) && (starts.length !== 1 || ends.length !== 1 || end < start)) {
    throw new Error(`Invalid A2A rule markers in ${destination}`);
  }
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const block = [RULE_START, rule, RULE_END].join("\n").replace(/\r?\n/g, eol);
  const preceding = current && !/^\uFEFF?---\r?\n/.test(current) && frontMatter
    ? frontMatter + eol + current
    : current || frontMatter;
  const next = start !== undefined
    ? current.slice(0, start) + block + current.slice(end + RULE_END.length)
    : preceding + (preceding && !preceding.endsWith(eol + eol) ? (preceding.endsWith(eol) ? eol : eol + eol) : "") + block + eol;
  return () => {
    if (current === next) return false;
    writeText(destination, next);
    return true;
  };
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

/** Change only the environment table produced by Codex, preserving the server's timeout and other settings. */
function updateCodexEnvironment(previous, updated) {
  const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml");
  const current = fs.readFileSync(file, "utf8");
  const table = /^\[mcp_servers\.a2a-core\.env\][ \t]*(?:\r?\n|$)/m.exec(current);
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  if (!table) {
    const server = /^\[mcp_servers\.a2a-core\][ \t]*(?:\r?\n|$)/m.exec(current);
    const serverBody = server && current.slice(server.index + server[0].length).split(/^[ \t]*\[/m, 1)[0];
    if (!serverBody || Object.keys(previous).length || /^\s*env\s*=/m.test(serverBody)) {
      throw new Error("Codex a2a-core uses a custom environment format. Update its A2A_CONFIG_FILE and A2A_DATA_DIR manually.");
    }
    const settings = Object.entries(updated).map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
    writeText(file, current + eol + ["[mcp_servers.a2a-core.env]", ...settings, ""].join(eol));
    return;
  }
  const offset = table.index + table[0].length;
  const rest = current.slice(offset);
  const nextTable = rest.search(/^[ \t]*\[/m);
  const body = nextTable < 0 ? rest : rest.slice(0, nextTable);
  let patched = body;
  for (const key of ["A2A_CONFIG_FILE", "A2A_DATA_DIR"]) {
    if (updated[key] === previous[key]) continue;
    const line = new RegExp(String.raw`^([ \t]*${key}[ \t]*=[ \t]*)("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')(.*)(\r?\n|$)`, "m");
    const match = line.exec(patched);
    if ((Object.hasOwn(previous, key) && (!match ||
        (match[2] !== JSON.stringify(previous[key]) && match[2] !== `'${previous[key]}'`))) ||
        (!Object.hasOwn(previous, key) && match)) {
      throw new Error(`Cannot safely update Codex a2a-core environment key ${key}`);
    }
    if (match) {
      const replacement = Object.hasOwn(updated, key) ? match[1] + JSON.stringify(updated[key]) + match[3] + match[4] : "";
      patched = patched.slice(0, match.index) + replacement + patched.slice(match.index + match[0].length);
    } else {
      patched = `${key} = ${JSON.stringify(updated[key])}${eol}` + patched;
    }
  }
  writeText(file, current.slice(0, offset) + patched + rest.slice(body.length));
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
  const rulePath = leader === "claude" ? undefined : leader === "antigravity"
    ? path.join(cwd, ".agents", "rules", "a2a-core.md")
    : path.join(cwd, "AGENTS.md");
  const applyRule = apply && rulePath ? prepareRule(leader, rulePath) : () => false;

  if (leader === "codex") {
    // Appx discovery starts PowerShell, which may initialize user directories even in preview.
    const binary = leaderBin || (apply ? resolveCodexBinary() : "codex");
    const envArgs = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    const addArgs = ["mcp", "add", SERVER, ...envArgs, "--", command, ...args];
    const result = { leader, mode: "codex-cli", scope: "current CODEX_HOME", command: [binary, ...addArgs], rulePath, applied: false };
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
      const configChanged = !isDeepStrictEqual(previous, updated);
      if (configChanged) updateCodexEnvironment(previous.env, updated.env);
      return { ...result, applied: true, changed: applyRule() || configChanged };
    }
    runCodex(binary, addArgs, cwd);
    applyRule();
    return { ...result, applied: true, changed: true };
  }

  if (leader === "dsh") {
    const destination = path.join(cwd, ".a2a-dsh.patch.yml");
    const desktopSettingsEntry = { transport: "stdio", ...stdio, toolCallTimeoutMs: 120_000, alwaysVisible: true };
    const entry = { serverName: SERVER, ...desktopSettingsEntry };
    const registration = { id: "a2a-core-mcp", name: "@deepseek-ai/dsh-mcp-client", config: entry };
    const result = {
      leader, mode: "dsh-overlay", destination, applied: false,
      command: [leaderBin || "dsh", "--profile", "web", "--patch", destination],
      desktopSettingsEntry: { [SERVER]: desktopSettingsEntry },
      rulePath, dshRulePath: rulePath,
    };
    if (!apply) return result;
    const current = readJson(destination) ?? [];
    if (!Array.isArray(current)) throw new Error(`Invalid DSH overlay in ${destination}`);
    const overlay = structuredClone(current);
    const matches = overlay.flatMap((operation) => Array.isArray(operation?.insert) ? operation.insert : [])
      .filter((plugin) => plugin?.id === registration.id || plugin?.config?.serverName === SERVER);
    if (matches.length) {
      const [insertion] = matches;
      if (matches.length !== 1 || insertion.id !== registration.id || insertion.name !== registration.name ||
          !isObject(insertion.config) || insertion.config.serverName !== SERVER ||
          (insertion.config.transport && insertion.config.transport !== "stdio")) {
        throw new Error(`A different DSH overlay already exists in ${destination}`);
      }
      insertion.config = {
        ...entry,
        ...managedRegistration(insertion.config, entry, destination),
        toolCallTimeoutMs: entry.toolCallTimeoutMs,
        alwaysVisible: entry.alwaysVisible,
      };
    } else {
      overlay.push({ insert: [registration] });
    }
    const changed = !isDeepStrictEqual(current, overlay);
    if (changed) writeConfig(destination, overlay);
    return { ...result, applied: true, changed: applyRule() || changed };
  }

  const destination = leader === "antigravity" ? path.join(cwd, ".agents", "mcp_config.json") : path.join(cwd, ".mcp.json");
  const entry = leader === "antigravity" ? { ...stdio, timeoutSeconds: 600 } : { type: "stdio", ...stdio, timeout: 60_000 };
  const result = { leader, mode: "workspace-config", destination, entry, rulePath, applied: false };
  if (!apply) return result;
  const current = readJson(destination) ?? {};
  if (!isObject(current) || (current.mcpServers !== undefined && !isObject(current.mcpServers))) {
    throw new Error(`Invalid MCP configuration structure in ${destination}`);
  }
  const mcpServers = current.mcpServers ?? {};
  const updated = managedRegistration(mcpServers[SERVER], entry, destination);
  const changed = !isDeepStrictEqual(mcpServers[SERVER], updated);
  if (changed) writeConfig(destination, { ...current, mcpServers: { ...mcpServers, [SERVER]: updated } });
  return { ...result, applied: true, changed: applyRule() || changed };
}
