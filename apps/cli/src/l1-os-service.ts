import { createHash } from "node:crypto";
import path from "node:path";

export type OsServicePlatform = "darwin" | "linux" | "win32";
export type OsServiceManagerKind = "launchd" | "systemd-user" | "windows-scm";

export const DEFAULT_LAUNCHD_THROTTLE_INTERVAL_SEC = 10;
export const DEFAULT_SYSTEMD_TIMEOUT_STOP_SEC = 15;
export const MIN_SYSTEMD_TIMEOUT_STOP_SEC = 10;
export const DEFAULT_SYSTEMD_START_LIMIT_INTERVAL_SEC = 120;
export const DEFAULT_SYSTEMD_START_LIMIT_BURST = 5;
export const DEFAULT_WINDOWS_FAILURE_RESET_SEC = 120;

export const PROHIBITED_WINDOWS_SERVICE_ACCOUNTS = [
  "LocalSystem",
  "NT AUTHORITY\\SYSTEM",
  "SYSTEM",
  "LocalService",
  "NT AUTHORITY\\LocalService",
  "NetworkService",
  "NT AUTHORITY\\NetworkService",
] as const;

const PROHIBITED_ACCOUNT_SET = new Set(
  PROHIBITED_WINDOWS_SERVICE_ACCOUNTS.map((a) => a.toLowerCase()),
);

const WIN_ABS_PATTERN = /^(?:[a-zA-Z]:[\\/]|\\\\)/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export interface OsServiceSpecOptions {
  readonly platform?: OsServicePlatform;
  readonly stateDir: string;
  readonly execPath?: string;
  readonly cliEntryPath?: string;
  readonly initTrust?: boolean;
  readonly trustRoot?: string;
  readonly nodeBin?: string;
  readonly labelPrefix?: string;
  readonly throttleIntervalSec?: number;
  readonly timeoutStopSec?: number;
  readonly startLimitIntervalSec?: number;
  readonly startLimitBurst?: number;
  readonly serviceAccount?: string;
  readonly failureResetSec?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface LaunchdServiceSpec {
  readonly platform: "darwin";
  readonly manager: "launchd";
  readonly label: string;
  readonly plistPath: string;
  readonly stateDir: string;
  readonly stateHash: string;
  readonly programArguments: readonly string[];
  readonly runAtLoad: true;
  readonly keepAlive: { readonly successfulExit: false };
  readonly throttleIntervalSec: number;
  readonly managesIndividualApps: false;
  readonly content: string;
  readonly installCommands: readonly string[];
  readonly notes: readonly string[];
}

export interface SystemdUserServiceSpec {
  readonly platform: "linux";
  readonly manager: "systemd-user";
  readonly unitName: string;
  readonly unitPath: string;
  readonly stateDir: string;
  readonly stateHash: string;
  readonly execStart: string;
  readonly programArguments: readonly string[];
  readonly restart: "on-failure";
  readonly killMode: "mixed";
  readonly startLimitIntervalSec: number;
  readonly startLimitBurst: number;
  readonly timeoutStopSec: number;
  readonly managesIndividualApps: false;
  readonly content: string;
  readonly installCommands: readonly string[];
  readonly notes: readonly string[];
}

export interface WindowsScmServiceSpec {
  readonly platform: "win32";
  readonly manager: "windows-scm";
  readonly serviceName: string;
  readonly displayName: string;
  readonly stateDir: string;
  readonly stateHash: string;
  readonly serviceAccount: string;
  readonly prohibitedAccounts: readonly string[];
  readonly binPath: string;
  readonly programArguments: readonly string[];
  readonly failureResetSec: number;
  readonly failureActions: string;
  readonly nestedJobCompatibility: string;
  readonly managesIndividualApps: false;
  readonly content: string;
  readonly installCommands: readonly string[];
  readonly notes: readonly string[];
}

export type OsServiceSpec =
  LaunchdServiceSpec | SystemdUserServiceSpec | WindowsScmServiceSpec;

function assertSafeValue(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${fieldName} must not be empty.`);
  }
  if (hasControlChar(value)) {
    throw new Error(
      `${fieldName} must not contain NUL or ASCII control characters.`,
    );
  }
  return value;
}

function assertPositiveInt(
  value: number,
  fieldName: string,
  minValue = 1,
): number {
  if (!Number.isInteger(value) || value < minValue) {
    throw new Error(
      `${fieldName} must be an integer >= ${String(minValue)} (received ${String(value)}).`,
    );
  }
  return value;
}

export function parseOsServicePlatform(raw: string): OsServicePlatform {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "darwin" ||
    normalized === "linux" ||
    normalized === "win32"
  ) {
    return normalized;
  }
  throw new Error(
    `Unsupported OS service platform "${raw}"; expected darwin, linux, or win32.`,
  );
}

export function normalizeStateDirForPlatform(
  stateDir: string,
  platform: OsServicePlatform,
): string {
  const checked = assertSafeValue(stateDir, "stateDir");
  if (platform === "win32") {
    if (WIN_ABS_PATTERN.test(checked)) {
      return path.win32.normalize(checked);
    }
    return path.resolve(checked);
  }
  if (checked.startsWith("/")) {
    return path.posix.normalize(checked);
  }
  return path.resolve(checked);
}

function computeSpecStateHash(normalizedStateDir: string): string {
  return createHash("sha256")
    .update(normalizedStateDir, "utf8")
    .digest("hex")
    .slice(0, 12);
}

function buildHostProgramArguments(
  options: OsServiceSpecOptions,
  normalizedStateDir: string,
): readonly string[] {
  const execPath = assertSafeValue(options.execPath ?? "ipab", "execPath");
  const args: string[] = [execPath];
  if (options.cliEntryPath !== undefined) {
    args.push(assertSafeValue(options.cliEntryPath, "cliEntryPath"));
  }
  args.push("host", "run", "--state-dir", normalizedStateDir);
  if (options.trustRoot !== undefined) {
    args.push("--trust-root", assertSafeValue(options.trustRoot, "trustRoot"));
  }
  if (options.nodeBin !== undefined) {
    args.push("--node-bin", assertSafeValue(options.nodeBin, "nodeBin"));
  }
  if (options.initTrust) {
    args.push("--init-trust");
  }
  return args;
}

/**
 * Escape text for safe inclusion inside XML text nodes and attribute values.
 */
export function escapeXml(value: string): string {
  assertSafeValue(value, "XML value");
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Escape a single command argument for systemd `ExecStart=` according to
 * systemd.syntax(7) quoting rules.
 */
export function escapeSystemdArg(arg: string): string {
  assertSafeValue(arg, "systemd argument");
  const escaped = arg
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("$", () => "$$");
  return `"${escaped}"`;
}

/**
 * Quote a single argument for Windows CommandLineToArgvW / `sc.exe create binPath=`.
 */
export function quoteWindowsArg(arg: string): string {
  assertSafeValue(arg, "Windows argument");
  if (!/[\s"&|<>^()]/.test(arg)) {
    return arg;
  }
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes += 1;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += "\\".repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) {
    out += "\\".repeat(backslashes * 2);
  }
  out += '"';
  return out;
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replaceAll("'", "''");
}

/**
 * Validate a Windows SCM service account. Explicitly rejects LocalSystem and
 * built-in system service accounts because L1 host must run as the workbench user
 * so Named Pipe SIDs, state-dir ACLs, and L0 kernel ownership align.
 */
export function validateWindowsServiceAccount(account: string): string {
  const trimmed = assertSafeValue(account, "serviceAccount").trim();
  if (PROHIBITED_ACCOUNT_SET.has(trimmed.toLowerCase())) {
    throw new Error(
      `Refusing prohibited Windows service account "${trimmed}": L1 host must run as the workbench user, never LocalSystem or built-in service accounts.`,
    );
  }
  return trimmed;
}

function resolveDefaultWindowsAccount(env: NodeJS.ProcessEnv): string {
  const username = env.USERNAME?.trim();
  const domain = env.USERDOMAIN?.trim();
  if (username) {
    return domain ? `${domain}\\${username}` : `.\\${username}`;
  }
  return ".\\<WORKBENCH_USER>";
}

export function buildLaunchdServiceSpec(
  options: OsServiceSpecOptions,
): LaunchdServiceSpec {
  const stateDir = normalizeStateDirForPlatform(options.stateDir, "darwin");
  const stateHash = computeSpecStateHash(stateDir);
  const labelPrefix = assertSafeValue(
    options.labelPrefix ?? "work.silvermoon.ipab.host",
    "labelPrefix",
  ).trim();
  const label = `${labelPrefix}.${stateHash}`;
  const plistPath = `~/Library/LaunchAgents/${label}.plist`;
  const throttleIntervalSec = assertPositiveInt(
    options.throttleIntervalSec ?? DEFAULT_LAUNCHD_THROTTLE_INTERVAL_SEC,
    "throttleIntervalSec",
    1,
  );
  const programArguments = buildHostProgramArguments(options, stateDir);

  const argLines = programArguments
    .map((arg) => `      <string>${escapeXml(arg)}</string>`)
    .join("\n");

  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "  <dict>",
    "    <key>Label</key>",
    `    <string>${escapeXml(label)}</string>`,
    "    <key>ProgramArguments</key>",
    "    <array>",
    argLines,
    "    </array>",
    "    <key>RunAtLoad</key>",
    "    <true/>",
    "    <key>KeepAlive</key>",
    "    <dict>",
    "      <key>SuccessfulExit</key>",
    "      <false/>",
    "    </dict>",
    "    <key>ThrottleInterval</key>",
    `    <integer>${String(throttleIntervalSec)}</integer>`,
    "    <key>ProcessType</key>",
    "    <string>Background</string>",
    "  </dict>",
    "</plist>",
    "",
  ].join("\n");

  return {
    platform: "darwin",
    manager: "launchd",
    label,
    plistPath,
    stateDir,
    stateHash,
    programArguments,
    runAtLoad: true,
    keepAlive: { successfulExit: false },
    throttleIntervalSec,
    managesIndividualApps: false,
    content,
    installCommands: [
      `mkdir -p ~/Library/LaunchAgents`,
      `# Save the plist above to ${plistPath}`,
      `launchctl bootstrap gui/$(id -u) ${plistPath}`,
    ],
    notes: [
      "User LaunchAgent supervises only the single L1 host shell for this --state-dir.",
      "Do NOT create separate launchd agents for individual IPAB Apps; L1 Service Manager and ActivityManager own all app supervision and restart backoff.",
      "KeepAlive.SuccessfulExit=false restarts only on abnormal exit while respecting orderly `ipab host stop`.",
    ],
  };
}

export function buildSystemdUserServiceSpec(
  options: OsServiceSpecOptions,
): SystemdUserServiceSpec {
  const stateDir = normalizeStateDirForPlatform(options.stateDir, "linux");
  const stateHash = computeSpecStateHash(stateDir);
  const labelPrefix = assertSafeValue(
    options.labelPrefix ?? "ipab-host",
    "labelPrefix",
  ).trim();
  const unitName = `${labelPrefix}-${stateHash}.service`;
  const unitPath = `~/.config/systemd/user/${unitName}`;
  const startLimitIntervalSec = assertPositiveInt(
    options.startLimitIntervalSec ?? DEFAULT_SYSTEMD_START_LIMIT_INTERVAL_SEC,
    "startLimitIntervalSec",
    10,
  );
  const startLimitBurst = assertPositiveInt(
    options.startLimitBurst ?? DEFAULT_SYSTEMD_START_LIMIT_BURST,
    "startLimitBurst",
    1,
  );
  const timeoutStopSec = assertPositiveInt(
    options.timeoutStopSec ?? DEFAULT_SYSTEMD_TIMEOUT_STOP_SEC,
    "timeoutStopSec",
    MIN_SYSTEMD_TIMEOUT_STOP_SEC,
  );
  const programArguments = buildHostProgramArguments(options, stateDir);
  const execStart = programArguments.map(escapeSystemdArg).join(" ");

  const content = [
    "[Unit]",
    `Description=IPAB L1 Host Shell (${stateHash})`,
    `StartLimitIntervalSec=${String(startLimitIntervalSec)}`,
    `StartLimitBurst=${String(startLimitBurst)}`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=2s",
    "KillMode=mixed",
    `TimeoutStopSec=${String(timeoutStopSec)}s`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");

  return {
    platform: "linux",
    manager: "systemd-user",
    unitName,
    unitPath,
    stateDir,
    stateHash,
    execStart,
    programArguments,
    restart: "on-failure",
    killMode: "mixed",
    startLimitIntervalSec,
    startLimitBurst,
    timeoutStopSec,
    managesIndividualApps: false,
    content,
    installCommands: [
      `mkdir -p ~/.config/systemd/user`,
      `# Save the unit above to ${unitPath}`,
      `systemctl --user daemon-reload`,
      `systemctl --user enable --now ${unitName}`,
    ],
    notes: [
      "systemd --user supervises only the single L1 host shell for this --state-dir.",
      "Do NOT create separate systemd units for individual IPAB Apps; L1 Service Manager and ActivityManager own all app supervision and restart backoff.",
      `KillMode=mixed sends SIGTERM to the L1 host first while TimeoutStopSec=${String(timeoutStopSec)}s covers the L0 5s session.stop window and L1 shutdown cleanup before SIGKILL.`,
    ],
  };
}

export function buildWindowsScmServiceSpec(
  options: OsServiceSpecOptions,
): WindowsScmServiceSpec {
  const stateDir = normalizeStateDirForPlatform(options.stateDir, "win32");
  const stateHash = computeSpecStateHash(stateDir);
  const labelPrefix = assertSafeValue(
    options.labelPrefix ?? "IpabHost",
    "labelPrefix",
  ).trim();
  const serviceName = `${labelPrefix}-${stateHash}`;
  const displayName = `IPAB L1 Host Shell (${stateHash})`;
  const env = options.env ?? process.env;
  const serviceAccount = validateWindowsServiceAccount(
    options.serviceAccount ?? resolveDefaultWindowsAccount(env),
  );
  const failureResetSec = assertPositiveInt(
    options.failureResetSec ?? DEFAULT_WINDOWS_FAILURE_RESET_SEC,
    "failureResetSec",
    10,
  );
  const programArguments = buildHostProgramArguments(options, stateDir);
  const binPath = programArguments.map(quoteWindowsArg).join(" ");
  const failureActions = "restart/5000/restart/10000/restart/30000";
  const nestedJobCompatibility =
    "Windows 8+ / Server 2012+ support Nested Job Objects: SCM service jobs coexist with L0 ipab-kernel child Job Objects (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) without stripping child cleanup.";

  const psServiceName = escapePowerShellSingleQuoted(serviceName);
  const psDisplayName = escapePowerShellSingleQuoted(displayName);
  const psBinPath = escapePowerShellSingleQuoted(binPath);
  const psAccount = escapePowerShellSingleQuoted(serviceAccount);

  const installCommands = [
    `$cred = Get-Credential -UserName '${psAccount}' -Message 'Workbench user credentials for ${psServiceName} (LocalSystem is prohibited)'`,
    `New-Service -Name '${psServiceName}' -DisplayName '${psDisplayName}' -BinaryPathName '${psBinPath}' -StartupType Automatic -Credential $cred`,
    `sc.exe failure "${serviceName}" reset= ${String(failureResetSec)} actions= ${failureActions}`,
    `sc.exe failureflag "${serviceName}" 1`,
    `Start-Service -Name '${psServiceName}'`,
  ];

  const content = [
    `# IPAB L1 Host Shell — Windows SCM Registration (${serviceName})`,
    `# Runs strictly as workbench user '${serviceAccount}' (LocalSystem / SYSTEM / LocalService / NetworkService are prohibited).`,
    `# Nested Job Object note: ${nestedJobCompatibility}`,
    ...installCommands,
    "",
  ].join("\n");

  return {
    platform: "win32",
    manager: "windows-scm",
    serviceName,
    displayName,
    stateDir,
    stateHash,
    serviceAccount,
    prohibitedAccounts: PROHIBITED_WINDOWS_SERVICE_ACCOUNTS,
    binPath,
    programArguments,
    failureResetSec,
    failureActions,
    nestedJobCompatibility,
    managesIndividualApps: false,
    content,
    installCommands,
    notes: [
      "Run strictly under the workbench user account; LocalSystem, LocalService, and NetworkService are prohibited so Named Pipe SID hashes and state-dir ACLs match the workbench user.",
      "Do NOT register separate Windows services for individual IPAB Apps; L1 Service Manager and ActivityManager own all app supervision.",
      nestedJobCompatibility,
    ],
  };
}

export function generateOsServiceSpec(
  options: OsServiceSpecOptions,
): OsServiceSpec {
  const platform = options.platform ?? parseOsServicePlatform(process.platform);
  if (platform === "darwin") {
    return buildLaunchdServiceSpec(options);
  }
  if (platform === "linux") {
    return buildSystemdUserServiceSpec(options);
  }
  return buildWindowsScmServiceSpec(options);
}

export function formatOsServiceSpecHuman(spec: OsServiceSpec): string {
  const headerLines: string[] = [
    `Platform: ${spec.platform} (${spec.manager})`,
    `State Dir: ${spec.stateDir}`,
  ];
  if (spec.platform === "darwin") {
    headerLines.push(`Label: ${spec.label}`, `Plist Path: ${spec.plistPath}`);
  } else if (spec.platform === "linux") {
    headerLines.push(
      `Unit Name: ${spec.unitName}`,
      `Unit Path: ${spec.unitPath}`,
    );
  } else {
    headerLines.push(
      `Service Name: ${spec.serviceName}`,
      `Account: ${spec.serviceAccount}`,
    );
  }
  return [
    ...headerLines,
    "",
    spec.content.trimEnd(),
    "",
    "Notes:",
    ...spec.notes.map((n) => `  - ${n}`),
  ].join("\n");
}
