import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applySharedWs, planSharedWs } from "../src/codex-shared-ws.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-launcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = path.join(root, "profile with spaces");
  const launcher = path.join(profileDir, "shared-ws-launcher.ps1");
  const calls = [];
  let taskUrl = "";
  const options = {
    profile: "codex-test",
    profileDir,
    codexHome: path.join(root, "codex home"),
    checkWorker: async (url) => assert.equal(url, taskUrl),
    waitUntilReady: async (url) => assert.equal(url, taskUrl),
    runPowerShell: async (script, data) => {
      calls.push({ script, data });
      if (data.wsUrl === null && !data.pidFile) return { stdout: taskUrl };
      if (data.arguments) {
        assert.equal(data.existingTask, Boolean(taskUrl));
        taskUrl = data.wsUrl;
      }
      if (script.includes("Unregister-ScheduledTask")) taskUrl = "";
      return { stdout: "" };
    },
  };
  return {
    root, profileDir, launcher, calls, options,
    apply: (enable) => applySharedWs(planSharedWs({ enable, profileDir, codex: options.codex }), options),
  };
}

test("shared WebSocket task uses a file, refreshes its action and launcher, and removes the launcher on disable", async (t) => {
  const context = fixture(t);
  const { options, launcher, calls, profileDir } = context;
  const initial = await context.apply(true);
  const originalScript = fs.readFileSync(launcher, "utf8");
  assert.deepEqual(initial.scheduledTask.command,
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", launcher]);
  const registration = calls.find(({ data }) => data.arguments);
  assert.equal(registration.data.existingTask, false);
  assert.match(registration.script, /Register-ScheduledTask/);
  assert.equal(registration.data.arguments,
    `-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${launcher}"`);
  assert.doesNotMatch(registration.data.arguments, /EncodedCommand/);
  assert.match(originalScript, /pid = \$proc.Id; started = .*; exe = .*; wsUrl = \$data.wsUrl/);
  assert.equal(registration.data.pidFile, path.join(profileDir, "shared-ws-process.json"));

  // A legacy encoded action has the same task description and may have no script yet.
  fs.rmSync(launcher);
  const migrated = await context.apply(true);
  assert.equal(migrated.wsUrl, initial.wsUrl);
  assert.equal(fs.readFileSync(launcher, "utf8"), originalScript);
  options.codex = { bin: path.join(context.root, "stable", "codex.exe") };
  const repeated = await context.apply(true);
  assert.equal(repeated.wsUrl, initial.wsUrl);
  const update = calls.filter(({ data }) => data.arguments).at(-1);
  assert.equal(update.data.existingTask, true);
  assert.match(update.script, /Set-ScheduledTask .* -Action \$action/);
  assert.equal(update.data.arguments, registration.data.arguments);
  assert.notEqual(fs.readFileSync(launcher, "utf8"), originalScript);
  assert.deepEqual(fs.readdirSync(profileDir), ["shared-ws-launcher.ps1"]);

  assert.equal((await context.apply(false)).applied, true);
  assert.equal(fs.existsSync(launcher), false);
  assert.match(calls.at(-1).script, /Unregister-ScheduledTask/);
  assert.equal((await context.apply(false)).applied, true);
});

test("PowerShell launcher resolves Codex Desktop updates and fallbacks at runtime", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { root, launcher, apply } = fixture(t);
  await apply(true);
  const localAppData = path.join(root, "Local app data");
  const appx = path.join(root, "Appx install");
  const touch = (file, epoch) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    fs.utimesSync(file, epoch, epoch);
    return file;
  };
  const older = touch(path.join(localAppData, "OpenAI", "Codex", "bin", "79f2a96ec42073e9", "codex.exe"), 100);
  const newer = touch(path.join(localAppData, "OpenAI", "Codex", "bin", "0c5c13f43ecf19fd", "codex.exe"), 200);
  const override = touch(path.join(localAppData, "OpenAI", "Codex", "bin", "stable", "codex.exe"), 100);
  const packaged = touch(path.join(appx, "app", "resources", "codex.exe"), 100);
  // Evaluate only the launcher functions, with a fake Appx provider and no child process startup.
  const probe = path.join(root, "probe.ps1");
  fs.writeFileSync(probe, `
    param([string]$Launcher, [string]$Override)
    $ErrorActionPreference = 'Stop'
    function Get-AppxPackage($Name, $ErrorAction) {
      if ($Name -ne 'OpenAI.Codex') { throw 'Unexpected package name' }
      [pscustomobject]@{ InstallLocation = $env:TEST_CODEX_APPX; Version = [Version]'2.0' }
    }
    $tokens = $null
    $errors = $null
    $parsed = [System.Management.Automation.Language.Parser]::ParseFile($Launcher, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($errors | Out-String) }
    foreach ($function in $parsed.EndBlock.Statements) {
      if ($function -is [System.Management.Automation.Language.FunctionDefinitionAst]) {
        Invoke-Expression $function.Extent.Text
      }
    }
    Resolve-CodexBinary @($Override, $env:A2A_CODEX_BIN)
  `);
  const resolve = (candidate, environmentBinary = "") => execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", probe, launcher, candidate,
  ], {
    env: { ...process.env, LOCALAPPDATA: localAppData, TEST_CODEX_APPX: appx, A2A_CODEX_BIN: environmentBinary },
    encoding: "utf8", windowsHide: true,
  }).trim();
  assert.equal(resolve(override), override);
  assert.equal(resolve(older, override), override);
  assert.equal(resolve(older), newer);
  fs.rmSync(override);
  fs.rmSync(newer);
  assert.equal(resolve(older), older);
  fs.rmSync(older);
  assert.equal(resolve(older), packaged);
  fs.rmSync(packaged);
  assert.equal(resolve(older), "codex.exe");
});

test("shared WebSocket task rollback removes a new launcher when worker validation fails", async (t) => {
  const { launcher, calls, options, apply } = fixture(t);
  options.checkWorker = async () => { throw new Error("worker validation failed"); };
  await assert.rejects(apply(true), /worker validation failed/);
  assert.match(calls.at(-1).script, /Unregister-ScheduledTask/);
  assert.equal(fs.existsSync(launcher), false);
});
