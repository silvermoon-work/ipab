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
export type ManagementResult =
  | { kind: "ok"; value: Management }
  | {
      kind: "error";
      reason:
        "Check timed out" | "Conflict" | "Access denied" | "Status unavailable";
    };

export function managementFailure(
  error: unknown,
): Extract<ManagementResult, { kind: "error" }>["reason"] {
  const code =
    error && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
  if (
    ["CONFLICT", "MANAGED_CONFLICT", "ALREADY_RUNNING", "SCOPE_CHANGED"].some(
      (entry) => entry === code,
    )
  )
    return "Conflict";
  if (
    [
      "EPERM",
      "EACCES",
      "ACCESS_DENIED",
      "POLICY_DENIED",
      "UNSAFE_STATE",
      "INSECURE_DIRECTORY",
    ].some((entry) => entry === code)
  )
    return "Access denied";
  return "Status unavailable";
}

export function managementReader(input: ServiceScope) {
  let pending = false;
  return async (signal: AbortSignal): Promise<ManagementResult> => {
    const timeout = { kind: "error", reason: "Check timed out" } as const;
    if (pending) return timeout;
    pending = true;
    const timer = new AbortController();
    const sample = inspectManaged(input)
      .then(
        (value): ManagementResult => ({ kind: "ok", value }),
        (error: unknown): ManagementResult => ({
          kind: "error",
          reason: managementFailure(error),
        }),
      )
      .finally(() => {
        pending = false;
      });
    try {
      return await Promise.race([
        sample,
        delay(2400, timeout, {
          signal: AbortSignal.any([signal, timer.signal]),
          ref: false,
        }),
      ]);
    } finally {
      timer.abort();
    }
  };
}

type ControlResult = {
  result: "done" | "failed" | "timeout" | "denied";
  code?: string;
};

export async function confirmStarted(
  client: StatusReader,
  identity: WorkbenchIdentity,
  started: Awaited<ReturnType<typeof applyManaged>>,
  previousRunId: string | undefined,
  check: (verifyAcl: boolean) => Promise<void>,
  signal: AbortSignal,
): Promise<ControlResult> {
  signal.throwIfAborted();
  const runId = started.report.workbenchRunId;
  if (
    started.report.registration === "enabled" &&
    started.report.phase === "ready" &&
    started.report.ready &&
    runId &&
    runId !== previousRunId &&
    started.version?.workbenchRunId === runId
  ) {
    const status = await client.hostStatus({ signal });
    await check(false);
    signal.throwIfAborted();
    if (
      isSameWorkbench(status, identity) &&
      status.workbenchRunId === runId &&
      hostHealth(status).host === "online"
    )
      return { result: "done" };
  }
  return { result: "failed", code: "START_UNCONFIRMED" };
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
  recovery: "startOnly" | "stopThenStart" = "stopThenStart",
  onStarting: () => void = () => {},
): Promise<ControlResult> {
  const previousRunId = version.workbenchRunId;
  try {
    signal.throwIfAborted();
    if (
      action === "stop" ||
      (action === "restart" && recovery === "stopThenStart")
    ) {
      const stopped = await applyManaged(
        input,
        "stop",
        key,
        version,
        signal,
        () => check(true),
      );
      signal.throwIfAborted();
      if (
        stopped.report.phase !== "stopped" ||
        stopped.report.registration !== "enabled" ||
        !stopped.version ||
        stopped.version.workbenchRunId ||
        stopped.version.generation !== version.generation ||
        stopped.version.revision === version.revision
      )
        return { result: "failed", code: "STOP_UNCONFIRMED" };
      if (action === "stop") return { result: "done" };
      await check(true);
      signal.throwIfAborted();
      version = stopped.version;
      onStarting();
    }
    const started = await applyManaged(
      input,
      "start",
      key,
      version,
      signal,
      () => check(true),
    );
    if (started.version && started.version.generation !== version.generation)
      return { result: "denied", code: "MANAGED_CONFLICT" };
    return await confirmStarted(
      client,
      identity,
      started,
      previousRunId,
      check,
      signal,
    );
  } catch (error) {
    if (signal.aborted) return { result: "timeout", code: "ACTION_TIMEOUT" };
    if (error instanceof HostError) {
      if (error.code === "STOP_TIMEOUT")
        return { result: "failed", code: "STOP_UNCONFIRMED" };
      if (error.code === "START_TIMEOUT")
        return { result: "timeout", code: "ACTION_TIMEOUT" };
      if (
        ["MANAGED_CONFLICT", "CONFLICT", "START_CANCELLED"].includes(error.code)
      )
        return { result: "denied", code: "MANAGED_CONFLICT" };
    }
    return { result: "failed", code: "MANAGED_FAILED" };
  }
}
