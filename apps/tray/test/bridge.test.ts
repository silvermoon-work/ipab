import { PassThrough, Writable } from "node:stream";
import { applyManaged, inspectManaged } from "@ipab/host/managed-service";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveTray } from "../src/bridge.js";
import { openSystemConsole } from "../src/console.js";
import { openDiagnostics } from "../src/diagnostics.js";
import { observeWorkbench } from "../src/observe.js";
import { bindScope } from "../src/scope.js";

vi.mock("../src/scope.js");
vi.mock("../src/observe.js");
vi.mock("../src/console.js");
vi.mock("../src/diagnostics.js");
vi.mock("@ipab/host/managed-service", () => ({
  applyManaged: vi.fn(),
  inspectManaged: vi.fn(),
}));

const dir = "/isolated/state";
const identity = {
  stateDir: dir,
  canonicalDir: dir,
  stateHash: "state-hash",
  endpoint: "never-dialled",
};
const check = vi.fn<Awaited<ReturnType<typeof bindScope>>["check"]>();
const diagnostic = vi.fn<Awaited<ReturnType<typeof bindScope>>["diagnostic"]>();
const scope = { identity, canonicalDirectory: dir, check, diagnostic };
const observe = vi.mocked(observeWorkbench);
const open = vi.mocked(openSystemConsole);

function fixture() {
  const input = new PassThrough();
  const frames: Record<string, unknown>[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      frames.push(
        JSON.parse(chunk.toString("utf8")) as Record<string, unknown>,
      );
      done();
    },
  });
  let seq = 0;
  const send = (frame: Record<string, unknown>) => {
    input.write(
      JSON.stringify({
        v: 1,
        seq: ++seq,
        ...(frame.kind === "request" ? { validBefore: Date.now() + 7000 } : {}),
        ...frame,
      }) + "\n",
    );
  };
  const finished = serveTray(dir, input, output);
  return {
    send,
    frames,
    finished,
    input,
    output,
    wait: (matcher: Record<string, unknown>) =>
      vi.waitFor(() => {
        expect(frames).toContainEqual(expect.objectContaining(matcher));
      }),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

beforeEach(() => {
  vi.mocked(inspectManaged).mockResolvedValue({
    report: {
      manager: "windows-startup",
      registration: "absent",
      phase: "not-installed",
      ready: false,
    },
    idle: true,
    version: undefined,
  });
});

describe("private tray bridge", { tags: ["mock"] }, () => {
  it.each([
    ["stopped", true, "off", ["state", "logs", "start"]],
    ["stopped", false, "fault", ["state", "logs"]],
    ["starting", true, "starting", ["state", "logs", "stop"]],
    ["recovering", false, "recovering", ["state", "logs"]],
    ["stopping", false, "stopping", ["state", "logs"]],
    ["failed", true, "fault", ["state", "logs", "start"]],
  ] as const)(
    "shows managed phase %s without mistaking an unavailable IPC for readiness",
    async (phase, idle, host, allowed) => {
      vi.mocked(bindScope).mockResolvedValue(scope);
      observe.mockResolvedValue({
        kind: "fault",
        reason: "endpoint-unavailable",
      });
      vi.mocked(inspectManaged).mockResolvedValue({
        report: {
          manager: "windows-startup",
          key: "key",
          registration: "enabled",
          phase,
          ready: false,
        },
        idle,
        version: {
          generation: "installed",
          revision: "observed",
          startEpoch: "epoch",
        },
      });
      const bridge = fixture();
      try {
        await bridge.wait({
          kind: "snapshot",
          managed: "enabled",
          host,
          allowed,
        });
      } finally {
        bridge.input.end();
        await bridge.finished;
      }
    },
  );

  it.each([
    ["starting", "first", "starting", undefined],
    ["recovering", "first", "recovering", undefined],
    ["stopping", "first", "stopping", undefined],
    ["ready", "older", "fault", "managed-ipc-conflict"],
    ["ready", "first", "online", undefined],
  ] as const)(
    "merges a healthy IPC sample with management phase %s for generation %s",
    async (phase, workbenchRunId, host, reason) => {
      vi.mocked(bindScope).mockResolvedValue(scope);
      observe.mockResolvedValue({
        kind: "sample",
        health: { host: "online", kernel: "healthy" },
        runId: "first",
        running: 3,
      });
      vi.mocked(inspectManaged).mockResolvedValue({
        report: {
          manager: "windows-startup",
          key: "managed-key",
          registration: "enabled",
          ready: phase === "ready",
          phase,
          workbenchRunId,
        },
        idle: false,
        version: {
          generation: "installed",
          revision: "observed",
          startEpoch: "epoch",
          workbenchRunId,
        },
      });
      const bridge = fixture();
      try {
        await bridge.wait({
          kind: "snapshot",
          revision: 2,
          host,
          ...(reason ? { reason } : {}),
          running: host === "online" ? 3 : null,
          allowed:
            host === "online"
              ? ["state", "logs", "openConsole", "stop", "restart"]
              : host === "starting" || host === "recovering"
                ? ["state", "logs", "stop"]
                : ["state", "logs"],
        });
        if (host !== "online") {
          bridge.send({
            kind: "request",
            revision: 2,
            id: 1,
            action: "openConsole",
            confirmed: false,
          });
          await bridge.wait({ kind: "reply", id: 1, result: "denied" });
          expect(open).not.toHaveBeenCalled();
        }
      } finally {
        bridge.input.end();
        await bridge.finished;
      }
    },
  );

  it("dispatches the same private tray diagnostics online and offline without Host control", async () => {
    vi.useFakeTimers();
    const directory = "/isolated/tray/diagnostics";
    const write = vi.fn().mockResolvedValue(undefined);
    const reveal = vi.fn().mockResolvedValue(directory);
    vi.mocked(openDiagnostics).mockResolvedValue({
      directory,
      write,
      reveal,
    });
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({
      kind: "sample",
      health: { host: "online", kernel: "healthy" },
      runId: "private-run-id",
      running: 0,
    });
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        host: "online",
        diagnosticDirectory: directory,
      });
      for (const [id, revision] of [
        [1, 2],
        [2, 3],
      ] as const) {
        bridge.send({
          kind: "request",
          id,
          revision,
          action: "diagnostics",
          confirmed: false,
        });
        await bridge.wait({
          kind: "launch",
          id,
          target: "directory",
          value: directory,
        });
        if (id === 1)
          observe.mockResolvedValue({
            kind: "fault",
            reason: "endpoint-unavailable",
          });
        bridge.send({ kind: "ack", id, launched: true });
        await bridge.wait({ kind: "reply", id, result: "done" });
        if (id === 1) {
          await vi.advanceTimersByTimeAsync(3000);
          await bridge.wait({
            kind: "snapshot",
            host: "fault",
            diagnosticDirectory: directory,
          });
        }
      }
      expect(reveal).toHaveBeenCalledTimes(2);
      expect(applyManaged).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledWith({
        event: "status",
        host: "online",
        generation: 1,
      });
      expect(write).toHaveBeenCalledWith({
        event: "action",
        action: "diagnostics",
        result: "done",
      });
      expect(JSON.stringify(write.mock.calls)).not.toContain("private-run-id");
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });
  it("only shows an unmanaged workbench as off after two idle samples", async () => {
    vi.useFakeTimers();
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({
      kind: "fault",
      reason: "endpoint-unavailable",
    });
    const bridge = fixture();
    try {
      await bridge.wait({ kind: "snapshot", managed: "absent", host: "fault" });
      await vi.advanceTimersByTimeAsync(3000);
      await bridge.wait({
        kind: "snapshot",
        managed: "absent",
        host: "off",
        allowed: ["state", "logs"],
      });
      expect(applyManaged).not.toHaveBeenCalled();
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });

  it("keeps Host status and controls available when diagnostics initialization fails", async () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    vi.mocked(openDiagnostics).mockRejectedValue(
      new Error("private storage exception"),
    );
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({
      kind: "sample",
      health: { host: "stopping", kernel: "unknown", reason: "shutdown" },
      runId: "first",
      running: null,
    });
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        host: "stopping",
        reason: "shutdown",
        allowed: ["state", "logs"],
      });
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        "IPAB Tray: private diagnostic storage unavailable.\n",
      );
    } finally {
      bridge.input.end();
      await bridge.finished;
      stderr.mockRestore();
    }
  });

  it("does not dispatch an unavailable diagnostics directory and does not leak storage errors", async () => {
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const write = vi
      .fn()
      .mockRejectedValue(new Error("private diagnostic record"));
    vi.mocked(openDiagnostics).mockResolvedValue({
      directory: "/isolated/tray/diagnostics",
      write,
      reveal: vi.fn().mockRejectedValue(new Error("private replacement path")),
    });
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({
      kind: "fault",
      reason: "endpoint-unavailable",
    });
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        revision: 2,
        host: "fault",
        allowed: ["state", "logs", "diagnostics"],
      });
      bridge.send({
        kind: "request",
        id: 1,
        revision: 2,
        action: "diagnostics",
        confirmed: false,
      });
      await bridge.wait({
        kind: "reply",
        id: 1,
        result: "failed",
        code: "DIAGNOSTICS_UNAVAILABLE",
      });
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        "IPAB Tray: private diagnostic storage unavailable.\n",
      );
    } finally {
      bridge.input.end();
      await bridge.finished;
      stderr.mockRestore();
    }
  });

  it("returns a timeout without dispatch when diagnostics validation outlives its request", async () => {
    const fx = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const dir = "/isolated/tray/diagnostics";
    vi.mocked(openDiagnostics).mockResolvedValue({
      directory: dir,
      write: vi.fn().mockResolvedValue(undefined),
      reveal: () => {
        fx.abort();
        return Promise.resolve(dir);
      },
    });
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({
      kind: "fault",
      reason: "endpoint-unavailable",
    });
    const bridge = fixture();
    try {
      await bridge.wait({ kind: "snapshot", revision: 2, host: "fault" });
      timeout.mockReturnValueOnce(fx.signal);
      bridge.send({
        kind: "request",
        id: 1,
        revision: 2,
        action: "diagnostics",
        confirmed: false,
      });
      await bridge.wait({
        kind: "reply",
        id: 1,
        result: "timeout",
        code: "ACTION_TIMEOUT",
      });
    } finally {
      bridge.input.end();
      await bridge.finished;
      timeout.mockRestore();
    }
  });

  it("only acts on an acknowledgement for the outstanding request", async () => {
    vi.mocked(bindScope).mockResolvedValue(scope);
    diagnostic.mockResolvedValue(dir);
    observe.mockResolvedValue({ kind: "fault", reason: "ipc-failed" });
    const bridge = fixture();
    try {
      await bridge.wait({ kind: "snapshot", revision: 2, host: "fault" });
      const request = {
        kind: "request",
        id: 1,
        revision: 2,
        action: "state",
        confirmed: false,
      };
      bridge.send(request);
      await bridge.wait({ kind: "launch", id: 1, target: "directory" });
      bridge.send(request);
      bridge.send({ kind: "ack", id: 7, launched: false });
      bridge.send({ kind: "ack", id: 1, launched: true });
      await bridge.wait({ kind: "reply", id: 1, result: "done" });
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith("state");
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });

  it.each([
    ["ready", "first", "other", "sample"],
    ["ready", "first", "first", "absent"],
    ["failed", "first", "first", "sample"],
  ] as const)(
    "reports conflict for a %s record with report=%s, version=%s and IPC=%s",
    async (phase, reportId, versionId, sample) => {
      vi.mocked(bindScope).mockResolvedValue(scope);
      observe.mockResolvedValue(
        sample === "sample"
          ? {
              kind: "sample",
              health: { host: "online", kernel: "healthy" },
              runId: "first",
              running: 3,
            }
          : { kind: "fault", reason: "endpoint-unavailable" },
      );
      vi.mocked(inspectManaged).mockResolvedValue({
        report: {
          manager: "windows-startup",
          registration: "enabled",
          phase,
          ready: phase === "ready",
          workbenchRunId: reportId,
        },
        idle: false,
        version: {
          generation: "installed",
          revision: "observed",
          startEpoch: "epoch",
          workbenchRunId: versionId,
        },
      });
      const bridge = fixture();
      try {
        await bridge.wait({
          kind: "snapshot",
          host: "fault",
          reason: "managed-ipc-conflict",
          allowed: ["state", "logs"],
          kernel: "unknown",
          running: null,
        });
      } finally {
        bridge.input.end();
        await bridge.finished;
      }
    },
  );

  it("requires confirmation and uses only the stop continuation for restart", async () => {
    const version = {
      generation: "installed",
      revision: "observed",
      startEpoch: "epoch",
      workbenchRunId: "first",
    };
    const continuation = {
      generation: version.generation,
      revision: "paused",
      startEpoch: version.startEpoch,
    };
    const report = {
      manager: "windows-startup",
      key: "managed-key",
      registration: "enabled",
    } as const;
    vi.mocked(inspectManaged).mockResolvedValue({
      report: {
        ...report,
        phase: "ready",
        ready: true,
        workbenchRunId: "first",
      },
      idle: false,
      version,
    });
    vi.mocked(applyManaged)
      .mockResolvedValueOnce({
        report: { ...report, phase: "stopped", ready: false },
        version: continuation,
      })
      .mockResolvedValueOnce({
        report: { ...report, phase: "failed", ready: false },
      });
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({
      kind: "sample",
      health: { host: "online", kernel: "healthy" },
      runId: "first",
      running: 1,
    });
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        revision: 2,
        allowed: ["state", "logs", "openConsole", "stop", "restart"],
      });
      bridge.send({
        kind: "request",
        id: 1,
        action: "restart",
        revision: 2,
        confirmed: false,
      });
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      expect(applyManaged).not.toHaveBeenCalled();
      bridge.send({
        kind: "request",
        id: 2,
        action: "restart",
        revision: 2,
        confirmed: true,
      });
      await bridge.wait({
        kind: "reply",
        id: 2,
        result: "failed",
        code: "START_UNCONFIRMED",
      });
      expect(applyManaged).toHaveBeenCalledTimes(2);
      expect(applyManaged).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ stateDir: dir }),
        "stop",
        report.key,
        version,
        expect.any(AbortSignal),
      );
      expect(applyManaged).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ stateDir: dir }),
        "start",
        report.key,
        continuation,
        expect.any(AbortSignal),
      );
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });
  it("binds permissions to a stable revision, rejects managed operations and acknowledges one launch", async () => {
    vi.mocked(bindScope).mockResolvedValue(scope);
    diagnostic.mockResolvedValue(dir);
    observe.mockResolvedValue({
      kind: "sample",
      health: { host: "online", kernel: "healthy" },
      runId: "first",
      running: 0,
    });
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        host: "online",
        revision: 2,
        running: 0,
        scopeDirectory: dir,
      });
      bridge.send({
        kind: "request",
        id: 1,
        action: "stop",
        revision: 2,
        confirmed: true,
      });
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      bridge.send({
        kind: "request",
        id: 2,
        action: "state",
        revision: 1,
        confirmed: false,
      });
      await bridge.wait({ kind: "reply", id: 2, result: "denied" });
      bridge.send({
        kind: "request",
        id: 3,
        action: "state",
        revision: 2,
        confirmed: false,
      });
      await bridge.wait({
        kind: "launch",
        id: 3,
        target: "directory",
        value: dir,
      });
      bridge.send({
        kind: "request",
        id: 4,
        action: "openConsole",
        revision: 2,
        confirmed: false,
      });
      await bridge.wait({ kind: "reply", id: 4, result: "busy" });
      bridge.send({ kind: "ack", id: 3, launched: false });
      await bridge.wait({
        kind: "reply",
        id: 3,
        result: "failed",
        code: "DISPATCH_FAILED",
      });
      expect(open).not.toHaveBeenCalled();
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith("state");
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });

  it("clears the menu when the workbench changes without attempting an open", async () => {
    vi.useFakeTimers();
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({
      kind: "sample",
      health: { host: "online", kernel: "healthy" },
      runId: "first",
      running: 4,
    });

    const bridge = fixture();
    try {
      await bridge.wait({ kind: "snapshot", host: "online" });
      check.mockRejectedValueOnce(new Error("details never forwarded"));
      await vi.advanceTimersByTimeAsync(3000);
      await bridge.wait({
        kind: "snapshot",
        host: "fault",
        reason: "scope-mismatch",
        allowed: [],
        running: null,
      });
      bridge.send({
        kind: "request",
        id: 1,
        action: "openConsole",
        revision: 3,
        confirmed: false,
      });
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      expect(open).not.toHaveBeenCalled();
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });

  it("times out an in-flight Host query, drops its late value and recovers on the fixed cadence", async () => {
    vi.useFakeTimers();
    vi.mocked(bindScope).mockResolvedValue(scope);
    const online = {
      kind: "sample",
      health: { host: "online", kernel: "healthy" },
      runId: "first",
      running: 4,
    } as const;
    type Sample = Awaited<ReturnType<typeof observeWorkbench>>;
    let finish!: (sample: Sample) => void;
    const stalled = new Promise<Sample>((resolve) => {
      finish = resolve;
    });
    observe
      .mockResolvedValueOnce(online)
      .mockReturnValueOnce(stalled)
      .mockResolvedValue({ ...online, running: 8 });
    const bridge = fixture();
    try {
      await bridge.wait({ kind: "snapshot", host: "online", running: 4 });
      const start = bridge.frames.find(
        (frame) => frame.running === 4,
      )?.sampledAt;
      if (typeof start !== "number") throw new Error("Missing sample start");
      const advanceTo = (offset: number) =>
        vi.advanceTimersByTimeAsync(start + offset - Date.now());
      bridge.send({ kind: "refresh" });
      await advanceTo(3000);
      expect(observe).toHaveBeenCalledTimes(2);
      const signal = observe.mock.calls[1]?.[2];
      await advanceTo(5499);
      expect(signal?.aborted).toBe(false);
      await advanceTo(5500);
      expect(signal?.aborted).toBe(true);
      await bridge.wait({
        kind: "snapshot",
        host: "fault",
        reason: "timed-out",
        running: null,
      });
      await advanceTo(11000);
      expect(observe).toHaveBeenCalledTimes(2);
      finish({ ...online, running: 99 });
      await advanceTo(11999);
      expect(bridge.frames).not.toContainEqual(
        expect.objectContaining({ running: 99 }),
      );
      await advanceTo(12000);
      await bridge.wait({ kind: "snapshot", host: "online", running: 8 });
      bridge.send({
        kind: "request",
        id: 1,
        revision: 4,
        action: "openConsole",
        confirmed: false,
        validBefore: Date.now() - 1,
      });
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      expect(open).not.toHaveBeenCalled();
    } finally {
      finish(online);
      bridge.input.end();
      await bridge.finished;
    }
  });

  it.each(["directory check", "online reply", "resample reply"] as const)(
    "rejects an overdue %s before the timer callback can run",
    async (phase) => {
      vi.useFakeTimers();
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      vi.mocked(bindScope).mockResolvedValue(scope);
      const online = {
        kind: "sample",
        health: { host: "online", kernel: "healthy" },
        runId: "first",
        running: 99,
      } as const;
      check.mockImplementationOnce(() => {
        if (phase === "directory check") clock.mockReturnValue(2500);
        return Promise.resolve();
      });
      observe.mockImplementationOnce(() => {
        clock.mockReturnValue(2500);
        return Promise.resolve(
          phase === "resample reply"
            ? { kind: "resample", reason: "generation-changed" }
            : online,
        );
      });
      const bridge = fixture();
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(bridge.frames.slice(1)).toEqual([
          expect.objectContaining({
            kind: "snapshot",
            host: "fault",
            reason: "timed-out",
            running: null,
          }),
        ]);
        expect(check).toHaveBeenCalledTimes(1);
        expect(observe).toHaveBeenCalledTimes(
          phase === "directory check" ? 0 : 1,
        );
        await vi.advanceTimersByTimeAsync(2500);
        expect(bridge.frames).toHaveLength(2);
      } finally {
        bridge.input.end();
        await bridge.finished;
        clock.mockRestore();
      }
    },
  );

  it("discards a pre-wake round and selection but recovers on cadence after a wall-clock rollback", async () => {
    vi.useFakeTimers();
    vi.mocked(bindScope).mockResolvedValue(scope);
    const online = {
      kind: "sample",
      health: { host: "online", kernel: "healthy" },
      runId: "first",
      running: 4,
    } as const;
    type Sample = Awaited<ReturnType<typeof observeWorkbench>>;
    let finishSample!: (sample: Sample) => void;
    const stalled = new Promise<Sample>((resolve) => {
      finishSample = resolve;
    });
    let finishAction!: (path: string) => void;
    diagnostic.mockReturnValueOnce(
      new Promise((resolve) => {
        finishAction = resolve;
      }),
    );
    observe
      .mockResolvedValueOnce(online)
      .mockReturnValueOnce(stalled)
      .mockResolvedValue({ ...online, running: 8 });
    const bridge = fixture();
    const select = (id: number, revision: number) => {
      bridge.send({
        kind: "request",
        id,
        revision,
        action: "state",
        confirmed: false,
      });
    };
    try {
      await bridge.wait({ kind: "snapshot", running: 4, revision: 2 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(observe).toHaveBeenCalledTimes(2);
      select(1, 2);
      await vi.waitFor(() => {
        expect(diagnostic).toHaveBeenCalledTimes(1);
      });

      bridge.send({ kind: "refresh" });
      await vi.advanceTimersByTimeAsync(1);
      const wakeWallTime = Date.now();
      vi.setSystemTime(wakeWallTime - 60_000);
      finishSample({ ...online, running: 99 });
      finishAction(dir);
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      expect(
        bridge.frames.filter((frame) => frame.kind === "snapshot"),
      ).toHaveLength(2);
      expect(bridge.frames).not.toContainEqual(
        expect.objectContaining({ kind: "launch", id: 1 }),
      );

      await vi.advanceTimersByTimeAsync(3000);
      const recovered = bridge.frames.find((frame) => frame.running === 8);
      expect(recovered).toMatchObject({ host: "online", revision: 3 });
      const sampledAt = recovered?.sampledAt;
      if (typeof sampledAt !== "number")
        throw new Error("Missing sample start");
      expect(sampledAt).toBeLessThan(wakeWallTime);
      expect(observe).toHaveBeenCalledTimes(3);
      select(2, 2);
      await bridge.wait({ kind: "reply", id: 2, result: "denied" });
      diagnostic.mockResolvedValueOnce(dir);
      select(3, 3);
      await bridge.wait({ kind: "launch", id: 3 });
      bridge.send({ kind: "ack", id: 3, launched: true });
      await bridge.wait({ kind: "reply", id: 3, result: "done" });
    } finally {
      finishSample(online);
      finishAction(dir);
      bridge.input.end();
      await bridge.finished;
    }
  });

  it("fails closed and sanitizes an unavailable workbench", async () => {
    vi.mocked(bindScope).mockRejectedValue(new Error("internal ACL details"));
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        host: "fault",
        reason: "STATE_UNAVAILABLE",
        allowed: [],
      });
      expect(observe).not.toHaveBeenCalled();
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });

  it("uses the resampled generation for opening and reports the native handoff", async () => {
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe
      .mockResolvedValueOnce({ kind: "resample", reason: "generation-changed" })
      .mockResolvedValue({
        kind: "sample",
        health: { host: "online", kernel: "healthy" },
        runId: "replacement",
        running: 1,
      });
    open
      .mockResolvedValueOnce({ kind: "failed", code: "TRUST_DENIED" })
      .mockResolvedValueOnce({
        kind: "browser",
        url: "validated-by-console-fixture",
      });
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        host: "checking",
        reason: "generation-changed",
      });
      await bridge.wait({
        kind: "snapshot",
        host: "online",
        revision: 3,
        running: 1,
      });
      bridge.send({
        kind: "request",
        id: 1,
        action: "openConsole",
        revision: 3,
        confirmed: false,
      });
      await bridge.wait({
        kind: "reply",
        id: 1,
        result: "failed",
        code: "TRUST_DENIED",
      });
      bridge.send({
        kind: "request",
        id: 2,
        action: "openConsole",
        revision: 3,
        confirmed: false,
      });
      await bridge.wait({ kind: "launch", id: 2, target: "browser" });
      bridge.send({ kind: "ack", id: 2, launched: true });
      await bridge.wait({ kind: "reply", id: 2, result: "done" });
      expect(open.mock.calls.map((call) => call[1].workbenchRunId)).toEqual([
        "replacement",
        "replacement",
      ]);
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });

  it("reports missing diagnostic paths without dispatch and does not retry on EOF", async () => {
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({ kind: "fault", reason: "ipc-failed" });
    diagnostic
      .mockRejectedValueOnce(new Error("details never forwarded"))
      .mockResolvedValueOnce(dir);
    const bridge = fixture();
    try {
      await bridge.wait({ kind: "snapshot", host: "fault", revision: 2 });
      bridge.send({
        kind: "request",
        id: 1,
        action: "logs",
        revision: 2,
        confirmed: false,
      });
      await bridge.wait({
        kind: "reply",
        id: 1,
        result: "failed",
        code: "LOGS_UNAVAILABLE",
      });
      bridge.send({
        kind: "request",
        id: 2,
        action: "state",
        revision: 2,
        confirmed: false,
      });
      await bridge.wait({ kind: "launch", id: 2, target: "directory" });
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
    expect(diagnostic).toHaveBeenCalledTimes(2);
  });

  it("disables all operations when a resampled Host answers for another workbench", async () => {
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe
      .mockResolvedValueOnce({ kind: "resample", reason: "generation-changed" })
      .mockResolvedValueOnce({ kind: "fault", reason: "scope-mismatch" });
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        host: "fault",
        reason: "scope-mismatch",
        allowed: [],
      });
      bridge.send({ kind: "refresh" });
      expect(observe).toHaveBeenCalledTimes(2);
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });

  it("cancels the private input when the native reader disconnects", async () => {
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({ kind: "fault", reason: "ipc-failed" });
    const bridge = fixture();
    try {
      await bridge.wait({ kind: "snapshot", host: "fault" });
      bridge.output.destroy(new Error("broken private pipe"));
      await expect(bridge.finished).rejects.toMatchObject({
        code: "ERR_STREAM_PREMATURE_CLOSE",
      });
      expect(bridge.input.destroyed).toBe(true);
    } finally {
      bridge.input.end();
    }
  });
});
