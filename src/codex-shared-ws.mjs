import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const environmentVariable = "CODEX_APP_SERVER_WS_URL";
const taskPrefix = "A2A-Codex-Shared-AppServer";
const loopbackUrl = (port) => `ws://127.0.0.1:${port}`;
const encode = (script) => Buffer.from(script, "utf16le").toString("base64");
const launcherPath = (profileDir) => path.join(profileDir, "shared-ws-launcher.ps1");
const launcherArgs = (file) =>
  ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", file];

function normalizeOverride(binary) {
  if (!binary) return "";
  return /[\\/]/.test(binary) || fs.existsSync(binary) ? path.resolve(binary) : binary;
}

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
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $name = '${taskPrefix}-' + $identity.User.Value
  $task = Get-ScheduledTask -TaskName $name -TaskPath '\\' -ErrorAction SilentlyContinue
  $description = 'a2a-core:' + $data.profile + ':' + $data.wsUrl
`;

function serverArgs(wsUrl) {
  return ["app-server", "--listen", wsUrl, "--disable", "hooks"];
}

/**
 * Recover a plain loopback endpoint without taking ownership of the server in the driver.
 * Installed profiles use their existing Windows task so rollback can identify the process.
 */
export async function recoverSharedWs({ url, binary, codexHome, taskProfile, signal }) {
  const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "ws:" || !/^(127\.\d+\.\d+\.\d+|::1)$/.test(host) ||
      url.pathname !== "/" || url.search || url.hash || url.username || url.password) return false;
  const port = Number(url.port || 80);
  const listenUrl = `ws://${host.includes(":") ? `[${host}]` : host}:${port}`;
  try {
    await probePort(host, port);
  } catch (err) {
    if (err.code !== "EADDRINUSE") throw err;
    // Another client may be starting the server. Let readiness settle before retrying.
    await waitForSharedWs(url, signal);
    return true;
  }
  signal?.throwIfAborted();
  if (process.platform === "win32" && taskProfile) {
    // The listener can exit before its wrapper, and IgnoreNew would drop an early start.
    await powershell(`${findTask}
      if (!$task -or $task.Description -ne $description) { throw 'Shared Codex task is missing or belongs to another profile.' }
      $wait = [Diagnostics.Stopwatch]::StartNew()
      while ($task.State -eq 'Running' -and $wait.ElapsedMilliseconds -lt 2000) {
        Start-Sleep -Milliseconds 100
        $task = Get-ScheduledTask -TaskName $name -TaskPath '\\' -ErrorAction SilentlyContinue
      }
      if (!$task -or $task.Description -ne $description) { throw 'Shared Codex task changed before startup.' }
      Start-ScheduledTask -InputObject $task
    `, { profile: taskProfile, wsUrl: listenUrl });
  } else {
    const child = spawn(binary(), serverArgs(listenUrl), {
      detached: true, stdio: "ignore", windowsHide: true,
      env: { ...process.env, CODEX_HOME: codexHome },
    });
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });
    child.unref();
  }
  await waitForSharedWs(url, signal);
  return true;
}

/** Describe the user-scoped changes without probing a port or invoking Windows tools. */
export function planSharedWs({ enable, rawPort, codex, profileDir }) {
  if (rawPort !== undefined && (!enable || !/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535)) {
    throw new Error("--ws-port requires --shared-ws and a port from 1 to 65535");
  }
  const port = rawPort === undefined ? null : Number(rawPort);
  const previousUrl = codex?.wsTaskProfile ? codex.wsUrl : null;
  const wsUrl = enable ? (port ? loopbackUrl(port) : previousUrl || loopbackUrl("<free-port>")) : null;
  return {
    action: enable ? "enable" : "disable",
    wsUrl,
    port,
    environment: { scope: "user", name: environmentVariable, value: wsUrl, broadcast: "WM_SETTINGCHANGE" },
    scheduledTask: {
      name: taskPrefix + "-<user SID>",
      action: enable ? "register-and-start" : "stop-and-remove",
      trigger: "user-logon",
      command: enable ? ["powershell.exe", ...launcherArgs(launcherPath(profileDir))] : null,
    },
    applied: false,
  };
}

const broadcastEnvironment = `
  Add-Type -Namespace A2A -Name EnvironmentChange -MemberDefinition @'
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    public static extern System.IntPtr SendMessageTimeout(System.IntPtr hwnd, uint msg, System.UIntPtr wparam,
      string lparam, uint flags, uint timeout, out System.UIntPtr result);
'@
  [Environment]::SetEnvironmentVariable('${environmentVariable}', $data.value, 'User')
  $result = [UIntPtr]::Zero
  [void][A2A.EnvironmentChange]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
`;

const readManagedProcess = `
  $managed = $null
  if (Test-Path -LiteralPath $data.pidFile) {
    $record = Get-Content -LiteralPath $data.pidFile -Raw | ConvertFrom-Json
    $proc = Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if ($proc -and $record.wsUrl -eq $data.wsUrl -and
        $proc.StartTime.ToFileTimeUtc().ToString() -eq $record.started -and $proc.Path -eq $record.exe) {
      $managed = $proc
    }
  }
`;

const removeTask = `
  if ($task) {
    if ($task.Description -ne $description) { throw 'Shared Codex task belongs to another profile or endpoint.' }
    Disable-ScheduledTask -InputObject $task | Out-Null
    if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
  }
  ${readManagedProcess}
  if ($managed) {
    $managed.Kill()
    if (!$managed.WaitForExit(5000)) { throw 'Managed Codex app-server did not exit.' }
  }
  if (Test-Path -LiteralPath $data.pidFile) { Remove-Item -LiteralPath $data.pidFile }
  if ($task) { Unregister-ScheduledTask -InputObject $task -Confirm:$false }
`;

// Replace the script atomically so a concurrent logon cannot read a partial file.
function writeLauncher(file, data) {
  const launcherData = Buffer.from(JSON.stringify(data), "utf8").toString("base64");
  const launcher = `
    $ErrorActionPreference = 'Stop'
    $data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${launcherData}')) | ConvertFrom-Json

    function Resolve-CodexOverride($candidate) {
      if (!$candidate) { return }
      if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        $candidate = (Get-Item -LiteralPath $candidate).FullName
      } elseif ($candidate -notmatch '[\\\\/]') {
        $candidate = (Get-Command -Name $candidate -CommandType Application -ErrorAction SilentlyContinue |
          Select-Object -First 1).Path
      } else { return }
      # Desktop-managed install directories can disappear on update.
      if ($candidate -and $candidate -notmatch '[\\\\/]OpenAI[\\\\/]Codex[\\\\/]bin[\\\\/][0-9a-f]{8,}[\\\\/]codex\\.exe$' -and
          $candidate -notmatch '[\\\\/]OpenAI\\.Codex_[^\\\\/]+[\\\\/]app[\\\\/]resources[\\\\/]codex\\.exe$') {
        return $candidate
      }
    }

    function Resolve-CodexBinary($overrides) {
      foreach ($override in $overrides) {
        $candidate = Resolve-CodexOverride $override
        if ($candidate) { return $candidate }
      }
      $localAppData = $env:LOCALAPPDATA
      if (!$localAppData) { $localAppData = [Environment]::GetFolderPath('LocalApplicationData') }
      if ($localAppData) {
        $binDir = Join-Path $localAppData 'OpenAI\\Codex\\bin'
        $latest = Get-ChildItem -LiteralPath $binDir -Directory -ErrorAction SilentlyContinue | ForEach-Object {
          Get-Item -LiteralPath (Join-Path $_.FullName 'codex.exe') -ErrorAction SilentlyContinue
        } | Where-Object { !$_.PSIsContainer } | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
        if ($latest) { return $latest.FullName }
      }
      if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
        $packages = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Sort-Object Version -Descending
        foreach ($package in $packages) {
          if (!$package.InstallLocation) { continue }
          $candidate = Join-Path $package.InstallLocation 'app\\resources\\codex.exe'
          if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
      }
      return 'codex.exe'
    }

    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = Resolve-CodexBinary @($data.binary, $env:A2A_CODEX_BIN, $data.environmentBinary)
    $info.Arguments = $data.args
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WorkingDirectory = [Environment]::GetFolderPath('UserProfile')
    $info.EnvironmentVariables['CODEX_HOME'] = $data.codexHome
    $proc = [Diagnostics.Process]::Start($info)
    try {
      $record = @{ pid = $proc.Id; started = $proc.StartTime.ToFileTimeUtc().ToString(); exe = $proc.MainModule.FileName; wsUrl = $data.wsUrl }
      [IO.File]::WriteAllText($data.pidFile, ($record | ConvertTo-Json -Compress))
      $proc.WaitForExit()
      exit $proc.ExitCode
    } finally {
      if (!$proc.HasExited) { $proc.Kill() }
    }
  `;
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, launcher, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * Apply the single per-user Desktop endpoint on Windows. Reuse its endpoint on
 * repeated installs. A different profile or port requires disabling its owner first.
 * The Windows and readiness operations are injectable for isolated tests.
 */
export async function applySharedWs(plan, {
  profile, profileDir, codex, codexHome, checkWorker,
  runPowerShell = powershell, waitUntilReady = waitForSharedWs,
}) {
  const pidFile = path.join(profileDir, "shared-ws-process.json");
  const file = launcherPath(profileDir);
  // Read ownership from the task as well as the config so a failed config write can be recovered.
  const state = await runPowerShell(`${findTask}
    if ($task) {
      $prefix = 'a2a-core:' + $data.profile + ':'
      if (!$task.Description.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Shared Codex task belongs to another profile.'
      }
      $task.Description.Substring($prefix.Length)
    }
  `, { profile, wsUrl: null });
  const taskUrl = state.stdout.trim();
  if (taskUrl && !/^ws:\/\/127\.0\.0\.1:\d{1,5}$/.test(taskUrl)) {
    throw new Error("Shared Codex task has invalid endpoint metadata");
  }
  const previousUrl = taskUrl || (codex?.wsTaskProfile ? codex.wsUrl : null);
  if (plan.action === "disable") {
    await runPowerShell(`${findTask}
      ${removeTask}
      if ($data.wsUrl -and [Environment]::GetEnvironmentVariable('${environmentVariable}', 'User') -eq $data.wsUrl) {
        ${broadcastEnvironment}
      }
    `, { profile, wsUrl: previousUrl || codex?.wsUrl || null, pidFile, value: null });
    fs.rmSync(file, { force: true });
    return { ...plan, applied: true };
  }

  const wsUrl = previousUrl || loopbackUrl(await probePort("127.0.0.1", plan.port ?? 0));
  if (previousUrl && plan.port && loopbackUrl(plan.port) !== previousUrl) {
    throw new Error("Disable shared WebSocket before changing its port");
  }
  const data = { profile, wsUrl, pidFile, value: wsUrl };
  await runPowerShell(`${findTask}
    if ($task -and $task.Description -ne $description) { throw 'Disable the existing shared Codex profile first.' }
    if (!$task -and [Environment]::GetEnvironmentVariable('${environmentVariable}', 'User') -and
        [Environment]::GetEnvironmentVariable('${environmentVariable}', 'User') -ne $data.wsUrl) {
      throw 'CODEX_APP_SERVER_WS_URL already belongs to another endpoint.'
    }
  `, data);
  if (!taskUrl && previousUrl) await probePort("127.0.0.1", Number(new URL(wsUrl).port || 80));
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const args = launcherArgs(file);
  writeLauncher(file, {
    wsUrl, pidFile, codexHome,
    binary: normalizeOverride(codex?.bin),
    environmentBinary: normalizeOverride(process.env.A2A_CODEX_BIN),
    args: serverArgs(wsUrl).join(" "),
  });
  let created = false;
  try {
    await runPowerShell(`${findTask}
      $action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument $data.arguments
      if ($data.existingTask) {
        if (!$task -or $task.Description -ne $description) { throw 'Shared Codex task changed before update.' }
        Set-ScheduledTask -TaskName $name -TaskPath '\\' -Action $action | Out-Null
      } else {
        if ($task) { throw 'The shared Codex task was registered by another installer.' }
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
        $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -Hidden -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
        $settings.Priority = 4
        Register-ScheduledTask -TaskName $name -TaskPath '\\' -Description $description -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
      }
    `, { ...data, existingTask: Boolean(taskUrl), arguments: `${args.slice(0, -1).join(" ")} "${file}"` });
    created = !taskUrl;
    await runPowerShell(`${findTask}
      if (!$task -or $task.Description -ne $description) { throw 'Shared Codex task changed before startup.' }
      if ($task.State -eq 'Disabled') { Enable-ScheduledTask -InputObject $task | Out-Null }
      if ($task.State -ne 'Running') { Start-ScheduledTask -InputObject $task }
    `, data);
    await waitUntilReady(wsUrl);
    await runPowerShell(`${readManagedProcess}
      if (!$managed) { throw 'The ready endpoint has no managed Codex process.' }
      $localAddress = $data.wsUrl.Substring('ws://'.Length)
      $listener = & (Join-Path $env:SystemRoot 'System32\\netstat.exe') -ano -p tcp | Where-Object {
        $columns = $_.Trim() -split '\\s+'
        $columns.Length -eq 5 -and $columns[1] -eq $localAddress -and
          $columns[2] -eq '0.0.0.0:0' -and $columns[4] -eq $managed.Id.ToString()
      }
      if (!$listener) { throw 'The listening port is not owned by the managed Codex process.' }
    `, data);
    await checkWorker(wsUrl);
    await runPowerShell(broadcastEnvironment, data);
  } catch (err) {
    if (created) {
      try {
        await runPowerShell(`${findTask}\n${removeTask}`, data);
        fs.rmSync(file, { force: true });
      } catch (cleanupError) {
        throw new Error(`${err.message}\nShared Codex task cleanup failed: ${cleanupError.message}`);
      }
    }
    throw err;
  }
  return { ...plan, wsUrl, port: Number(new URL(wsUrl).port || 80),
    environment: { ...plan.environment, value: wsUrl },
    scheduledTask: { ...plan.scheduledTask, command: ["powershell.exe", ...args] },
    applied: true };
}
