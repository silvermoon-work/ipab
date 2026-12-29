import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
        .mockImplementation((_method, path) =>
          Promise.resolve(
            path === "/v1/content/probe"
              ? { states: ["complete"], protectedUntil: "2030-01-01T01:00:00Z" }
              : { ok: true },
          ),
        );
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
      await wb.content.probe({ cids: ["bafy"] });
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
        withWorkbench({ kind: "remote", name: "lab" }, () =>
          Promise.resolve(1),
        ),
      ).rejects.toMatchObject({ code: "REMOTE_UNKNOWN" });

      await expect(
        withWorkbench(
          { kind: "remote", name: "lab" },
          () => Promise.resolve(1),
          {
            remoteResolver: { resolve: (name) => ({ name }) },
          },
        ),
      ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });

      await expect(
        withWorkbench(
          { kind: "remote", name: "lab" },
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
        async (c) => {
          await c.hostStatus();
          return "connected";
        },
        {
          remoteResolver: { resolve: (name) => ({ name }) },
          remoteConnector: {
            connect: (_d, fn) => fn(makeStubClient()),
          },
        },
      );
      expect(ok).toBe("connected");
    });

    it("connects to an existing local host with eager hostStatus probe and never creates missing stateDir", async () => {
      const missingDir = path.join(tmpdir(), `ipab-hc-missing-${Date.now()}`);
      const fn = vi.fn(() => Promise.resolve(1));
      await expect(
        withWorkbench({ kind: "local", stateDir: missingDir }, fn),
      ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });
      expect(fn).not.toHaveBeenCalled();

      // eager probe transport error -> HOST_NOT_RUNNING without invoking fn
      const fnOnEnoent = vi.fn(() => Promise.resolve(1));
      await expect(
        withWorkbench({ kind: "local", stateDir: missingDir }, fnOnEnoent, {
          createLocalClient: () =>
            makeStubClient({
              hostStatus: () =>
                Promise.reject(
                  Object.assign(new Error("no sock"), { code: "ENOENT" }),
                ),
            }),
        }),
      ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });
      expect(fnOnEnoent).not.toHaveBeenCalled();

      // eager probe business error -> rethrows directly without invoking fn
      const fnOnDenied = vi.fn(() => Promise.resolve(1));
      await expect(
        withWorkbench({ kind: "local", stateDir: missingDir }, fnOnDenied, {
          createLocalClient: () =>
            makeStubClient({
              hostStatus: () =>
                Promise.reject(new L1IpcError("DENIED", "no", 403)),
            }),
        }),
      ).rejects.toMatchObject({ code: "DENIED" });
      expect(fnOnDenied).not.toHaveBeenCalled();

      const dir = await mkdtemp(path.join(tmpdir(), "ipab-hc-wb-"));
      try {
        // existing host reused after eager hostStatus probe
        const probeSignals: Array<AbortSignal | undefined> = [];
        const res = await withWorkbench(
          { kind: "local", stateDir: dir },
          () => Promise.resolve("reused"),
          {
            probeTimeoutMs: 500,
            createLocalClient: () =>
              makeStubClient({
                hostStatus: (opts) => {
                  probeSignals.push(opts?.signal);
                  return Promise.resolve({} as never);
                },
              }),
          },
        );
        expect(res).toBe("reused");
        expect(probeSignals).toHaveLength(1);
        expect(probeSignals[0]).toBeInstanceOf(AbortSignal);

        // business ENOENT inside fn() after probe succeeds must NOT be misclassified as HOST_NOT_RUNNING (#35)
        const missingFile = path.join(dir, "definitely-missing.txt");
        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            async () => readFile(missingFile, "utf8"),
            {
              createLocalClient: () =>
                makeStubClient({
                  hostStatus: () => Promise.resolve({} as never),
                }),
            },
          ),
        ).rejects.toMatchObject({ code: "ENOENT" });

        // mid-callback transport error inside fn() after probe succeeds propagates verbatim without HOST_NOT_RUNNING remap
        let calls = 0;
        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            (c) => c.hostStatus(),
            {
              createLocalClient: () =>
                makeStubClient({
                  hostStatus: () => {
                    calls += 1;
                    if (calls === 1) {
                      return Promise.resolve({} as never);
                    }
                    return Promise.reject(
                      Object.assign(new Error("refused"), {
                        code: "ECONNREFUSED",
                      }),
                    );
                  },
                }),
            },
          ),
        ).rejects.toMatchObject({ code: "ECONNREFUSED" });
        expect(calls).toBe(2);

        // real default client constructor on un-listened real endpoint -> HOST_NOT_RUNNING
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
            (c) => c.hostStatus(),
            winDeadEndpointDeps
              ? { endpointDeps: winDeadEndpointDeps }
              : undefined,
          ),
        ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });

        // remote mode: non-Error thrown by remoteConnector wraps String(err)
        await expect(
          withWorkbench(
            { kind: "remote", name: "test-remote" },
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

        // missing stateDir without createLocalClient throws HOST_NOT_RUNNING
        const absentStateDir = path.join(dir, "does-not-exist-state");
        await expect(
          withWorkbench(
            { kind: "local", stateDir: absentStateDir },
            () => Promise.resolve("never"),
            { env: {} },
          ),
        ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });

        // explicit env and endpointDeps pass through
        const okClient = makeStubClient({
          hostStatus: () => Promise.resolve({ running: true } as never),
        });
        const ensured = await withWorkbench(
          { kind: "local", stateDir: dir },
          () => Promise.resolve("ok-with-opts"),
          {
            env: { IPAB_STATE_DIR: dir },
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
