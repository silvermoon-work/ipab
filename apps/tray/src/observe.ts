import {
  isL1TransportUnavailableError,
  type L1HostStatusResponse,
  type L1IpcCallOptions,
  type ServiceRuntimeStatus,
} from "@ipab/host-client";

export type WorkbenchIdentity = Readonly<
  Pick<L1HostStatusResponse, "stateDir" | "stateHash" | "endpoint">
>;

export type ObservedStatus = WorkbenchIdentity &
  Readonly<
    Pick<
      L1HostStatusResponse,
      "workbenchRunId" | "kernel" | "trustUnavailable" | "shutdownFence"
    >
  > & {
    readonly watchdog: Pick<
      L1HostStatusResponse["watchdog"],
      "state" | "shutdownFence"
    > | null;
  };

interface ServiceSummary {
  readonly service: { readonly serviceId: string };
  readonly runtime: { readonly status: ServiceRuntimeStatus };
}

export interface StatusReader {
  hostStatus(options?: L1IpcCallOptions): Promise<ObservedStatus>;
}

export type HostHealth =
  | { host: "online"; kernel: "healthy" }
  | { host: "stopping"; kernel: "unknown"; reason: "shutdown" }
  | {
      host: "fault";
      kernel: "unknown" | "healthy" | "unhealthy";
      reason: "kernel" | "trust" | "invalid-status";
    };

export type Observation =
  | {
      kind: "sample";
      health: HostHealth;
      runId: string;
      running: number | null;
    }
  | { kind: "resample"; reason: "generation-changed" }
  | {
      kind: "fault";
      reason:
        "scope-mismatch" | "ipc-failed" | "endpoint-unavailable" | "timed-out";
    };

export function isSameWorkbench(
  status: ObservedStatus | null | undefined,
  expected: WorkbenchIdentity,
): boolean {
  return (
    status?.stateDir === expected.stateDir &&
    status.stateHash === expected.stateHash &&
    status.endpoint === expected.endpoint &&
    typeof status.workbenchRunId === "string" &&
    status.workbenchRunId.length > 0
  );
}

export function hostHealth(status: ObservedStatus): HostHealth {
  if (
    typeof status.shutdownFence !== "boolean" ||
    typeof status.watchdog?.shutdownFence !== "boolean" ||
    typeof status.trustUnavailable !== "boolean" ||
    typeof status.watchdog.state !== "string"
  ) {
    return { host: "fault", kernel: "unknown", reason: "invalid-status" };
  }
  if (status.shutdownFence || status.watchdog.shutdownFence) {
    return { host: "stopping", kernel: "unknown", reason: "shutdown" };
  }
  if (!status.kernel || status.watchdog.state !== "healthy") {
    return { host: "fault", kernel: "unhealthy", reason: "kernel" };
  }
  if (status.trustUnavailable) {
    return { host: "fault", kernel: "healthy", reason: "trust" };
  }
  return { host: "online", kernel: "healthy" };
}

const serviceStates = new Set([
  "stopped",
  "starting",
  "running",
  "retrying",
  "reconciling",
  "failed",
  "blocked_trust",
]);

function countServices(result: unknown) {
  if (
    !result ||
    typeof result !== "object" ||
    !("services" in result) ||
    !Array.isArray(result.services)
  )
    return null;
  const entries: readonly unknown[] = result.services;
  const ids = new Set<string>();
  let running = 0;
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("service" in entry) ||
      !("runtime" in entry)
    ) {
      return null;
    }
    const { service, runtime } = entry;
    const id =
      service && typeof service === "object" && "serviceId" in service
        ? service.serviceId
        : undefined;
    const state =
      runtime && typeof runtime === "object" && "status" in runtime
        ? runtime.status
        : undefined;
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      ids.has(id) ||
      typeof state !== "string" ||
      !serviceStates.has(state)
    ) {
      return null;
    }
    ids.add(id);
    if (state === "running") running++;
  }
  return running;
}

/**
 * One coherent IPC sample. Without OS-manager/lock evidence, transport failure
 * is never reported as a stopped Host.
 */
export async function observeWorkbench(
  client: StatusReader & {
    serviceList(
      options?: L1IpcCallOptions,
    ): Promise<{ services: readonly ServiceSummary[] }>;
  },
  expected: WorkbenchIdentity,
  signal: AbortSignal,
): Promise<Observation> {
  const options = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
  };
  try {
    options.signal.throwIfAborted();
    const before = await client.hostStatus(options);
    options.signal.throwIfAborted();
    if (!isSameWorkbench(before, expected)) {
      return { kind: "fault", reason: "scope-mismatch" };
    }
    let running: number | null = null;
    try {
      running = countServices(await client.serviceList(options));
    } catch {
      // An unavailable summary is unknown; independently re-confirm Host health.
      options.signal.throwIfAborted();
    }
    const after = await client.hostStatus(options);
    options.signal.throwIfAborted();
    if (!isSameWorkbench(after, expected)) {
      return { kind: "fault", reason: "scope-mismatch" };
    }
    if (before.workbenchRunId !== after.workbenchRunId) {
      return { kind: "resample", reason: "generation-changed" };
    }
    const health = hostHealth(after);
    return {
      kind: "sample",
      health,
      runId: after.workbenchRunId,
      running:
        hostHealth(before).host === "online" && health.host === "online"
          ? running
          : null,
    };
  } catch (error) {
    signal.throwIfAborted();
    return {
      kind: "fault",
      reason: options.signal.aborted
        ? "timed-out"
        : isL1TransportUnavailableError(error)
          ? "endpoint-unavailable"
          : "ipc-failed",
    };
  }
}
