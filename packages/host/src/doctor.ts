import { access, constants, mkdir } from "node:fs/promises";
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
  try {
    await access(stateDir, constants.R_OK | constants.W_OK);
    stateDirReady = true;
    checks.push({
      id: "state-dir",
      status: "ok",
      summary: `State directory is readable and writable: ${stateDir}`,
    });
  } catch (cause) {
    if (options.fix) {
      try {
        await mkdir(stateDir, { recursive: true });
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
        detail: message(cause),
      });
    }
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
