import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { waitForSharedWs } from "./codex-shared-ws.mjs";
import { isolatedWorkerEnv } from "./drivers/worker-env.mjs";

export const components = ["codex.exe", "codex-code-mode-host.exe", "codex-command-runner.exe", "codex-windows-sandbox-setup.exe"];
export function completeRuntime(exe) {
  return components.every(name => {
    const stat = fs.statSync(path.join(path.dirname(exe), name), {throwIfNoEntry:false});
    return stat?.isFile() && stat.size > 0;
  });
}

/** Only Desktop-managed executables need copying. Each generation owns its own
 * directory, so a failed copy can neither poison a live build nor mix versions. */
export function stageRuntime(exe, root) {
  if (!/[\\/](?:OpenAI[\\/]Codex[\\/]bin[\\/][a-f0-9]+|OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources)[\\/]codex\.exe$/i.test(exe))
    return {exe, dispose() {}};
  if (!completeRuntime(exe)) throw new Error("Incomplete Codex Desktop runtime: " + exe);
  fs.mkdirSync(root, {recursive:true, mode:0o700});
  const dir = fs.mkdtempSync(path.join(root, "worker-"));
  const dispose = () => {
    for (const name of components) fs.rmSync(path.join(dir, name), {force:true});
    fs.rmdirSync(dir);
  };
  try {
    for (const name of components) {
      const source = path.join(path.dirname(exe), name);
      const target = path.join(dir, name);
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      if (fs.statSync(target).size !== fs.statSync(source).size) throw new Error("Runtime changed during copy");
    }
    return {exe:path.join(dir, "codex.exe"), dispose};
  } catch (err) {
    dispose();
    throw err;
  }
}

/** Never adopt an unknown listener for a managed profile. The child handle is
 * the only authority used for termination, including failed startup. */
export async function startOwnedServer(url, runtime, home, signal, logger) {
  const guard = createServer();
  let child;
  try {
    if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1" || !url.port ||
        url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      throw new Error("Managed Codex requires ws://127.0.0.1:PORT");
    guard.listen(Number(url.port), url.hostname);
    await once(guard, "listening");
    await new Promise(resolve => guard.close(resolve));
    signal.throwIfAborted();
    child = spawn(runtime.exe, ["app-server","--listen",url.origin,"--disable","hooks"], {
      windowsHide:true, stdio:"ignore", env:isolatedWorkerEnv("codex", {CODEX_HOME:home}),
    });
    const ended = new AbortController();
    const done = new Promise(resolve => child.once("close", () => {
      ended.abort(new Error("Codex server exited during startup"));
      try { runtime.dispose(); } catch (err) { logger.warn?.(err.message); }
      resolve();
    }));
    await once(child, "spawn");
    await waitForSharedWs(url, AbortSignal.any([signal, ended.signal]));
    return {child, done, stop() { if (child.exitCode === null && !child.killed) child.kill(); return done; }};
  } catch (err) {
    if (child) child.kill();
    else runtime.dispose();
    throw err;
  }
}

/** Watch Desktop runtime replacement and new Store update handoffs only while
 * the worker is connected. Do not react to historical update log entries. */
export function watchUpdates(update) {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) return;
  const watchers = [];
  const since = Date.now();
  const base = process.env.LOCALAPPDATA;
  function observe(dir, callback) {
    if (!fs.existsSync(dir)) return;
    let watcher;
    try { watcher = fs.watch(dir, {recursive:true, persistent:false}, (_, name) => {
      if (name) callback(name);
    }); } catch { return; }
    watcher.on("error", () => watcher.close());
    watchers.push(watcher);
  }
  observe(path.join(base,"OpenAI","Codex","bin"), name => {
    if (components.includes(path.basename(name))) update();
  });
  const logs = path.join(base,"Codex","Logs");
  observe(logs, name => {
    if (!name.endsWith(".log")) return;
    let fd;
    try {
      fd = fs.openSync(path.join(logs, name), "r");
      const size = fs.fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size,8192));
      fs.readSync(fd,tail,0,tail.length,size-tail.length);
      if (tail.toString().split("\n").some(line => line.includes("[windows-updater]") &&
          /preparation outcome=ready|outcome=handoff/.test(line) && Date.parse(line.slice(0,24)) >= since)) update();
    } catch { /* Logs rotate independently of the worker. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  });
  return () => watchers.forEach(watcher => watcher.close());
}
