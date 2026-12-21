import { access, constants, lstat, mkdir, open } from "node:fs/promises";
import { resolveKernelBinaryPath } from "@ipab/kernel";
import {
  createKernelClient,
  deriveKernelEndpoint,
  isKernelResponsive,
  resolveKernelStateDir,
} from "./kernel-host.js";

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
        await access(stateDir, constants.R_OK | constants.W_OK);
        stateDirReady = true;
        checks.push({
          id: "state-dir",
          status: "ok",
          summary: `State directory is readable and writable: ${stateDir}`,
        });
      } catch (accessErr) {
        checks.push({
          id: "state-dir",
          status: "invalid",
          summary: `State directory is not readable and writable: ${stateDir}`,
          detail: message(accessErr),
        });
      }
    }
  } else if (options.fix && isEnoent(lstatError)) {
    try {
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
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
      const responsive = await isKernelResponsive(client, options.signal);
      if (responsive) {
        const info = await client.kernel.inspect(
          options.signal ? { signal: options.signal } : undefined,
        );
        checks.push({
          id: "kernel-daemon",
          status: "ok",
          summary: `ipab-kernel is running (abi ${info.abiVersion}, version ${info.implementation.version}, device ${info.deviceId})`,
        });
      } else {
        checks.push({
          id: "kernel-daemon",
          status: "warning",
          summary: `ipab-kernel is not currently running at ${endpoint} (will start on demand).`,
        });
      }
    } catch (cause) {
      checks.push({
        id: "kernel-daemon",
        status: "warning",
        summary: "Could not probe ipab-kernel endpoint.",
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
