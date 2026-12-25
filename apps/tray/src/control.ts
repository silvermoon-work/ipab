import {
  applyManaged,
  inspectManaged,
  type ManagedVersion,
  type ServiceScope,
} from "@ipab/host/managed-service";
import { HostError } from "@ipab/host-client";
import { setTimeout as delay } from "node:timers/promises";
import {
  hostHealth,
  isSameWorkbench,
  type StatusReader,
  type WorkbenchIdentity,
} from "./observe.js";

export type Management = Awaited<ReturnType<typeof inspectManaged>>;
export type ControlAction = "start" | "stop" | "restart";

export function managementReader(input: ServiceScope) {
  let pending = false;
  return async (signal: AbortSignal) => {
    if (pending) return undefined;
    pending = true;
    const sample = inspectManaged(input)
      .catch(() => undefined)
      .finally(() => {
        pending = false;
      });
    return Promise.race([
      sample,
      delay(2400, undefined, { signal, ref: false }),
    ]);
  };
}

export async function controlHost(
  input: ServiceScope,
  client: StatusReader,
  identity: WorkbenchIdentity,
  action: ControlAction,
  key: string,
  version: ManagedVersion,
  check: (verifyAcl: boolean) => Promise<void>,
  signal: AbortSignal,
) {
  const previousRunId = version.workbenchRunId;
  try {
    signal.throwIfAborted();
    if (action !== "start") {
      const stopped = await applyManaged(input, "stop", key, version, signal);
      signal.throwIfAborted();
      if (action === "stop") return { result: "done" };
      if (!stopped.version)
        return { result: "failed", code: "STOP_UNCONFIRMED" };
      await check(true);
      signal.throwIfAborted();
      version = stopped.version;
    }
    const started = await applyManaged(input, "start", key, version, signal);
    signal.throwIfAborted();
    const runId = started.report.workbenchRunId;
    if (started.report.ready && runId && runId !== previousRunId) {
      const status = await client.hostStatus({ signal });
      await check(false);
      if (
        isSameWorkbench(status, identity) &&
        status.workbenchRunId === runId &&
        hostHealth(status).host === "online"
      )
        return { result: "done" };
    }
    return { result: "failed", code: "START_UNCONFIRMED" };
  } catch (error) {
    if (signal.aborted) return { result: "timeout", code: "ACTION_TIMEOUT" };
    if (error instanceof HostError) {
      if (["START_TIMEOUT", "STOP_TIMEOUT"].includes(error.code))
        return { result: "timeout", code: "ACTION_TIMEOUT" };
      if (
        ["MANAGED_CONFLICT", "CONFLICT", "START_CANCELLED"].includes(error.code)
      )
        return { result: "denied", code: "MANAGED_CONFLICT" };
    }
    return { result: "failed", code: "MANAGED_FAILED" };
  }
}
