import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import {
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IpabAbiError,
  type IpabChannel,
  type JsonRpcMessage,
  type ShutdownDecision,
  type ShutdownRequest,
  type ShutdownRequestHandler,
  type ShutdownRequestReason,
  type VfsNode,
} from "@ipab/app-sdk";
import { createIpabChannelTransport } from "@ipab/mcp-apps-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  defineEditor,
  defineViewer,
  runEditor,
  runViewer,
  type OpenHostContext,
  type OpenPendingDraft,
  type OpenSessionShutdownResult,
  type OpenShutdownNegotiationOutcome,
  type OpenShutdownRequestHandler,
} from "../src/index.js";
import type {
  OpenSessionShutdownResult as EditorShutdownResult,
  OpenShutdownRequestHandler as EditorShutdownHandler,
  ShutdownDecision as EditorShutdownDecision,
  ShutdownRequest as EditorShutdownRequest,
} from "../src/editor/index.js";
import type {
  OpenSessionShutdownResult as ViewerShutdownResult,
  OpenShutdownRequestHandler as ViewerShutdownHandler,
  ShutdownDecision as ViewerShutdownDecision,
  ShutdownRequest as ViewerShutdownRequest,
} from "../src/viewer/index.js";

const BUNDLE_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const DERIVED_CID_1 =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";
const TARGET_URI = "ipab://local/notes/a.note";

const noteModel = z.object({ text: z.string() }).strict();
const noteType = { contentType: "application/json" };

function createNoteEditor(options: { readonly failLoad?: boolean } = {}) {
  return defineEditor({
    name: "lifecycle-note",
    version: "1.0.0",
    model: noteModel,
    codecs: [
      {
        type: noteType,
        async load(bundle, ctx) {
          if (options.failLoad) {
            throw new Error("corrupt-bundle-load");
          }
          const reader = (
            await bundle.readFile(bundle.manifest.entry, ctx)
          ).getReader();
          try {
            const chunk = await reader.read();
            if (chunk.done) throw new Error("Missing entry");
            return JSON.parse(new TextDecoder().decode(chunk.value)) as {
              text: string;
            };
          } finally {
            reader.releaseLock();
          }
        },
        save: (model, { bundle }) => ({
          [bundle.manifest.entry]: new TextEncoder().encode(
            JSON.stringify(model),
          ),
        }),
      },
    ],
    operators: {
      set_text: {
        description: "Set text",
        input: z.object({ text: z.string() }).strict(),
        apply: (_prev, input) => ({ model: { text: input.text } }),
      },
    },
  });
}

function createChannelPair() {
  let closed = false;
  const serverListeners = new Set<(m: JsonRpcMessage) => void>();
  const pendingServerMessages: JsonRpcMessage[] = [];
  const clientListeners = new Set<(m: JsonRpcMessage) => void>();
  const serverCloseListeners = new Set<(reason?: string) => void>();
  const clientCloseListeners = new Set<(reason?: string) => void>();

  function closeBoth(reason?: string): Promise<void> {
    if (closed) return Promise.resolve();
    closed = true;
    for (const l of [...serverCloseListeners]) l(reason);
    for (const l of [...clientCloseListeners]) l(reason);
    return Promise.resolve();
  }

  const serverChannel: IpabChannel = {
    channelId: "ch-life",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    send(message) {
      if (closed) return Promise.reject(new Error("closed"));
      queueMicrotask(() => {
        if (closed) return;
        for (const l of [...clientListeners]) l(message);
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      serverListeners.add(listener);
      for (const message of pendingServerMessages.splice(0)) listener(message);
      return () => serverListeners.delete(listener);
    },
    onClose(listener) {
      serverCloseListeners.add(listener);
      return () => serverCloseListeners.delete(listener);
    },
    close: closeBoth,
  };

  const clientChannel: IpabChannel = {
    channelId: "ch-life",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    send(message) {
      if (closed) return Promise.reject(new Error("closed"));
      queueMicrotask(() => {
        if (closed) return;
        if (serverListeners.size === 0) {
          pendingServerMessages.push(message);
          return;
        }
        for (const l of [...serverListeners]) l(message);
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      clientListeners.add(listener);
      return () => clientListeners.delete(listener);
    },
    onClose(listener) {
      clientCloseListeners.add(listener);
      return () => clientCloseListeners.delete(listener);
    },
    close: closeBoth,
  };

  return { serverChannel, clientChannel };
}

function createHostFixture() {
  const bundles = new Map<string, Record<string, Uint8Array>>([
    [
      BUNDLE_CID,
      {
        ".bundle.yaml": new TextEncoder().encode(
          "title: Note\nentry: entry.json\ntype: type.json\n",
        ),
        "type.json": new TextEncoder().encode(JSON.stringify(noteType)),
        "entry.json": new TextEncoder().encode(
          JSON.stringify({ text: "initial" }),
        ),
      },
    ],
  ]);
  let targetCid = BUNDLE_CID;
  let onChannelOpened!: (clientChannel: IpabChannel) => void;
  const channelReady = new Promise<IpabChannel>((resolve) => {
    onChannelOpened = resolve;
  });

  const beginOpenSession = vi.fn(async () => {});
  const cancelOpenSession = vi.fn(async () => {});
  const submitBundleResult = vi.fn<OpenHostContext["submitBundleResult"]>(
    async () => {},
  );
  const saveOpenDraft = vi.fn(() =>
    Promise.resolve({
      status: "saved" as const,
      draftPath: "ipab://local/.ipab/drafts/swarms/local/notes/a.note",
    }),
  );

  const context: OpenHostContext = {
    abiVersion: 1,
    appCid: BUNDLE_CID,
    capabilities: new Set(["channels", "open-session"]),
    get(target, path): Promise<VfsNode> {
      const files = bundles.get(target);
      if (!files) return Promise.reject(new Error(`Missing target: ${target}`));
      if (path === undefined) {
        return Promise.resolve({
          type: "directory",
          cid: target,
          entries: Object.keys(files).map((name) => ({
            name,
            type: "file" as const,
            cid: target,
          })),
        });
      }
      const bytes = files[path];
      if (!bytes) return Promise.reject(new Error(`Missing file: ${path}`));
      return Promise.resolve({
        type: "file",
        cid: target,
        size: bytes.byteLength,
        content: ReadableStream.from([bytes]),
      });
    },
    put: vi.fn(() => Promise.resolve(BUNDLE_CID)),
    openChannel: vi.fn(() => {
      const pair = createChannelPair();
      onChannelOpened(pair.clientChannel);
      return Promise.resolve(pair.serverChannel);
    }),
    beginOpenSession,
    cancelOpenSession,
    deriveBundle: vi.fn(
      (
        inputCid: string,
        replacements: Readonly<Record<string, Uint8Array>>,
      ) => {
        const nextCid = DERIVED_CID_1;
        bundles.set(nextCid, { ...bundles.get(inputCid)!, ...replacements });
        return Promise.resolve(nextCid);
      },
    ),
    submitBundleResult,
    getOpenTarget: () =>
      Promise.resolve({
        uri: TARGET_URI,
        writable: true,
        baseCid: targetCid,
      }),
    saveOpenTarget: ({ cid, expectCid }) => {
      const previousCid = targetCid;
      targetCid = cid;
      return Promise.resolve({
        status: "saved" as const,
        uri: TARGET_URI,
        cid,
        previousCid: expectCid || previousCid,
      });
    },
    saveOpenDraft,
  };

  return {
    context,
    channelReady,
    beginOpenSession,
    cancelOpenSession,
    submitBundleResult,
    saveOpenDraft,
    getTargetCid: () => targetCid,
  };
}

describe(
  "TC-06: abnormal abort (AbortSignal / fatal load / unexpected channel close) and suspend",
  { tags: ["mock"] },
  () => {
    it("TC-06A: aborts cleanly on AbortSignal, calls cancelOpenSession without submitBundleResult, and preserves prior saved target", async () => {
      const host = createHostFixture();
      const abortController = new AbortController();
      const running = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: host.context,
        signal: abortController.signal,
      });

      const clientChannel = await host.channelReady;
      const client = new Client({ name: "abort-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(clientChannel));

      // Edit and save to target URI
      await client.callTool({
        name: "set_text",
        arguments: { text: "confirmed-on-target" },
      });
      await client.callTool({ name: "save", arguments: {} });
      expect(host.getTargetCid()).toBe(DERIVED_CID_1);

      // Make another unsaved edit, then abort
      await client.callTool({
        name: "set_text",
        arguments: { text: "unsaved-before-abort" },
      });
      abortController.abort();

      const outcome = await running;
      expect(outcome).toEqual({ status: "aborted" });
      expect(host.cancelOpenSession).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult).not.toHaveBeenCalled();
      // Target URI retains previously saved checkpoint
      expect(host.getTargetCid()).toBe(DERIVED_CID_1);
      await client.close();
    });

    it("TC-06B: calls cancelOpenSession and propagates error when Codec.load throws during startup", async () => {
      const host = createHostFixture();
      await expect(
        runEditor({
          editor: createNoteEditor({ failLoad: true }),
          bundleCid: BUNDLE_CID,
          context: host.context,
        }),
      ).rejects.toThrow("corrupt-bundle-load");

      expect(host.beginOpenSession).toHaveBeenCalledTimes(1);
      expect(host.cancelOpenSession).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult).not.toHaveBeenCalled();
    });

    it("TC-06B: treats unexpected channel disconnect as aborted (never implicit submit)", async () => {
      const host = createHostFixture();
      const running = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: host.context,
      });

      const clientChannel = await host.channelReady;
      await clientChannel.close("transport-dropped");

      const outcome = await running;
      expect(outcome).toEqual({ status: "aborted" });
      expect(host.cancelOpenSession).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult).not.toHaveBeenCalled();
    });

    it("supports host-initiated session_suspend over MCP: saves dirty draft and submits confirmedCid", async () => {
      const host = createHostFixture();
      const running = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: host.context,
      });

      const clientChannel = await host.channelReady;
      const client = new Client({ name: "suspend-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(clientChannel));

      await client.callTool({
        name: "set_text",
        arguments: { text: "dirty-for-suspend" },
      });
      const suspendRes = await client.callTool({
        name: "session_suspend",
        arguments: {},
      });
      expect(suspendRes.structuredContent).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
        revision: 1,
      });

      const outcome = await running;
      expect(outcome).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
        revision: 1,
      });
      expect(host.saveOpenDraft).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult.mock.calls[0]?.[0]).toBe(BUNDLE_CID);
      expect(host.cancelOpenSession).not.toHaveBeenCalled();
      await client.close();
    });

    it("rejects missing channels capability, unsupported ABI version, and pre-aborted signal", async () => {
      const host = createHostFixture();
      await expect(
        runEditor({
          editor: createNoteEditor(),
          bundleCid: BUNDLE_CID,
          context: {
            ...host.context,
            capabilities: new Set(["open-session"]),
          },
        }),
      ).rejects.toThrow("channels");

      await expect(
        runEditor({
          editor: createNoteEditor(),
          bundleCid: BUNDLE_CID,
          context: {
            ...host.context,
            abiVersion: 0,
          },
        }),
      ).rejects.toThrow("ABI version");

      await expect(
        runEditor({
          editor: createNoteEditor(),
          argv: [BUNDLE_CID, "--no-open"],
          context: host.context,
          signal: AbortSignal.abort(new Error("pre-aborted")),
        }),
      ).rejects.toThrow("pre-aborted");

      // Startup openChannel failure triggers cleanup & cancelOpenSession
      const hostFail = createHostFixture();
      await expect(
        runEditor({
          editor: createNoteEditor(),
          bundleCid: BUNDLE_CID,
          metadata: { source: "test" },
          context: {
            ...hostFail.context,
            openChannel: () => Promise.reject(new Error("channel-open-failed")),
          },
        }),
      ).rejects.toThrow("channel-open-failed");
      expect(hostFail.cancelOpenSession).toHaveBeenCalledTimes(1);
    });
  },
);

function createShutdownRequest(
  reason: ShutdownRequestReason,
  signal: AbortSignal,
): ShutdownRequest {
  return {
    requestId: `req-${reason}`,
    reason,
    graceMs: 3_000,
    requestedAt: "2026-12-14T15:30:00.000Z",
    signal,
  };
}

function createShutdownHostFixture(
  options: {
    readonly withSaveOpenDraft?: boolean;
    readonly pendingDraft?: OpenPendingDraft | null;
    readonly order?: string[];
    readonly withResponseFlushHook?: boolean;
  } = {},
) {
  const base = createHostFixture();
  const order = options.order ?? [];
  let registeredHandler: ShutdownRequestHandler | undefined;
  let onHandlerRegistered!: (handler: ShutdownRequestHandler) => void;
  const handlerReady = new Promise<ShutdownRequestHandler>((resolve) => {
    onHandlerRegistered = resolve;
  });
  const disposeShutdown = vi.fn(() => {
    order.push("shutdownHandler.dispose");
  });
  const clearOpenDraft = vi.fn(() => {
    order.push("clearOpenDraft");
    return Promise.resolve();
  });
  const saveOpenTarget = vi.fn<NonNullable<OpenHostContext["saveOpenTarget"]>>(
    async ({ cid, expectCid }) => {
      order.push("saveOpenTarget");
      return base.context.saveOpenTarget!({ cid, expectCid });
    },
  );
  const saveOpenDraft = vi.fn<NonNullable<OpenHostContext["saveOpenDraft"]>>(
    async () => {
      order.push("saveOpenDraft");
      return base.saveOpenDraft();
    },
  );
  const submitBundleResult = vi.fn<OpenHostContext["submitBundleResult"]>(
    async (cid, opts) => {
      order.push("submitBundleResult");
      return base.submitBundleResult(cid, opts);
    },
  );
  const reportOpenSession = vi.fn<
    NonNullable<OpenHostContext["reportOpenSession"]>
  >(async (report) => {
    const r = report as { readonly status?: string };
    if (r.status === "closed") {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push("drainReports");
    }
  });

  let resolveResponseFlush!: () => void;
  let responseFlushPromise = Promise.resolve();

  const startPendingResponseFlush = () => {
    responseFlushPromise = new Promise<void>((resolve) => {
      resolveResponseFlush = resolve;
    });
  };
  const completeResponseFlush = () => {
    order.push("responseFrameFlushed");
    resolveResponseFlush();
  };

  let trackedServerChannel: IpabChannel | undefined;
  const openChannel = vi.fn<OpenHostContext["openChannel"]>(
    async (name, openOpts) => {
      const ch = await base.context.openChannel(name, openOpts);
      const origClose = ch.close.bind(ch);
      const wrapped: IpabChannel = {
        get channelId() {
          return ch.channelId;
        },
        get name() {
          return ch.name;
        },
        get closed() {
          return ch.closed;
        },
        send: (msg) => ch.send(msg),
        onMessage: (listener) => ch.onMessage(listener),
        onClose: (listener) => ch.onClose(listener),
        close: async (reason) => {
          order.push("activeChannel.close");
          await origClose(reason);
        },
      };
      trackedServerChannel = wrapped;
      return wrapped;
    },
  );

  const context: OpenHostContext & {
    waitForShutdownResponseFlush?: () => Promise<void>;
  } = {
    ...base.context,
    capabilities: new Set([
      "channels",
      "open-session",
      IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
    ]),
    openChannel,
    submitBundleResult,
    reportOpenSession,
    saveOpenTarget,
    clearOpenDraft,
    ...(options.pendingDraft !== undefined
      ? { getOpenDraft: () => Promise.resolve(options.pendingDraft ?? null) }
      : {}),
    onShutdownRequest(handler) {
      registeredHandler = handler;
      onHandlerRegistered(handler);
      return disposeShutdown;
    },
    ...(options.withResponseFlushHook
      ? { waitForShutdownResponseFlush: () => responseFlushPromise }
      : {}),
  };

  if (options.withSaveOpenDraft === false) {
    delete context.saveOpenDraft;
  } else {
    context.saveOpenDraft = saveOpenDraft;
  }

  return {
    ...base,
    context,
    order,
    handlerReady,
    getRegisteredHandler: () => registeredHandler,
    getServerChannel: () => trackedServerChannel,
    disposeShutdown,
    clearOpenDraft,
    saveOpenTarget,
    saveOpenDraft,
    submitBundleResult,
    reportOpenSession,
    startPendingResponseFlush,
    completeResponseFlush,
  };
}

function createNoteViewer() {
  return defineViewer({
    name: "lifecycle-note-viewer",
    version: "1.0.0",
    model: noteModel,
    codecs: [
      {
        type: noteType,
        async load(bundle, ctx) {
          const reader = (
            await bundle.readFile(bundle.manifest.entry, ctx)
          ).getReader();
          try {
            const chunk = await reader.read();
            if (chunk.done) throw new Error("Missing entry");
            return JSON.parse(new TextDecoder().decode(chunk.value)) as {
              text: string;
            };
          } finally {
            reader.releaseLock();
          }
        },
      },
    ],
    queries: {
      read_text: {
        description: "Read text",
        input: z.object({}).strict(),
        execute: (m) => ({ content: [{ type: "text", text: m.text }] }),
      },
    },
  });
}

describe(
  "Shutdown negotiation lifecycle (TC-07, TC-08, TC-09, TC-11)",
  { tags: ["mock"] },
  () => {
    it("exports shutdown negotiation types across root, ./editor, and ./viewer subpaths", () => {
      expectTypeOf<EditorShutdownResult>().toEqualTypeOf<OpenSessionShutdownResult>();
      expectTypeOf<ViewerShutdownResult>().toEqualTypeOf<OpenSessionShutdownResult>();
      expectTypeOf<OpenShutdownNegotiationOutcome>().toEqualTypeOf<OpenSessionShutdownResult>();
      expectTypeOf<EditorShutdownHandler>().toEqualTypeOf<OpenShutdownRequestHandler>();
      expectTypeOf<ViewerShutdownHandler>().toEqualTypeOf<OpenShutdownRequestHandler>();
      expectTypeOf<EditorShutdownDecision>().toEqualTypeOf<ShutdownDecision>();
      expectTypeOf<ViewerShutdownDecision>().toEqualTypeOf<ShutdownDecision>();
      expectTypeOf<EditorShutdownRequest>().toEqualTypeOf<ShutdownRequest>();
      expectTypeOf<ViewerShutdownRequest>().toEqualTypeOf<ShutdownRequest>();
    });

    it("TC-07: cleanly negotiates shutdown for read-only Viewer and clean Editor while preserving pendingDraft", async () => {
      // 1. Read-only Viewer (user_close)
      const viewerHost = createShutdownHostFixture();
      const runningViewer = runViewer({
        viewer: createNoteViewer(),
        bundleCid: BUNDLE_CID,
        context: viewerHost.context,
      });
      const viewerHandler = await viewerHost.handlerReady;
      const viewerAc = new AbortController();
      const viewerDecision = await viewerHandler(
        createShutdownRequest("user_close", viewerAc.signal),
      );
      expect(viewerDecision).toMatchObject({
        accepted: true,
        code: "CLEAN_CLOSE",
      });
      if (!viewerDecision || !viewerDecision.accepted) {
        throw new Error("Expected accepted decision");
      }
      await viewerDecision.finalize?.();

      const viewerOutcome = await runningViewer;
      expect(viewerOutcome).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
      });
      expect(viewerHost.submitBundleResult).toHaveBeenCalledTimes(1);
      expect(viewerHost.submitBundleResult.mock.calls[0]?.[0]).toBe(BUNDLE_CID);
      expect(viewerHost.saveOpenDraft).not.toHaveBeenCalled();
      expect(viewerHost.clearOpenDraft).not.toHaveBeenCalled();
      expect(viewerHost.cancelOpenSession).not.toHaveBeenCalled();
      expect(viewerHost.disposeShutdown).toHaveBeenCalledTimes(1);

      // 2. Clean Editor after confirmed save() (idle_timeout)
      const editorHost = createShutdownHostFixture();
      const runningEditor = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: editorHost.context,
      });
      const clientCh = await editorHost.channelReady;
      const client = new Client({ name: "tc07-clean", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(clientCh));

      await client.callTool({
        name: "set_text",
        arguments: { text: "confirmed-v1" },
      });
      await client.callTool({ name: "save", arguments: {} });
      editorHost.saveOpenTarget.mockClear();

      const editorHandler = await editorHost.handlerReady;
      const editorAc = new AbortController();
      const editorDecision = await editorHandler(
        createShutdownRequest("idle_timeout", editorAc.signal),
      );
      expect(editorDecision).toMatchObject({
        accepted: true,
        code: "CLEAN_CLOSE",
      });
      if (!editorDecision || !editorDecision.accepted) {
        throw new Error("Expected accepted decision");
      }
      await editorDecision.finalize?.();

      const editorOutcome = await runningEditor;
      expect(editorOutcome).toEqual({
        status: "closed",
        bundleCid: DERIVED_CID_1,
        revision: 1,
      });
      expect(editorHost.submitBundleResult).toHaveBeenCalledTimes(1);
      expect(editorHost.submitBundleResult.mock.calls[0]?.[0]).toBe(
        DERIVED_CID_1,
      );
      expect(editorHost.saveOpenDraft).not.toHaveBeenCalled();
      expect(editorHost.saveOpenTarget).not.toHaveBeenCalled();
      expect(editorHost.clearOpenDraft).not.toHaveBeenCalled();
      expect(editorHost.cancelOpenSession).not.toHaveBeenCalled();
      expect(editorHost.disposeShutdown).toHaveBeenCalledTimes(1);
      await client.close();

      // 3. Clean Editor with unresolved pendingDraft -> clearOpenDraft strictly 0 calls
      const pendingHost = createShutdownHostFixture({
        pendingDraft: {
          baseCid: BUNDLE_CID,
          draftCid: DERIVED_CID_1,
          remoteCid: BUNDLE_CID,
          updatedAt: "2026-12-14T15:00:00.000Z",
        },
      });
      const runningPending = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: pendingHost.context,
      });
      const pendingHandler = await pendingHost.handlerReady;
      const pendingDecision = await pendingHandler(
        createShutdownRequest("user_close", new AbortController().signal),
      );
      expect(pendingDecision).toMatchObject({
        accepted: true,
        code: "CLEAN_CLOSE",
      });
      if (!pendingDecision || !pendingDecision.accepted) {
        throw new Error("Expected accepted decision");
      }
      await pendingDecision.finalize?.();

      const pendingOutcome = await runningPending;
      expect(pendingOutcome).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
        revision: 0,
      });
      expect(pendingHost.submitBundleResult).toHaveBeenCalledTimes(1);
      expect(pendingHost.submitBundleResult.mock.calls[0]?.[0]).toBe(
        BUNDLE_CID,
      );
      expect(pendingHost.clearOpenDraft).toHaveBeenCalledTimes(0);
    });

    it.each(["user_close", "daemon_shutdown", "embed_parent_cleanup"] as const)(
      "TC-08: dirty Editor hot-exits on %s with DRAFT_SUSPENDED and submits confirmedCid",
      async (reason) => {
        const host = createShutdownHostFixture();
        const running = runEditor({
          editor: createNoteEditor(),
          bundleCid: BUNDLE_CID,
          context: host.context,
        });
        const clientCh = await host.channelReady;
        const client = new Client({ name: `tc08-${reason}`, version: "1.0.0" });
        await client.connect(createIpabChannelTransport(clientCh));

        await client.callTool({
          name: "set_text",
          arguments: { text: `dirty-${reason}` },
        });

        const handler = await host.handlerReady;
        const ac = new AbortController();
        const decision = await handler(
          createShutdownRequest(reason, ac.signal),
        );
        expect(decision).toMatchObject({
          accepted: true,
          code: "DRAFT_SUSPENDED",
          reason:
            "存在未保存编辑，已暂存至本机恢复草稿并安全退出（未修改远端内容或确认输出）。",
        });
        if (!decision || !decision.accepted) {
          throw new Error("Expected accepted decision");
        }
        // Submit must not have been called before finalize()
        expect(host.submitBundleResult).not.toHaveBeenCalled();

        await decision.finalize?.();
        const outcome = await running;
        expect(outcome).toEqual({
          status: "closed",
          bundleCid: BUNDLE_CID,
          revision: 1,
        });
        expect(host.saveOpenDraft).toHaveBeenCalledTimes(1);
        expect(host.saveOpenDraft.mock.calls[0]?.[0]).toMatchObject({
          baseCid: BUNDLE_CID,
          draftCid: DERIVED_CID_1,
          revision: 1,
        });
        expect(host.submitBundleResult).toHaveBeenCalledTimes(1);
        expect(host.submitBundleResult.mock.calls[0]?.[0]).toBe(BUNDLE_CID);
        expect(host.submitBundleResult.mock.calls[0]?.[0]).not.toBe(
          DERIVED_CID_1,
        );
        expect(host.saveOpenTarget).toHaveBeenCalledTimes(0);
        expect(host.clearOpenDraft).toHaveBeenCalledTimes(0);
        expect(host.cancelOpenSession).not.toHaveBeenCalled();
        expect(host.disposeShutdown).toHaveBeenCalledTimes(1);
        await client.close();
      },
    );

    it("TC-09: rejects dirty Editor shutdown when saveOpenDraft/codec.save is missing or fails and keeps session open", async () => {
      // Scenario 1: saveOpenDraft is undefined
      const host1 = createShutdownHostFixture({ withSaveOpenDraft: false });
      const running1 = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: host1.context,
      });
      const ch1 = await host1.channelReady;
      const client1 = new Client({ name: "tc09-s1", version: "1.0.0" });
      await client1.connect(createIpabChannelTransport(ch1));
      await client1.callTool({
        name: "set_text",
        arguments: { text: "unsaved-1" },
      });

      const handler1 = await host1.handlerReady;
      const dec1 = await handler1(
        createShutdownRequest("user_close", new AbortController().signal),
      );
      expect(dec1).toEqual({
        accepted: false,
        code: "UNSAVED_CHANGES",
        reason:
          "存在未保存修改且当前运行环境不支持本机草稿暂存；请回到应用内显式保存或放弃修改后再关闭。",
      });
      expect(host1.submitBundleResult).toHaveBeenCalledTimes(0);

      // Session remains open and editable
      const editAfter1 = await client1.callTool({
        name: "set_text",
        arguments: { text: "still-editable-1" },
      });
      expect(editAfter1.isError).not.toBe(true);
      await client1.callTool({ name: "close", arguments: {} });
      await running1;
      await client1.close();

      // Scenario 2: codec.save becomes undefined
      const baseEditor = createNoteEditor();
      const baseCodec = baseEditor.codecs[0];
      const mutableCodec: (typeof baseEditor.codecs)[0] = {
        type: noteType,
        load: (bundle, ctx) => baseCodec.load(bundle, ctx),
        save: (model, ctx) => baseCodec.save!(model, ctx),
      };
      const mutableEditor = {
        ...baseEditor,
        codecs: [mutableCodec] as typeof baseEditor.codecs,
      };
      const host2 = createShutdownHostFixture();
      const running2 = runEditor({
        editor: mutableEditor,
        bundleCid: BUNDLE_CID,
        context: host2.context,
      });
      const ch2 = await host2.channelReady;
      const client2 = new Client({ name: "tc09-s2", version: "1.0.0" });
      await client2.connect(createIpabChannelTransport(ch2));
      await client2.callTool({
        name: "set_text",
        arguments: { text: "unsaved-2" },
      });
      Reflect.deleteProperty(mutableCodec, "save");

      const handler2 = await host2.handlerReady;
      const dec2 = await handler2(
        createShutdownRequest("user_close", new AbortController().signal),
      );
      expect(dec2).toEqual({
        accepted: false,
        code: "UNSAVED_CHANGES",
        reason:
          "存在未保存修改且当前运行环境不支持本机草稿暂存；请回到应用内显式保存或放弃修改后再关闭。",
      });
      expect(host2.submitBundleResult).toHaveBeenCalledTimes(0);
      await client2.callTool({ name: "close", arguments: {} });
      await running2;
      await client2.close();

      // Scenario 3: saveOpenDraft throws IpabAbiError("OPERATION_FAILED", "draftTarget is null")
      const host3 = createShutdownHostFixture();
      host3.saveOpenDraft.mockRejectedValueOnce(
        new IpabAbiError("OPERATION_FAILED", "draftTarget is null"),
      );
      const running3 = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: host3.context,
      });
      const ch3 = await host3.channelReady;
      const client3 = new Client({ name: "tc09-s3", version: "1.0.0" });
      await client3.connect(createIpabChannelTransport(ch3));
      await client3.callTool({
        name: "set_text",
        arguments: { text: "unsaved-3" },
      });

      const handler3 = await host3.handlerReady;
      const dec3 = await handler3(
        createShutdownRequest("user_close", new AbortController().signal),
      );
      expect(dec3).toMatchObject({
        accepted: false,
        code: "DRAFT_SAVE_FAILED",
      });
      if (!dec3 || dec3.accepted) throw new Error("Expected rejection");
      expect(dec3.reason).toContain("draftTarget is null");
      expect(host3.submitBundleResult).toHaveBeenCalledTimes(0);

      // Session remains open, dirty edits intact, further edits work
      const state3 = await client3.callTool({
        name: "session_state",
        arguments: {},
      });
      expect(state3.structuredContent).toMatchObject({
        model: { text: "unsaved-3" },
        meta: { status: "open", dirty: true },
      });
      const editAfter3 = await client3.callTool({
        name: "set_text",
        arguments: { text: "continued-3" },
      });
      expect(editAfter3.isError).not.toBe(true);
      await client3.callTool({ name: "close", arguments: {} });
      await running3;
      await client3.close();
    });

    it("TC-11: honors custom onShutdownRequest veto/hook, signal.aborted fences, and strict flush/teardown order", async () => {
      // Step 1: custom onShutdownRequest veto short-circuits Phase A with zero teardown
      const hostVeto = createShutdownHostFixture();
      const runningVeto = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: hostVeto.context,
        onShutdownRequest: (_req, session) => {
          expect(session.status).toBe("open");
          return {
            accepted: false,
            code: "USER_INTERACTION_REQUIRED",
            reason: "export dialog open",
          };
        },
      });
      const chVeto = await hostVeto.channelReady;
      const clientVeto = new Client({ name: "tc11-veto", version: "1.0.0" });
      await clientVeto.connect(createIpabChannelTransport(chVeto));
      await clientVeto.callTool({
        name: "set_text",
        arguments: { text: "dirty-veto" },
      });

      const vetoHandler = await hostVeto.handlerReady;
      const vetoDecision = await vetoHandler(
        createShutdownRequest("user_close", new AbortController().signal),
      );
      expect(vetoDecision).toEqual({
        accepted: false,
        code: "USER_INTERACTION_REQUIRED",
        reason: "export dialog open",
      });
      expect(hostVeto.saveOpenDraft).toHaveBeenCalledTimes(0);
      expect(hostVeto.submitBundleResult).toHaveBeenCalledTimes(0);
      expect(hostVeto.getServerChannel()?.closed).toBe(false);

      // Still serving normally
      const afterVeto = await clientVeto.callTool({
        name: "set_text",
        arguments: { text: "after-veto" },
      });
      expect(afterVeto.isError).not.toBe(true);
      await clientVeto.callTool({ name: "close", arguments: {} });
      await runningVeto;
      await clientVeto.close();

      // Step 2: signal.aborted fences (Subcase A: mid-saveOpenDraft; Subcase B: before finalize())
      const hostAbort = createShutdownHostFixture();
      const runningAbort = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: hostAbort.context,
      });
      const chAbort = await hostAbort.channelReady;
      const clientAbort = new Client({ name: "tc11-abort", version: "1.0.0" });
      await clientAbort.connect(createIpabChannelTransport(chAbort));
      await clientAbort.callTool({
        name: "set_text",
        arguments: { text: "dirty-abort" },
      });

      const abortHandler = await hostAbort.handlerReady;
      // Subcase A: abort right as saveOpenDraft completes
      const acA = new AbortController();
      hostAbort.saveOpenDraft.mockImplementationOnce(() => {
        acA.abort(new Error("Host cancelled shutdown"));
        return Promise.resolve({
          status: "saved",
          draftPath: "draft://cancelled",
        });
      });
      const decA = await abortHandler(
        createShutdownRequest("user_close", acA.signal),
      );
      expect(decA).toMatchObject({ accepted: false, code: "ABORTED" });
      expect(hostAbort.submitBundleResult).not.toHaveBeenCalled();
      expect(hostAbort.getServerChannel()?.closed).toBe(false);

      // Subcase B: abort BEFORE entering finalize()
      const acB = new AbortController();
      const decB = await abortHandler(
        createShutdownRequest("user_close", acB.signal),
      );
      expect(decB).toMatchObject({ accepted: true, code: "DRAFT_SUSPENDED" });
      if (!decB || !decB.accepted) throw new Error("Expected accepted");
      acB.abort(new Error("Host cancelled before finalize"));
      await decB.finalize?.();
      expect(hostAbort.submitBundleResult).not.toHaveBeenCalled();
      expect(hostAbort.getServerChannel()?.closed).toBe(false);

      // Still open and editable; also test editing between Phase A and Phase B re-stages draft!
      const stateAbort = await clientAbort.callTool({
        name: "session_state",
        arguments: {},
      });
      expect(stateAbort.structuredContent).toMatchObject({
        meta: { status: "open", dirty: true },
      });
      const decC = await abortHandler(
        createShutdownRequest("user_close", new AbortController().signal),
      );
      if (!decC || !decC.accepted) throw new Error("Expected accepted");
      await clientAbort.callTool({
        name: "set_text",
        arguments: { text: "edited-between-phases" },
      });
      await decC.finalize?.();
      const outcomeAbort = await runningAbort;
      expect(outcomeAbort).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
        revision: 2,
      });
      expect(hostAbort.submitBundleResult).toHaveBeenCalledTimes(1);
      await clientAbort.close();

      // Step 3: strict teardown & responseFrameFlushed ordering (with async response flush hook + custom finalize)
      const order: string[] = [];
      const hostOrder = createShutdownHostFixture({
        order,
        withResponseFlushHook: true,
      });
      const runningOrder = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: hostOrder.context,
        onShutdownRequest: () => ({
          accepted: true,
          finalize: () => {
            order.push("customFinalize");
          },
        }),
      });
      const chOrder = await hostOrder.channelReady;
      const clientOrder = new Client({ name: "tc11-order", version: "1.0.0" });
      await clientOrder.connect(createIpabChannelTransport(chOrder));
      await clientOrder.callTool({
        name: "set_text",
        arguments: { text: "dirty-order" },
      });

      const orderHandler = await hostOrder.handlerReady;
      const decOrder = await orderHandler(
        createShutdownRequest("user_close", new AbortController().signal),
      );
      expect(decOrder).toMatchObject({
        accepted: true,
        code: "DRAFT_SUSPENDED",
      });
      if (!decOrder || !decOrder.accepted) {
        throw new Error("Expected accepted");
      }

      // Simulate context.ts: Phase B finalize() -> port.send(responseFrame, cb)
      hostOrder.startPendingResponseFlush();
      await decOrder.finalize?.();
      await new Promise((resolve) => setTimeout(resolve, 15));
      // Channel must NOT close before responseFrameFlushed!
      expect(hostOrder.getServerChannel()?.closed).toBe(false);
      hostOrder.completeResponseFlush();

      const orderOutcome = await runningOrder;
      order.push("runEditor:resolved");

      expect(orderOutcome).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
        revision: 1,
      });
      expect(order).toEqual([
        "saveOpenDraft",
        "customFinalize",
        "submitBundleResult",
        "drainReports",
        "responseFrameFlushed",
        "activeChannel.close",
        "shutdownHandler.dispose",
        "runEditor:resolved",
      ]);
      await clientOrder.close();

      // Also verify microtask port.send flush order WITHOUT waitForShutdownResponseFlush hook
      const orderDefault: string[] = [];
      const hostDefault = createShutdownHostFixture({ order: orderDefault });
      const runningDefault = runViewer({
        viewer: createNoteViewer(),
        bundleCid: BUNDLE_CID,
        context: hostDefault.context,
        onShutdownRequest: () => undefined,
      });
      const defaultHandler = await hostDefault.handlerReady;
      const decDefault = await defaultHandler(
        createShutdownRequest("user_close", new AbortController().signal),
      );
      if (!decDefault || !decDefault.accepted) {
        throw new Error("Expected accepted");
      }
      await decDefault.finalize?.();
      // Immediately on next microtask (matching context.ts port.send):
      queueMicrotask(() => {
        orderDefault.push("responseFrameFlushed");
      });
      await runningDefault;
      expect(orderDefault.indexOf("submitBundleResult")).toBeLessThan(
        orderDefault.indexOf("drainReports"),
      );
      expect(orderDefault.indexOf("drainReports")).toBeLessThan(
        orderDefault.indexOf("responseFrameFlushed"),
      );
      expect(orderDefault.indexOf("responseFrameFlushed")).toBeLessThan(
        orderDefault.indexOf("activeChannel.close"),
      );
    });
  },
);
