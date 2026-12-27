import { PassThrough, Writable } from "node:stream";
import {
  applyManaged,
  inspectManaged,
  installManagedIfAbsent,
  preflightManagedInstall,
} from "@ipab/host/managed-service";
import { L1IpcClient } from "@ipab/host-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveTray } from "../src/bridge.js";
import { openSystemConsole, probeConsole } from "../src/console.js";
import { openDiagnostics } from "../src/diagnostics.js";
import * as observationModule from "../src/observe.js";
import type { Action } from "../src/protocol.js";
import { runtimeInputs } from "../src/runtime.js";
import { bindScope } from "../src/scope.js";

vi.mock("../src/scope.js");
vi.mock("../src/observe.js", async (actual) => ({
  ...(await actual<typeof observationModule>()),
  observeWorkbench: vi.fn(),
}));
vi.mock("../src/console.js");
vi.mock("../src/diagnostics.js");
vi.mock("../src/runtime.js");
vi.mock("@ipab/host/managed-service", () => ({
  applyManaged: vi.fn(),
  inspectManaged: vi.fn(),
  preflightManagedInstall: vi.fn(),
  installManagedIfAbsent: vi.fn(),
}));

const dir = "/isolated/current workbench";
const logs = dir + "/logs";
const diag = "/isolated/private diagnostics";
const identity = {
  stateDir: dir,
  canonicalDir: dir,
  stateHash: "state-hash",
  endpoint: "current-workbench",
};
const check = vi.fn<Awaited<ReturnType<typeof bindScope>>["check"]>();
const diagnostic = vi.fn<Awaited<ReturnType<typeof bindScope>>["diagnostic"]>();
const observe = vi.mocked(observationModule.observeWorkbench);
const open = vi.mocked(openSystemConsole);
const inspect = vi.mocked(inspectManaged);
const install = vi.mocked(installManagedIfAbsent);
const apply = vi.mocked(applyManaged);
const storage = {
  directory: diag,
  reveal: vi.fn<() => Promise<string>>(),
  write: vi.fn(),
};
type Management = Awaited<ReturnType<typeof inspectManaged>>;
const report = {
  manager: "windows-startup",
  key: "state-hash",
  registration: "enabled",
} as const;
const old = {
  generation: "installed",
  revision: "observed",
  startEpoch: "epoch",
  workbenchRunId: "first",
};
const paused = {
  generation: old.generation,
  revision: "paused",
  startEpoch: old.startEpoch,
};
const next = {
  ...old,
  revision: "resumed",
  startEpoch: "next epoch",
  workbenchRunId: "private-new-run",
};
const absent: Management = {
  report: {
    ...report,
    phase: "not-installed",
    registration: "absent",
    ready: false,
  },
  idle: true,
  version: undefined,
};
const stopped = {
  report: { ...report, phase: "stopped", ready: false },
  idle: true,
  version: paused,
} as const;
const failed = {
  ...stopped,
  report: { ...stopped.report, phase: "failed" },
} as const;
const ready = (version = next): Management => ({
  report: {
    ...report,
    phase: "ready",
    ready: true,
    workbenchRunId: version.workbenchRunId,
  },
  idle: false,
  version,
});
function running(runId = next.workbenchRunId) {
  observe.mockResolvedValue({
    kind: "sample",
    runId,
    running: 0,
    health: { host: "online", kernel: "healthy" },
  });
}
const ipcAbsent = { kind: "fault", reason: "endpoint-unavailable" } as const;
function deferred<T>() {
  let finish!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    finish = resolve;
  });
  return { promise, resolve: finish };
}

type Frame = Record<string, unknown> & {
  revision: number;
  menu?: { text?: string; action?: string; children?: { action: string }[] }[];
};
function fixture() {
  const input = new PassThrough();
  const frames: Frame[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      frames.push(JSON.parse(chunk.toString("utf8")) as Frame);
      done();
    },
  });
  let seq = 0;
  const send = (frame: Record<string, unknown>) =>
    input.write(
      JSON.stringify({
        v: 2,
        seq: ++seq,
        ...(frame.kind === "request" ? { validBefore: Date.now() + 7000 } : {}),
        ...frame,
      }) + "\n",
    );
  const finished = serveTray(dir, input, output);
  return {
    frames,
    send,
    finished,
    output,
    input,
    wait: (matcher: Record<string, unknown>) =>
      vi.waitFor(
        () => {
          expect(frames).toContainEqual(expect.objectContaining(matcher));
        },
        { interval: 5 },
      ),
    snapshot: (status: string, primary: string[], after = 0) =>
      vi.waitFor(
        () => {
          const item = frames
            .filter(
              (frame) =>
                frame.kind === "snapshot" &&
                frame.revision > after &&
                frame.menu?.[0]?.text === `Host: ${status}` &&
                frame.menu
                  .slice(1, -3)
                  .flatMap((node) => (node.action ? [node.action] : []))
                  .join() === primary.join(),
            )
            .at(-1);
          if (!item) throw new Error(`Missing tray snapshot: ${status}`);
          return item;
        },
        { interval: 5 },
      ),
    request: (
      action: Action,
      id: number,
      revision: number,
      confirmed = false,
    ) => send({ kind: "request", action, id, revision, confirmed }),
    ack: (id: number, launched = true) => send({ kind: "ack", id, launched }),
    async close() {
      input.end();
      await finished;
    },
  };
}

beforeEach(() => {
  check.mockResolvedValue(undefined);
  vi.mocked(bindScope).mockResolvedValue({
    identity,
    canonicalDirectory: dir,
    check,
    diagnostic,
  });
  vi.mocked(openDiagnostics).mockResolvedValue(storage);
  storage.write.mockResolvedValue(undefined);
  storage.reveal.mockResolvedValue(diag);
  diagnostic.mockImplementation((action) =>
    Promise.resolve(action === "state" ? dir : logs),
  );
  observe.mockResolvedValue(ipcAbsent);
  vi.mocked(probeConsole).mockResolvedValue(undefined);
  inspect.mockResolvedValue(absent);
  vi.mocked(preflightManagedInstall).mockResolvedValue(undefined);
  vi.mocked(runtimeInputs).mockResolvedValue({
    entry: "/preview/runtime/dist/main.js",
    nodeBin: "/protected/node",
    kernelBin: "/preview/ipab-kernel",
  });
  vi.spyOn(L1IpcClient.prototype, "hostStatus").mockImplementation(() =>
    Promise.resolve({
      ...identity,
      workbenchRunId: next.workbenchRunId,
      deviceId: "fixture",
      kernel: {
        abiVersion: "1.0.0",
        headCid: "head",
        cursor: "1",
        implementation: { name: "fixture", version: "1.0.0" },
        deviceId: "fixture",
      },
      watchdog: {
        state: "healthy",
        shutdownFence: false,
        stateDir: dir,
        endpoint: null,
        pid: null,
        info: null,
        restartCount: 0,
      },
      gateway: {
        enabled: false,
        state: "disabled",
        reason: null,
        listening: false,
      },
      shutdownFence: false,
      trustUnavailable: false,
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("private tray bridge", { tags: ["mock"] }, () => {
  it.each([
    { action: "state" as const, target: dir },
    { action: "diagnostics" as const, target: diag },
  ])(
    "completes the $action directory action after native launch acknowledgement",
    async ({ action, target }) => {
      const bridge = fixture();
      try {
        const initial = await bridge.snapshot("Not installed", ["install"]);
        const started = performance.now();
        bridge.request(action, 1, initial.revision);
        await bridge.wait({
          kind: "launch",
          id: 1,
          target: "directory",
          value: target,
        });
        expect(performance.now() - started).toBeLessThan(2000);
        if (action === "state")
          expect(diagnostic).toHaveBeenCalledWith("state");
        else expect(storage.reveal).toHaveBeenCalledOnce();
        bridge.ack(1);
        await bridge.wait({ kind: "reply", id: 1, result: "done" });
      } finally {
        await bridge.close();
      }
    },
  );

  it("installs once, preserves desktop diagnostics during start, and confirms the new instance", async () => {
    const completion =
      deferred<Awaited<ReturnType<typeof installManagedIfAbsent>>>();
    install.mockReturnValue(completion.promise);
    const bridge = fixture();
    try {
      const initial = await bridge.snapshot("Not installed", ["install"]);
      expect(observe.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(preflightManagedInstall).toHaveBeenCalledWith(
        expect.objectContaining({
          stateDir: dir,
          entry: "/preview/runtime/dist/main.js",
        }),
        identity.stateHash,
      );
      bridge.request("install", 1, initial.revision);
      const transition = await bridge.snapshot(
        "Starting…",
        [],
        initial.revision,
      );
      bridge.request("install", 2, initial.revision);
      bridge.request("diagnostics", 3, transition.revision);
      await bridge.wait({ kind: "reply", id: 2, result: "busy" });
      await bridge.wait({
        kind: "launch",
        id: 3,
        target: "directory",
        value: diag,
      });
      bridge.ack(88, false);
      bridge.ack(3);
      await bridge.wait({ kind: "reply", id: 3, result: "done" });
      expect(
        bridge.frames.some((frame) => frame.kind === "reply" && frame.id === 1),
      ).toBe(false);
      await vi.waitFor(() => {
        expect(install).toHaveBeenCalledTimes(1);
      });
      running();
      inspect.mockResolvedValue(ready());
      vi.mocked(probeConsole).mockResolvedValue("approved-console");
      completion.resolve({ report: ready().report, version: next });
      await bridge.wait({ kind: "reply", id: 1, result: "done" });
      await bridge.snapshot("Running · 0 services", [
        "openConsole",
        "restart",
        "stop",
      ]);
      expect(apply).not.toHaveBeenCalled();
      expect(JSON.stringify(storage.write.mock.calls)).not.toContain(
        next.workbenchRunId,
      );
    } finally {
      await bridge.close();
    }
  });

  it("shows a Trust setup error instead of an unusable install action", async () => {
    vi.mocked(preflightManagedInstall).mockRejectedValue(
      Object.assign(new Error("private path"), { code: "INVALID_TRUST_ROOT" }),
    );
    const bridge = fixture();
    try {
      await bridge.snapshot("Error · Check Trust setup", ["logs"]);
      expect(install).not.toHaveBeenCalled();
      expect(JSON.stringify(bridge.frames)).not.toContain("private path");
    } finally {
      await bridge.close();
    }
  });

  it.each([false, true])(
    "reconciles the actual registration after installation failure (registered=%s)",
    async (registered) => {
      install.mockImplementation(() => {
        if (registered) inspect.mockResolvedValue(stopped);
        return Promise.reject(new Error("private command / preview path"));
      });
      const bridge = fixture();
      try {
        const first = await bridge.snapshot("Not installed", ["install"]);
        bridge.request("install", 1, first.revision);
        await bridge.wait({
          kind: "reply",
          id: 1,
          result: "failed",
          code: "INSTALL_FAILED",
        });
        await bridge.snapshot(
          registered ? "Stopped" : "Not installed",
          [registered ? "start" : "install"],
          first.revision,
        );
        expect(JSON.stringify(bridge.frames)).not.toContain("private command");
      } finally {
        await bridge.close();
      }
    },
  );

  it("withdraws Install Host if the preview becomes incomplete after menu projection", async () => {
    const bridge = fixture();
    try {
      const initial = await bridge.snapshot("Not installed", ["install"]);
      vi.mocked(runtimeInputs).mockRejectedValue(
        new Error("RUNTIME_UNAVAILABLE"),
      );
      bridge.request("install", 1, initial.revision);
      await bridge.wait({
        kind: "reply",
        id: 1,
        result: "failed",
        code: "RUNTIME_UNAVAILABLE",
      });
      await bridge.snapshot(
        "Error · Runtime unavailable",
        ["logs"],
        initial.revision,
      );
      expect(install).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it("times out immediately without releasing control or accepting the late success", async () => {
    const completion =
      deferred<Awaited<ReturnType<typeof installManagedIfAbsent>>>();
    const deadline = new AbortController();
    install.mockReturnValue(completion.promise);
    const bridge = fixture();
    try {
      const first = await bridge.snapshot("Not installed", ["install"]);
      vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
      bridge.request("install", 1, first.revision);
      await vi.waitFor(() => {
        expect(install).toHaveBeenCalledTimes(1);
      });
      deadline.abort();
      const error = await bridge.snapshot("Error · Action timed out", ["logs"]);
      await bridge.wait({ kind: "reply", id: 1, result: "timeout" });
      bridge.request("install", 2, error.revision);
      await bridge.wait({ kind: "reply", id: 2, result: "busy" });
      running();
      inspect.mockResolvedValue(ready());
      completion.resolve({ report: ready().report, version: next });
      await bridge.snapshot("Running · 0 services", ["restart", "stop"]);
      expect(
        bridge.frames.filter(
          (frame) => frame.kind === "reply" && frame.id === 1,
        ),
      ).toHaveLength(1);
      expect(install).toHaveBeenCalledTimes(1);
    } finally {
      await bridge.close();
    }
  });

  it("requires restart confirmation, then starts with the verified stop continuation", async () => {
    running(old.workbenchRunId);
    inspect.mockResolvedValue(ready(old));
    apply.mockResolvedValueOnce(stopped).mockImplementationOnce(() => {
      inspect.mockResolvedValue(ready());
      running();
      return Promise.resolve({ report: ready().report, version: next });
    });
    const bridge = fixture();
    try {
      const initial = await bridge.snapshot("Running · 0 services", [
        "restart",
        "stop",
      ]);
      bridge.request("restart", 1, initial.revision);
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      expect(apply).not.toHaveBeenCalled();
      bridge.request("restart", 2, initial.revision, true);
      const stopping = await bridge.snapshot("Stopping…", [], initial.revision);
      const starting = await bridge.snapshot(
        "Starting…",
        [],
        stopping.revision,
      );
      await bridge.wait({ kind: "reply", id: 2, result: "done" });
      await bridge.snapshot(
        "Running · 0 services",
        ["restart", "stop"],
        starting.revision,
      );
      expect(
        apply.mock.calls.map(([, action, key, version]) => [
          action,
          key,
          version,
        ]),
      ).toEqual([
        ["stop", report.key, old],
        ["start", report.key, paused],
      ]);
    } finally {
      await bridge.close();
    }
  });

  it.each([
    { skew: "IPC sampled before start" },
    { skew: "manager sampled before start" },
    { skew: "a different live run", error: "Conflict" },
    { skew: "a different IPC scope", error: "Scope unavailable" },
  ])("verifies restart samples with $skew", async ({ skew, error }) => {
    const completion = deferred<Awaited<ReturnType<typeof applyManaged>>>();
    running(old.workbenchRunId);
    inspect.mockResolvedValue(ready(old));
    apply
      .mockResolvedValueOnce(stopped)
      .mockReturnValueOnce(completion.promise);
    const bridge = fixture();
    try {
      const initial = await bridge.snapshot("Running · 0 services", [
        "restart",
        "stop",
      ]);
      bridge.request("restart", 1, initial.revision, true);
      const stopping = await bridge.snapshot("Stopping…", [], initial.revision);
      const starting = await bridge.snapshot(
        "Starting…",
        [],
        stopping.revision,
      );

      inspect.mockResolvedValue(ready());
      running(
        skew === "a different live run" ? "unowned" : next.workbenchRunId,
      );
      if (skew === "IPC sampled before start")
        observe.mockResolvedValueOnce(ipcAbsent);
      if (skew === "manager sampled before start")
        inspect.mockResolvedValueOnce(stopped);
      if (skew === "a different IPC scope")
        observe.mockResolvedValueOnce({
          kind: "fault",
          reason: "scope-mismatch",
        });
      const from = bridge.frames.length;
      bridge.send({ kind: "poll" });
      if (!error) {
        await vi.waitFor(() => {
          expect(bridge.frames.slice(from)).toContainEqual(
            expect.objectContaining({
              kind: "snapshot",
              state: "Transitioning",
            }),
          );
        });
        completion.resolve({ report: ready().report, version: next });
        await bridge.wait({ kind: "reply", id: 1, result: "done" });
        await bridge.snapshot(
          "Running · 0 services",
          ["restart", "stop"],
          starting.revision,
        );
        const titles = bridge.frames
          .filter(
            (frame) =>
              frame.kind === "snapshot" && frame.revision >= initial.revision,
          )
          .map((frame) => frame.menu?.[0]?.text)
          .filter((title, index, all) => title !== all[index - 1]);
        expect(titles).toEqual([
          "Host: Running · 0 services",
          "Host: Stopping…",
          "Host: Starting…",
          "Host: Running · 0 services",
        ]);
      } else {
        await bridge.snapshot(
          `Error · ${error}`,
          skew === "a different IPC scope" ? [] : ["logs"],
          starting.revision,
        );
        completion.resolve(stopped);
        await bridge.wait({
          kind: "reply",
          id: 1,
          result: skew === "a different IPC scope" ? "denied" : "failed",
        });
      }
    } finally {
      completion.resolve(stopped);
      await bridge.close();
    }
  });

  it("recovers an idle failed Host with start only and rejects an obsolete menu revision", async () => {
    inspect.mockResolvedValue(stopped);
    const bridge = fixture();
    try {
      const first = await bridge.snapshot("Stopped", ["start"]);
      inspect.mockResolvedValue(failed);
      bridge.send({ kind: "poll" });
      const failure = await bridge.snapshot("Error · Restart limit", [
        "restart",
        "logs",
      ]);
      bridge.request("start", 1, first.revision);
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      apply.mockResolvedValue(failed);
      bridge.request("restart", 2, failure.revision, true);
      await bridge.wait({
        kind: "reply",
        id: 2,
        result: "failed",
        code: "START_UNCONFIRMED",
      });
      expect(apply.mock.calls.map(([, action]) => action)).toEqual(["start"]);
    } finally {
      await bridge.close();
    }
  });

  it("starts an existing registration and stops only after confirmation", async () => {
    inspect.mockResolvedValue(stopped);
    apply.mockImplementation((_input, action) => {
      if (action === "start") {
        running();
        inspect.mockResolvedValue(ready());
        return Promise.resolve({ report: ready().report, version: next });
      }
      observe.mockResolvedValue(ipcAbsent);
      const stoppedAgain = {
        ...stopped,
        version: { ...paused, revision: "paused again" },
      };
      inspect.mockResolvedValue(stoppedAgain);
      return Promise.resolve(stoppedAgain);
    });
    const bridge = fixture();
    try {
      const first = await bridge.snapshot("Stopped", ["start"]);
      bridge.request("start", 1, first.revision);
      const starting = await bridge.snapshot("Starting…", [], first.revision);
      await bridge.wait({ kind: "reply", id: 1, result: "done" });
      const started = await bridge.snapshot(
        "Running · 0 services",
        ["restart", "stop"],
        starting.revision,
      );
      bridge.request("stop", 2, started.revision);
      await bridge.wait({ kind: "reply", id: 2, result: "denied" });
      expect(apply).toHaveBeenCalledTimes(1);
      bridge.request("stop", 3, started.revision, true);
      const stopping = await bridge.snapshot("Stopping…", [], started.revision);
      await bridge.wait({ kind: "reply", id: 3, result: "done" });
      await bridge.snapshot("Stopped", ["start"], stopping.revision);
      expect(install).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it.each([false, true])(
    "opens the same workbench's probed Console (managed=%s)",
    async (managed) => {
      running();
      observe.mockResolvedValueOnce({
        kind: "resample",
        reason: "generation-changed",
      });
      inspect.mockResolvedValue(managed ? ready() : { ...absent, idle: false });
      vi.mocked(probeConsole).mockResolvedValue("approved-console");
      open
        .mockResolvedValueOnce({ kind: "failed", code: "TRUST_DENIED" })
        .mockResolvedValue({
          kind: "browser",
          url: "validated-local-console-fixture",
        });
      const bridge = fixture();
      try {
        const menu = await bridge.snapshot(
          "Running · 0 services",
          managed ? ["openConsole", "restart", "stop"] : ["openConsole"],
        );
        expect(observe).toHaveBeenCalledTimes(2);
        expect(open).not.toHaveBeenCalled();
        bridge.request("openConsole", 1, menu.revision);
        await bridge.wait({
          kind: "reply",
          id: 1,
          result: "failed",
          code: "TRUST_DENIED",
        });
        bridge.request("openConsole", 2, menu.revision);
        await bridge.wait({
          kind: "launch",
          id: 2,
          target: "browser",
          value: "validated-local-console-fixture",
        });
        bridge.ack(2);
        await bridge.wait({ kind: "reply", id: 2, result: "done" });
        expect(open).toHaveBeenLastCalledWith(
          expect.any(L1IpcClient),
          {
            ...identity,
            workbenchRunId: next.workbenchRunId,
          },
          expect.any(String),
          expect.any(AbortSignal),
          "approved-console",
        );
        expect(JSON.stringify(storage.write.mock.calls)).not.toContain(
          "validated-local-console-fixture",
        );
      } finally {
        await bridge.close();
      }
    },
  );

  it("rechecks directories on click and preserves offline diagnostics after scope loss", async () => {
    observe.mockResolvedValue({ kind: "fault", reason: "ipc-failed" });
    const bridge = fixture();
    try {
      const initial = await bridge.snapshot("Error · Status unavailable", [
        "logs",
      ]);
      diagnostic.mockRejectedValueOnce(new Error("private replacement path"));
      bridge.request("logs", 1, initial.revision);
      await bridge.wait({
        kind: "reply",
        id: 1,
        result: "failed",
        code: "LOGS_UNAVAILABLE",
      });
      check.mockRejectedValue(new Error("private ACL details"));
      bridge.send({ kind: "poll" });
      const invalid = await bridge.snapshot("Error · Scope unavailable", []);
      expect(
        invalid.menu?.at(-3)?.children?.map((node) => node.action),
      ).toEqual(["workbench", "copy", "diagnostics"]);
      bridge.request("state", 2, initial.revision);
      bridge.request("diagnostics", 3, invalid.revision);
      await bridge.wait({ kind: "reply", id: 2, result: "denied" });
      await bridge.wait({
        kind: "launch",
        id: 3,
        target: "directory",
        value: diag,
      });
      bridge.ack(3, false);
      await bridge.wait({
        kind: "reply",
        id: 3,
        result: "failed",
        code: "DISPATCH_FAILED",
      });
      expect(JSON.stringify(bridge.frames)).not.toContain(
        "private ACL details",
      );
    } finally {
      await bridge.close();
    }
  });

  it("times out a stalled sample, drops the late value and recovers on cadence", async () => {
    vi.useFakeTimers();
    running();
    inspect.mockResolvedValue(ready());
    const stalled = deferred<Awaited<ReturnType<typeof observe>>>();
    const online = {
      kind: "sample",
      runId: next.workbenchRunId,
      running: 8,
      health: { host: "online", kernel: "healthy" },
    } as const;
    const bridge = fixture();
    try {
      await vi.advanceTimersByTimeAsync(0);
      const initial = await bridge.snapshot("Running · 0 services", [
        "restart",
        "stop",
      ]);
      const advanceTo = (offset: number) =>
        vi.advanceTimersByTimeAsync(
          Number(initial.sampledAt) + offset - Date.now(),
        );
      observe.mockReturnValueOnce(stalled.promise).mockResolvedValue(online);
      await advanceTo(3000);
      const signal = observe.mock.calls[1]?.[2];
      await advanceTo(5499);
      expect(signal?.aborted).toBe(false);
      await advanceTo(5500);
      expect(signal?.aborted).toBe(true);
      const timedOut = await bridge.snapshot("Error · Check timed out", []);
      expect(timedOut.sampledAt).toBe(Number(initial.sampledAt) + 3000);
      await advanceTo(11000);
      expect(observe).toHaveBeenCalledTimes(2);
      stalled.resolve({ ...online, running: 99 });
      await advanceTo(12000);
      const recovered = await bridge.snapshot("Running · 8 services", [
        "restart",
        "stop",
      ]);
      expect(
        bridge.frames.some(({ menu }) => menu?.[0]?.text?.includes("99")),
      ).toBe(false);
      bridge.send({
        kind: "request",
        action: "stop",
        confirmed: true,
        id: 1,
        revision: recovered.revision,
        validBefore: Date.now() - 1,
      });
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      expect(apply).not.toHaveBeenCalled();
    } finally {
      stalled.resolve(online);
      await bridge.close();
    }
  });

  it.each([
    "directory check",
    "online reply",
    "resample reply",
    "install preflight",
  ] as const)(
    "fences an overdue %s before the timer callback can run",
    async (phase) => {
      vi.useFakeTimers();
      if (phase !== "install preflight") inspect.mockResolvedValue(ready());
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      const overdue = () => {
        clock.mockReturnValue(2500);
      };
      check.mockImplementationOnce(() => {
        if (phase === "directory check") overdue();
        return Promise.resolve();
      });
      observe.mockImplementationOnce(() => {
        if (phase === "online reply" || phase === "resample reply") overdue();
        return Promise.resolve(
          phase === "resample reply"
            ? { kind: "resample", reason: "generation-changed" }
            : phase === "install preflight"
              ? ipcAbsent
              : {
                  kind: "sample",
                  runId: next.workbenchRunId,
                  running: 99,
                  health: { host: "online", kernel: "healthy" },
                },
        );
      });
      vi.mocked(preflightManagedInstall).mockImplementationOnce(() => {
        overdue();
        return Promise.resolve();
      });
      const bridge = fixture();
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(bridge.frames).toHaveLength(2);
        await bridge.snapshot("Error · Check timed out", []);
        expect(check).toHaveBeenCalledTimes(1);
        expect(observe).toHaveBeenCalledTimes(
          phase === "directory check" ? 0 : 1,
        );
        await vi.advanceTimersByTimeAsync(2500);
        expect(bridge.frames).toHaveLength(2);
      } finally {
        await bridge.close();
      }
    },
  );

  it("rejects pre-wake samples and directory selections and recovers after wall-clock rollback", async () => {
    vi.useFakeTimers();
    running();
    inspect.mockResolvedValue(ready());
    const stalled = deferred<Awaited<ReturnType<typeof observe>>>();
    const openDirectory = deferred<string>();
    const online = {
      kind: "sample",
      runId: next.workbenchRunId,
      running: 8,
      health: { host: "online", kernel: "healthy" },
    } as const;
    const bridge = fixture();
    try {
      await vi.advanceTimersByTimeAsync(0);
      const initial = await bridge.snapshot("Running · 0 services", [
        "restart",
        "stop",
      ]);
      observe.mockReturnValueOnce(stalled.promise).mockResolvedValue(online);
      await vi.advanceTimersByTimeAsync(
        Number(initial.sampledAt) + 3000 - Date.now(),
      );
      expect(observe).toHaveBeenCalledTimes(2);
      diagnostic.mockReturnValueOnce(openDirectory.promise);
      bridge.request("state", 1, initial.revision);
      await vi.advanceTimersByTimeAsync(0);
      expect(diagnostic).toHaveBeenLastCalledWith("state");
      const framesBeforeWake = bridge.frames.length;
      bridge.send({ kind: "refresh" });
      await vi.advanceTimersByTimeAsync(1);
      const wakeTime = Date.now();
      vi.setSystemTime(wakeTime - 60_000);
      stalled.resolve({ ...online, running: 99 });
      openDirectory.resolve(dir);
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      expect(
        bridge.frames
          .slice(framesBeforeWake)
          .filter(({ kind }) => kind === "snapshot"),
      ).toHaveLength(0);
      expect(bridge.frames).not.toContainEqual(
        expect.objectContaining({ kind: "launch", id: 1 }),
      );
      await vi.advanceTimersByTimeAsync(3000);
      const recovered = await bridge.snapshot(
        "Running · 8 services",
        ["restart", "stop"],
        initial.revision,
      );
      expect(recovered.sampledAt).toBeLessThan(wakeTime);
      expect(observe).toHaveBeenCalledTimes(3);
      bridge.request("state", 2, initial.revision);
      await bridge.wait({ kind: "reply", id: 2, result: "denied" });
      bridge.request("state", 3, recovered.revision);
      await bridge.wait({ kind: "launch", id: 3, value: dir });
      bridge.ack(3);
      await bridge.wait({ kind: "reply", id: 3, result: "done" });
    } finally {
      stalled.resolve(online);
      openDirectory.resolve(dir);
      await bridge.close();
    }
  });

  it("rejects an Install Host selection whose write authorization straddles a wake", async () => {
    vi.useFakeTimers();
    const authorized = deferred<void>();
    const bridge = fixture();
    try {
      await vi.advanceTimersByTimeAsync(0);
      const installed = await bridge.snapshot("Not installed", ["install"]);
      check.mockReturnValueOnce(authorized.promise);
      bridge.request("install", 1, installed.revision);
      await bridge.snapshot("Starting…", [], installed.revision);
      bridge.send({ kind: "refresh" });
      await vi.advanceTimersByTimeAsync(0);
      authorized.resolve();
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      const fresh = await bridge.snapshot(
        "Not installed",
        ["install"],
        installed.revision,
      );
      expect(fresh.revision).toBeGreaterThan(installed.revision);
      bridge.request("install", 2, installed.revision);
      await bridge.wait({ kind: "reply", id: 2, result: "denied" });
      expect(install).not.toHaveBeenCalled();
    } finally {
      authorized.resolve();
      await bridge.close();
    }
  });

  it("discards a pre-wake Console probe without renewing its sample time", async () => {
    vi.useFakeTimers();
    running();
    inspect.mockResolvedValue(ready());
    const probe = deferred<string | undefined>();
    vi.mocked(probeConsole)
      .mockReturnValueOnce(probe.promise)
      .mockResolvedValue("new-console");
    const bridge = fixture();
    try {
      await vi.advanceTimersByTimeAsync(0);
      const initial = await bridge.snapshot("Running · 0 services", [
        "restart",
        "stop",
      ]);
      bridge.send({ kind: "refresh" });
      await vi.advanceTimersByTimeAsync(1);
      probe.resolve("pre-wake-console");
      await vi.advanceTimersByTimeAsync(0);
      expect(
        bridge.frames.some(({ menu }) =>
          menu?.some(({ action }) => action === "openConsole"),
        ),
      ).toBe(false);
      const nextRound = Number(initial.sampledAt) + 3000;
      await vi.advanceTimersByTimeAsync(nextRound - Date.now());
      const fresh = await bridge.snapshot("Running · 0 services", [
        "openConsole",
        "restart",
        "stop",
      ]);
      expect(fresh.sampledAt).toBe(nextRound);
      expect(fresh.revision).toBeGreaterThan(initial.revision);
    } finally {
      probe.resolve(undefined);
      await bridge.close();
    }
  });

  it("fails closed on invalid initial scope, without leaking details or probing Host", async () => {
    vi.mocked(bindScope).mockRejectedValue(new Error("private ACL details"));
    const bridge = fixture();
    try {
      const frame = await bridge.snapshot("Error · Scope unavailable", []);
      expect(frame.diagnosticDirectory).toBeUndefined();
      expect(observe).not.toHaveBeenCalled();
      expect(install).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it("keeps the local diagnostic entry when private storage is inaccessible", async () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.mocked(openDiagnostics).mockRejectedValue(
      new Error("private storage exception"),
    );
    vi.mocked(runtimeInputs).mockRejectedValue(
      new Error("private runtime path"),
    );
    const bridge = fixture();
    try {
      const menu = await bridge.snapshot("Error · Runtime unavailable", [
        "logs",
      ]);
      expect(menu.diagnosticDirectory).toBeUndefined();
      expect(menu.menu?.at(-3)?.children?.map((node) => node.action)).toContain(
        "diagnostics",
      );
      bridge.request("diagnostics", 1, menu.revision);
      await bridge.wait({
        kind: "reply",
        id: 1,
        code: "DIAGNOSTICS_UNAVAILABLE",
      });
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        "IPAB Tray: private diagnostic storage unavailable.\n",
      );
      expect(vi.mocked(preflightManagedInstall)).not.toHaveBeenCalled();
    } finally {
      await bridge.close();
    }
  });

  it("cancels the private input when the native reader disconnects", async () => {
    const bridge = fixture();
    try {
      await bridge.snapshot("Not installed", ["install"]);
      bridge.output.destroy(new Error("broken private pipe"));
      await expect(bridge.finished).rejects.toMatchObject({
        code: "ERR_STREAM_PREMATURE_CLOSE",
      });
      expect(bridge.input.destroyed).toBe(true);
    } finally {
      bridge.input.end();
    }
  });

  it("maps desktop launch errors for state, diagnostics, and openConsole actions", async () => {
    running();
    inspect.mockResolvedValue(ready());
    vi.mocked(probeConsole).mockResolvedValue("approved-console");
    const bridge = fixture();
    try {
      const initial = await bridge.snapshot("Running · 0 services", [
        "openConsole",
        "restart",
        "stop",
      ]);
      open.mockRejectedValueOnce(new Error("boom"));
      bridge.request("openConsole", 1, initial.revision);
      await bridge.wait({
        kind: "reply",
        id: 1,
        result: "failed",
        code: "OPEN_FAILED",
      });
      diagnostic.mockRejectedValueOnce(new Error("state boom"));
      bridge.request("state", 2, initial.revision);
      await bridge.wait({
        kind: "reply",
        id: 2,
        result: "failed",
        code: "STATE_UNAVAILABLE",
      });
      storage.reveal.mockRejectedValueOnce(new Error("diag boom"));
      bridge.request("diagnostics", 3, initial.revision);
      await bridge.wait({
        kind: "reply",
        id: 3,
        result: "failed",
        code: "DIAGNOSTICS_UNAVAILABLE",
      });

      // Duplicate/older id is ignored; concurrent desktop action returns busy.
      bridge.request("diagnostics", 3, initial.revision);
      bridge.request("diagnostics", 4, initial.revision);
      await bridge.wait({
        kind: "launch",
        id: 4,
        target: "directory",
        value: diag,
      });
      bridge.request("diagnostics", 5, initial.revision);
      await bridge.wait({
        kind: "reply",
        id: 5,
        result: "busy",
        code: "ACTION_IN_PROGRESS",
      });
      bridge.ack(4, true);
      await bridge.wait({ kind: "reply", id: 4, result: "done" });

      // Replayed sequence number is ignored without crashing the bridge.
      bridge.input.write('{"v":2,"seq":1,"kind":"poll"}\n');

      // Management failure classification on stop: generic failure and Access denied.
      apply.mockRejectedValueOnce(new Error("generic failure"));
      bridge.request("stop", 6, initial.revision, true);
      await bridge.wait({
        kind: "reply",
        id: 6,
        result: "failed",
        code: "MANAGED_FAILED",
      });
      const r7 = await bridge.snapshot(
        "Running · 0 services",
        ["openConsole", "restart", "stop"],
        initial.revision,
      );
      check.mockRejectedValueOnce(
        Object.assign(new Error("denied"), { code: "EACCES" }),
      );
      bridge.request("stop", 7, r7.revision, true);
      await bridge.wait({
        kind: "reply",
        id: 7,
        result: "denied",
        code: "ACTION_UNAVAILABLE",
      });
    } finally {
      await bridge.close();
    }
  });

  it("loses scope on scope-mismatch and queues trailing polls during in-flight refreshes", async () => {
    const firstObserve = deferred<Awaited<ReturnType<typeof observe>>>();
    observe
      .mockReturnValueOnce(firstObserve.promise)
      .mockResolvedValue({ kind: "fault", reason: "scope-mismatch" });
    const bridge = fixture();
    try {
      await vi.waitFor(() => {
        expect(observe).toHaveBeenCalledTimes(1);
      });
      bridge.send({ kind: "poll" });
      firstObserve.resolve({
        kind: "sample",
        runId: next.workbenchRunId,
        running: 0,
        health: { host: "online", kernel: "healthy" },
      });
      await bridge.snapshot("Error · Scope unavailable", []);
      bridge.send({ kind: "poll" });
      await vi.waitFor(() => {
        expect(bridge.frames.length).toBeGreaterThanOrEqual(3);
      });
    } finally {
      firstObserve.resolve(ipcAbsent);
      await bridge.close();
    }
  });

  it("coalesces overlapping Console probes and maps non-trust preflight failures", async () => {
    vi.mocked(preflightManagedInstall).mockRejectedValueOnce(
      Object.assign(new Error("permission"), { code: "EACCES" }),
    );
    const bridge1 = fixture();
    try {
      await bridge1.snapshot("Error · Access denied", ["logs"]);
    } finally {
      await bridge1.close();
    }

    running();
    inspect.mockResolvedValue(ready());
    const pendingProbe = deferred<string | undefined>();
    vi.mocked(probeConsole)
      .mockReturnValueOnce(pendingProbe.promise)
      .mockResolvedValue("second-console");
    const bridge2 = fixture();
    try {
      await bridge2.snapshot("Running · 0 services", ["restart", "stop"]);
      bridge2.send({ kind: "poll" });
      await vi.waitFor(() => {
        expect(observe).toHaveBeenCalledTimes(2);
      });
      pendingProbe.resolve("first-console");
      await bridge2.snapshot("Running · 0 services", [
        "openConsole",
        "restart",
        "stop",
      ]);
      expect(probeConsole).toHaveBeenCalledTimes(2);
    } finally {
      pendingProbe.resolve(undefined);
      await bridge2.close();
    }
  });
});
