import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const viewers = new Map();

function validateEndpoint(value) {
  const url = new URL(value);
  if (url.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Codex Desktop viewer requires a plain loopback WebSocket endpoint");
  }
  return url.href;
}

function dateDirectories(now) {
  return [
    now.toISOString().slice(0, 10).replaceAll("-", "/"),
    [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((part) => String(part).padStart(2, "0")).join("/"),
  ];
}

// Desktop records its main process and its app-server host with the same session ID.
async function connected(logRoot, pid, startedAt) {
  const now = new Date();
  const folders = [...new Set([...dateDirectories(new Date(startedAt)), ...dateDirectories(now)])];
  for (const folder of folders) {
    const dir = path.join(logRoot, folder);
    const files = await fs.readdir(dir).catch((err) => { if (err.code === "ENOENT") return []; throw err; });
    const main = files.find((name) => new RegExp(`^codex-desktop-[a-f0-9-]+-${pid}-t`).test(name));
    if (!main) continue;
    const session = main.match(/^codex-desktop-[a-f0-9-]+(?=-\d+-t)/)[0];
    for (const file of files) {
      if (!file.startsWith(session + "-")) continue;
      const contents = await fs.readFile(path.join(dir, file), "utf8").catch((err) => {
        if (err.code === "ENOENT") return "";
        throw err;
      });
      const lines = contents.split("\n");
      const transport = lines.some((line) => line.includes("Starting app-server connection hostId=local transport=websocket"));
      if (!transport) continue;
      const state = lines.findLast((line) => line.includes("app_server_connection.state_changed") && line.includes("hostId=local"));
      if (state && Date.parse(state.slice(0, 24)) >= startedAt - 1_000 &&
          /\binitialized=true\b/.test(state) && /\bnext=connected\b/.test(state)) return true;
    }
  }
  return false;
}

/** Start the Windows Codex Desktop viewer with per-process WebSocket settings and wait for initialization. */
export async function launchViewer(value, {
  signal, codexHome, userDataDir, timeoutMs = 30_000,
  platform = process.platform, env = process.env, spawnDesktop = spawn,
} = {}) {
  const endpoint = validateEndpoint(value);
  if (platform !== "win32" || !env.LOCALAPPDATA) throw new Error("Codex Desktop viewer requires Windows");
  signal?.throwIfAborted();
  const exe = path.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "chatgpt-desktop.exe");
  const profile = userDataDir ?? path.join(env.LOCALAPPDATA, "Codex", "a2a-viewer");
  await fs.access(exe);
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (/^(CODEX_APP_SERVER_WS_URL|CODEX_APP_SERVER_FORCE_CLI|A2A_CODEX_WS_URL|CODEX_HOME)$/i.test(key)) delete childEnv[key];
  }
  childEnv.CODEX_APP_SERVER_WS_URL = endpoint;
  if (codexHome ?? env.CODEX_HOME) childEnv.CODEX_HOME = codexHome ?? env.CODEX_HOME;
  const startedAt = Date.now();
  const child = spawnDesktop(exe, [`--user-data-dir=${profile}`], {
    env: childEnv, detached: true, stdio: "ignore",
  });
  let exited = false;
  let launchError;
  const forget = () => {
    exited = true;
    if (viewers.get(child.pid)?.child === child) viewers.delete(child.pid);
  };
  child.on("error", (err) => { launchError = err; forget(); });
  child.once("exit", forget);
  try {
    const logRoot = path.join(env.LOCALAPPDATA, "Codex", "Logs");
    while (Date.now() - startedAt < timeoutMs) {
      signal?.throwIfAborted();
      if (launchError) throw launchError;
      if (exited) throw new Error("Codex Desktop viewer exited before establishing a shared connection");
      if (child.pid && await connected(logRoot, child.pid, startedAt) && !exited) {
        viewers.set(child.pid, { child, startedAt });
        child.unref();
        return { pid: child.pid };
      }
      await delay(200, undefined, { signal });
    }
    throw new Error("Codex Desktop viewer did not initialize its shared WebSocket connection");
  } catch (err) {
    if (!exited && child.pid) child.kill();
    throw err;
  }
}

/** Report whether the viewer started by this process still owns its original PID. */
export function isViewerRunning(pid) {
  return viewers.has(pid);
}

/** Ask the tracked viewer to close its window through Windows, returning whether it accepted the request. */
export async function requestViewerClose(pid) {
  const viewer = viewers.get(pid);
  if (!viewer) return false;
  const earliestStart = new Date(viewer.startedAt - 1_000).toISOString();
  const latestStart = new Date(viewer.startedAt + 1_000).toISOString();
  const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'ChatGPT' -and $p.Path -like '*\\WindowsApps\\OpenAI.Codex_*\\app\\ChatGPT.exe') {
      $started = $p.StartTime.ToUniversalTime()
      if ($started -ge ([datetimeoffset]::Parse('${earliestStart}').UtcDateTime) -and $started -le ([datetimeoffset]::Parse('${latestStart}').UtcDateTime)) {
        $p.CloseMainWindow()
      }
    }`], { windowsHide: true, timeout: 5_000 });
  return stdout.trim() === "True";
}

/** Terminate only the owned viewer process. The caller must ensure there are no active turns. */
export function forceCloseViewer(pid) {
  return viewers.get(pid)?.child.kill() ?? false;
}
