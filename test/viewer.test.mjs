import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { forceCloseViewer, isViewerRunning, launchViewer, requestViewerClose } from "../src/codex-viewer.mjs";

function fixture(t, { initialize = true, exit = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-viewer-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const alias = path.join(root, "Microsoft", "WindowsApps", "chatgpt-desktop.exe");
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.writeFileSync(alias, "");
  const env = {
    LOCALAPPDATA: root,
    CODEX_HOME: path.join(root, "ordinary-home"),
    CODEX_APP_SERVER_FORCE_CLI: "1",
    A2A_CODEX_WS_URL: "ws://localhost:6640/",
    codex_app_server_ws_url: "ws://localhost:6620/",
  };
  const originalEnv = { ...env };
  const userDataDir = path.join(root, "viewer profile");
  const child = Object.assign(new EventEmitter(), {
    pid: 62124,
    kill() { this.emit("exit"); return true; },
    unref() { this.detached = true; },
  });
  const spawnDesktop = (exe, args, options) => {
    assert.equal(exe, alias);
    assert.deepEqual(args, [`--user-data-dir=${userDataDir}`]);
    assert.deepEqual(options.env, {
      LOCALAPPDATA: root,
      CODEX_HOME: path.join(root, "worker-home"),
      CODEX_APP_SERVER_WS_URL: "ws://127.0.0.1:6642/",
    });
    assert.deepEqual(env, originalEnv);
    const now = new Date();
    const dir = path.join(root, "Codex", "Logs", now.toISOString().slice(0, 10).replaceAll("-", "/"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "codex-desktop-aa-62124-t0-i1-0.log"), "");
    fs.writeFileSync(path.join(dir, "codex-desktop-bb-98-t0-i1-0.log"),
      `${now.toISOString()} Starting app-server connection hostId=local transport=websocket
${now.toISOString()} app_server_connection.state_changed hostId=local initialized=true next=connected`);
    fs.writeFileSync(path.join(dir, "codex-desktop-aa-42-t0-i1-0.log"),
      `${now.toISOString()} Starting app-server connection hostId=local transport=websocket
${now.toISOString()} app_server_connection.state_changed hostId=local initialized=${initialize} next=${initialize ? "connected" : "error"}`);
    if (exit) queueMicrotask(() => child.emit("exit"));
    return child;
  };
  const options = { env, platform: "win32", userDataDir, spawnDesktop, timeoutMs: 300, codexHome: path.join(root, "worker-home") };
  return { child, options };
}

test("viewer scopes its environment and confirms its own initialized connection", async (t) => {
  const { child, options } = fixture(t);
  const { pid } = await launchViewer("ws://127.0.0.1:6642", options);
  assert.equal(pid, child.pid);
  assert.equal(child.detached, true);
  assert.equal(isViewerRunning(pid), true);
  assert.equal(forceCloseViewer(pid + 1), false);
  assert.equal(forceCloseViewer(pid), true);
  assert.equal(isViewerRunning(pid), false);
  assert.equal(await requestViewerClose(pid), false);
});

test("another connected Desktop session does not make the viewer ready", async (t) => {
  const { child, options } = fixture(t, { initialize: false });
  await assert.rejects(launchViewer("ws://127.0.0.1:6642", options), /did not initialize/);
  assert.equal(isViewerRunning(child.pid), false);
});

test("viewer detects single-instance forwarding or an early exit", async (t) => {
  const { options } = fixture(t, { exit: true });
  await assert.rejects(launchViewer("ws://127.0.0.1:6642", options), /exited before/);
});

test("viewer rejects nonlocal endpoints and credentials", async () => {
  for (const endpoint of ["wss://localhost", "ws://192.0.2.1", "ws://u:p@localhost", "ws://localhost/token"]) {
    await assert.rejects(launchViewer(endpoint), /plain loopback/);
  }
});
