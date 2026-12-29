import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HostFailureError as KernelApiError } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { parse, runCli, type IO } from "../src/cli.js";
import { HostError } from "@ipab/host-client";
import { L1IpcError, type L1IpcClient } from "@ipab/host";
import {
  createL1WorkbenchClient,
  validateRemoteName,
  withWorkbench,
  type WorkbenchClient,
} from "../src/workbench-client.js";

function createCapturedIO() {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const io: IO = {
    out: (text: string) => {
      outLines.push(text);
    },
    err: (text: string) => {
      errLines.push(text);
    },
    tty: false,
    confirm: () => Promise.resolve(true),
  };
  return { io, outLines, errLines };
}

function makeFakeWorkbenchClient(overrides: Partial<WorkbenchClient> = {}) {
  const hostStatus = vi.fn().mockResolvedValue({
    stateDir: "/tmp/s",
    stateHash: "h1",
    endpoint: "mock://l1",
    workbenchRunId: "wb-1",
    deviceId: "dev-1",
    kernel: null,
    watchdog: { state: "healthy" },
    trustUnavailable: false,
    shutdownFence: false,
    gateway: {
      enabled: false,
      state: "disabled",
      reason: null,
      listening: false,
    },
  });
  const activityOpen = vi.fn().mockResolvedValue({
    activityId: "act-1",
    sessionId: "sess-1",
    attachmentId: "att-1",
    disposition: "created",
  });
  const contentInspect = vi.fn().mockResolvedValue({
    rootCid: "bafyroot",
    cid: "bafyapp",
    node: { kind: "directory", entries: "1", invalidManifest: false },
  });
  const client = {
    hostStatus,
    hostShutdown: vi.fn().mockResolvedValue({ stopping: true }),
    serviceList: vi.fn().mockResolvedValue({ services: [] }),
    activityOpen,
    content: {
      snapshot: vi.fn().mockResolvedValue({ headCid: "bafy", cursor: "b:1" }),
      inspect: contentInspect,
      list: vi.fn().mockResolvedValue({
        rootCid: "bafyroot",
        cid: "bafyroot",
        entries: [],
        next: null,
      }),
      probe: vi.fn(),
      commit: vi.fn(),
    },
    ...overrides,
  } as unknown as WorkbenchClient;
  return { client, hostStatus, activityOpen, contentInspect };
}

describe(
  "WorkbenchClient & --remote selection (PC-03/04)",
  { tags: ["unit"] },
  () => {
    it("parses --remote syntax, rejects duplicates/invalid/URL/mutual exclusion, and respects --", () => {
      expect(validateRemoteName("lab")).toBe("lab");
      expect(validateRemoteName("lab-01.west_2")).toBe("lab-01.west_2");

      const parsed1 = parse(["--remote", "lab", "fs", "stat", "/"]);
      expect(parsed1.flags.remote).toBe("lab");
      expect(parsed1.path).toBe("fs stat");

      const parsed2 = parse(["--remote=lab", "mcp"]);
      expect(parsed2.flags.remote).toBe("lab");
      expect(parsed2.path).toBe("mcp");

      // --remote after -- is passed through to app argv, not parsed as global flag
      const parsed3 = parse([
        "exec",
        "my-app",
        "--",
        "--remote",
        "not-a-global",
      ]);
      expect(parsed3.flags.remote).toBeUndefined();
      expect(parsed3.positional).toEqual([
        "my-app",
        "--remote",
        "not-a-global",
      ]);

      // Reject duplicates, empty, URL, credentials, and mutual exclusion with --state-dir
      for (const bad of [
        ["--remote", "a", "--remote", "b", "fs", "ls"],
        ["--remote", "", "fs", "ls"],
        ["--remote=", "fs", "ls"],
        ["--remote", "https://example.com", "fs", "ls"],
        ["--remote", "user:pass@host", "fs", "ls"],
        ["--remote", "-bad", "fs", "ls"],
        ["--remote", "lab", "--state-dir", "/tmp/x", "fs", "ls"],
      ]) {
        expect(() => parse(bad)).toThrow(HostError);
        try {
          parse(bad);
        } catch (err) {
          expect((err as HostError).exitCode).toBe(2);
        }
      }
    });

    it("handles Local existing/ensure, probe errors, callback errors, and lock contention without replaying fn", async () => {
      const { client, hostStatus } = makeFakeWorkbenchClient();
      const createLocalClient = vi.fn(() => client);

      // 1. Local target when host is running -> probes hostStatus then runs fn
      const res1 = await withWorkbench(
        { kind: "local", stateDir: "/tmp/a" },
        (c) => c.hostStatus(),
        { createLocalClient },
      );
      expect(res1.deviceId).toBe("dev-1");

      // 2. Local target when host is stopped (ENOENT) -> HOST_NOT_RUNNING with enriched guidance
      const enoent = Object.assign(new Error("no socket"), { code: "ENOENT" });
      hostStatus.mockRejectedValueOnce(enoent);
      await expect(
        withWorkbench(
          { kind: "local", stateDir: "/tmp/a" },
          (c) => c.hostStatus(),
          { createLocalClient },
        ),
      ).rejects.toMatchObject({
        code: "HOST_NOT_RUNNING",
        exitCode: 1,
        details: {
          stateDir: path.resolve("/tmp/a"),
        },
      });

      // 3. Non-transport probe error (e.g. L1IpcError) rethrows as-is
      const fn = vi.fn().mockResolvedValue("ok");
      hostStatus.mockRejectedValueOnce(
        new L1IpcError("PROTOCOL_MISMATCH", "bad", 400),
      );
      await expect(
        withWorkbench({ kind: "local", stateDir: "/tmp/a" }, fn, {
          createLocalClient,
        }),
      ).rejects.toMatchObject({ code: "PROTOCOL_MISMATCH" });
      expect(fn).not.toHaveBeenCalled();

      // 4. Error inside fn rethrows as-is without retrying
      hostStatus.mockResolvedValueOnce({
        deviceId: "dev-1",
      });
      const boomFn = vi
        .fn()
        .mockRejectedValue(new L1IpcError("TRUST_DENIED", "no", 403));
      await expect(
        withWorkbench({ kind: "local", stateDir: "/tmp/a" }, boomFn, {
          createLocalClient,
        }),
      ).rejects.toMatchObject({ code: "TRUST_DENIED" });
      expect(boomFn).toHaveBeenCalledTimes(1);
    });

    it("rejects unknown and unavailable Remote targets with zero local factory calls (even on ENOENT)", async () => {
      const createLocalClient = vi.fn();

      // Unknown remote (default empty resolver)
      await expect(
        withWorkbench(
          { kind: "remote", name: "missing" },
          () => Promise.resolve("never"),
          { createLocalClient },
        ),
      ).rejects.toMatchObject({ code: "REMOTE_UNKNOWN", exitCode: 1 });
      expect(createLocalClient).not.toHaveBeenCalled();

      // Known remote with default disabled connector -> REMOTE_UNAVAILABLE
      await expect(
        withWorkbench(
          { kind: "remote", name: "lab" },
          () => Promise.resolve("never"),
          {
            createLocalClient,
            remoteResolver: {
              resolve: (n) => (n === "lab" ? { name: n } : null),
            },
          },
        ),
      ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE", exitCode: 1 });
      expect(createLocalClient).not.toHaveBeenCalled();

      // Known remote whose connector throws ENOENT -> STILL REMOTE_UNAVAILABLE, zero local fallback
      await expect(
        withWorkbench(
          { kind: "remote", name: "lab" },
          () => Promise.resolve("never"),
          {
            createLocalClient,
            remoteResolver: {
              resolve: (n) => (n === "lab" ? { name: n } : null),
            },
            remoteConnector: {
              connect: () =>
                Promise.reject(
                  Object.assign(new Error("remote enoent"), { code: "ENOENT" }),
                ),
            },
          },
        ),
      ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE", exitCode: 1 });
      expect(createLocalClient).not.toHaveBeenCalled();
    });

    it("returns a connected remote's unsupported operation without invoking local IPC", async () => {
      const { io, outLines } = createCapturedIO();
      const { client } = makeFakeWorkbenchClient({
        serviceList: vi
          .fn()
          .mockRejectedValue(
            new HostError(
              "Remote does not support service listing.",
              1,
              "NOT_FOUND",
            ),
          ),
      });
      const createLocalClient = vi.fn();
      const connected = vi.fn();
      const target = { name: "lab", deviceId: "dev-1" };
      expect(
        await runCli(
          ["--remote", "lab", "service", "list", "--json"],
          io,
          {},
          {
            workbenchOptions: {
              createLocalClient,
              remoteResolver: { resolve: () => target },
              remoteConnector: {
                connect(descriptor, callback) {
                  connected(descriptor);
                  return callback(client);
                },
              },
            },
          },
        ),
      ).toBe(1);
      expect(JSON.parse(outLines[0] ?? "")).toMatchObject({
        error: {
          code: "NOT_FOUND",
          message: "Remote does not support service listing.",
        },
      });
      expect(connected).toHaveBeenCalledExactlyOnceWith(target);
      expect(createLocalClient).not.toHaveBeenCalled();
    });

    it("enforces LOCAL_ONLY, REMOTE_UNKNOWN, MCP stderr-only failure, and single workbench scope for open/exec", async () => {
      const tmp = await mkdtemp(path.join(tmpdir(), "ipab-wb-cli-"));
      const localFile = path.join(tmp, "sample.txt");
      await writeFile(localFile, "hello", "utf8");
      try {
        // Local-only commands with --remote -> LOCAL_ONLY
        for (const argv of [
          ["--remote", "lab", "host", "run", "--json"],
          ["--remote", "lab", "host", "service-spec", "--json"],
          ["--remote", "lab", "config", "list", "--json"],
          ["--remote", "lab", "doctor", "--json"],
          ["--remote", "lab", "bundle", "build", "--json"],
          ["--remote", "lab", "bundle", "assemble", "--no-import", "--json"],
          ["--remote", "lab", "bundle", "inspect", localFile, "--json"],
        ]) {
          const cap = createCapturedIO();
          const code = await runCli(argv, cap.io, process.env);
          expect(code).toBe(1);
          expect(
            (JSON.parse(cap.outLines[0]!) as { error: { code: string } }).error
              .code,
          ).toBe("LOCAL_ONLY");
        }

        // Remote unknown for service list --json
        const capRemote = createCapturedIO();
        const createLocalClient = vi.fn();
        expect(
          await runCli(
            ["--remote", "missing", "service", "list", "--json"],
            capRemote.io,
            process.env,
            { workbenchOptions: { createLocalClient } },
          ),
        ).toBe(1);
        expect(
          (JSON.parse(capRemote.outLines[0]!) as { error: { code: string } })
            .error.code,
        ).toBe("REMOTE_UNKNOWN");
        expect(createLocalClient).not.toHaveBeenCalled();

        // Remote unknown for mcp: stderr only, stdout completely empty
        const capMcp = createCapturedIO();
        expect(
          await runCli(["--remote", "missing", "mcp"], capMcp.io, process.env, {
            workbenchOptions: { createLocalClient },
          }),
        ).toBe(1);
        expect(capMcp.outLines).toEqual([]);
        expect(capMcp.errLines.join("\n")).toContain("missing");

        // open and exec each open withWorkbench ONCE (single scope for lookup + activityOpen)
        const { client, contentInspect, activityOpen } =
          makeFakeWorkbenchClient();
        const withWorkbenchSpy = vi.fn(
          <T>(_t: unknown, fn: (c: WorkbenchClient) => Promise<T>) =>
            fn(client),
        );

        const capExec = createCapturedIO();
        expect(
          await runCli(
            ["exec", "my-app", "--", "--flag"],
            capExec.io,
            process.env,
            {
              withWorkbench:
                withWorkbenchSpy as unknown as typeof withWorkbench,
            },
          ),
        ).toBe(0);
        expect(withWorkbenchSpy).toHaveBeenCalledTimes(1);
        expect(contentInspect).toHaveBeenCalledTimes(1);
        expect(activityOpen).toHaveBeenCalledTimes(1);

        withWorkbenchSpy.mockClear();
        const capOpen = createCapturedIO();
        expect(
          await runCli(
            ["open", "/doc", "--app", "my-app"],
            capOpen.io,
            process.env,
            {
              withWorkbench:
                withWorkbenchSpy as unknown as typeof withWorkbench,
            },
          ),
        ).toBe(0);
        expect(withWorkbenchSpy).toHaveBeenCalledTimes(1);

        // KernelApiError formatting in CLI both human and --json (CAS conflicts exit 3, other errors exit 1)
        const kErr = new KernelApiError({
          code: "content.headConflict",
          message: "stale head",
          httpStatus: 409,
          detail: { kind: "head", actual: "bafyActual" },
        });
        const capKJson = createCapturedIO();
        expect(
          await runCli(
            ["service", "list", "--json"],
            capKJson.io,
            process.env,
            {
              withWorkbench: (() =>
                Promise.reject(kErr)) as unknown as typeof withWorkbench,
            },
          ),
        ).toBe(3);
        expect(JSON.parse(capKJson.outLines[0]!)).toEqual({
          error: {
            code: "content.headConflict",
            message: kErr.message,
            detail: { kind: "head", actual: "bafyActual" },
            status: 409,
          },
        });
        const capKHuman = createCapturedIO();
        expect(
          await runCli(["service", "list"], capKHuman.io, process.env, {
            withWorkbench: (() =>
              Promise.reject(kErr)) as unknown as typeof withWorkbench,
          }),
        ).toBe(3);
        expect(capKHuman.errLines[0]).toContain("content.headConflict");

        const kNonConflictErr = new KernelApiError({
          code: "content.notFound",
          message: "missing",
          httpStatus: 404,
          detail: null,
        });
        const capKNotFound = createCapturedIO();
        expect(
          await runCli(["service", "list"], capKNotFound.io, process.env, {
            withWorkbench: (() =>
              Promise.reject(
                kNonConflictErr,
              )) as unknown as typeof withWorkbench,
          }),
        ).toBe(1);

        // --version works without connecting
        const capVer = createCapturedIO();
        expect(await runCli(["--version"], capVer.io, process.env)).toBe(0);
        expect(capVer.outLines[0]).toMatch(/^\d+\.\d+\.\d+/);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    });

    it("createL1WorkbenchClient forwards all semantic methods and hides arbitrary request()", async () => {
      const openEventsSpy = vi.fn().mockResolvedValue({});
      const ipc = {
        request: vi.fn(),
        hostStatus: vi.fn().mockResolvedValue({}),
        hostShutdown: vi.fn().mockResolvedValue({ stopping: true }),
        serviceRegister: vi.fn().mockResolvedValue({}),
        serviceList: vi.fn().mockResolvedValue({ services: [] }),
        serviceInspect: vi.fn().mockResolvedValue({}),
        serviceEnable: vi.fn().mockResolvedValue({}),
        serviceAuthorize: vi.fn().mockResolvedValue({}),
        serviceDisable: vi.fn().mockResolvedValue({}),
        serviceStart: vi.fn().mockResolvedValue({}),
        serviceStop: vi.fn().mockResolvedValue({}),
        serviceRestart: vi.fn().mockResolvedValue({}),
        serviceUpdate: vi.fn().mockResolvedValue({}),
        serviceRemove: vi.fn().mockResolvedValue({}),
        serviceResetFailed: vi.fn().mockResolvedValue({}),
        activityOpen: vi.fn().mockResolvedValue({}),
        activityList: vi.fn().mockResolvedValue({ activities: [] }),
        activityInspect: vi.fn().mockResolvedValue({}),
        activityAttach: vi.fn().mockResolvedValue({}),
        activityHeartbeat: vi.fn().mockResolvedValue({}),
        activityDetach: vi.fn().mockResolvedValue({}),
        activitySuspend: vi.fn().mockResolvedValue({}),
        activityKill: vi.fn().mockResolvedValue({}),
        activityRequest: vi.fn().mockResolvedValue({}),
        activityNotify: vi.fn().mockResolvedValue({}),
        activityLogs: vi.fn().mockResolvedValue({}),
        activityWait: vi.fn().mockResolvedValue({}),
        noteGet: vi.fn().mockResolvedValue({}),
        noteSet: vi.fn().mockResolvedValue({}),
        noteHistory: vi.fn().mockResolvedValue({ entries: [] }),
        trustInspect: vi.fn().mockResolvedValue({}),
        trustEvaluate: vi.fn().mockResolvedValue({}),
        trustList: vi.fn().mockResolvedValue({}),
        trustInstall: vi.fn().mockResolvedValue({}),
        trustApply: vi.fn().mockResolvedValue({}),
        content: {
          snapshot: vi.fn().mockResolvedValue({}),
          inspect: vi.fn().mockResolvedValue({}),
          list: vi.fn().mockResolvedValue({}),
          probe: vi.fn().mockResolvedValue({}),
          commit: vi.fn().mockResolvedValue({}),
        },
        uploadFile: vi.fn().mockResolvedValue({}),
        uploadCar: vi.fn().mockResolvedValue({}),
        downloadFile: vi.fn().mockResolvedValue({}),
        downloadCar: vi.fn().mockResolvedValue({}),
        openEvents: openEventsSpy,
      } as unknown as L1IpcClient;

      const wb = createL1WorkbenchClient(ipc);
      expect("request" in wb).toBe(false);

      await wb.hostStatus();
      await wb.hostShutdown();
      await wb.serviceRegister({ serviceId: "s", appCid: "c" });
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
      await wb.activityOpen({ appCid: "c" });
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
        text: "x",
        operationId: "op",
      });
      await wb.noteHistory("a");
      await wb.trustInspect();
      await wb.trustEvaluate({ appCid: "c" });
      await wb.trustList({
        appCid: "c",
        deviceId: null,
        after: null,
        limit: 1,
      });
      await wb.trustInstall({ roster: "j" });
      await wb.trustApply({ decision: "j" });
      await wb.content.snapshot();
      await wb.content.inspect({ target: { root: null, path: "/" } });
      await wb.content.list({
        target: { root: null, path: "/" },
        after: null,
        limit: 1,
      });
      await wb.content.probe({ cids: [] });
      await wb.content.commit({ expectedHead: null, changes: [] });
      await wb.uploadFile(Buffer.from("x"));
      await wb.uploadCar(Buffer.from("x"));
      await wb.downloadFile({ target: { root: null, path: "/" } });
      await wb.downloadCar({ target: { root: null, path: "/" } });
      await wb.openEvents({ topics: "*", sessions: "*" });
      expect(openEventsSpy).toHaveBeenCalledTimes(1);
    });

    it("returns HOST_NOT_RUNNING without creating directory when stateDir does not exist (ISS-021)", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-wb-absent-"));
      const absentDir = path.join(root, "never-created");
      try {
        await expect(
          withWorkbench({ kind: "local", stateDir: absentDir }, (c) =>
            c.hostStatus(),
          ),
        ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });
        expect(existsSync(absentDir)).toBe(false);

        // CLI host status --json, host stop --json, and fs ls --json all return HOST_NOT_RUNNING without creating stateDir
        for (const sub of [
          ["host", "status", "--json"],
          ["host", "stop", "--json"],
          ["fs", "ls", "/", "--json"],
        ]) {
          const { io, outLines } = createCapturedIO();
          const code = await runCli(["--state-dir", absentDir, ...sub], io, {});
          expect(code).toBe(1);
          const payload = JSON.parse(outLines.join("")) as {
            error: { code: string; details?: { nextCommand?: string } };
          };
          expect(payload.error.code).toBe("HOST_NOT_RUNNING");
          expect(payload.error.details?.nextCommand).toContain("host run");
          expect(payload.error.details?.nextCommand).toContain("--state-dir");
          expect(existsSync(absentDir)).toBe(false);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("defaults CLI trust list --limit to 16 and preserves explicit --limit (ISS-022)", async () => {
      const trustList = vi.fn().mockResolvedValue({ records: [], next: null });
      const { client } = makeFakeWorkbenchClient({ trustList });
      const io1 = createCapturedIO();
      const code1 = await runCli(
        ["--state-dir", "/tmp/s", "trust", "list", "bafyapp1", "--json"],
        io1.io,
        {},
        { workbenchClient: client },
      );
      expect(code1).toBe(0);
      expect(trustList).toHaveBeenLastCalledWith({
        appCid: "bafyapp1",
        deviceId: null,
        after: null,
        limit: 16,
      });

      const io2 = createCapturedIO();
      const code2 = await runCli(
        [
          "--state-dir",
          "/tmp/s",
          "trust",
          "list",
          "bafyapp1",
          "--limit",
          "5",
          "--device-id",
          "dev-1",
          "--after",
          "cur-1",
          "--json",
        ],
        io2.io,
        {},
        { workbenchClient: client },
      );
      expect(code2).toBe(0);
      expect(trustList).toHaveBeenLastCalledWith({
        appCid: "bafyapp1",
        deviceId: "dev-1",
        after: "cur-1",
        limit: 5,
      });
    });
  },
);
