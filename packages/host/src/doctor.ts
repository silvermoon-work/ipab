import { access, chmod, constants, mkdir, stat } from "node:fs/promises";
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
  let stateDirAccessible = false;
  let accessError: unknown;
  try {
    await access(stateDir, constants.R_OK | constants.W_OK);
    stateDirAccessible = true;
  } catch (cause) {
    accessError = cause;
  }

  if (stateDirAccessible) {
    if (process.platform !== "win32") {
      try {
        const st = await stat(stateDir);
        if ((st.mode & 0o077) !== 0) {
          const modeOctal = (st.mode & 0o777).toString(8).padStart(4, "0");
          if (options.fix) {
            await chmod(stateDir, 0o700);
            const fixed = await stat(stateDir);
            if ((fixed.mode & 0o077) === 0) {
              stateDirReady = true;
              checks.push({
                id: "state-dir",
                status: "ok",
                summary: `Fixed state directory permissions from ${modeOctal} to 0700: ${stateDir}`,
              });
            } else {
              const fixedOctal = (fixed.mode & 0o777)
                .toString(8)
                .padStart(4, "0");
              checks.push({
                id: "state-dir",
                status: "invalid",
                summary: `State directory still has overly broad permissions (${fixedOctal}); expected 0700: ${stateDir}`,
                detail: `Run \`chmod 0700 "${stateDir}"\` to restrict access to the current user.`,
              });
            }
          } else {
            checks.push({
              id: "state-dir",
              status: "invalid",
              summary: `State directory has overly broad permissions (${modeOctal}); expected 0700: ${stateDir}`,
              detail: `Run \`chmod 0700 "${stateDir}"\` or \`ipab doctor --fix\` to restrict access to the current user.`,
            });
          }
        } else {
          stateDirReady = true;
          checks.push({
            id: "state-dir",
            status: "ok",
            summary: `State directory is readable and writable: ${stateDir}`,
          });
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
      stateDirReady = true;
      checks.push({
        id: "state-dir",
        status: "ok",
        summary: `State directory is readable and writable: ${stateDir}`,
      });
    }
  } else if (options.fix) {
    try {
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(stateDir, 0o700);
      }
      await access(stateDir, constants.R_OK | constants.W_OK);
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
      status: "missing",
      summary: `State directory does not exist or is not accessible: ${stateDir}`,
      detail: message(accessError),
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
