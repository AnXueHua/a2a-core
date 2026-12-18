import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import test from "node:test";
import { applySharedWs, planSharedWs } from "../src/codex-shared-ws.mjs";

const profile = "antigravity-codex";
const legacyUrl = "ws://127.0.0.1:6642";

function fixture({ taskUrl = "", codex } = {}) {
  const calls = [];
  const probes = [];
  const apply = (enable, rawPort) => applySharedWs(planSharedWs({ enable, rawPort, codex }), {
    profile, codex,
    runPowerShell: async (script, data) => {
      calls.push({ script, data });
      return { stdout: calls.length === 1 ? taskUrl : "" };
    },
    probe: async (host, port) => {
      assert.equal(host, "127.0.0.1");
      probes.push(port);
      return port || 23456;
    },
  });
  return { calls, probes, apply };
}

test("new shared profile chooses a free endpoint without enabling autostart or global environment", async () => {
  const { calls, probes, apply } = fixture();
  const result = await apply(true);
  assert.equal(result.wsUrl, "ws://127.0.0.1:23456");
  assert.equal(result.applied, true);
  assert.equal(result.startup, "on-demand");
  assert.deepEqual(probes, [0]);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].script, /SetEnvironmentVariable|Register-ScheduledTask|Start-ScheduledTask/);
});

test("migration reuses a legacy endpoint and clears only matching user environment", async () => {
  const { calls, probes, apply } = fixture({ taskUrl: legacyUrl });
  const result = await apply(true);
  assert.equal(result.wsUrl, legacyUrl);
  assert.deepEqual(probes, [6642]);
  assert.deepEqual(calls[1].data, { profile, taskUrl: legacyUrl, historicalUrls: [legacyUrl] });
  assert.match(calls[1].script, /State -in @\('Running', 'Queued'\)/);
  assert.match(calls[1].script, /Unregister-ScheduledTask/);
  assert.match(calls[1].script, /!\$ownedByOther -and \$current -cin \$data\.historicalUrls/);
  assert.match(calls[1].script, /SetEnvironmentVariable\('CODEX_APP_SERVER_WS_URL', \$null, 'User'\)/);
  assert.doesNotMatch(calls[1].script, /Stop-ScheduledTask|Stop-Process|\.Kill\(/);
});

test("disable cleans a matching old user override even when the inactive task was removed", async () => {
  const { apply, calls, probes } = fixture({ codex: { wsTaskProfile: profile, wsUrl: legacyUrl } });
  assert.equal((await apply(false)).wsUrl, null);
  assert.deepEqual(probes, [6642]);
  assert.deepEqual(calls[1].data, { profile, taskUrl: null, historicalUrls: [legacyUrl] });
});

test("an unmanaged WS profile cannot authorize global environment cleanup", async () => {
  const { apply, calls, probes } = fixture({ codex: { wsUrl: legacyUrl } });
  assert.equal((await apply(false)).wsUrl, null);
  assert.deepEqual(probes, []);
  assert.equal(calls.length, 1);
});

test("busy legacy endpoint aborts migration before changing tasks or environment", async (t) => {
  const listener = createServer();
  await new Promise((resolve) => listener.listen({ host: "127.0.0.1", port: 0 }, resolve));
  t.after(() => listener.close());
  const port = listener.address().port;
  const wsUrl = "ws://127.0.0.1:" + port;
  const calls = [];
  await assert.rejects(applySharedWs(planSharedWs({ enable: true }), {
    profile,
    runPowerShell: async (script) => {
      calls.push(script);
      return { stdout: wsUrl };
    },
  }), { code: "EADDRINUSE" });
  assert.equal(calls.length, 1);
});

test("generated migration commands parse in Windows PowerShell", { skip: process.platform !== "win32" }, async () => {
  const { calls, apply } = fixture({ taskUrl: legacyUrl });
  await apply(true);
  for (const { script } of calls) {
    const encoded = Buffer.from(script, "utf8").toString("base64");
    const check = `
      $script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))
      $tokens = $null
      $errors = $null
      [void][System.Management.Automation.Language.Parser]::ParseInput($script, [ref]$tokens, [ref]$errors)
      if ($errors.Count) { throw ($errors | Out-String) }
    `;
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", check], { windowsHide: true });
  }
});
