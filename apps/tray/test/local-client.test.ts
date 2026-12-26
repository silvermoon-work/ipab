import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  HostFailureError,
  L1IpcClient,
  L1IpcError,
  type Inspection,
  type L1IpcCallOptions,
} from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { openSystemConsole, probeConsole } from "../src/console.js";
import { observeWorkbench, type ObservedStatus } from "../src/observe.js";

const expected = {
  stateDir: "/test/ipab/state",
  stateHash: "state-hash",
  endpoint: "/test/ipab/state.sock",
  workbenchRunId: "run1",
};
const status: ObservedStatus = {
  ...expected,
  kernel: {
    headCid: "head",
    cursor: "1",
    abiVersion: "1.0.0",
    implementation: { name: "test", version: "0.3.0" },
    deviceId: "device",
  },
  watchdog: { state: "healthy", shutdownFence: false },
  shutdownFence: false,
  trustUnavailable: false,
};
const signal = new AbortController().signal;
const svc = (serviceId: string, running: boolean) => ({
  service: { serviceId },
  runtime: { status: running ? ("running" as const) : ("stopped" as const) },
});

describe("same-generation Host observation", { tags: ["mock"] }, () => {
  it.each([
    { services: [], running: 0 },
    { services: [svc("a", true), svc("b", false)], running: 1 },
    { services: [svc("a", true), svc("a", false)], running: null },
    { services: [svc("", true)], running: null },
  ])(
    "counts only live services when the list is valid",
    async ({ services, running }) => {
      const hostStatus = vi.fn().mockResolvedValue(status);
      const serviceList = vi.fn().mockResolvedValue({ services });
      expect(
        await observeWorkbench({ hostStatus, serviceList }, expected, signal),
      ).toEqual({
        kind: "sample",
        health: { host: "online", kernel: "healthy" },
        runId: "run1",
        running,
      });
      const [before, after] = hostStatus.mock.invocationCallOrder;
      expect(before).toBeLessThan(serviceList.mock.invocationCallOrder[0]!);
      expect(after).toBeGreaterThan(serviceList.mock.invocationCallOrder[0]!);
    },
  );

  it("discards the sample when a new Host answers the final probe", async () => {
    const hostStatus = vi
      .fn()
      .mockResolvedValueOnce(status)
      .mockResolvedValueOnce({
        ...status,
        workbenchRunId: "run2",
      });
    const serviceList = vi
      .fn()
      .mockResolvedValue({ services: [svc("a", true)] });
    expect(
      await observeWorkbench({ hostStatus, serviceList }, expected, signal),
    ).toEqual({ kind: "resample", reason: "generation-changed" });
  });

  it.each([
    ["scope-mismatch", { ...status, endpoint: "/other.sock" }],
    ["scope-mismatch", { ...status, workbenchRunId: "" }],
    ["ipc-failed", null],
  ] as const)(
    "fails closed before reading the service list: %s",
    async (reason, reply) => {
      const hostStatus = reply
        ? vi.fn().mockResolvedValue(reply)
        : vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
      const serviceList = vi.fn();
      expect(
        await observeWorkbench({ hostStatus, serviceList }, expected, signal),
      ).toEqual({ kind: "fault", reason });
      expect(serviceList).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      override: { kernel: null },
      health: { host: "fault", kernel: "unhealthy", reason: "kernel" },
    },
    {
      override: { trustUnavailable: true },
      health: { host: "fault", kernel: "healthy", reason: "trust" },
    },
    {
      override: { shutdownFence: true },
      health: { host: "stopping", kernel: "unknown", reason: "shutdown" },
    },
    {
      override: { watchdog: { state: "healthy", shutdownFence: true } },
      health: { host: "stopping", kernel: "unknown", reason: "shutdown" },
    },
    {
      override: { watchdog: null },
      health: { host: "fault", kernel: "unknown", reason: "invalid-status" },
    },
  ])(
    "drops service counts when the final health changed",
    async ({ override, health }) => {
      const hostStatus = vi
        .fn()
        .mockResolvedValueOnce(status)
        .mockResolvedValueOnce({ ...status, ...override });
      const serviceList = vi
        .fn()
        .mockResolvedValue({ services: [svc("a", true)] });
      expect(
        await observeWorkbench({ hostStatus, serviceList }, expected, signal),
      ).toEqual({ kind: "sample", health, runId: "run1", running: null });
    },
  );

  it("makes a failed or malformed service summary unknown without hiding healthy IPC", async () => {
    const hostStatus = vi.fn().mockResolvedValue(status);
    const serviceList = vi
      .fn()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ services: [{ service: { serviceId: "x" } }] })
      .mockResolvedValueOnce({ services: null });
    for (let i = 0; i < 3; i++) {
      expect(
        await observeWorkbench({ hostStatus, serviceList }, expected, signal),
      ).toMatchObject({
        kind: "sample",
        health: { host: "online" },
        running: null,
      });
    }
  });

  it("does not return a sample when the final probe answers for another scope", async () => {
    const hostStatus = vi
      .fn()
      .mockResolvedValueOnce(status)
      .mockResolvedValueOnce({ ...status, stateHash: "other" });
    const serviceList = vi.fn().mockResolvedValue({ services: [] });
    expect(
      await observeWorkbench({ hostStatus, serviceList }, expected, signal),
    ).toEqual({ kind: "fault", reason: "scope-mismatch" });
  });

  it.each(["hostStatus", "serviceList"] as const)(
    "treats a deadline during %s as a fault, not a stopped Host or a zero count",
    async (phase) => {
      const deadline = new AbortController();
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockReturnValueOnce(deadline.signal);
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      function stalled({ signal }: L1IpcCallOptions = {}): Promise<never> {
        if (!signal) throw new Error("Missing round cancellation signal");
        enter();
        return new Promise((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new Error("Probe aborted"));
            },
            { once: true },
          );
        });
      }
      const client = {
        hostStatus: vi.fn().mockResolvedValue(status),
        serviceList: vi.fn().mockResolvedValue({ services: [svc("a", true)] }),
      };
      client[phase].mockImplementationOnce(stalled);
      try {
        const round = observeWorkbench(client, expected, signal);
        await entered;
        deadline.abort();
        await expect(round).resolves.toEqual({
          kind: "fault",
          reason: "timed-out",
        });
        expect(client.hostStatus).toHaveBeenCalledTimes(1);
        await expect(
          observeWorkbench(client, expected, signal),
        ).resolves.toMatchObject({
          kind: "sample",
          running: 1,
        });
      } finally {
        deadline.abort();
        timeout.mockRestore();
      }
    },
  );
});

const app: Inspection = {
  rootCid: "head",
  cid: "console-cid",
  node: {
    kind: "bundle",
    entries: "1",
    tid: "type",
    manifestCid: "manifest",
    manifest: {
      title: "Console",
      description: "",
      entry: "app.mjs",
      type: "type.yaml",
      preview: null,
    },
  },
};

const token = "A".repeat(43);
const url = `http://127.0.0.1:8080/a/activity%20one#v1.${token}`;
type ConsoleClient = Parameters<typeof openSystemConsole>[0];
function consoleFixture() {
  return {
    hostStatus: vi.fn().mockResolvedValue(status),
    trustEvaluate: vi
      .fn<ConsoleClient["trustEvaluate"]>()
      .mockResolvedValue({ trusted: true, epoch: "1", barrier: "" }),
    content: {
      inspect: vi
        .fn<ConsoleClient["content"]["inspect"]>()
        .mockResolvedValue(app),
    },
    activityOpen: vi
      .fn<ConsoleClient["activityOpen"]>()
      .mockResolvedValue({ activityId: "activity one", webUrl: url }),
  };
}

describe("existing System Console route", { tags: ["mock"] }, () => {
  it("probes without opening an activity and rechecks the menu's CID and Trust on click", async () => {
    const client = consoleFixture();
    expect(await probeConsole(client, expected, signal)).toBe(app.cid);
    expect(client.activityOpen).not.toHaveBeenCalled();
    expect(
      await openSystemConsole(client, expected, "tray", signal, "old-cid"),
    ).toEqual({
      kind: "failed",
      code: "CONSOLE_CHANGED",
    });
    client.trustEvaluate.mockResolvedValue({
      trusted: false,
      epoch: "2",
      barrier: "",
    });
    expect(
      await openSystemConsole(client, expected, "tray", signal, app.cid),
    ).toEqual({
      kind: "failed",
      code: "TRUST_DENIED",
    });
    expect(await probeConsole(client, expected, signal)).toBeUndefined();
    expect(client.activityOpen).not.toHaveBeenCalled();
  });
  it("uses only the explicit registered App and returns the original URL for private dispatch", async () => {
    const client = consoleFixture();
    const [appCid, targetId] = [app.cid, "/ipab/apps/system-console"];
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "browser",
      url,
    });
    expect(client.content.inspect.mock.calls.map(([input]) => input)).toEqual([
      { target: { root: null, path: targetId } },
      { target: { root: null, path: targetId } },
    ]);
    expect(client.activityOpen).toHaveBeenCalledTimes(1);
    const [request, options] = client.activityOpen.mock.calls[0]!;
    expect(request).toEqual({
      appCid,
      targetId,
      canonicalTargetIdentity: targetId,
      argv: ["--app-cid", appCid],
      singleton: true,
      forceNew: false,
      participantId: "tray",
    });
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends exactly the registered Console argv over local IPC", async () => {
    const id = randomUUID();
    const endpoint =
      process.platform === "win32"
        ? `\\\\.\\pipe\\ipab-tray-test-${id}`
        : path.join(tmpdir(), `ipab-tray-${id.slice(0, 12)}.sock`);
    const openRequests: string[] = [];
    const responses = new Map<string, unknown>([
      ["GET /v1/host/status", { ...status, endpoint }],
      ["POST /v1/content/inspect", app],
      ["POST /v1/trust/evaluate", { trusted: true, epoch: "1", barrier: "" }],
      ["POST /v1/activities/open", { activityId: "activity one", webUrl: url }],
    ]);
    const server = createServer((req, res) => {
      const route = `${req.method ?? ""} ${req.url ?? ""}`;
      let body = "";
      req.setEncoding("utf8").on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        if (route === "POST /v1/activities/open") {
          openRequests.push(body);
        }
        res.writeHead(responses.has(route) ? 200 : 404, {
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify(responses.get(route) ?? { error: route }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(endpoint, resolve);
    });
    try {
      const client = new L1IpcClient({ endpoint });
      expect(
        await openSystemConsole(
          client,
          { ...expected, endpoint },
          "tray",
          signal,
        ),
      ).toEqual({ kind: "browser", url });
      expect(openRequests.map((body): unknown => JSON.parse(body))).toEqual([
        {
          appCid: app.cid,
          targetId: "/ipab/apps/system-console",
          canonicalTargetIdentity: "/ipab/apps/system-console",
          argv: ["--app-cid", app.cid],
          singleton: true,
          forceNew: false,
          participantId: "tray",
        },
      ]);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  });

  it("does not open when the workbench or Console registration changes", async () => {
    const client = consoleFixture();
    client.hostStatus.mockResolvedValueOnce({
      ...status,
      workbenchRunId: "run2",
    });
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "failed",
      code: "HOST_CHANGED",
    });
    expect(client.content.inspect).not.toHaveBeenCalled();
    client.content.inspect
      .mockResolvedValueOnce(app)
      .mockResolvedValueOnce({ ...app, cid: "new-cid" });
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "failed",
      code: "CONSOLE_CHANGED",
    });
    expect(client.activityOpen).not.toHaveBeenCalled();
  });

  it("withholds a URL when the Host changes during the open call", async () => {
    const client = consoleFixture();
    client.hostStatus
      .mockResolvedValueOnce(status)
      .mockResolvedValueOnce(status)
      .mockResolvedValueOnce({
        ...status,
        workbenchRunId: "run2",
      });
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "failed",
      code: "HOST_CHANGED",
    });
    expect(client.activityOpen).toHaveBeenCalledTimes(1);
  });

  it.each([
    url.replace("127.0.0.1", "localhost"),
    url.replace("127.0.0.1", "example.invalid@127.0.0.1"),
    url.replace("8080", "99999"),
    url.replace("#", "?target=other#"),
    url.replace("activity%20one", "other"),
    url.replace("activity%20one", "activity one"),
    url + "\n",
    url.replace("v1.", "v2."),
  ])("rejects unsafe URLs without echoing them", async (webUrl) => {
    const client = consoleFixture();
    client.activityOpen.mockResolvedValue({
      activityId: "activity one",
      webUrl,
    });
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "failed",
      code: "INVALID_WEB_URL",
    });
  });

  it("returns static error codes instead of propagating private data", async () => {
    const client = consoleFixture();
    client.content.inspect.mockRejectedValueOnce(
      new HostFailureError({
        code: "content.notFound",
        message: url,
        httpStatus: 404,
        detail: null,
      }),
    );
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "failed",
      code: "CONSOLE_NOT_INSTALLED",
    });
    client.content.inspect.mockResolvedValueOnce({
      ...app,
      node: { kind: "file", size: "1" },
    });
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "failed",
      code: "CONSOLE_INVALID",
    });
    client.activityOpen.mockRejectedValueOnce(
      new L1IpcError("TRUST_DENIED", url, 403),
    );
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "failed",
      code: "TRUST_DENIED",
    });
    client.activityOpen.mockResolvedValueOnce({ activityId: "activity one" });
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "failed",
      code: "NO_WEB_URL",
    });
    client.activityOpen.mockRejectedValueOnce(new Error(url));
    expect(await openSystemConsole(client, expected, "tray", signal)).toEqual({
      kind: "failed",
      code: "OPEN_FAILED",
    });
  });

  it("does not make IPC calls for a cancelled UI action", async () => {
    const client = consoleFixture();
    const cancelled = AbortSignal.abort(new Error("cancelled"));
    await expect(
      openSystemConsole(client, expected, "tray", cancelled),
    ).rejects.toThrow("cancelled");
    await expect(
      observeWorkbench(
        { ...client, serviceList: vi.fn() },
        expected,
        cancelled,
      ),
    ).rejects.toThrow("cancelled");
    expect(client.hostStatus).not.toHaveBeenCalled();
  });

  it("reports deadlines as unknown outcomes and does not repeat IPC actions", async () => {
    const client = consoleFixture();
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(deadline.signal);
    client.activityOpen.mockImplementationOnce(() => {
      deadline.abort();
      return Promise.resolve({ activityId: "activity one", webUrl: url });
    });
    try {
      expect(await openSystemConsole(client, expected, "tray", signal)).toEqual(
        {
          kind: "failed",
          code: "TIMEOUT",
        },
      );
      expect(client.activityOpen).toHaveBeenCalledTimes(1);
      expect(
        await observeWorkbench(
          { ...client, serviceList: vi.fn() },
          expected,
          signal,
        ),
      ).toEqual({
        kind: "fault",
        reason: "timed-out",
      });
    } finally {
      timeout.mockRestore();
    }
  });
});
