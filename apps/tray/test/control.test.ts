import { applyManaged, inspectManaged } from "@ipab/host/managed-service";
import { HostError } from "@ipab/host-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { controlHost, managementReader } from "../src/control.js";
import type { ObservedStatus } from "../src/observe.js";

vi.mock("@ipab/host/managed-service", () => ({
  applyManaged: vi.fn(),
  inspectManaged: vi.fn(),
}));

const identity = {
  stateDir: "/isolated",
  stateHash: "hash",
  endpoint: "local",
};
const version = {
  generation: "installed",
  revision: "observed",
  startEpoch: "epoch",
};
const healthy = {
  ...identity,
  workbenchRunId: "new",
  kernel: { abiVersion: "1.0.0" },
  watchdog: { state: "healthy", shutdownFence: false },
  shutdownFence: false,
  trustUnavailable: false,
} as ObservedStatus;
const report = {
  manager: "windows-startup",
  key: "workbench",
  registration: "enabled",
  phase: "ready",
  ready: true,
  workbenchRunId: "new",
} as const;
const input = { stateDir: identity.stateDir, env: {} };
const mutate = vi.mocked(applyManaged);
const status = vi.fn<() => Promise<ObservedStatus>>();
const check = vi.fn<(acl: boolean) => Promise<void>>();

function invoke(
  action: "start" | "stop" | "restart",
  signal = new AbortController().signal,
) {
  return controlHost(
    input,
    { hostStatus: status },
    identity,
    action,
    report.key,
    version,
    check,
    signal,
  );
}

describe("managed tray control", { tags: ["mock"] }, () => {
  beforeEach(() => {
    vi.resetAllMocks();
    status.mockResolvedValue(healthy);
  });

  it("accepts start only once the named new generation is healthy on the bound IPC endpoint", async () => {
    mutate.mockResolvedValue({
      report,
      version: { ...version, workbenchRunId: "new" },
    });
    await expect(invoke("start")).resolves.toEqual({ result: "done" });
    expect(check).toHaveBeenCalledExactlyOnceWith(false);
    for (const stale of [
      { ...healthy, workbenchRunId: "other-run" },
      { ...healthy, stateHash: "other-workbench" },
      { ...healthy, trustUnavailable: true },
    ]) {
      status.mockResolvedValueOnce(stale);
      await expect(invoke("start")).resolves.toEqual({
        result: "failed",
        code: "START_UNCONFIRMED",
      });
    }
  });

  it.each([
    ["old", { result: "failed", code: "START_UNCONFIRMED" }],
    ["new", { result: "done" }],
  ])(
    "restarts using the stop version but compares ready generation %s with the original",
    async (runId, expected) => {
      const beforeStop = { ...version, workbenchRunId: "old" };
      const afterStop = { ...version, revision: "paused" };
      mutate
        .mockResolvedValueOnce({
          report: { ...report, phase: "stopped", ready: false },
          version: afterStop,
        })
        .mockResolvedValueOnce({
          report: { ...report, workbenchRunId: runId },
          version: { ...afterStop, workbenchRunId: runId },
        });
      status.mockResolvedValueOnce({ ...healthy, workbenchRunId: runId });
      const signal = new AbortController().signal;
      await expect(
        controlHost(
          input,
          { hostStatus: status },
          identity,
          "restart",
          report.key,
          beforeStop,
          check,
          signal,
        ),
      ).resolves.toEqual(expected);
      expect(mutate).toHaveBeenNthCalledWith(
        1,
        input,
        "stop",
        report.key,
        beforeStop,
        signal,
        expect.any(Function),
      );
      expect(mutate).toHaveBeenNthCalledWith(
        2,
        input,
        "start",
        report.key,
        afterStop,
        signal,
        expect.any(Function),
      );
    },
  );
  it("does not initiate a second mutation without the stop continuation or after cancellation", async () => {
    const stopped = { ...report, phase: "stopped", ready: false } as const;
    const afterStop = { ...version, revision: "paused" };
    mutate.mockResolvedValueOnce({ report: stopped, version: afterStop });
    await expect(invoke("stop")).resolves.toEqual({ result: "done" });
    mutate.mockResolvedValueOnce({ report: stopped });
    await expect(invoke("restart")).resolves.toEqual({
      result: "failed",
      code: "STOP_UNCONFIRMED",
    });
    const controller = new AbortController();
    mutate.mockResolvedValueOnce({ report: stopped, version: afterStop });
    check.mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve();
    });
    await expect(invoke("restart", controller.signal)).resolves.toEqual({
      result: "timeout",
      code: "ACTION_TIMEOUT",
    });
    expect(mutate.mock.calls.map((call) => call[1])).toEqual([
      "stop",
      "stop",
      "stop",
    ]);
  });

  it.each([
    ["STOP_TIMEOUT", "failed", "STOP_UNCONFIRMED"],
    ["START_TIMEOUT", "timeout", "ACTION_TIMEOUT"],
    ["MANAGED_CONFLICT", "denied", "MANAGED_CONFLICT"],
    ["MANAGER_ERROR", "failed", "MANAGED_FAILED"],
  ])(
    "sanitizes management failure %s and never restarts after an unconfirmed stop",
    async (code, result, safeCode) => {
      mutate.mockRejectedValue(
        new HostError("private native stderr", 1, code, "host-service"),
      );
      await expect(invoke("restart")).resolves.toEqual({
        result,
        code: safeCode,
      });
      expect(mutate).toHaveBeenCalledTimes(1);
      mutate.mockRejectedValueOnce(new Error("private exception"));
      await expect(invoke("stop")).resolves.toEqual({
        result: "failed",
        code: "MANAGED_FAILED",
      });
    },
  );

  it("reports unknown management without letting native inspection errors escape into snapshots", async () => {
    vi.mocked(inspectManaged).mockRejectedValueOnce(
      new Error("private native stderr"),
    );
    const read = managementReader(input);
    await expect(read(new AbortController().signal)).resolves.toEqual({
      kind: "error",
      reason: "Status unavailable",
    });
    const item = { report, idle: false, version };
    vi.mocked(inspectManaged).mockResolvedValueOnce(item);
    await expect(read(new AbortController().signal)).resolves.toEqual({
      kind: "ok",
      value: item,
    });
  });

  it("does not reuse a timed-out inspection in a later sample", async () => {
    type Sample = Awaited<ReturnType<typeof inspectManaged>>;
    let complete!: (sample: Sample) => void;
    const previous = new Promise<Sample>((resolve) => {
      complete = resolve;
    });
    vi.mocked(inspectManaged).mockReturnValueOnce(previous);
    const read = managementReader(input);
    const controller = new AbortController();
    const waiting = read(controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await expect(read(new AbortController().signal)).resolves.toEqual({
      kind: "error",
      reason: "Check timed out",
    });
    expect(inspectManaged).toHaveBeenCalledTimes(1);
    complete({ report, idle: false, version });
    await previous;
    await Promise.resolve();
    const newer = {
      report,
      idle: false,
      version: { ...version, revision: "newer" },
    };
    vi.mocked(inspectManaged).mockResolvedValueOnce(newer);
    await expect(read(new AbortController().signal)).resolves.toEqual({
      kind: "ok",
      value: newer,
    });
  });
});
