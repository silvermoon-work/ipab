import { PassThrough, Writable } from "node:stream";
import { applyManaged, inspectManaged } from "@ipab/host/managed-service";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveTray } from "../src/bridge.js";
import { openSystemConsole } from "../src/console.js";
import { observeWorkbench } from "../src/observe.js";
import { bindScope } from "../src/scope.js";

vi.mock("../src/scope.js");
vi.mock("../src/observe.js");
vi.mock("../src/console.js");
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
    input.write(JSON.stringify({ v: 1, seq: ++seq, ...frame }) + "\n");
  };
  const finished = serveTray(dir, input, output);
  return {
    send,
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

  it("only shows an unmanaged workbench as off after two idle samples", async () => {
    vi.mocked(bindScope).mockResolvedValue(scope);
    observe.mockResolvedValue({
      kind: "fault",
      reason: "endpoint-unavailable",
    });
    const bridge = fixture();
    try {
      await bridge.wait({ kind: "snapshot", managed: "absent", host: "fault" });
      bridge.send({ kind: "refresh" });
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
      bridge.send({ kind: "refresh" });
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
