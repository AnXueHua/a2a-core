import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAntigravityDriver } from "../src/drivers/antigravity.mjs";
import { createDshCliDriver } from "../src/drivers/dsh-cli.mjs";
import { createHeadlessWorker } from "../src/drivers/claude-headless.mjs";

const routingKeys = ["CODEX_APP_SERVER_WS_URL", "CODEX_APP_SERVER_FORCE_CLI", "A2A_CODEX_WS_URL"];

function inheritRouting(t) {
  for (const key of routingKeys) {
    const previous = process.env[key];
    process.env[key] = "should-not-reach-worker";
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

const mockStdio = String.raw`
import { createInterface } from "node:readline";
const methods = {
  initialize: { ok: true, authOk: true, version: "test" },
  "session/new": { sessionId: "fresh" },
  "session/start": { sessionId: "fresh" },
  "session/load": {},
  "session/resume": { sessionId: "prior" },
  "models/list": { models: [] },
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const result = methods[method];
  if (params?.mcpServers?.length) console.error(params.mcpServers[0].url);
  if (id !== undefined) process.stdout.write(JSON.stringify({ id, result }) + "\n");
}
`;

test("Antigravity and DSH resolve current executables and release idle workers without Codex environment", async (t) => {
  inheritRouting(t);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "a2a-worker-lifecycle-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  for (const [name, create] of [["antigravity", createAntigravityDriver], ["dsh", createDshCliDriver]]) {
    const selected = { bin: name + "-old" };
    const launched = [];
    const driver = create({
      config: { dataDir, [name]: selected },
      spawnProcess(bin, _args, options) {
        assert.equal(options.env.A2A_WORKER_ROLE, name);
        for (const key of routingKeys) assert.equal(options.env[key], undefined);
        const child = spawn(process.execPath, ["--input-type=module", "-e", mockStdio], options);
        const launch = { bin, child, stderr: "" };
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (text) => { launch.stderr += text; });
        launched.push(launch);
        return child;
      },
    });
    try {
      assert.equal(launched.length, 0);
      await driver.ensureSession({ cwd: dataDir });
      assert.equal(launched[0].child.exitCode, null);
      if (name === "antigravity") {
        const endpoint = launched[0].stderr.trim();
        assert.match(endpoint, /^http:\/\/127\.0\.0\.1:/);
        assert.equal((await fetch(endpoint)).status, 405);
        await driver.releaseIdleSession({ nativeSessionId: "fresh" });
        await assert.rejects(fetch(endpoint));
      } else {
        await driver.releaseIdleSession({ nativeSessionId: "fresh" });
      }
      assert.equal(launched[0].child.exitCode, 0);
      selected.bin = name + "-new";
      const session = await driver.ensureSession({ cwd: dataDir, existingSessionId: "prior" });
      await driver.releaseIdleSession({ nativeSessionId: session.nativeSessionId });
      assert.deepEqual(launched.map(({ bin, child }) => [bin, child.exitCode]), [
        [name + "-old", 0], [name + "-new", 0],
      ]);
    } finally {
      await driver.shutdown();
    }
  }
  assert.deepEqual(await readdir(dataDir), []);
});

test("Claude resolves its executable separately for health and turn and exits with the turn", async (t) => {
  inheritRouting(t);
  let resolveCount = 0;
  const checkEnv = `if (${JSON.stringify(routingKeys)}.some(key => process.env[key])) process.exit(4);`;
  const driver = createHeadlessWorker({
    name: "claude",
    resolveBinary: () => { resolveCount++; return process.execPath; },
    authArgs: ["-e", checkEnv + "console.log('authenticated')"],
    makeInvocation: () => ({
      args: ["-e", checkEnv + "process.stdin.resume(); process.stdin.on('end', () => console.log('done'));"],
      stdin: "Test",
    }),
    parseOutcome: (stdout) => ({ status: "completed", lastMessage: stdout.trim() }),
  });
  t.after(() => driver.shutdown());
  assert.equal(resolveCount, 0);
  assert.equal((await driver.health()).authOk, true);
  let complete;
  const finished = new Promise((resolve) => { complete = resolve; });
  await driver.startTurn({
    taskId: "one", nativeSessionId: "prior", cwd: process.cwd(),
    emit: (event) => { if (event.type === "turn.completed") complete(event); },
  });
  assert.equal((await finished).lastMessage, "done");
  assert.equal(resolveCount, 2);
});

test("DSH skips a stale shim whose matching Electron runtime was removed", {
  skip: process.platform !== "win32",
}, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "a2a-dsh-update-"));
  const oldPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(dataDir, { recursive: true, force: true });
  });
  const createInstall = async (name, complete) => {
    const install = path.join(dataDir, name);
    const bin = path.join(install, "resources", "runtime", "cli", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, "dsh-lifecycle-test.cmd"), "");
    if (complete) {
      await writeFile(path.join(install, "resources", "app.asar"), "");
      await writeFile(path.join(install, "DeepSeek Harness.exe"), "");
    }
    return bin;
  };
  const stale = await createInstall("stale", false);
  const current = await createInstall("current", true);
  process.env.PATH = [stale, current, oldPath].join(path.delimiter);
  const driver = createDshCliDriver({
    config: { dataDir, dsh: { bin: "dsh-lifecycle-test" } },
    spawnProcess(bin, args, options) {
      assert.equal(bin, path.join(dataDir, "current", "DeepSeek Harness.exe"));
      assert.match(args[1], /^.*current[/\\]resources[/\\]app\.asar[/\\]/);
      assert.equal(options.env.ELECTRON_RUN_AS_NODE, "1");
      return spawn(process.execPath, ["--input-type=module", "-e", mockStdio], options);
    },
  });
  try {
    assert.equal((await driver.health()).authOk, true);
  } finally {
    await driver.shutdown();
  }
});
