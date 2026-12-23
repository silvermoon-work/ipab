import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createL1WorkbenchClient,
  HostError,
  L1IpcClient,
  L1IpcError,
  validateRemoteName,
  withWorkbench,
  type WorkbenchClient,
} from "../src/index.js";

function makeStubClient(
  overrides: Partial<WorkbenchClient> = {},
): WorkbenchClient {
  const noop = vi.fn().mockResolvedValue({});
  return {
    hostStatus: noop,
    hostShutdown: noop,
    serviceRegister: noop,
    serviceList: noop,
    serviceInspect: noop,
    serviceEnable: noop,
    serviceAuthorize: noop,
    serviceDisable: noop,
    serviceStart: noop,
    serviceStop: noop,
    serviceRestart: noop,
    serviceUpdate: noop,
    serviceRemove: noop,
    serviceResetFailed: noop,
    activityOpen: noop,
    activityList: noop,
    activityInspect: noop,
    activityAttach: noop,
    activityHeartbeat: noop,
    activityDetach: noop,
    activitySuspend: noop,
    activityKill: noop,
    activityRequest: noop,
    activityNotify: noop,
    activityLogs: noop,
    activityWait: noop,
    noteGet: noop,
    noteSet: noop,
    noteHistory: noop,
    trustInspect: noop,
    trustEvaluate: noop,
    trustList: noop,
    trustInstall: noop,
    trustApply: noop,
    content: {
      snapshot: noop,
      inspect: noop,
      list: noop,
      probe: noop,
      commit: noop,
    },
    uploadFile: noop,
    uploadCar: noop,
    downloadFile: noop,
    downloadCar: noop,
    openEvents: noop,
    ...overrides,
  };
}

describe(
  "WorkbenchClient facade and withWorkbench lifecycle",
  { tags: ["unit"] },
  () => {
    it("validates remote names strictly", () => {
      expect(validateRemoteName("workstation-1.local")).toBe(
        "workstation-1.local",
      );
      expect(() => validateRemoteName("")).toThrow(HostError);
      expect(() => validateRemoteName("https://example.com")).toThrow(
        HostError,
      );
      expect(() => validateRemoteName("-bad")).toThrow(HostError);
    });

    it("narrows L1IpcClient via createL1WorkbenchClient without exposing request()", async () => {
      const ipc = new L1IpcClient({ endpoint: "/tmp/unused.sock" });
      const reqSpy = vi
        .spyOn(ipc, "requestJson")
        .mockResolvedValue({ ok: true });
      const upFile = vi
        .spyOn(ipc, "uploadFile")
        .mockResolvedValue({ cid: "bafy", protectedUntil: "" });
      const upCar = vi
        .spyOn(ipc, "uploadCar")
        .mockResolvedValue({ cid: "bafy", protectedUntil: "" });
      const dlFile = vi
        .spyOn(ipc, "downloadFile")
        .mockResolvedValue({} as never);
      const dlCar = vi.spyOn(ipc, "downloadCar").mockResolvedValue({} as never);
      const ev = vi.spyOn(ipc, "openEvents").mockResolvedValue({} as never);

      const wb = createL1WorkbenchClient(ipc);
      expect("request" in wb).toBe(false);
      expect("requestJson" in wb).toBe(false);

      await wb.hostStatus();
      await wb.hostShutdown();
      await wb.serviceRegister({ serviceId: "s", appCid: "bafy" });
      await wb.serviceList();
      await wb.serviceInspect("s");
      await wb.serviceEnable("s");
      await wb.serviceAuthorize("s");
      await wb.serviceDisable("s");
      await wb.serviceStart("s");
      await wb.serviceStop("s");
      await wb.serviceRestart("s");
      await wb.serviceUpdate("s", {});
      await wb.serviceRemove("s");
      await wb.serviceResetFailed("s");
      await wb.activityOpen({ appCid: "bafy" });
      await wb.activityList();
      await wb.activityInspect("a");
      await wb.activityAttach({ activityId: "a", participantId: "p" });
      await wb.activityHeartbeat({ attachmentId: "att" });
      await wb.activityDetach("att");
      await wb.activitySuspend("a");
      await wb.activityKill("a");
      await wb.activityRequest({ activityId: "a", payload: { data: "" } });
      await wb.activityNotify({ activityId: "a", payload: { data: "" } });
      await wb.activityLogs({ activityId: "a" });
      await wb.noteGet("a");
      await wb.noteSet({
        activityId: "a",
        expectedVersion: 0,
        text: null,
        operationId: "op",
      });
      await wb.noteHistory("a");
      await wb.trustInspect();
      await wb.trustEvaluate({ appCid: "bafy" });
      await wb.trustList({
        appCid: "bafy",
        deviceId: null,
        after: null,
        limit: 1,
      });
      await wb.trustInstall({ roster: "r" });
      await wb.trustApply({ decision: "d" });
      await wb.content.snapshot();
      await wb.content.inspect({ target: { root: null, path: "/" } });
      await wb.content.list({
        target: { root: null, path: "/" },
        after: null,
        limit: 1,
      });
      await wb.content.probe({ cids: [] });
      await wb.content.commit({ expectedHead: null, changes: [] });
      await wb.uploadFile(Buffer.from("a"));
      await wb.uploadCar(Buffer.from("a"));
      await wb.downloadFile({ target: { root: null, path: "/a" } });
      await wb.downloadCar({ target: { root: null, path: "/a" } });
      await wb.openEvents({ topics: "*", sessions: "*" });

      expect(reqSpy).toHaveBeenCalledTimes(38);
      expect(upFile).toHaveBeenCalledTimes(1);
      expect(upCar).toHaveBeenCalledTimes(1);
      expect(dlFile).toHaveBeenCalledTimes(1);
      expect(dlCar).toHaveBeenCalledTimes(1);
      expect(ev).toHaveBeenCalledTimes(1);
    });

    it("handles remote targets without touching local state", async () => {
      await expect(
        withWorkbench({ kind: "remote", name: "lab" }, "ensure", () =>
          Promise.resolve(1),
        ),
      ).rejects.toMatchObject({ code: "REMOTE_UNKNOWN" });

      await expect(
        withWorkbench(
          { kind: "remote", name: "lab" },
          "ensure",
          () => Promise.resolve(1),
          {
            remoteResolver: { resolve: (name) => ({ name }) },
          },
        ),
      ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });

      await expect(
        withWorkbench(
          { kind: "remote", name: "lab" },
          "ensure",
          () => Promise.resolve(1),
          {
            remoteResolver: { resolve: (name) => ({ name }) },
            remoteConnector: {
              connect: () => Promise.reject(new Error("dial failed")),
            },
          },
        ),
      ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });

      const ok = await withWorkbench(
        { kind: "remote", name: "lab" },
        "existing",
        async (c) => {
          await c.hostStatus();
          return "connected";
        },
        {
          remoteResolver: { resolve: (name) => ({ name }) },
          remoteConnector: {
            connect: (_d, _m, fn) => fn(makeStubClient()),
          },
        },
      );
      expect(ok).toBe("connected");
    });

    it("handles local existing and ensure modes with explicit createLocalHost injection", async () => {
      const missingDir = path.join(tmpdir(), `ipab-hc-missing-${Date.now()}`);
      await expect(
        withWorkbench({ kind: "local", stateDir: missingDir }, "existing", () =>
          Promise.resolve(1),
        ),
      ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });

      // existing mode: transport error -> HOST_NOT_RUNNING; business error -> rethrow
      await expect(
        withWorkbench(
          { kind: "local", stateDir: missingDir },
          "existing",
          (c) => c.hostStatus(),
          {
            createLocalClient: () =>
              makeStubClient({
                hostStatus: () =>
                  Promise.reject(
                    Object.assign(new Error("no sock"), { code: "ENOENT" }),
                  ),
              }),
          },
        ),
      ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });

      await expect(
        withWorkbench(
          { kind: "local", stateDir: missingDir },
          "existing",
          (c) => c.hostStatus(),
          {
            createLocalClient: () =>
              makeStubClient({
                hostStatus: () =>
                  Promise.reject(new L1IpcError("DENIED", "no", 403)),
              }),
          },
        ),
      ).rejects.toMatchObject({ code: "DENIED" });

      // ensure mode: existing host reused
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-hc-wb-"));
      try {
        const createLocalHost = vi.fn();
        const res = await withWorkbench(
          { kind: "local", stateDir: dir },
          "ensure",
          () => Promise.resolve("reused"),
          {
            createLocalClient: () => makeStubClient(),
            createLocalHost,
          },
        );
        expect(res).toBe("reused");
        expect(createLocalHost).not.toHaveBeenCalled();

        // ensure mode: non-transport probe error rethrows directly
        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            "ensure",
            () => Promise.resolve("x"),
            {
              createLocalClient: () =>
                makeStubClient({
                  hostStatus: () =>
                    Promise.reject(new L1IpcError("BAD", "boom", 500)),
                }),
            },
          ),
        ).rejects.toMatchObject({ code: "BAD" });

        // ensure mode: no running host and NO createLocalHost -> HOST_NOT_RUNNING
        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            "ensure",
            () => Promise.resolve("x"),
            {
              createLocalClient: () =>
                makeStubClient({
                  hostStatus: () =>
                    Promise.reject(
                      Object.assign(new Error("refused"), {
                        code: "ECONNREFUSED",
                      }),
                    ),
                }),
            },
          ),
        ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });

        // ensure mode: starts injected createLocalHost with env/endpointDeps/verifyDirectory and stops in finally
        const start = vi.fn().mockResolvedValue(undefined);
        const stop = vi.fn().mockResolvedValue(undefined);
        const startedEndpoints: string[] = [];
        const startedRes = await withWorkbench(
          { kind: "local", stateDir: dir },
          "ensure",
          () => Promise.resolve("started"),
          {
            env: { TEST_ENV: "1" },
            endpointDeps: {
              platform: "linux",
              canonicalize: () => "/tmp/ipab-wb-state",
              geteuid: () => 1000,
              pathExists: () => false,
            },
            verifyDirectory: false,
            probeTimeoutMs: 500,
            createLocalClient: (spec) => {
              if ("endpoint" in spec) {
                startedEndpoints.push(spec.endpoint);
                return makeStubClient();
              }
              return makeStubClient({
                hostStatus: () =>
                  Promise.reject(
                    Object.assign(new Error("gone"), { code: "ENOENT" }),
                  ),
              });
            },
            createLocalHost: (opts) => {
              expect(opts.env).toEqual({ TEST_ENV: "1" });
              expect(opts.verifyDirectory).toBe(false);
              return { endpoint: "/tmp/h.sock", start, stop };
            },
          },
        );
        expect(startedRes).toBe("started");
        expect(startedEndpoints).toEqual(["/tmp/h.sock"]);
        expect(start).toHaveBeenCalledTimes(1);
        expect(stop).toHaveBeenCalledTimes(1);

        // existing mode with real default client constructor on un-listened real endpoint -> HOST_NOT_RUNNING
        const winDeadEndpointDeps =
          process.platform === "win32"
            ? {
                deriveKernelEndpointFn: () =>
                  `\\\\.\\pipe\\ipab-${randomBytes(32).toString("hex")}-${randomBytes(16).toString("hex")}`,
                canonicalize: () => dir,
              }
            : undefined;
        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            "existing",
            (c) => c.hostStatus(),
            winDeadEndpointDeps
              ? { endpointDeps: winDeadEndpointDeps }
              : undefined,
          ),
        ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });

        // ensure mode: lock contention re-probes and reuses concurrent host
        let probeCount = 0;
        const lockRes = await withWorkbench(
          { kind: "local", stateDir: dir },
          "ensure",
          () => Promise.resolve("lock-reused"),
          {
            createLocalClient: () =>
              makeStubClient({
                hostStatus: () => {
                  probeCount++;
                  if (probeCount === 1) {
                    return Promise.reject(
                      Object.assign(new Error("gone"), { code: "ENOENT" }),
                    );
                  }
                  return Promise.resolve({} as never);
                },
              }),
            createLocalHost: () => ({
              endpoint: "/tmp/h.sock",
              start: () =>
                Promise.reject(
                  Object.assign(new Error("locked"), {
                    code: "WORKBENCH_LOCKED",
                  }),
                ),
              stop: vi.fn().mockResolvedValue(undefined),
            }),
          },
        );
        expect(lockRes).toBe("lock-reused");

        // ensure mode: lock contention re-probe failure rethrows original startErr
        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            "ensure",
            () => Promise.resolve("never"),
            {
              createLocalClient: () =>
                makeStubClient({
                  hostStatus: () =>
                    Promise.reject(
                      Object.assign(new Error("gone"), { code: "ENOENT" }),
                    ),
                }),
              createLocalHost: () => ({
                endpoint: "/tmp/h.sock",
                start: () => Promise.reject(new Error("lock held by peer")),
                stop: vi.fn().mockResolvedValue(undefined),
              }),
            },
          ),
        ).rejects.toThrow(/lock held by peer/);

        // ensure mode: EEXIST lock contention + non-object start error
        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            "ensure",
            () => Promise.resolve("never"),
            {
              createLocalClient: () =>
                makeStubClient({
                  hostStatus: () =>
                    Promise.reject(
                      Object.assign(new Error("gone"), { code: "ENOENT" }),
                    ),
                }),
              createLocalHost: () => ({
                endpoint: "/tmp/h.sock",
                start: () =>
                  Promise.reject(
                    Object.assign(new Error("exists"), { code: "EEXIST" }),
                  ),
                stop: vi.fn().mockResolvedValue(undefined),
              }),
            },
          ),
        ).rejects.toThrow(/exists/);

        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            "ensure",
            () => Promise.resolve("never"),
            {
              createLocalClient: () =>
                makeStubClient({
                  hostStatus: () =>
                    Promise.reject(
                      Object.assign(new Error("gone"), { code: "ENOENT" }),
                    ),
                }),
              createLocalHost: () => ({
                endpoint: "/tmp/h.sock",
                start: () =>
                  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
                  Promise.reject("raw-string-error"),
                stop: vi.fn().mockResolvedValue(undefined),
              }),
            },
          ),
        ).rejects.toBe("raw-string-error");

        // ensure mode: non-lock start error rethrows
        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            "ensure",
            () => Promise.resolve("never"),
            {
              createLocalClient: () =>
                makeStubClient({
                  hostStatus: () =>
                    Promise.reject(
                      Object.assign(new Error("gone"), { code: "ENOENT" }),
                    ),
                }),
              createLocalHost: () => ({
                endpoint: "/tmp/h.sock",
                start: () => Promise.reject(new Error("startup boom")),
                stop: vi.fn().mockResolvedValue(undefined),
              }),
            },
          ),
        ).rejects.toThrow(/startup boom/);

        // remote mode: non-Error thrown by remoteConnector wraps String(err)
        await expect(
          withWorkbench(
            { kind: "remote", name: "test-remote" },
            "existing",
            () => Promise.resolve("never"),
            {
              remoteResolver: {
                resolve: (name: string) => ({
                  name,
                  endpoint: "http://127.0.0.1:9999",
                }),
              },
              remoteConnector: {
                connect: () =>
                  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
                  Promise.reject("non-error-remote-failure"),
              },
            },
          ),
        ).rejects.toThrow(/non-error-remote-failure/);

        // existing mode without createLocalClient on missing stateDir throws HOST_NOT_RUNNING
        const missingDir = path.join(dir, "does-not-exist-state");
        await expect(
          withWorkbench(
            { kind: "local", stateDir: missingDir },
            "existing",
            () => Promise.resolve("never"),
            {
              env: {},
              verifyDirectory: false,
            },
          ),
        ).rejects.toThrow(/not running|HOST_NOT_RUNNING/i);

        // ensure mode with explicit env, verifyDirectory: false, and custom endpointDeps
        const okClient = makeStubClient({
          hostStatus: () => Promise.resolve({ running: true } as never),
        });
        const ensured = await withWorkbench(
          { kind: "local", stateDir: dir },
          "ensure",
          () => Promise.resolve("ok-with-opts"),
          {
            env: { IPAB_STATE_DIR: dir },
            verifyDirectory: false,
            endpointDeps: {},
            createLocalClient: () => okClient,
          },
        );
        expect(ensured).toBe("ok-with-opts");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);
