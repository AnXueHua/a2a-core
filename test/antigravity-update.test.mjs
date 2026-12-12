import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAntigravityDriver } from "../src/drivers/antigravity.mjs";

test("Antigravity rechecks its managed executable at each connection", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-agy-update-"));
  const previousLocal = process.env.LOCALAPPDATA;
  const previousBin = process.env.A2A_ANTIGRAVITY_BIN;
  process.env.LOCALAPPDATA = dir;
  delete process.env.A2A_ANTIGRAVITY_BIN;
  const managedBin = path.join(dir, "agy", "bin", "agy.exe");
  const launches = [];
  const driver = createAntigravityDriver({
    config: {},
    spawnProcess(bin) {
      launches.push(bin);
      throw new Error("fixture does not start a worker");
    },
  });
  t.after(async () => {
    if (previousLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocal;
    if (previousBin === undefined) delete process.env.A2A_ANTIGRAVITY_BIN;
    else process.env.A2A_ANTIGRAVITY_BIN = previousBin;
    fs.rmSync(dir, { recursive: true, force: true });
    await driver.shutdown();
  });

  await driver.health();
  fs.mkdirSync(path.dirname(managedBin), { recursive: true });
  fs.writeFileSync(managedBin, "");
  await driver.health();
  fs.unlinkSync(managedBin);
  await driver.health();
  assert.deepEqual(launches, ["agy", managedBin, "agy"]);
});
