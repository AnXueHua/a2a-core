import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const environmentVariable = "CODEX_APP_SERVER_WS_URL";
const taskPrefix = "A2A-Codex-Shared-AppServer";
const loopbackUrl = (port) => `ws://127.0.0.1:${port}`;
const encode = (script) => Buffer.from(script, "utf16le").toString("base64");
function powershell(script, data) {
  const json = Buffer.from(JSON.stringify(data), "utf8").toString("base64");
  const input = `$data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${json}')) | ConvertFrom-Json`;
  return exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    encode(`$ErrorActionPreference = 'Stop'\n${input}\n${script}`)], {
    windowsHide: true, timeout: 20_000,
  });
}

// Probe the exact bind address. An occupied endpoint is never taken over by fallback.
async function probePort(host, port) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, resolve);
  });
  const actual = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return actual;
}

/** Wait for the app-server listener to accept connections, within a bounded startup window. */
export async function waitForSharedWs(wsUrl, signal) {
  const url = new URL("/readyz", wsUrl);
  url.protocol = "http:";
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(500);
    const response = await fetch(url, {
      redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch(() => null);
    await response?.body?.cancel();
    if (response?.ok) return;
    await delay(150, undefined, { signal });
  }
  throw new Error("Shared Codex app-server did not become ready");
}


const findTask = `
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $task = Get-ScheduledTask -TaskName ('${taskPrefix}-' + $sid) -TaskPath '\\' -ErrorAction SilentlyContinue
  $prefix = 'a2a-core:' + $data.profile + ':'
  $otherTask = $null
  if ($task -and !([string]$task.Description).StartsWith($prefix, [StringComparison]::Ordinal)) {
    $otherTask = $task
    $task = $null
  }
`;

const broadcastEnvironment = `
  Add-Type -Namespace A2A -Name EnvironmentChange -MemberDefinition @'
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    public static extern System.IntPtr SendMessageTimeout(System.IntPtr hwnd, uint msg, System.UIntPtr wparam,
      string lparam, uint flags, uint timeout, out System.UIntPtr result);
'@
  [Environment]::SetEnvironmentVariable('${environmentVariable}', $null, 'User')
  $result = [UIntPtr]::Zero
  [void][A2A.EnvironmentChange]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
`;

// Only managed endpoints can authorize legacy cleanup.
function ownedEndpoint(codex) {
  return codex?.wsTaskProfile ? codex.wsUrl : null;
}

function endpointPort(url) {
  const match = /^ws:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(url);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) {
    throw new Error("Invalid managed Codex WebSocket endpoint");
  }
  return Number(match[1]);
}

/** Preview profile configuration and migration without probing a port or invoking Windows tools. */
export function planSharedWs({ enable, rawPort, codex }) {
  if (rawPort !== undefined && (!enable || !/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535)) {
    throw new Error("--ws-port requires --shared-ws and a port from 1 to 65535");
  }
  const port = rawPort === undefined ? null : Number(rawPort);
  return {
    action: enable ? "enable" : "disable",
    wsUrl: enable ? (port ? loopbackUrl(port) : ownedEndpoint(codex) || loopbackUrl("<free-port>")) : null,
    port,
    startup: "on-demand",
    environment: { scope: "viewer-process", name: environmentVariable },
    legacyMigration: "remove-inactive-task-and-clear-matching-user-environment",
    applied: false,
  };
}

/**
 * Select an available endpoint for the profile and retire its legacy autostart.
 * Running legacy tasks and occupied endpoints require a separate, graceful shutdown.
 */
export async function applySharedWs(plan, { profile, codex, runPowerShell = powershell, probe = probePort }) {
  const { stdout } = await runPowerShell(`${findTask}
    if ($task) {
      if ($task.State -in @('Running', 'Queued')) { throw 'Legacy Codex task is busy. Let its work finish before migrating.' }
      $task.Description.Substring($prefix.Length)
    }
  `, { profile });
  const taskUrl = stdout.trim() || null;
  const configuredUrl = codex?.wsTaskProfile === profile ? ownedEndpoint(codex) : null;
  const historicalUrls = [...new Set([taskUrl, configuredUrl].filter(Boolean))];
  if (codex?.wsTaskProfile && codex.wsTaskProfile !== profile) {
    throw new Error("Managed Codex WebSocket endpoint belongs to another profile");
  }

  const enable = plan.action === "enable";
  const desiredUrl = enable ? (plan.port ? loopbackUrl(plan.port) : configuredUrl || taskUrl) : null;
  const urlsToProbe = [...new Set([...historicalUrls, desiredUrl].filter(Boolean))];
  for (const url of urlsToProbe) await probe("127.0.0.1", endpointPort(url));
  const wsUrl = enable ? desiredUrl || loopbackUrl(await probe("127.0.0.1", 0)) : null;

  if (historicalUrls.length) {
    await runPowerShell(`${findTask}
      if ($task) {
        if (!$data.taskUrl -or $task.Description -ne ($prefix + $data.taskUrl)) { throw 'Legacy Codex task changed during migration.' }
        if ($task.State -in @('Running', 'Queued')) { throw 'Legacy Codex task became busy during migration.' }
        Disable-ScheduledTask -InputObject $task | Out-Null
        if ((Get-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath).State -ne 'Disabled') {
          throw 'Legacy Codex task did not become disabled. Retry after it exits.'
        }
        Unregister-ScheduledTask -InputObject $task -Confirm:$false
      }
      $current = [Environment]::GetEnvironmentVariable('${environmentVariable}', 'User')
      $ownedByOther = $otherTask -and ([string]$otherTask.Description).EndsWith(
        ':' + $current, [StringComparison]::Ordinal)
      if ($current -and !$ownedByOther -and $current -cin $data.historicalUrls) {
        ${broadcastEnvironment}
      }
    `, { profile, taskUrl, historicalUrls });
  }
  return { ...plan, wsUrl, port: wsUrl ? endpointPort(wsUrl) : null, applied: true };
}
