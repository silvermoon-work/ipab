import { access, constants, lstat, mkdir, open } from "node:fs/promises";
import { resolveKernelBinaryPath } from "@ipab/kernel";
import { KernelApiError, KernelProtocolError } from "@ipab/kernel-client";
import {
  createKernelClient,
  deriveKernelEndpoint,
  resolveKernelStateDir,
} from "./kernel-host.js";
import {
  defaultVerifyWindowsDirectoryAcl,
  ensureSecureDirectory,
  L1EndpointError,
} from "./l1-endpoint.js";

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isEnoent(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { code?: unknown }).code === "ENOENT"
  );
}

function isKernelIdleError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) {
    return false;
  }
  const code = (cause as { code?: unknown }).code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

function isKernelProtocolFailure(cause: unknown): boolean {
  return (
    cause instanceof KernelProtocolError || cause instanceof KernelApiError
  );
}

function formatOctalMode(mode: number): string {
  return (mode & 0o777).toString(8).padStart(4, "0");
}

function posixDirOpenFlags(): number {
  const dirFlag =
    typeof constants.O_DIRECTORY === "number" ? constants.O_DIRECTORY : 0;
  const noFollowFlag =
    typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  return constants.O_RDONLY | dirFlag | noFollowFlag;
}

const WINDOWS_ACL_POLICY_REASON_PATTERN =
  /^(?:OWNER_MISSING|OWNER_MISMATCH:\S+|EMPTY_DACL|DENY_ACE:\S+|UNEXPECTED_ACE_TYPE:\S+|OTHER_PRINCIPAL_ACE:\S+|MISSING_OWNER_FULL_CONTROL)$/;

const WINDOWS_ACL_OWNER_REASON_PATTERN =
  /^(?:OWNER_MISSING|OWNER_MISMATCH:\S+)$/;

function extractWindowsAclVerifierReason(
  stateDir: string,
  errorMessage: string,
): string | null {
  const prefix = `Windows directory ACL check failed for ${stateDir}: `;
  if (!errorMessage.startsWith(prefix)) {
    return null;
  }
  return errorMessage.slice(prefix.length).trim();
}

function formatPowerShellSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function buildDirectWindowsAclCommand(
  stateDir: string,
  includeOwner: boolean,
): string {
  const ownerStep = includeOwner ? "$sec.SetOwner($sid); " : "";
  const quotedPath = formatPowerShellSingleQuoted(stateDir);
  return (
    "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User; " +
    "$sec = New-Object Security.AccessControl.DirectorySecurity; " +
    ownerStep +
    "$sec.SetAccessRuleProtection($true, $false); " +
    "$sec.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); " +
    `[IO.Directory]::SetAccessControl(${quotedPath}, $sec)`
  );
}

export function formatWindowsAclFailure(
  stateDir: string,
  err: L1EndpointError,
): { readonly summary: string; readonly detail: string } {
  const quotedStateDir = formatPowerShellSingleQuoted(stateDir);
  const doctorVerifyCmd = `ipab --state-dir ${quotedStateDir} doctor`;
  const doctorFixCmd = `${doctorVerifyCmd} --fix`;

  if (err.code === "SYMLINK_REJECTED") {
    return {
      summary: `State directory must not be a symbolic link or reparse point: ${stateDir}`,
      detail: `${err.message}. Remove the symbolic link or reparse point and run \`${doctorFixCmd}\` to create a real directory with exclusive current-user Windows ACLs.`,
    };
  }

  if (err.code === "INSECURE_DIRECTORY") {
    return {
      summary: `State directory path is not a directory: ${stateDir}`,
      detail: `${err.message}. Remove or relocate the existing non-directory entry and run \`${doctorFixCmd}\` to create a real directory at "${stateDir}".`,
    };
  }

  const verifierReason = extractWindowsAclVerifierReason(stateDir, err.message);
  if (
    verifierReason === null ||
    !WINDOWS_ACL_POLICY_REASON_PATTERN.test(verifierReason)
  ) {
    return {
      summary: `Could not verify Windows ACL for state directory: ${stateDir}`,
      detail:
        `${err.message}. Windows ACL verification did not complete; do not modify directory ACLs based on a verifier error. ` +
        `Resolve the Windows PowerShell (\`powershell.exe\`) verification issue and re-run \`${doctorVerifyCmd}\`.`,
    };
  }

  const psCommand = buildDirectWindowsAclCommand(
    stateDir,
    WINDOWS_ACL_OWNER_REASON_PATTERN.test(verifierReason),
  );
  return {
    summary: `State directory failed Windows ACL verification: ${stateDir}`,
    detail:
      `${err.message}. Windows requires the state directory to be owned by the current user SID with a protected DACL granting exclusive inheritable FullControl to the current user SID only (no inherited or other-principal ACEs such as SYSTEM or Administrators). ` +
      `If this directory is empty, remove it and run \`${doctorFixCmd}\` to recreate it with a compliant ACL. ` +
      `Otherwise, directly apply a protected current-SID-only ACL in Windows PowerShell (\`powershell.exe\`) without resetting to inherited permissions: \`${psCommand}\`, then re-verify with \`${doctorVerifyCmd}\`.`,
  };
}

export type CheckStatus = "ok" | "missing" | "invalid" | "warning";

export interface DoctorCheck {
  readonly id: string;
  readonly status: CheckStatus;
  readonly summary: string;
  readonly detail?: string;
}

export interface DoctorResult {
  readonly ready: boolean;
  readonly stateDir: string;
  readonly endpoint: string | null;
  readonly checks: readonly DoctorCheck[];
}

export interface DoctorOptions {
  readonly signal?: AbortSignal;
  readonly fix?: boolean;
  readonly diagnostic?: (text: string, progress?: boolean) => void;
}

export async function doctorDevice(
  stateDirInput: string,
  env: NodeJS.ProcessEnv = process.env,
  options: DoctorOptions = {},
): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  const stateDir = resolveKernelStateDir(stateDirInput);

  let stateDirReady = false;
  let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
  let lstatError: unknown;
  try {
    existingStat = await lstat(stateDir);
  } catch (cause) {
    lstatError = cause;
  }

  if (existingStat !== null) {
    if (existingStat.isSymbolicLink()) {
      checks.push({
        id: "state-dir",
        status: "invalid",
        summary: `State directory must not be a symbolic link: ${stateDir}`,
        detail: `Replace the symbolic link with a real directory owned by the current user (0700 on POSIX).`,
      });
    } else if (!existingStat.isDirectory()) {
      checks.push({
        id: "state-dir",
        status: "invalid",
        summary: `State directory path is not a directory: ${stateDir}`,
        detail: `Remove or relocate the existing non-directory entry and create a real directory at "${stateDir}".`,
      });
    } else if (process.platform !== "win32") {
      try {
        const handle = await open(stateDir, posixDirOpenFlags());
        try {
          const fdStat = await handle.stat();
          if (!fdStat.isDirectory()) {
            checks.push({
              id: "state-dir",
              status: "invalid",
              summary: `State directory path is not a directory: ${stateDir}`,
            });
          } else {
            const mode = fdStat.mode & 0o777;
            if (mode !== 0o700) {
              const modeOctal = formatOctalMode(mode);
              if (options.fix) {
                await handle.chmod(0o700);
                const fixed = await handle.stat();
                const fixedMode = fixed.mode & 0o777;
                if (fixedMode === 0o700) {
                  await access(
                    stateDir,
                    constants.R_OK | constants.W_OK | constants.X_OK,
                  );
                  stateDirReady = true;
                  checks.push({
                    id: "state-dir",
                    status: "ok",
                    summary: `Fixed state directory permissions from ${modeOctal} to 0700: ${stateDir}`,
                  });
                } else {
                  const fixedOctal = formatOctalMode(fixedMode);
                  checks.push({
                    id: "state-dir",
                    status: "invalid",
                    summary: `State directory still has invalid permissions (${fixedOctal}); expected 0700: ${stateDir}`,
                    detail: `Run \`chmod 0700 "${stateDir}"\` to restrict access to the current user.`,
                  });
                }
              } else {
                checks.push({
                  id: "state-dir",
                  status: "invalid",
                  summary: `State directory has invalid permissions (${modeOctal}); expected 0700: ${stateDir}`,
                  detail: `Run \`chmod 0700 "${stateDir}"\` or \`ipab doctor --fix\` to restrict access to the current user.`,
                });
              }
            } else {
              await access(
                stateDir,
                constants.R_OK | constants.W_OK | constants.X_OK,
              );
              stateDirReady = true;
              checks.push({
                id: "state-dir",
                status: "ok",
                summary: `State directory is readable and writable: ${stateDir}`,
              });
            }
          }
        } finally {
          await handle.close();
        }
      } catch (permCause) {
        checks.push({
          id: "state-dir",
          status: "invalid",
          summary: `Cannot verify or repair state directory permissions: ${stateDir}`,
          detail: message(permCause),
        });
      }
    } else {
      try {
        await defaultVerifyWindowsDirectoryAcl(stateDir);
        await access(stateDir, constants.R_OK | constants.W_OK);
        stateDirReady = true;
        checks.push({
          id: "state-dir",
          status: "ok",
          summary: `State directory is readable and writable with valid Windows ACL: ${stateDir}`,
        });
      } catch (winErr) {
        if (winErr instanceof L1EndpointError) {
          const formatted = formatWindowsAclFailure(stateDir, winErr);
          checks.push({
            id: "state-dir",
            status: "invalid",
            summary: formatted.summary,
            detail: formatted.detail,
          });
        } else {
          checks.push({
            id: "state-dir",
            status: "invalid",
            summary: `State directory is not readable and writable: ${stateDir}`,
            detail: message(winErr),
          });
        }
      }
    }
  } else if (options.fix && isEnoent(lstatError)) {
    try {
      if (process.platform !== "win32") {
        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        const handle = await open(stateDir, posixDirOpenFlags());
        try {
          await handle.chmod(0o700);
          const created = await handle.stat();
          if ((created.mode & 0o777) !== 0o700) {
            throw new Error(
              `Created state directory has mode ${formatOctalMode(created.mode)}; expected 0700`,
            );
          }
        } finally {
          await handle.close();
        }
        await access(
          stateDir,
          constants.R_OK | constants.W_OK | constants.X_OK,
        );
      } else {
        await ensureSecureDirectory(stateDir);
        await access(stateDir, constants.R_OK | constants.W_OK);
      }
      stateDirReady = true;
      checks.push({
        id: "state-dir",
        status: "ok",
        summary: `Created state directory: ${stateDir}`,
      });
    } catch (fixCause) {
      checks.push({
        id: "state-dir",
        status: "invalid",
        summary: `Cannot create or access state directory: ${stateDir}`,
        detail: message(fixCause),
      });
    }
  } else {
    checks.push({
      id: "state-dir",
      status: isEnoent(lstatError) ? "missing" : "invalid",
      summary: `State directory does not exist or is not accessible: ${stateDir}`,
      detail: message(lstatError),
    });
  }

  let binaryReady = false;
  try {
    const binaryPath = resolveKernelBinaryPath({ env });
    binaryReady = true;
    checks.push({
      id: "kernel-binary",
      status: "ok",
      summary: `ipab-kernel binary resolved: ${binaryPath}`,
    });
  } catch (cause) {
    checks.push({
      id: "kernel-binary",
      status: "missing",
      summary: "ipab-kernel binary could not be resolved.",
      detail: message(cause),
    });
  }

  let endpoint: string | null = null;
  if (stateDirReady) {
    try {
      endpoint = deriveKernelEndpoint(stateDir);
      const client = createKernelClient(stateDir);
      const callOptions = options.signal
        ? { signal: options.signal }
        : undefined;
      let idle = false;
      try {
        await client.kernel.ping(callOptions);
      } catch (pingCause) {
        if (!options.signal?.aborted && isKernelIdleError(pingCause)) {
          idle = true;
        } else {
          throw pingCause;
        }
      }
      if (idle) {
        checks.push({
          id: "kernel-daemon",
          status: "ok",
          summary: `ipab-kernel is idle (will start on demand at ${endpoint}).`,
        });
      } else {
        const info = await client.kernel.inspect(callOptions);
        checks.push({
          id: "kernel-daemon",
          status: "ok",
          summary: `ipab-kernel is running (abi ${info.abiVersion}, version ${info.implementation.version}, device ${info.deviceId})`,
        });
      }
    } catch (cause) {
      checks.push({
        id: "kernel-daemon",
        status: "warning",
        summary: isKernelProtocolFailure(cause)
          ? `ipab-kernel endpoint at ${endpoint ?? "unknown"} returned an incompatible protocol response.`
          : "Could not probe ipab-kernel endpoint.",
        detail: message(cause),
      });
    }
  }

  return {
    ready: stateDirReady && binaryReady,
    stateDir,
    endpoint,
    checks,
  };
}

export function doctorText(result: DoctorResult): string {
  const lines = [
    `IPAB Doctor: ${result.ready ? "READY" : "NOT READY"}`,
    `State Dir: ${result.stateDir}`,
    ...(result.endpoint ? [`Kernel Endpoint: ${result.endpoint}`] : []),
    "",
    ...result.checks.map(
      (check) =>
        `[${check.status.toUpperCase()}] ${check.id}: ${check.summary}${check.detail ? `\n  ${check.detail}` : ""}`,
    ),
  ];
  return lines.join("\n");
}
