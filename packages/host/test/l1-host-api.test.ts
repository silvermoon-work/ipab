import { Readable } from "node:stream";
import { bundleLimits, encodeSchema, parseBundleType } from "@ipab/bundle";
import {
  KernelApiError,
  KernelProtocolError,
  type KernelClient,
  type Target as KernelTarget,
} from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import {
  HostApiError,
  type HostCallContext,
  type Inspection,
} from "@ipab/host-client";
import {
  ActivityManagerError,
  type L1ActivityManager,
} from "../src/l1-activity-manager.js";
import {
  HandoffNoteError,
  type L1HandoffNoteService,
} from "../src/l1-handoff-note.js";
import { createL1HostApi } from "../src/l1-host-api.js";
import {
  ServiceManagerError,
  type L1ServiceManager,
} from "../src/l1-service-manager.js";
import { L1StoreError } from "../src/l1-store.js";

function makeCtx(signal?: AbortSignal): HostCallContext {
  return {
    source: "local",
    signal: signal ?? new AbortController().signal,
  };
}

function createDeps(overrides?: {
  isStopping?: () => boolean;
  getKernelClient?: () => KernelClient;
  getKernelSignal?: () => AbortSignal;
  getDeviceId?: () => string;
}) {
  const kernelClient = {
    endpoint: "mock://kernel",
    root: {
      inspect: vi.fn().mockResolvedValue({
        rootId: "main",
        expiresAt: null,
        headCid: "bafyhead1",
        cursor: "boot1:42",
      }),
    },
    kernel: {
      inspect: vi.fn().mockResolvedValue({
        headCid: "bafyhead1",
        cursor: "boot1:42",
        abiVersion: "1.0.0",
        implementation: { name: "ipab-kernel", version: "0.3.0" },
        deviceId: "dev-1",
      }),
    },
    content: {
      inspect: vi.fn().mockResolvedValue({
        rootCid: "bafyhead1",
        cid: "bafynode1",
        node: { kind: "file", size: "5" },
      }),
      list: vi.fn().mockResolvedValue({
        rootCid: "bafyhead1",
        cid: "bafyhead1",
        entries: [],
        next: null,
      }),
      probe: vi.fn().mockResolvedValue({
        states: ["complete", "missing"],
        protectedUntil: "2026-12-20T01:00:00Z",
      }),
      commit: vi.fn().mockResolvedValue({
        rootId: "main",
        previousHead: "bafyhead1",
        headCid: "bafyhead2",
        cursor: "boot1:43",
      }),
    },
    trust: {
      inspect: vi.fn().mockResolvedValue({
        root: "k1",
        generation: "1",
        epoch: "1",
        roster: null,
      }),
      evaluate: vi.fn().mockResolvedValue({
        trusted: true,
        epoch: "1",
        barrier: "b1",
      }),
      list: vi.fn().mockResolvedValue({
        epoch: "1",
        records: [],
        next: null,
        revision: "1",
      }),
      install: vi.fn().mockResolvedValue({
        root: "k1",
        generation: "2",
        epoch: "1",
        roster: "jws",
      }),
      apply: vi.fn().mockResolvedValue({ changed: true }),
    },
    uploadFile: vi.fn().mockResolvedValue({
      cid: "bafyfile",
      protectedUntil: "2026-12-20T01:00:00Z",
    }),
    uploadCar: vi.fn().mockResolvedValue({
      cid: "bafycar",
      protectedUntil: "2026-12-20T01:00:00Z",
    }),
    downloadFile: vi.fn().mockResolvedValue({
      status: 200,
      rootCid: "bafyhead1",
      nodeCid: "bafyfile",
      etag: '"bafyfile"',
      acceptRanges: "bytes",
      contentLength: 5,
      contentRange: null,
      stream: Readable.from([Buffer.from("hello")]),
    }),
    downloadCar: vi.fn().mockResolvedValue({
      rootCid: "bafyhead1",
      nodeCid: "bafycar",
      stream: Readable.from([Buffer.from("carbytes")]),
    }),
  } as unknown as KernelClient;

  const svcSpies = {
    register: vi.fn().mockReturnValue({ service: { serviceId: "s1" } }),
    list: vi.fn().mockReturnValue([]),
    inspect: vi.fn().mockReturnValue({ service: { serviceId: "s1" } }),
    enable: vi.fn().mockResolvedValue({ service: { serviceId: "s1" } }),
    authorize: vi.fn().mockResolvedValue({ service: { serviceId: "s1" } }),
    disable: vi.fn().mockResolvedValue({ service: { serviceId: "s1" } }),
    start: vi.fn().mockResolvedValue({ service: { serviceId: "s1" } }),
    stop: vi.fn().mockResolvedValue({ service: { serviceId: "s1" } }),
    restart: vi.fn().mockResolvedValue({ service: { serviceId: "s1" } }),
    update: vi.fn().mockReturnValue({ service: { serviceId: "s1" } }),
    remove: vi.fn().mockResolvedValue({ serviceId: "s1", removed: true }),
    resetFailed: vi.fn().mockReturnValue({ service: { serviceId: "s1" } }),
  };
  const serviceManager = svcSpies as unknown as L1ServiceManager;

  const actSpies = {
    open: vi
      .fn()
      .mockResolvedValue({ activityId: "a1", disposition: "created" }),
    list: vi.fn().mockReturnValue([]),
    inspect: vi.fn().mockReturnValue({ activity: { activityId: "a1" } }),
    attach: vi.fn().mockReturnValue({ attachmentId: "att1" }),
    heartbeat: vi.fn().mockReturnValue({ attachmentId: "att1" }),
    detach: vi.fn().mockReturnValue({
      attachmentId: "att1",
      activityId: "a1",
      remainingAttachments: 0,
    }),
    suspend: vi.fn().mockResolvedValue({ activity: { activityId: "a1" } }),
    kill: vi.fn().mockResolvedValue({ activity: { activityId: "a1" } }),
    request: vi.fn().mockResolvedValue({ data: "AQID" }),
    notify: vi.fn().mockResolvedValue(undefined),
    readLogs: vi.fn().mockResolvedValue({
      first: "0",
      next: "0",
      end: "0",
      data: "",
      cursor: "b:1",
    }),
  };
  const activityManager = actSpies as unknown as L1ActivityManager;

  const noteSpies = {
    get: vi.fn().mockReturnValue({ activityId: "a1", version: 1, text: "hi" }),
    set: vi.fn().mockReturnValue({
      note: { activityId: "a1", version: 2, text: "next" },
      idempotentReplay: false,
    }),
    history: vi.fn().mockReturnValue([{ version: 1, text: "hi" }]),
  };
  const handoffNote = noteSpies as unknown as L1HandoffNoteService;

  const requestShutdown = vi.fn();
  const openEventStream = vi.fn().mockResolvedValue({
    bytes: Readable.from([Buffer.from("event: events.checkpoint\n\n")]),
    cancel: vi.fn(),
  });
  const openCarWithRange = vi.fn().mockResolvedValue({
    rootCid: "bafyhead1",
    nodeCid: "bafycar",
    bytes: Readable.from([Buffer.from("car-range")]),
    cancel: vi.fn(),
  });

  const api = createL1HostApi({
    getStatus: () => ({
      stateDir: "/tmp/s",
      stateHash: "h1",
      endpoint: "mock://l1",
      workbenchRunId: "wb-1",
      deviceId: "dev-1",
      kernel: null,
      watchdog: {
        state: "healthy",
        stateDir: "/tmp/s",
        endpoint: "mock://kernel",
        pid: 123,
        info: null,
        restartCount: 0,
        shutdownFence: false,
      },
      trustUnavailable: false,
      shutdownFence: false,
      gateway: {
        enabled: false,
        state: "disabled",
        reason: null,
        listening: false,
      },
    }),
    requestShutdown,
    isStopping: overrides?.isStopping ?? (() => false),
    getKernelClient: overrides?.getKernelClient ?? (() => kernelClient),
    ...(overrides?.getKernelSignal
      ? { getKernelSignal: overrides.getKernelSignal }
      : {}),
    getDeviceId: overrides?.getDeviceId ?? (() => "dev-1"),
    serviceManager,
    activityManager,
    handoffNote,
    openEventStream,
    openCarWithRange,
  });

  return {
    api,
    kernelClient,
    svcSpies,
    actSpies,
    noteSpies,
    requestShutdown,
    openEventStream,
    openCarWithRange,
  };
}

describe("L1HostApi semantic layer (PC-01)", { tags: ["unit"] }, () => {
  it("cancels old-epoch work and rejects new L0 calls without blocking status or shutdown", async () => {
    let epoch = new AbortController();
    const { api, actSpies } = createDeps({
      getKernelSignal: () => epoch.signal,
    });
    const input = { activityId: "a1", payload: { data: "AQ==" } };
    const ctx = makeCtx();
    let enter!: (signal: AbortSignal) => void;
    const entered = new Promise<AbortSignal>((resolve) => {
      enter = resolve;
    });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    actSpies.notify.mockImplementationOnce(
      (
        _activityId: string,
        _payload: unknown,
        opts: { signal: AbortSignal },
      ) => {
        enter(opts.signal);
        return finished;
      },
    );
    const pending = api.activities.notify(input, ctx);
    const signal = await entered;
    epoch.abort();
    expect.soft(signal.aborted).toBe(true);
    finish();
    await expect.soft(pending).rejects.toMatchObject({ statusCode: 503 });
    await expect
      .soft(api.activities.notify(input, ctx))
      .rejects.toMatchObject({ statusCode: 503 });
    expect.soft(actSpies.notify).toHaveBeenCalledTimes(1);
    await expect(api.host.status(ctx)).resolves.toBeDefined();
    await expect(api.host.shutdown(ctx)).resolves.toEqual({ stopping: true });
    epoch = new AbortController();
    await expect(api.activities.notify(input, ctx)).resolves.toEqual({});
    expect.soft(actSpies.notify).toHaveBeenCalledTimes(2);
  });

  it("delegates host, services, activities, notes, trust, content, and events once per call", async () => {
    const {
      api,
      kernelClient,
      svcSpies,
      actSpies,
      noteSpies,
      requestShutdown,
      openEventStream,
      openCarWithRange,
    } = createDeps();
    const ctx = makeCtx();

    expect((await api.host.status(ctx)).deviceId).toBe("dev-1");
    expect(await api.host.shutdown(ctx)).toEqual({ stopping: true });
    expect(requestShutdown).toHaveBeenCalledTimes(1);

    // Services
    await api.services.register({ serviceId: "s1", appCid: "bafy" }, ctx);
    await api.services.list(ctx);
    await api.services.inspect("s1", ctx);
    await api.services.enable("s1", ctx);
    await api.services.authorize("s1", ctx);
    await api.services.disable("s1", ctx);
    await api.services.start("s1", ctx);
    await api.services.stop("s1", ctx);
    await api.services.restart("s1", ctx);
    await api.services.update("s1", { restartPolicy: "always" }, ctx);
    await api.services.remove("s1", ctx);
    await api.services.resetFailed("s1", ctx);
    expect(svcSpies.register).toHaveBeenCalledTimes(1);
    expect(svcSpies.authorize).toHaveBeenCalledTimes(1);

    // Activities
    await api.activities.open({ appCid: "bafy" }, ctx);
    await api.activities.list(ctx);
    await api.activities.inspect("a1", ctx);
    await expect(
      api.activities.attach({ activityId: "a1", participantId: "p1" }, ctx),
    ).rejects.toMatchObject({ code: "BROWSER_ONLY_ATTACH", statusCode: 400 });
    await expect(
      api.activities.heartbeat({ attachmentId: "att1" }, ctx),
    ).rejects.toMatchObject({ code: "BROWSER_ONLY_ATTACH", statusCode: 400 });
    await expect(api.activities.detach("att1", ctx)).rejects.toMatchObject({
      code: "BROWSER_ONLY_ATTACH",
      statusCode: 400,
    });
    await api.activities.suspend("a1", ctx);
    await api.activities.kill("a1", ctx);
    await api.activities.request(
      { activityId: "a1", payload: { data: "AQ==" } },
      ctx,
    );
    await api.activities.notify(
      { activityId: "a1", payload: { data: "AQ==" } },
      ctx,
    );
    await api.activities.logs(
      { activityId: "a1", offset: null, limit: 10 },
      ctx,
    );
    expect(actSpies.open).toHaveBeenCalledTimes(1);

    // Notes
    await api.notes.get("a1", ctx);
    await api.notes.set(
      {
        activityId: "a1",
        expectedVersion: 1,
        text: "next",
        operationId: "op1",
      },
      ctx,
    );
    await api.notes.history("a1", ctx);
    expect(noteSpies.set).toHaveBeenCalledTimes(1);

    // Trust defaults to bound deviceId, honors explicit deviceId
    await api.trust.inspect(ctx);
    await api.trust.evaluate({ appCid: "bafy" }, ctx);
    expect(kernelClient.trust.evaluate).toHaveBeenCalledWith(
      { appCid: "bafy", deviceId: "dev-1" },
      { signal: ctx.signal },
    );
    await api.trust.evaluate({ appCid: "bafy", deviceId: "dev-2" }, ctx);
    expect(kernelClient.trust.evaluate).toHaveBeenCalledWith(
      { appCid: "bafy", deviceId: "dev-2" },
      { signal: ctx.signal },
    );
    await api.trust.list(
      { appCid: "bafy", deviceId: null, after: null, limit: 10 },
      ctx,
    );
    await api.trust.install({ roster: "jws" }, ctx);
    await api.trust.apply({ decision: "jws" }, ctx);

    // Content
    expect(await api.content.snapshot(ctx)).toEqual({
      headCid: "bafyhead1",
      cursor: "boot1:42",
    });
    await api.content.inspect({ target: { root: null, path: "/" } }, ctx);
    await api.content.list(
      { target: { root: null, path: "/" }, after: null, limit: 10 },
      ctx,
    );
    await api.content.probe({ cids: ["c1", "c2"] }, ctx);
    expect(
      await api.content.commit({ expectedHead: null, changes: [] }, ctx),
    ).toEqual({
      previousHead: "bafyhead1",
      headCid: "bafyhead2",
      cursor: "boot1:43",
    });
    expect(vi.mocked(kernelClient.content.commit)).toHaveBeenCalledWith(
      { rootId: "main", expectedHead: null, changes: [] },
      { signal: ctx.signal },
    );
    expect(vi.mocked(kernelClient.content.inspect)).toHaveBeenCalledWith(
      { target: { rootId: "main", path: "/" } },
      { signal: ctx.signal },
    );

    // putFile / putCar with non-Readable AsyncIterable and Readable
    async function* gen() {
      await Promise.resolve();
      yield new Uint8Array([1, 2, 3]);
    }
    await api.content.putFile(gen(), ctx);
    await api.content.putCar(Readable.from([Buffer.from("car")]), ctx);

    // getFile / getCar + cancel idempotency
    const fileRead = await api.content.getFile(
      { root: null, path: "/a" },
      "bytes=0-3",
      ctx,
    );
    fileRead.cancel();
    fileRead.cancel();
    const carRead = await api.content.getCar({ root: null, path: "/a" }, ctx);
    carRead.cancel();
    carRead.cancel();
    await api.content.getCar({ root: null, path: "/a" }, ctx, "bytes=0-3");
    expect(openCarWithRange).toHaveBeenCalledTimes(1);

    // Events
    await api.openEvents({ topics: "*", sessions: "*" }, ctx);
    expect(openEventStream).toHaveBeenCalledTimes(1);
  });

  it("enforces shutdown fence, allows offline status/stop/notes when L0 is unreachable, and fetches fresh kernel client on recovery", async () => {
    let stopping = false;
    let currentDevice = "dev-1";
    let kernelDown = true;
    const client1 = {
      endpoint: "mock://k1",
      root: {
        inspect: vi.fn().mockResolvedValue({
          rootId: "main",
          expiresAt: null,
          headCid: "h1",
          cursor: "b1:1",
        }),
      },
    } as unknown as KernelClient;
    const client2 = {
      endpoint: "mock://k2",
      root: {
        inspect: vi.fn().mockResolvedValue({
          rootId: "main",
          expiresAt: null,
          headCid: "h2",
          cursor: "b2:1",
        }),
      },
    } as unknown as KernelClient;

    let activeClient = client1;
    const { api } = createDeps({
      isStopping: () => stopping,
      getDeviceId: () => currentDevice,
      getKernelClient: () => {
        if (kernelDown)
          throw new HostApiError("KERNEL_DOWN", "L0 unreachable", 503);
        return activeClient;
      },
    });
    const ctx = makeCtx();

    // While L0 is unreachable, status/shutdown/notes.get/notes.history still work
    expect((await api.host.status(ctx)).deviceId).toBe("dev-1");
    expect((await api.notes.get("a1", ctx)).text).toBe("hi");
    expect((await api.notes.history("a1", ctx)).entries).toHaveLength(1);
    await expect(api.content.snapshot(ctx)).rejects.toMatchObject({
      code: "KERNEL_DOWN",
      statusCode: 503,
    });

    // After recovery, fresh client is fetched per call
    kernelDown = false;
    expect(await api.content.snapshot(ctx)).toEqual({
      headCid: "h1",
      cursor: "b1:1",
    });
    activeClient = client2;
    currentDevice = "dev-2";
    expect(await api.content.snapshot(ctx)).toEqual({
      headCid: "h2",
      cursor: "b2:1",
    });

    // Shutdown fence rejects new work, still permits status/shutdown
    stopping = true;
    await expect(api.services.list(ctx)).rejects.toMatchObject({
      code: "HOST_STOPPING",
      statusCode: 503,
    });
    await expect(api.content.snapshot(ctx)).rejects.toMatchObject({
      code: "HOST_STOPPING",
      statusCode: 503,
    });
    expect((await api.host.status(ctx)).deviceId).toBe("dev-1");
    expect(await api.host.shutdown(ctx)).toEqual({ stopping: true });
  });

  it("preserves KernelApiError verbatim and maps domain/protocol/unknown errors accurately", async () => {
    const { api, kernelClient, svcSpies, actSpies, noteSpies } = createDeps();
    const ctx = makeCtx();

    const apiErr = new KernelApiError({
      code: "content.pathConflict",
      message: "path conflict",
      httpStatus: 409,
      detail: { kind: "path", index: 1, actual: null },
    });
    vi.mocked(kernelClient.content.commit).mockRejectedValueOnce(apiErr);
    await expect(
      api.content.commit({ expectedHead: null, changes: [] }, ctx),
    ).rejects.toBe(apiErr);

    vi.mocked(kernelClient.content.inspect).mockRejectedValueOnce(
      new KernelProtocolError("bad frame", 502),
    );
    await expect(
      api.content.inspect({ target: { root: null, path: "/" } }, ctx),
    ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

    svcSpies.inspect.mockImplementationOnce(() => {
      throw new ServiceManagerError("SERVICE_NOT_FOUND", "missing", {
        serviceId: "s1",
      });
    });
    await expect(api.services.inspect("s1", ctx)).rejects.toMatchObject({
      code: "SERVICE_NOT_FOUND",
      statusCode: 404,
      details: { serviceId: "s1" },
    });

    actSpies.inspect.mockImplementationOnce(() => {
      throw new ActivityManagerError("ACTIVITY_NOT_FOUND", "missing");
    });
    await expect(api.activities.inspect("a1", ctx)).rejects.toMatchObject({
      code: "ACTIVITY_NOT_FOUND",
      statusCode: 404,
    });

    noteSpies.set.mockImplementationOnce(() => {
      throw new HandoffNoteError("note_conflict", "stale", {
        currentVersion: 5,
        currentText: "existing",
      });
    });
    await expect(
      api.notes.set(
        {
          activityId: "a1",
          expectedVersion: 1,
          text: "x",
          operationId: "op",
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: "note_conflict",
      statusCode: 409,
      details: { currentVersion: 5 },
    });

    svcSpies.list.mockImplementationOnce(() => {
      throw new L1StoreError("NOT_FOUND", "row missing");
    });
    await expect(api.services.list(ctx)).rejects.toMatchObject({
      code: "NOT_FOUND",
      statusCode: 404,
    });

    svcSpies.list.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    await expect(api.services.list(ctx)).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      statusCode: 500,
    });
  });

  it("reconciles raw-leaf UnixFS v1 bundles reported as invalidManifest directories on content.inspect and content.list", async () => {
    const manifestYaml = [
      "version: 0",
      "title: Bug Example",
      "description: Raw-leaf bundle",
      "entry: index.md",
      "type: bug-type.json",
      "preview: preview.md",
      "",
    ].join("\n");
    const typeJson = JSON.stringify({
      contentType: "text/markdown",
      schema: {
        type: "object",
        properties: { severity: { type: "string" } },
      },
    });
    const bundleCid =
      "bafybeibundle000000000000000000000000000000000000000000001";
    const invalidDirCid =
      "bafybeiinvalid00000000000000000000000000000000000000000001";
    const plainDirCid =
      "bafybeiplaindir0000000000000000000000000000000000000000001";
    const manifestCid =
      "bafkreimanifest0000000000000000000000000000000000000000001";

    const inspectImpl = vi.fn(
      async (req: { target: KernelTarget }): Promise<Inspection> => {
        await Promise.resolve();
        const { cid, path } = req.target;
        const root = cid ?? null;
        if (
          (root === null && path === "/qa/bug") ||
          (root === bundleCid && path === "/")
        ) {
          return {
            rootCid: "bafyhead1",
            cid: bundleCid,
            node: {
              kind: "directory" as const,
              entries: "4",
              invalidManifest: true,
            },
          };
        }
        if (root === bundleCid && path === "/.bundle.yaml") {
          return {
            rootCid: bundleCid,
            cid: manifestCid,
            node: {
              kind: "block" as const,
              codec: "raw" as const,
              size: String(Buffer.byteLength(manifestYaml)),
            },
          };
        }
        if (root === bundleCid && path === "/index.md") {
          return {
            rootCid: bundleCid,
            cid: "bafkreientry",
            node: { kind: "block" as const, codec: "raw" as const, size: "12" },
          };
        }
        if (root === bundleCid && path === "/preview.md") {
          return {
            rootCid: bundleCid,
            cid: "bafkreipreview",
            node: { kind: "file" as const, size: "10" },
          };
        }
        if (root === bundleCid && path === "/bug-type.json") {
          return {
            rootCid: bundleCid,
            cid: "bafkreitype",
            node: {
              kind: "block" as const,
              codec: "raw" as const,
              size: String(Buffer.byteLength(typeJson)),
            },
          };
        }
        if (
          (root === null && path === "/qa/broken") ||
          (root === invalidDirCid && path === "/")
        ) {
          return {
            rootCid: "bafyhead1",
            cid: invalidDirCid,
            node: {
              kind: "directory" as const,
              entries: "1",
              invalidManifest: true,
            },
          };
        }
        if (root === invalidDirCid && path === "/.bundle.yaml") {
          return {
            rootCid: invalidDirCid,
            cid: "bafkrebad",
            node: {
              kind: "block" as const,
              codec: "raw" as const,
              size: "12",
            },
          };
        }
        if (root === plainDirCid && path === "/") {
          return {
            rootCid: plainDirCid,
            cid: plainDirCid,
            node: {
              kind: "directory" as const,
              entries: "0",
              invalidManifest: false,
            },
          };
        }
        throw new Error(`Unexpected inspect target: ${String(root)}:${path}`);
      },
    );

    const downloadFileImpl = vi.fn(async (req: { target: KernelTarget }) => {
      await Promise.resolve();
      const { cid, path } = req.target;
      const root = cid ?? null;
      let payload: string;
      if (root === bundleCid && path === "/.bundle.yaml") {
        payload = manifestYaml;
      } else if (root === bundleCid && path === "/bug-type.json") {
        payload = typeJson;
      } else if (root === invalidDirCid && path === "/.bundle.yaml") {
        payload = "not: valid: [";
      } else {
        throw new Error(`Unexpected download target: ${String(root)}:${path}`);
      }
      return {
        status: 200 as const,
        rootCid: root,
        nodeCid: "bafkrei",
        etag: '"etag"',
        acceptRanges: "bytes" as const,
        contentLength: BigInt(Buffer.byteLength(payload)),
        contentRange: null,
        stream: Readable.from([Buffer.from(payload, "utf8")]),
      };
    });

    const listImpl = vi.fn(async () => {
      await Promise.resolve();
      return {
        rootCid: "bafyhead1",
        cid: "bafyqadir",
        entries: [
          { name: "bug", kind: "directory" as const, cid: bundleCid },
          { name: "broken", kind: "directory" as const, cid: invalidDirCid },
          { name: "sub", kind: "directory" as const, cid: plainDirCid },
          { name: "readme.md", kind: "file" as const, cid: "bafkreireadme" },
        ],
        next: null,
      };
    });

    const kernelClient = {
      content: {
        inspect: inspectImpl,
        list: listImpl,
      },
      downloadFile: downloadFileImpl,
    } as unknown as KernelClient;

    const { api } = createDeps({
      getKernelClient: () => kernelClient,
    });

    const ctx = makeCtx();
    const expectedTid = (
      await encodeSchema(
        parseBundleType(
          Buffer.from(typeJson, "utf8"),
          bundleLimits.manifestBytes,
        ),
        {
          nodes: bundleLimits.nodes,
          depth: bundleLimits.validationDepth,
          jsonDepth: bundleLimits.jsonDepth,
          schemaBytes: bundleLimits.schemaBytes,
        },
      )
    ).cid
      .toV1()
      .toString();

    // Valid raw-leaf bundle is promoted to kind: "bundle" with exact canonical tid and manifest
    const inspected = await api.content.inspect(
      { target: { root: null, path: "/qa/bug" } },
      ctx,
    );
    expect(inspected.node.kind).toBe("bundle");
    if (inspected.node.kind === "bundle") {
      expect(inspected.node.entries).toBe("4");
      expect(inspected.node.manifestCid).toBe(manifestCid);
      expect(inspected.node.tid).toBe(expectedTid);
      expect(inspected.node.manifest).toEqual({
        title: "Bug Example",
        description: "Raw-leaf bundle",
        entry: "index.md",
        type: "bug-type.json",
        preview: "preview.md",
      });
    }

    // Genuinely broken manifest stays directory + invalidManifest: true
    const broken = await api.content.inspect(
      { target: { root: null, path: "/qa/broken" } },
      ctx,
    );
    expect(broken.node).toEqual({
      kind: "directory",
      entries: "1",
      invalidManifest: true,
    });

    // content.list reconciles valid raw-leaf bundle entries to kind: "bundle"
    const listed = await api.content.list(
      { target: { root: null, path: "/qa" }, after: null, limit: 10 },
      ctx,
    );
    expect(listed.entries).toEqual([
      { name: "bug", kind: "bundle", cid: bundleCid },
      { name: "broken", kind: "directory", cid: invalidDirCid },
      { name: "sub", kind: "directory", cid: plainDirCid },
      { name: "readme.md", kind: "file", cid: "bafkreireadme" },
    ]);

    // Unusable leaf metadata must not promote an incomplete candidate.
    const inspectLeaf = inspectImpl.getMockImplementation()!;
    const directoryNode = {
      kind: "directory" as const,
      entries: "0",
      invalidManifest: false,
    };
    const candidate = { target: { root: null, path: "/qa/bug" } };
    for (const [target, node] of [
      ["/.bundle.yaml", directoryNode],
      ["/.bundle.yaml", { kind: "file", size: "-1" }],
      [
        "/.bundle.yaml",
        { kind: "file", size: String(bundleLimits.manifestBytes + 1) },
      ],
      ["/index.md", directoryNode],
      ["/preview.md", directoryNode],
      ["/bug-type.json", directoryNode],
    ] as const) {
      inspectImpl.mockImplementation((request) =>
        request.target.path === target
          ? Promise.resolve({ rootCid: bundleCid, cid: "leaf", node })
          : inspectLeaf(request),
      );
      await expect(api.content.inspect(candidate, ctx)).resolves.toMatchObject({
        cid: bundleCid,
        node: { kind: "directory", invalidManifest: true },
      });
    }
    inspectImpl.mockImplementation(inspectLeaf);

    // Streaming bytes are bounded independently of reported leaf metadata.
    const downloadLeaf = downloadFileImpl.getMockImplementation()!;
    const oversized = Readable.from([
      " ".repeat(bundleLimits.manifestBytes + 1),
    ]);
    downloadFileImpl.mockImplementationOnce(async (request) => ({
      ...(await downloadLeaf(request)),
      stream: oversized,
    }));
    await expect(api.content.inspect(candidate, ctx)).resolves.toMatchObject({
      node: { kind: "directory", invalidManifest: true },
    });
    expect(oversized.destroyed).toBe(true);

    // A listing may outlive one of its referenced children, but must retain it.
    inspectImpl.mockImplementation((request) => {
      if (request.target.cid === bundleCid && request.target.path === "/")
        return Promise.reject(
          new KernelApiError({
            code: "content.notFound",
            message: "listing child disappeared",
            httpStatus: 404,
            detail: null,
          }),
        );
      return inspectLeaf(request);
    });
    await expect(
      api.content.list(
        { target: { root: null, path: "/qa" }, after: null, limit: 10 },
        ctx,
      ),
    ).resolves.toMatchObject({
      entries: [
        { name: "bug", kind: "directory", cid: bundleCid },
        ...listed.entries.slice(1),
      ],
    });
    inspectImpl.mockImplementation(inspectLeaf);

    // Caller abort is propagated instead of swallowed
    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    inspectImpl.mockImplementationOnce(() =>
      Promise.resolve({
        rootCid: "bafyhead1",
        cid: bundleCid,
        node: {
          kind: "directory" as const,
          entries: "4",
          invalidManifest: true,
        },
      }),
    );
    inspectImpl.mockRejectedValueOnce(aborted.signal.reason);
    await expect(
      api.content.inspect(
        { target: { root: null, path: "/qa/bug" } },
        { source: "local", signal: aborted.signal },
      ),
    ).rejects.toThrow("cancelled");
  });

  it("promotes valid raw-leaf bundles with >64 KiB commented manifest or >1 MiB whitespace-padded type using canonical TID", async () => {
    const baseManifest = [
      "version: 0",
      "title: Large Sources",
      "description: Commented manifest and padded type",
      "entry: index.md",
      "type: type.json",
      "",
    ].join("\n");
    const commentPad = `# ${"a".repeat(65_584 - Buffer.byteLength(baseManifest) - 3)}\n`;
    const largeManifestYaml = `${commentPad}${baseManifest}`;
    expect(Buffer.byteLength(largeManifestYaml)).toBeGreaterThanOrEqual(65_584);

    const compactTypeJson = JSON.stringify({
      contentType: "text/markdown",
      schema: {
        type: "object",
        properties: { severity: { type: "string" } },
      },
    });
    const paddedTypeJson = `${" ".repeat(1_048_607 - Buffer.byteLength(compactTypeJson))}${compactTypeJson}`;
    expect(Buffer.byteLength(paddedTypeJson)).toBeGreaterThanOrEqual(1_048_607);

    // Oversized encoded schema (> 1 MiB DAG-CBOR) must still downgrade to directory
    const oversizedSchemaJson = JSON.stringify({
      contentType: "text/markdown",
      schema: {
        type: "object",
        description: "x".repeat(bundleLimits.schemaBytes + 1024),
      },
    });

    const expectedTid = (
      await encodeSchema(
        parseBundleType(
          Buffer.from(compactTypeJson, "utf8"),
          bundleLimits.manifestBytes,
        ),
        {
          nodes: bundleLimits.nodes,
          depth: bundleLimits.validationDepth,
          jsonDepth: bundleLimits.jsonDepth,
          schemaBytes: bundleLimits.schemaBytes,
        },
      )
    ).cid
      .toV1()
      .toString();

    const filesByRoot: Record<string, Record<string, string>> = {
      bafybeilargemanifest: {
        "/.bundle.yaml": largeManifestYaml,
        "/index.md": "# ok\n",
        "/type.json": compactTypeJson,
      },
      bafybeilargetype: {
        "/.bundle.yaml": baseManifest,
        "/index.md": "# ok\n",
        "/type.json": paddedTypeJson,
      },
      bafybeioversizedschema: {
        "/.bundle.yaml": baseManifest,
        "/index.md": "# ok\n",
        "/type.json": oversizedSchemaJson,
      },
    };

    const inspectImpl = vi.fn(async (req: { target: KernelTarget }) => {
      await Promise.resolve();
      const { cid, path } = req.target;
      const root = cid ?? null;
      if (root === null && path.startsWith("/")) {
        const cid = path.slice(1);
        if (cid in filesByRoot) {
          return {
            rootCid: "bafyhead1",
            cid,
            node: {
              kind: "directory" as const,
              entries: 3,
              invalidManifest: true,
            },
          };
        }
      }
      if (root !== null && root in filesByRoot) {
        const payload = filesByRoot[root]?.[path];
        if (payload !== undefined) {
          return {
            rootCid: root,
            cid: `bafkrei${root.slice(-6)}${path.replace(/[^a-z]/g, "")}`,
            node: {
              kind: "block" as const,
              codec: "raw" as const,
              size: String(Buffer.byteLength(payload)),
            },
          };
        }
      }
      throw new KernelApiError({
        code: "content.notFound",
        message: `missing ${String(root)}:${path}`,
        httpStatus: 404,
        detail: null,
      });
    });

    const downloadFileImpl = vi.fn(async (req: { target: KernelTarget }) => {
      await Promise.resolve();
      const { cid, path } = req.target;
      const root = cid ?? null;
      const payload = root !== null ? filesByRoot[root]?.[path] : undefined;
      if (payload === undefined) {
        throw new KernelApiError({
          code: "content.notFound",
          message: `missing ${String(root)}:${path}`,
          httpStatus: 404,
          detail: null,
        });
      }
      return {
        status: 200 as const,
        rootCid: root,
        nodeCid: "bafkrei",
        etag: '"etag"',
        acceptRanges: "bytes" as const,
        contentLength: BigInt(Buffer.byteLength(payload)),
        contentRange: null,
        stream: Readable.from([Buffer.from(payload, "utf8")]),
      };
    });

    const kernelClient = {
      content: { inspect: inspectImpl },
      downloadFile: downloadFileImpl,
    } as unknown as KernelClient;

    const { api } = createDeps({ getKernelClient: () => kernelClient });
    const ctx = makeCtx();

    const largeManifestResult = await api.content.inspect(
      { target: { root: null, path: "/bafybeilargemanifest" } },
      ctx,
    );
    expect(largeManifestResult.node.kind).toBe("bundle");
    if (largeManifestResult.node.kind === "bundle") {
      expect(largeManifestResult.node.tid).toBe(expectedTid);
    }

    const largeTypeResult = await api.content.inspect(
      { target: { root: null, path: "/bafybeilargetype" } },
      ctx,
    );
    expect(largeTypeResult.node.kind).toBe("bundle");
    if (largeTypeResult.node.kind === "bundle") {
      expect(largeTypeResult.node.tid).toBe(expectedTid);
    }

    const oversizedSchemaResult = await api.content.inspect(
      { target: { root: null, path: "/bafybeioversizedschema" } },
      ctx,
    );
    expect(oversizedSchemaResult.node).toEqual({
      kind: "directory",
      entries: 3,
      invalidManifest: true,
    });
  });

  it("propagates operational I/O errors during inspect and list reconciliation while downgrading missing references", async () => {
    const bundleCid =
      "bafybeibundleio0000000000000000000000000000000000000000001";
    const missingRefCid =
      "bafybeimissing00000000000000000000000000000000000000000001";

    const makeResetError = () =>
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

    let downloadMode: "reset" | "stream-reset" | "storage-failure" = "reset";
    let listChildInspectError: Error | null = null;

    const inspectImpl = vi.fn(async (req: { target: KernelTarget }) => {
      await Promise.resolve();
      const { cid, path } = req.target;
      const root = cid ?? null;
      if (
        (root === null && path === "/qa/io") ||
        (root === bundleCid && path === "/")
      ) {
        if (root === bundleCid && listChildInspectError !== null) {
          throw listChildInspectError;
        }
        return {
          rootCid: "bafyhead1",
          cid: bundleCid,
          node: {
            kind: "directory" as const,
            entries: 3,
            invalidManifest: true,
          },
        };
      }
      if (root === bundleCid && path === "/.bundle.yaml") {
        return {
          rootCid: bundleCid,
          cid: "bafkreimanifest",
          node: {
            kind: "block" as const,
            codec: "raw" as const,
            size: "64",
          },
        };
      }
      if (
        (root === null && path === "/qa/missing") ||
        (root === missingRefCid && path === "/")
      ) {
        return {
          rootCid: "bafyhead1",
          cid: missingRefCid,
          node: {
            kind: "directory" as const,
            entries: 1,
            invalidManifest: true,
          },
        };
      }
      if (root === missingRefCid && path === "/.bundle.yaml") {
        throw new KernelApiError({
          code: "content.notFound",
          message: "manifest not found",
          httpStatus: 404,
          detail: null,
        });
      }
      throw new KernelApiError({
        code: "content.notFound",
        message: `unexpected ${String(root)}:${path}`,
        httpStatus: 404,
        detail: null,
      });
    });

    const downloadFileImpl = vi.fn(async () => {
      await Promise.resolve();
      if (downloadMode === "reset") {
        throw makeResetError();
      }
      if (downloadMode === "storage-failure") {
        throw new KernelApiError({
          code: "storage.failure",
          message: "disk I/O error",
          httpStatus: 500,
          detail: null,
        });
      }
      const failingStream = new Readable({
        read() {
          this.destroy(makeResetError());
        },
      });
      return {
        status: 200 as const,
        rootCid: bundleCid,
        nodeCid: "bafkreimanifest",
        etag: '"etag"',
        acceptRanges: "bytes" as const,
        contentLength: 64n,
        contentRange: null,
        stream: failingStream,
      };
    });

    const listImpl = vi.fn(async () => {
      await Promise.resolve();
      return {
        rootCid: "bafyhead1",
        cid: "bafyqadir",
        entries: [{ name: "io", kind: "directory" as const, cid: bundleCid }],
        next: null,
      };
    });

    const kernelClient = {
      content: { inspect: inspectImpl, list: listImpl },
      downloadFile: downloadFileImpl,
    } as unknown as KernelClient;

    const { api } = createDeps({ getKernelClient: () => kernelClient });
    const ctx = makeCtx();

    // Missing reference downgrades cleanly to directory
    const missingRef = await api.content.inspect(
      { target: { root: null, path: "/qa/missing" } },
      ctx,
    );
    expect(missingRef.node).toEqual({
      kind: "directory",
      entries: 1,
      invalidManifest: true,
    });

    // downloadFile ECONNRESET must reject in inspect and list
    downloadMode = "reset";
    await expect(
      api.content.inspect({ target: { root: null, path: "/qa/io" } }, ctx),
    ).rejects.toThrow("read ECONNRESET");
    await expect(
      api.content.list(
        { target: { root: null, path: "/qa" }, after: null, limit: 10 },
        ctx,
      ),
    ).rejects.toThrow("read ECONNRESET");

    // Mid-stream ECONNRESET must reject in inspect
    downloadMode = "stream-reset";
    await expect(
      api.content.inspect({ target: { root: null, path: "/qa/io" } }, ctx),
    ).rejects.toThrow("read ECONNRESET");

    // Operational KernelApiError (storage.failure) must reject verbatim in inspect and list
    downloadMode = "storage-failure";
    await expect(
      api.content.inspect({ target: { root: null, path: "/qa/io" } }, ctx),
    ).rejects.toMatchObject({
      name: "KernelApiError",
      code: "storage.failure",
    });
    await expect(
      api.content.list(
        { target: { root: null, path: "/qa" }, after: null, limit: 10 },
        ctx,
      ),
    ).rejects.toMatchObject({
      name: "KernelApiError",
      code: "storage.failure",
    });

    // Operational KernelProtocolError on child inspect during list must reject
    listChildInspectError = new KernelProtocolError("socket hung up");
    await expect(
      api.content.list(
        { target: { root: null, path: "/qa" }, after: null, limit: 10 },
        ctx,
      ),
    ).rejects.toBeInstanceOf(HostApiError);
  });
});
