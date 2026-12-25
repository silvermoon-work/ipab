import { createHash } from "node:crypto";
import path from "node:path";

export type OsServicePlatform = "darwin" | "linux" | "win32";
export type OsServiceManagerKind =
  "launchd" | "systemd-user" | "windows-startup";

export const DEFAULT_LAUNCHD_THROTTLE_INTERVAL_SEC = 10;
export const DEFAULT_SYSTEMD_TIMEOUT_STOP_SEC = 30;
export const DEFAULT_SYSTEMD_START_LIMIT_INTERVAL_SEC = 120;
export const DEFAULT_SYSTEMD_START_LIMIT_BURST = 5;

export interface OsServiceSpecOptions {
  readonly platform?: OsServicePlatform;
  readonly stateDir: string;
  readonly execPath?: string;
  readonly cliEntryPath?: string;
  readonly trustRoot?: string;
  readonly nodeBin?: string;
}

interface BoundSpecOptions {
  readonly key: string;
  readonly generation: string;
  readonly workingDirectory: string;
}

interface CommonSpec {
  readonly schemaVersion: 2;
  readonly preview: boolean;
  readonly stateDir: string;
  readonly stateHash: string;
  readonly programArguments: readonly string[];
  readonly installArgv: readonly string[];
  readonly startArgv: readonly string[];
  readonly uninstallArgv: readonly string[];
  readonly notes: readonly string[];
  readonly content: string;
  readonly managesIndividualApps: false;
}

export interface LaunchdServiceSpec extends CommonSpec {
  readonly platform: "darwin";
  readonly manager: "launchd";
  readonly label: string;
  readonly plistPath: string;
}

export interface SystemdUserServiceSpec extends CommonSpec {
  readonly platform: "linux";
  readonly manager: "systemd-user";
  readonly unitName: string;
  readonly unitPath: string;
}

export interface WindowsStartupServiceSpec extends CommonSpec {
  readonly platform: "win32";
  readonly manager: "windows-startup";
  readonly shortcutName: string;
  readonly targetKind: "winexe";
  readonly trigger: "current-user-logon";
  readonly recovery: { readonly windowSeconds: 120; readonly maxAttempts: 5 };
}

export type OsServiceSpec =
  LaunchdServiceSpec | SystemdUserServiceSpec | WindowsStartupServiceSpec;

function safe(value: string): string {
  if (!value.trim() || Array.from(value).some((c) => c < " " || c === "\x7f")) {
    throw new Error(
      "Service arguments must be nonempty and contain no ASCII control characters.",
    );
  }
  return value;
}

export function parseOsServicePlatform(raw: string): OsServicePlatform {
  const platform = raw.trim().toLowerCase();
  if (platform === "darwin" || platform === "linux" || platform === "win32")
    return platform;
  throw new Error(
    `Unsupported OS service platform "${raw}"; expected darwin, linux, or win32.`,
  );
}

export function normalizeStateDirForPlatform(
  stateDir: string,
  platform: OsServicePlatform,
): string {
  const targetPath = platform === "win32" ? path.win32 : path.posix;
  return platform === process.platform
    ? path.resolve(safe(stateDir))
    : targetPath.normalize(safe(stateDir));
}

export function legacyOsServiceKey(stateDir: string): string {
  return createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
}

export function escapeXml(value: string): string {
  return safe(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function escapeSystemdArg(arg: string): string {
  return `"${safe(arg)
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("$", () => "$$")}"`;
}

/** Win32 C-runtime argv quoting; this is not shell escaping. */
export function quoteWindowsArg(arg: string): string {
  return `"${safe(arg)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/\\+$/, "$&$&")}"`;
}

type RemovedOptions = {
  readonly initTrust?: boolean;
  readonly serviceAccount?: string;
  readonly failureResetSec?: number;
};

export function generateOsServiceSpec(
  options: OsServiceSpecOptions & RemovedOptions,
): OsServiceSpec {
  if (
    options.serviceAccount !== undefined ||
    options.failureResetSec !== undefined
  ) {
    throw new Error(
      "SCM account and recovery options were removed; use current-user service-install without credentials.",
    );
  }
  if (options.initTrust) {
    throw new Error(
      "--init-trust is not supported by OS hosting; initialize Trust explicitly before service-install.",
    );
  }
  return renderOsServiceSpec(options);
}

export function renderOsServiceSpec(
  options: OsServiceSpecOptions,
  bound?: BoundSpecOptions,
): OsServiceSpec {
  const platform = options.platform ?? parseOsServicePlatform(process.platform);
  const foreign = platform !== process.platform;
  const stateDir =
    foreign && !bound
      ? "<TARGET_STATE_DIR>"
      : normalizeStateDirForPlatform(options.stateDir, platform);
  safe(options.stateDir);
  const stateHash = bound?.key ?? "STATE_HASH";
  const extra = [
    ...(options.trustRoot !== undefined
      ? [
          "--trust-root",
          safe(foreign ? "<TARGET_TRUST_ROOT>" : options.trustRoot),
        ]
      : []),
    ...(options.nodeBin !== undefined
      ? ["--node-bin", safe(foreign ? "<TARGET_NODE_BIN>" : options.nodeBin)]
      : []),
  ];
  const programArguments = [
    safe(options.execPath ?? "<TARGET_NODE>"),
    safe(options.cliEntryPath ?? "<TARGET_IPAB_ENTRY>"),
    "host",
    "run",
    "--managed-generation",
    bound?.generation ?? "<GENERATION>",
    "--state-dir",
    stateDir,
    ...extra,
  ];
  const command = (verb: string) => [
    "ipab",
    "host",
    verb,
    "--state-dir",
    stateDir,
  ];
  const common = {
    schemaVersion: 2,
    preview: !bound,
    stateDir,
    stateHash,
    programArguments,
    installArgv: [...command("service-install"), ...extra],
    startArgv: command("service-start"),
    uninstallArgv: command("service-uninstall"),
    managesIndividualApps: false,
    notes: [
      "Run the install command on the target machine as the workbench user; it binds the real paths and registration.",
      "The configuration preview is not a standalone registration. Only L1 is supervised by the OS.",
    ],
  } as const;
  const workDir = bound?.workingDirectory ?? "<TARGET_PRIVATE_WORKDIR>";
  if (platform === "darwin") {
    const label = `work.silvermoon.ipab.host.${stateHash}`;
    return {
      ...common,
      platform,
      manager: "launchd",
      label,
      plistPath: `~/Library/LaunchAgents/${label}.plist`,
      content: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        `<key>Label</key><string>${escapeXml(label)}</string>`,
        "<key>ProgramArguments</key><array>",
        ...programArguments.map(
          (arg) => `  <string>${escapeXml(arg)}</string>`,
        ),
        "</array>",
        `<key>WorkingDirectory</key><string>${escapeXml(workDir)}</string>`,
        "<key>EnvironmentVariables</key><dict><key>NODE_OPTIONS</key><string></string></dict>",
        "<key>LimitLoadToSessionType</key><string>Aqua</string>",
        "<key>RunAtLoad</key><true/>",
        "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
        `<key>ThrottleInterval</key><integer>${DEFAULT_LAUNCHD_THROTTLE_INTERVAL_SEC}</integer>`,
        "<key>ProcessType</key><string>Background</string>",
        "</dict>",
        "</plist>",
        "",
      ].join("\n"),
    };
  }
  if (platform === "linux") {
    const unitName = `ipab-host-${stateHash}.service`;
    return {
      ...common,
      platform,
      manager: "systemd-user",
      unitName,
      unitPath: `~/.config/systemd/user/${unitName}`,
      content: [
        "[Unit]",
        `Description=IPAB L1 Host (${stateHash})`,
        "PartOf=graphical-session.target",
        `StartLimitIntervalSec=${DEFAULT_SYSTEMD_START_LIMIT_INTERVAL_SEC}`,
        `StartLimitBurst=${DEFAULT_SYSTEMD_START_LIMIT_BURST}`,
        "",
        "[Service]",
        "Type=exec",
        `ExecStart=${programArguments.map(escapeSystemdArg).join(" ")}`,
        `WorkingDirectory=${escapeSystemdArg(workDir)}`,
        "UnsetEnvironment=NODE_OPTIONS",
        "Restart=on-failure",
        "RestartSec=5s",
        "RestartForceExitStatus=SIGHUP SIGINT SIGTERM SIGPIPE",
        "RestartPreventExitStatus=2 3",
        "KillMode=mixed",
        `TimeoutStopSec=${DEFAULT_SYSTEMD_TIMEOUT_STOP_SEC}s`,
        "",
        "[Install]",
        "WantedBy=graphical-session.target",
        "",
      ].join("\n"),
    };
  }
  const shortcutName = `IPAB Host ${stateHash}.lnk`;
  return {
    ...common,
    platform,
    manager: "windows-startup",
    shortcutName,
    targetKind: "winexe",
    trigger: "current-user-logon",
    recovery: { windowSeconds: 120, maxAttempts: 5 },
    content: `Current-user Startup folder: ${shortcutName}\nTarget: IPAB Host Supervisor.exe (GUI)\nManaged L1 argv: ${programArguments.map(quoteWindowsArg).join(" ")}\n`,
  };
}

export function formatOsServiceSpecHuman(spec: OsServiceSpec): string {
  const quote =
    spec.platform === "win32"
      ? (arg: string) => `'${arg.replaceAll("'", "''")}'`
      : (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
  return [
    `Platform: ${spec.platform} (${spec.manager}; ${spec.preview ? "preview" : "bound"})`,
    `State Dir: ${spec.stateDir}`,
    "",
    spec.content.trimEnd(),
    "",
    ...[spec.installArgv, spec.startArgv, spec.uninstallArgv].map(
      ([bin, ...args]) => [bin, ...args.map(quote)].join(" "),
    ),
    ...spec.notes,
  ].join("\n");
}
