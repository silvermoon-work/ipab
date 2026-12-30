import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { HostError } from "@ipab/host-client";
import type { OsServiceSpec } from "./l1-os-service.js";

const exec = promisify(execFile);
export const SUPERVISOR_EXE = "IPAB Host Supervisor.exe";

export function serviceFailure(
  code: string,
  step: string,
  remedy: string,
  cause?: unknown,
): HostError {
  const nativeCode = (cause as NodeJS.ErrnoException | undefined)?.code;
  return new HostError(`${step}: ${remedy}`, 1, code, "host-service", {
    step,
    remedy,
    ...(nativeCode !== undefined ? { nativeCode } : {}),
  });
}

export async function nativeCommand(
  command: string,
  args: readonly string[],
  step: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  try {
    return (
      await exec(command, [...args], {
        windowsHide: true,
        timeout: 15_000,
        env,
      })
    ).stdout.trim();
  } catch (error) {
    throw serviceFailure(
      "MANAGER_ERROR",
      step,
      "Check the current user's OS manager, policy, and registration, then retry.",
      error,
    );
  }
}

function powershell(
  script: string,
  inputs: NodeJS.ProcessEnv = {},
): Promise<string> {
  const bin = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return nativeCommand(
    bin,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
        script,
    ],
    "Windows Startup",
    { ...process.env, ...inputs },
  );
}

export async function assertWindowsUser(): Promise<string> {
  return powershell(`
    $i=[Security.Principal.WindowsIdentity]::GetCurrent()
    $p=[Security.Principal.WindowsPrincipal]::new($i)
    if ($i.User.Value -in @('S-1-5-18','S-1-5-19','S-1-5-20') -or
        $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
        -not $p.IsInRole([Security.Principal.SecurityIdentifier]::new('S-1-5-4'))) {
      throw 'Expected a non-elevated interactive workbench user.'
    }
    $i.User.Value
  `);
}

export async function compileWindowsSupervisor(output: string): Promise<void> {
  if (process.arch !== "x64") {
    throw serviceFailure(
      "UNSUPPORTED",
      "Windows compiler",
      "Windows user hosting requires Windows 11 x64.",
    );
  }
  const framework = path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
  );
  const source = path.join(
    import.meta.dirname,
    "..",
    "src",
    "windows-host-supervisor.cs",
  );
  await nativeCommand(
    path.join(framework, "csc.exe"),
    [
      "/noconfig",
      "/nologo",
      "/langversion:5",
      "/target:winexe",
      "/platform:x64",
      "/reference:" + path.join(framework, "System.dll"),
      "/reference:" + path.join(framework, "System.Web.Extensions.dll"),
      "/out:" + output,
      source,
    ],
    "Compile Windows GUI supervisor",
  );
}

export function nativeArtifactPath(
  spec: OsServiceSpec,
  env: NodeJS.ProcessEnv,
): string {
  switch (spec.platform) {
    case "darwin":
      return path.join(
        env.HOME || homedir(),
        "Library",
        "LaunchAgents",
        `${spec.label}.plist`,
      );
    case "linux":
      return path.join(
        env.XDG_CONFIG_HOME || path.join(homedir(), ".config"),
        "systemd",
        "user",
        spec.unitName,
      );
    case "win32":
      return spec.shortcutName;
  }
}

export async function windowsShortcut(
  action: "inspect" | "register" | "remove",
  name: string,
  directory: string,
  key: string,
  exclusive = false,
): Promise<"absent" | "owned" | "foreign" | "disabled"> {
  const output = await powershell(
    `
    $folder=[Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
    if (-not [IO.Directory]::Exists($folder)) { throw 'Current-user Startup folder unavailable.' }
    if ((Get-Item -LiteralPath $folder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw 'Refusing a reparse point Startup folder.'
    }
    $link=Join-Path $folder $env:IPAB_NATIVE_NAME
    $shell=New-Object -ComObject WScript.Shell
    $target=Join-Path $env:IPAB_NATIVE_DIR 'IPAB Host Supervisor.exe'
    $item=Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
    if ($item -and $env:IPAB_NATIVE_EXCLUSIVE -eq '1') { 'foreign'; return }
    if (-not $item) {
      if ($env:IPAB_NATIVE_ACTION -ne 'register') { 'absent'; return }
      $temp=Join-Path $env:IPAB_NATIVE_DIR ([Guid]::NewGuid().ToString('N')+'.lnk')
      $publish=Join-Path $folder ([Guid]::NewGuid().ToString('N')+'.tmp')
      try {
        $shortcut=$shell.CreateShortcut($temp)
        $shortcut.TargetPath=$target
        $shortcut.Arguments=$env:IPAB_NATIVE_KEY
        $shortcut.WorkingDirectory=$env:IPAB_NATIVE_DIR
        $shortcut.Description='IPAB L1 Host (current user)'
        $shortcut.Save()
        [IO.File]::Copy($temp,$publish,$false)
        [IO.File]::Move($publish,$link)
      } finally { [IO.File]::Delete($temp); [IO.File]::Delete($publish) }
      $item=Get-Item -LiteralPath $link -Force
    }
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.PSIsContainer) { 'foreign'; return }
    $shortcut=$shell.CreateShortcut($link)
    if ($shortcut.TargetPath -ne $target -or $shortcut.WorkingDirectory -ne $env:IPAB_NATIVE_DIR -or
        $shortcut.Arguments -cne $env:IPAB_NATIVE_KEY) { 'foreign'; return }
    if ($env:IPAB_NATIVE_ACTION -eq 'remove') { [IO.File]::Delete($link); 'absent'; return }
    $approved=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(
      'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder')
    if ($approved) {
      try {
        $value=$approved.GetValue($env:IPAB_NATIVE_NAME)
        if ($value -is [byte[]] -and $value.Length -gt 0 -and $value[0] -in @(3,7)) { 'disabled'; return }
      } finally { $approved.Dispose() }
    }
    'owned'
  `,
    {
      IPAB_NATIVE_ACTION: action,
      IPAB_NATIVE_NAME: name,
      IPAB_NATIVE_DIR: directory,
      IPAB_NATIVE_KEY: key,
      IPAB_NATIVE_EXCLUSIVE: exclusive ? "1" : "0",
    },
  );
  if (
    output === "absent" ||
    output === "owned" ||
    output === "foreign" ||
    output === "disabled"
  )
    return output;
  throw serviceFailure(
    "MANAGER_ERROR",
    "Windows Startup",
    "Unexpected Shell Link readback.",
  );
}

export async function accountWindowsHostShortcuts(): Promise<string[]> {
  const output = await powershell(`
    $folder=[Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
    if ($folder -and [IO.Directory]::Exists($folder)) {
      Get-ChildItem -LiteralPath $folder -Name -Force |
        Where-Object { $_ -match '^IPAB Host [0-9a-f]{32}\\.lnk$' }
    }
  `);
  return output ? output.split(/\r?\n/) : [];
}

export async function findLegacyWindowsService(
  stateDir: string,
  key: string,
): Promise<string> {
  return powershell(
    `
    foreach ($item in (Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Services')) {
      $image=$item.GetValue('ImagePath')
      if ($item.PSChildName -eq $env:IPAB_LEGACY_NAME -or ($image -is [string] -and
          $image -match '\\bhost\\s+run\\b' -and
          $image.IndexOf($env:IPAB_LEGACY_DIR,[StringComparison]::OrdinalIgnoreCase) -ge 0)) {
        $item.PSChildName
      }
    }
  `,
    { IPAB_LEGACY_DIR: stateDir, IPAB_LEGACY_NAME: `IpabHost-${key}` },
  );
}

export const linux = (args: readonly string[]): Promise<string> =>
  nativeCommand(
    "/usr/bin/systemctl",
    ["--user", ...args],
    `systemctl ${args[0] ?? ""}`,
  );
export const mac = (args: readonly string[]): Promise<string> =>
  nativeCommand("/bin/launchctl", args, `launchctl ${args[0] ?? ""}`);
export const macDomain = (): string => `gui/${String(process.geteuid?.())}`;

type PosixSpec = Exclude<OsServiceSpec, { platform: "win32" }>;

interface NativePresence {
  running: boolean;
  loaded: boolean;
  failed: boolean;
  enabled: boolean;
  restartLimited?: true;
  pid?: number;
}

function invalidStatus(manager: string): HostError {
  return serviceFailure(
    "MANAGER_ERROR",
    `Inspect ${manager} status`,
    "The user manager returned invalid or incomplete status; inspect it and retry.",
  );
}

export function launchdPresence(output: string, label: string): NativePresence {
  const [header, ...lines] = output.split(/\r?\n/);
  if (!/^PID\s+Status\s+Label$/.test(header ?? ""))
    throw invalidStatus("launchd");
  const rows = lines.map((line) => line.trim().split(/\s+/));
  const matches = rows.filter((row) => row.includes(label));
  const row = matches[0];
  if (!row)
    return { running: false, loaded: false, failed: false, enabled: true };
  const [rawPid, status, foundLabel] = row;
  const pid = Number(rawPid);
  if (
    matches.length !== 1 ||
    row.length !== 3 ||
    foundLabel !== label ||
    !/^-?\d+$/.test(status ?? "") ||
    (rawPid !== "-" &&
      (!/^[1-9]\d*$/.test(rawPid ?? "") || !Number.isSafeInteger(pid)))
  )
    throw invalidStatus("launchd");
  return {
    running: rawPid !== "-",
    loaded: true,
    failed: rawPid === "-" && Number(status) !== 0,
    enabled: true,
    ...(rawPid !== "-" ? { pid } : {}),
  };
}

function systemdProperties(
  output: string,
  names: readonly string[],
): Map<string, string> {
  const properties = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const index = line.indexOf("=");
    const name = line.slice(0, index);
    if (index < 1 || !names.includes(name) || properties.has(name))
      throw invalidStatus("systemd");
    properties.set(name, line.slice(index + 1));
  }
  if (properties.size !== names.length) throw invalidStatus("systemd");
  return properties;
}

export function systemdPresence(
  output: string,
  artifact: string,
): NativePresence {
  const properties = systemdProperties(output, [
    "ActiveState",
    "LoadState",
    "UnitFileState",
    "Result",
    "ControlGroup",
    "MainPID",
    "FragmentPath",
  ]);
  const state = properties.get("ActiveState") ?? "";
  const load = properties.get("LoadState");
  const fragment = properties.get("FragmentPath");
  const rawPid = properties.get("MainPID");
  const pid = Number(rawPid);
  const active = [
    "active",
    "activating",
    "deactivating",
    "reloading",
    "refreshing",
    "maintenance",
  ];
  if (
    (!active.includes(state) && state !== "inactive" && state !== "failed") ||
    (load !== "loaded" && load !== "not-found") ||
    !/^(?:0|[1-9]\d*)$/.test(rawPid ?? "") ||
    !Number.isSafeInteger(pid)
  )
    throw invalidStatus("systemd");
  if ((load === "loaded" || fragment) && fragment !== artifact) {
    throw serviceFailure(
      "CONFLICT",
      "Verify systemd unit",
      "The user manager loaded a different unit file with the same name.",
    );
  }
  const restartLimited = properties.get("Result") === "start-limit-hit";
  return {
    running:
      active.includes(state) ||
      pid > 0 ||
      Boolean(properties.get("ControlGroup")),
    loaded: load === "loaded",
    failed: state === "failed" || restartLimited,
    enabled: properties.get("UnitFileState") === "enabled",
    ...(restartLimited ? { restartLimited } : {}),
    ...(pid > 0 ? { pid } : {}),
  };
}

export function posixServiceCommands(
  spec: PosixSpec,
  artifact: string,
  domain = macDomain(),
): {
  prepare: readonly string[][];
  register: readonly string[][];
  reset: readonly string[][];
  activate: (loaded: boolean) => readonly string[][];
  disable: readonly string[][];
  unload: (loaded: boolean) => readonly string[][];
} {
  if (spec.platform === "darwin") {
    const target = `${domain}/${spec.label}`;
    return {
      prepare: [],
      register: [],
      reset: [],
      activate: (loaded) =>
        loaded ? [["kickstart", target]] : [["bootstrap", domain, artifact]],
      disable: [],
      unload: (loaded) => (loaded ? [["bootout", target]] : []),
    };
  }
  return {
    prepare: [["daemon-reload"]],
    register: [["enable", spec.unitName]],
    reset: [["reset-failed", spec.unitName]],
    activate: () => [["start", spec.unitName]],
    disable: [["disable", spec.unitName]],
    unload: () => [["daemon-reload"]],
  };
}

export async function executePosixCommands(
  spec: PosixSpec,
  commands: readonly string[][],
): Promise<void> {
  const run = spec.platform === "darwin" ? mac : linux;
  for (const command of commands) await run(command);
}

export async function loginSession(
  spec: OsServiceSpec,
  directory: string,
): Promise<string> {
  let session: string | undefined;
  switch (spec.platform) {
    case "win32":
      session = (
        await nativeCommand(
          path.join(directory, SUPERVISOR_EXE),
          ["--identity"],
          "Verify Windows logon identity",
        )
      ).split(" ")[1];
      break;
    case "darwin":
      session = /^\s*asid\s*=\s*(\d+)\s*$/m.exec(
        await mac(["print", macDomain()]),
      )?.[1];
      break;
    case "linux": {
      const version = /^systemd (\d+)/.exec(await linux(["--version"]))?.[1];
      if (Number(version) < 252 || version === undefined) break;
      const state = systemdProperties(
        await linux([
          "show",
          "--all",
          "graphical-session.target",
          "--property=InvocationID,ActiveState",
        ]),
        ["InvocationID", "ActiveState"],
      );
      const id = state.get("InvocationID");
      if (
        id &&
        /^[0-9a-f]{32}$/.test(id) &&
        !/^0+$/.test(id) &&
        state.get("ActiveState") === "active"
      )
        session = id;
      break;
    }
  }
  if (!session)
    throw serviceFailure(
      "UNSUPPORTED",
      "Identify login session",
      "Use a supported interactive desktop with an active user manager.",
    );
  return session;
}

export async function activateWindows(
  directory: string,
  key: string,
): Promise<void> {
  const child = spawn(path.join(directory, SUPERVISOR_EXE), [key], {
    cwd: directory,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", (error) => {
      reject(
        serviceFailure(
          "MANAGER_ERROR",
          "Start GUI supervisor",
          "Check execution policy and run service-start again.",
          error,
        ),
      );
    });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
