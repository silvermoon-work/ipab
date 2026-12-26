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
    input.write(JSON.stringify({ v: 2, seq: ++seq, ...frame }) + "\n");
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
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("private tray bridge", { tags: ["mock"] }, () => {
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
      completion.resolve({ report: ready().report, version: next });
      await bridge.wait({ kind: "reply", id: 1, result: "done" });
      await bridge.snapshot("Running · 0 services", ["restart", "stop"]);
      expect(apply).not.toHaveBeenCalled();
      expect(JSON.stringify(storage.write.mock.calls)).not.toContain(
        next.workbenchRunId,
      );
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

  it("recovers an idle failed Host with start only and rejects an obsolete menu revision", async () => {
    inspect.mockResolvedValue(stopped);
    const bridge = fixture();
    try {
      const first = await bridge.snapshot("Stopped", ["start"]);
      inspect.mockResolvedValue(failed);
      bridge.send({ kind: "refresh" });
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
      bridge.send({ kind: "refresh" });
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
});
