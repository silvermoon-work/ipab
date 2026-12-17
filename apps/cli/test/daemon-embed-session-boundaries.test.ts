import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmbedKernelChannelHandler,
  EmbedSessionManager,
  type EmbedHostSessionRecord,
  type EmbedRegistryHost,
  type EmbedLimitsConfig,
} from "../src/daemon-embed-session.js";
import type {
  SessionBrowserSnapshot,
  SessionStateEvent,
} from "../src/daemon-session-registry.js";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import type { KernelChannelEndpoint } from "@ipab/app-protocol/protocol";
import { HostError } from "../src/host-error.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function fixture(limits?: Partial<EmbedLimitsConfig>) {
  const records = new Map<string, EmbedHostSessionRecord>();
  const listeners = new Map<string, (event: SessionStateEvent) => void>();
  const patch = (id: string, changes: Partial<EmbedHostSessionRecord>) => {
    records.set(id, { ...records.get(id)!, ...changes });
  };
  for (const sessionId of ["parent", "child"]) {
    records.set(sessionId, {
      sessionId,
      appCid: `${sessionId}-app`,
      mode: "open",
      origin: "daemon",
      status: "active",
      webUrl: null,
      readOnly: false,
      supportsOpenSave: true,
      dirty: false,
      sdkDirty: false,
      views: [{ uri: "ui://note", name: "Note" }],
      allTools: [
        {
          name: "save",
          description: "Save",
          inputSchema: {},
          visibility: ["app"],
        },
      ],
      embeddedViewports: new Map(),
      childEmbedIds: new Set(),
      ephemeralLifecycle: { kind: "managed" },
      eventSeq: 0,
    });
  }
  const host = {
    getStartupTimeoutMs: vi.fn(() => 15_000),
    retainEmbedSave: vi.fn<NonNullable<EmbedRegistryHost["retainEmbedSave"]>>(
      () => Promise.resolve(),
    ),
    getEmbedSessionRecord: vi.fn((id: string) => records.get(id) ?? null),
    getDaemonPort: vi.fn((): number | null => null),
    getConfiguredConsoleCid: vi.fn((): string | null => null),
    isConsoleSession: vi.fn(() => false),
    hasActiveSessionClients: vi.fn(() => false),
    matchesEmbedScope: vi.fn(() => true),
    getSessionBrowserSnapshot: vi.fn(
      (id: string): SessionBrowserSnapshot | null => {
        const rec = records.get(id);
        return rec
          ? {
              sessionId: id,
              mode: rec.mode,
              status: rec.status,
              target: null,
              bundleCid: null,
              appCid: rec.appCid,
              readOnly: rec.readOnly,
              confirmedCid: null,
              dirty: rec.dirty,
              pendingDraft: null,
              webUrl: rec.webUrl,
              viewUri: null,
              preferredViewUri: null,
              views: rec.views,
              updatedAt: "2026-12-14T00:00:00.000Z",
            }
          : null;
      },
    ),
    getSessionBrowserHostPath: vi.fn((): string | null => null),
    getPreferredViewUri: vi.fn((): string | null => null),
    resolveViewFramePath: vi.fn((): string | null => "/ui/r/app/index.html"),
    registerInlineAssetHtml: vi.fn(() =>
      Promise.resolve("/ui/r/app/index.html"),
    ),
    ensureSessionReady: vi.fn(() => Promise.resolve()),
    fetchViewHtml: vi.fn<EmbedRegistryHost["fetchViewHtml"]>(() =>
      Promise.resolve({
        sessionId: "child",
        webUrl: null,
        viewUri: "ui://note",
        mimeType: "text/html",
        html: "<html>Note</html>",
      }),
    ),
    callTool: vi.fn<EmbedRegistryHost["callTool"]>(() =>
      Promise.resolve({ result: { content: [] } }),
    ),
    readSessionResource: vi.fn<EmbedRegistryHost["readSessionResource"]>(() =>
      Promise.resolve({ contents: [] }),
    ),
    inspectSession: vi.fn(() => Promise.resolve({ tools: [], views: [] })),
    subscribeSessionEvents: vi.fn(
      (id: string, listener: (event: SessionStateEvent) => void) => {
        listeners.set(id, listener);
        return () => {
          listeners.delete(id);
        };
      },
    ),
    activateSessionForEmbed: vi.fn(() => Promise.resolve()),
    onEmbeddedViewportDetached: vi.fn(() => Promise.resolve()),
    setSessionEphemeralLifecycle: vi.fn<
      EmbedRegistryHost["setSessionEphemeralLifecycle"]
    >((id, ephemeralLifecycle) => {
      patch(id, { ephemeralLifecycle });
    }),
    resolveOpenTargetForEmbed: vi.fn<
      EmbedRegistryHost["resolveOpenTargetForEmbed"]
    >(() =>
      Promise.resolve({
        reuseKey: "note",
        kind: "cid",
        targetLabel: "note",
        normalizedTarget: "note",
        bundleCid: "note",
        appCid: "child-app",
        swarmUrl: null,
        openTarget: null,
      }),
    ),
    findReusableSessionForEmbed: vi.fn((): string | null => null),
    getInFlightOpenForEmbed: vi.fn<
      EmbedRegistryHost["getInFlightOpenForEmbed"]
    >(() => null),
    spawnOpenTargetForEmbed: vi.fn<
      EmbedRegistryHost["spawnOpenTargetForEmbed"]
    >(() => {
      patch("child", {
        ephemeralLifecycle: {
          kind: "ephemeral-active",
          ownerSessionId: "parent",
        },
      });
      return Promise.resolve("child");
    }),
    closeSessionForEmbed: vi.fn<EmbedRegistryHost["closeSessionForEmbed"]>(
      (id) => {
        patch(id, { status: "finished" });
        return Promise.resolve();
      },
    ),
    persistSessionState: vi.fn(() => Promise.resolve()),
  } satisfies EmbedRegistryHost;
  const manager = new EmbedSessionManager(host, limits);
  const attach = () =>
    manager.openEmbed(
      "parent",
      { kind: "session", sessionId: "child" },
      { kind: "privileged-console" },
    );
  const spawn = () =>
    manager.openEmbed(
      "parent",
      { kind: "target", target: "note" },
      { kind: "privileged-console" },
    );
  const emit = (changes: Partial<EmbedHostSessionRecord> = {}) => {
    const seq = records.get("child")!.eventSeq + 1;
    patch("child", { ...changes, eventSeq: seq });
    listeners.get("child")?.({
      sessionId: "child",
      eventSeq: seq,
      status: records.get("child")!.status,
      revision: 1,
      confirmedCid: null,
      dirty: false,
      pendingDraft: null,
      targetBaseCid: null,
      saved: false,
      outputCid: null,
      error: null,
      updatedAt: "2026-12-14T00:00:00.000Z",
    });
  };
  return { records, patch, host, manager, attach, spawn, emit };
}

afterEach(() => {
  vi.useRealTimers();
});

describe(
  "embedded session asynchronous boundaries",
  { tags: ["unit", "mock"] },
  () => {
    it("TC-17: serializes saves, retries only the original attachment and drains ownership references", async () => {
      const f = fixture();
      const a = await f.attach();
      const b = await f.attach();
      const cid = "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4";
      const barrier = deferred();
      f.host.callTool.mockResolvedValue({
        result: {
          content: [],
          structuredContent: { status: "saved", bundleCid: cid },
        },
      });
      f.host.retainEmbedSave.mockImplementationOnce(
        async (_parent, _child, _cid, _live, verified) => {
          verified();
          await barrier.promise;
          throw new Error("store unavailable");
        },
      );
      const save = (embedId: string) =>
        f.manager.handleEmbedRpc("parent", {
          embedId,
          payload: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "save" },
          },
        });
      const events = (embedId: string) =>
        f.manager.pollEmbedEvents("parent", { embedId, timeoutMs: 0 });
      const first = save(a.embedId);
      await vi.waitFor(() => {
        expect(f.host.retainEmbedSave).toHaveBeenCalledOnce();
      });
      const second = save(b.embedId);
      const drained = vi.fn();
      const done = f.manager.drainSaves("child").then(drained);
      expect(
        (await events(b.embedId)).snapshot.retainedBundleCid,
      ).toBeUndefined();
      expect(f.host.callTool).toHaveBeenCalledOnce();
      expect(drained).not.toHaveBeenCalled();
      barrier.resolve();
      expect((await first).payload).toMatchObject({
        error: { data: { errorCode: "EMBED_SAVE_FAILED" } },
      });
      expect((await second).payload).toHaveProperty("result");
      await done;
      expect(drained).toHaveBeenCalledOnce();
      await events(b.embedId);
      expect(f.host.retainEmbedSave).toHaveBeenCalledTimes(2);
      const retry = await events(a.embedId);
      expect(retry.snapshot.retainedBundleCid).toBe(cid);
      expect(retry.seq).toBeGreaterThan(0);
      expect((await events(a.embedId)).seq).toBe(retry.seq);
      expect(f.host.retainEmbedSave).toHaveBeenCalledTimes(3);
      expect(f.host.callTool).toHaveBeenCalledTimes(2);
    });

    it("TC-14: reserves before resolution, frees a cancelled slot and rejects a late registration", async () => {
      const f = fixture({ maxEmbedsPerParent: 1 });
      const gate = deferred();
      f.host.ensureSessionReady.mockReturnValueOnce(gate.promise);
      const scope = new AbortController();
      const opening = f.manager.openEmbed(
        "parent",
        { kind: "session", sessionId: "child" },
        { kind: "privileged-console" },
        scope.signal,
      );
      await expect(f.spawn()).rejects.toMatchObject({
        code: "EMBED_QUOTA_EXCEEDED",
      });
      expect(f.host.resolveOpenTargetForEmbed).not.toHaveBeenCalled();
      scope.abort();
      await expect(opening).rejects.toMatchObject({ code: "EMBED_REVOKED" });
      const next = await f.attach();
      gate.resolve();
      await f.manager.detachAllForParent("parent", { scope: scope.signal });
      expect(f.manager.getActiveAttachmentCount()).toBe(1);
      expect(f.manager.getAttachment(next.embedId)).toBeDefined();
    });
    it("supports JSON-RPC and legacy channel envelopes and isolates per-request failures", async () => {
      const f = fixture();
      let receive: (message: JsonRpcMessage) => void = () => {};
      let closeChannel: (reason?: string) => void = () => {};
      let closed = false;
      let deliver: (message: JsonRpcMessage) => void = () => {};
      const send = vi.fn((message: JsonRpcMessage) => {
        deliver(message);
        return Promise.resolve();
      });
      const endpoint: KernelChannelEndpoint = {
        channelId: "embed-channel",
        name: "ipab.embed/v1",
        get closed() {
          return closed;
        },
        send,
        onMessage: (listener) => {
          receive = listener;
          return () => {};
        },
        onClose: (listener) => {
          closeChannel = listener;
          return () => {};
        },
        close: () => {
          closed = true;
          closeChannel();
          return Promise.resolve();
        },
      };
      const handler = createEmbedKernelChannelHandler({
        manager: f.manager,
        callerSessionId: "parent",
        resolveTarget: async (spec) =>
          (await f.host.resolveOpenTargetForEmbed(spec))!,
      });
      await handler.onOpen(endpoint, {
        appCid: "parent-app",
        signal: new AbortController().signal,
      });
      const request = (message: JsonRpcMessage) => {
        const response = new Promise<JsonRpcMessage>((resolve) => {
          deliver = resolve;
        });
        receive(message);
        return response;
      };
      receive(null as unknown as JsonRpcMessage);
      expect(send).not.toHaveBeenCalled();
      expect(
        await request({
          jsonrpc: "2.0",
          id: "invalid-open",
          method: "open",
          params: null,
        }),
      ).toMatchObject({ error: { data: { errorCode: "VALIDATION_ERROR" } } });
      const opened = await request({
        jsonrpc: "2.0",
        id: "open",
        method: "open",
        params: { kind: "target", target: "note" },
      });
      expect(opened).toMatchObject({
        jsonrpc: "2.0",
        id: "open",
        result: { childSessionId: "child" },
      });
      const { embedId } = opened.result as { embedId: string };
      expect(
        await request({
          jsonrpc: "2.0",
          id: 2,
          method: "rpc",
          params: {
            embedId,
            payload: { jsonrpc: "2.0", id: 3, method: "tools/list" },
          },
        }),
      ).toMatchObject({
        result: { payload: { result: { tools: [{ name: "save" }] } } },
      });
      expect(
        await request({
          id: 4,
          op: "events",
          request: { embedId, afterSeq: 0, timeoutMs: 0 },
        }),
      ).toMatchObject({
        id: 4,
        ok: true,
        result: { snapshot: { sessionId: "child" } },
      });
      expect(
        await request({
          jsonrpc: "2.0",
          id: 5,
          method: "detach",
          params: { embedId, graceMs: 0 },
        }),
      ).toMatchObject({ result: { outcome: { kind: "closed" } } });
      expect(
        await request({
          jsonrpc: "2.0",
          id: 6,
          method: "events",
          params: { embedId },
        }),
      ).toMatchObject({
        error: { code: -32000, data: { errorCode: "EMBED_REVOKED" } },
      });
      expect(await request({ jsonrpc: "2.0", method: 7 })).toMatchObject({
        id: null,
        error: { data: { errorCode: "VALIDATION_ERROR", op: "" } },
      });
      expect(await request({ op: 7 })).toMatchObject({
        id: null,
        ok: false,
        error: { code: "VALIDATION_ERROR" },
      });
      f.patch("child", { status: "active" });
      for (const cause of [
        new Error("resolver unavailable"),
        "resolver unavailable",
      ]) {
        f.host.resolveOpenTargetForEmbed.mockRejectedValueOnce(cause);
        expect(
          await request({
            id: 8,
            op: "open",
            request: { kind: "target", target: "note" },
          }),
        ).toMatchObject({
          ok: false,
          error: { code: "OPERATION_FAILED", message: "resolver unavailable" },
        });
      }
      const next = await request({
        id: 9,
        op: "open",
        request: { kind: "target", target: "note" },
      });
      const nextEmbedId = (next.result as { embedId: string }).embedId;
      receive({
        id: 10,
        op: "events",
        request: { embedId: nextEmbedId, afterSeq: 0, timeoutMs: 1000 },
      });
      closed = true;
      closeChannel();
      await vi.waitFor(() => {
        expect(f.manager.getActiveAttachmentCount()).toBe(0);
      });
      expect(send.mock.calls.map(([m]) => m.id)).not.toContain(10);
    });

    it.each([
      "missing-parent",
      "missing-child",
      "finished-child",
      "headless-view",
      "unknown-view",
      "missing-frame",
    ] as const)(
      "rejects %s without registering a partial attachment",
      async (scenario) => {
        const f = fixture();
        if (scenario === "missing-parent") f.records.delete("parent");
        if (scenario === "missing-child") f.records.delete("child");
        if (scenario === "finished-child")
          f.patch("child", { status: "finished" });
        if (scenario === "headless-view") f.patch("child", { views: [] });
        if (scenario === "missing-frame")
          f.host.resolveViewFramePath.mockReturnValue(null);
        const viewUri =
          scenario === "unknown-view" ? "ui://missing" : "ui://note";
        await expect(
          f.manager.openEmbed(
            "parent",
            { kind: "session", sessionId: "child", viewUri },
            { kind: "privileged-console" },
          ),
        ).rejects.toBeInstanceOf(HostError);
        expect(f.manager.getActiveAttachmentCount()).toBe(0);
        expect(f.host.activateSessionForEmbed).not.toHaveBeenCalled();
      },
    );

    it.each(["deleted", "finished", "activation-failed"] as const)(
      "cleans up an attach when readiness changes to %s",
      async (scenario) => {
        const f = fixture();
        if (scenario === "activation-failed") {
          f.host.activateSessionForEmbed.mockRejectedValueOnce(
            new Error("cannot activate"),
          );
        } else {
          f.host.ensureSessionReady.mockImplementationOnce(() => {
            if (scenario === "deleted") f.records.delete("child");
            else f.patch("child", { status: "finished" });
            return Promise.resolve();
          });
        }
        await expect(f.attach()).rejects.toThrow();
        expect(f.manager.getActiveAttachmentCount()).toBe(0);
        expect(f.records.get("parent")!.childEmbedIds.size).toBe(0);
        expect(f.records.get("child")?.embeddedViewports.size ?? 0).toBe(0);
      },
    );

    it.each([
      "parent-during-auth",
      "parent-during-resolve",
      "parent-during-spawn",
      "missing-spawn",
    ] as const)(
      "does not leak an ephemeral child after %s",
      async (scenario) => {
        const f = fixture();
        if (scenario === "parent-during-resolve") {
          f.host.resolveOpenTargetForEmbed.mockImplementationOnce(() => {
            f.records.delete("parent");
            return Promise.resolve(null);
          });
        }
        if (
          scenario === "parent-during-spawn" ||
          scenario === "missing-spawn"
        ) {
          f.host.spawnOpenTargetForEmbed.mockImplementationOnce(() => {
            f.patch("child", {
              ephemeralLifecycle: {
                kind: "ephemeral-active",
                ownerSessionId: "parent",
              },
            });
            f.records.delete(scenario === "missing-spawn" ? "child" : "parent");
            return Promise.resolve("child");
          });
        }
        await expect(
          f.manager.openEmbed(
            "parent",
            { kind: "target", target: "note" },
            scenario === "parent-during-auth"
              ? {
                  kind: "scoped-app",
                  resolveTarget: async (spec) => {
                    f.records.delete("parent");
                    return (await f.host.resolveOpenTargetForEmbed(spec))!;
                  },
                }
              : { kind: "privileged-console" },
          ),
        ).rejects.toBeInstanceOf(HostError);
        expect(f.manager.getActiveAttachmentCount()).toBe(0);
        if (scenario === "parent-during-spawn") {
          expect(f.host.closeSessionForEmbed).toHaveBeenCalledWith(
            "child",
            "embed_parent_cleanup",
          );
        }
      },
    );

    it("falls back from stale reusable and in-flight sessions to a new child", async () => {
      const f = fixture();
      f.host.findReusableSessionForEmbed.mockReturnValue("gone");
      f.host.getInFlightOpenForEmbed.mockReturnValue({
        promise: Promise.resolve("also-gone"),
        ownerSessionId: null,
      });
      const handle = await f.spawn();
      expect(handle.childSessionId).toBe("child");
      expect(f.host.spawnOpenTargetForEmbed).toHaveBeenCalledOnce();
      expect(handle).toMatchObject({
        uiKind: "mcp-app",
        frameUrl: "/ui/r/app/index.html",
        webUrl: "/ui/sessions/child",
      });
      await f.manager.detachEmbed("parent", {
        embedId: handle.embedId,
        graceMs: 0,
      });
    });

    it("rejects a resolved Console app before spawning even when the target is indirect", async () => {
      const f = fixture();
      const configuredConsoleCid =
        "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui";
      f.host.getConfiguredConsoleCid.mockReturnValue(configuredConsoleCid);
      f.patch("parent", { appCid: configuredConsoleCid });
      f.host.resolveOpenTargetForEmbed.mockResolvedValueOnce({
        reuseKey: "console",
        kind: "cid",
        targetLabel: "console",
        normalizedTarget: "console",
        bundleCid: "console",
        appCid: configuredConsoleCid,
        swarmUrl: null,
        openTarget: null,
      });
      await expect(f.spawn()).rejects.toMatchObject({
        code: "EMBED_SELF_APP_FORBIDDEN",
      });
      expect(f.host.spawnOpenTargetForEmbed).not.toHaveBeenCalled();
    });

    it("bounds discrete events, reports view changes, and wakes a waiting poll on revocation", async () => {
      const f = fixture({ maxDiscreteEventsPerEmbed: 2 });
      const h = await f.attach();
      f.emit();
      f.emit({ views: [{ uri: "ui://new-view", name: "New" }] });
      const batch = await f.manager.pollEmbedEvents("parent", {
        embedId: h.embedId,
        afterSeq: 0,
        timeoutMs: 0,
      });
      expect(batch.events.map((e) => e.kind)).toEqual([
        "session-state",
        "views-changed",
      ]);
      expect(batch.events[1]).toMatchObject({ viewUris: ["ui://new-view"] });
      const pending = f.manager.pollEmbedEvents("parent", {
        embedId: h.embedId,
        afterSeq: batch.seq,
        timeoutMs: 1000,
      });
      const closer = vi.fn(() => {
        throw new Error("socket already closed");
      });
      f.manager.registerEmbedSseCloser(h.embedId, closer);
      f.manager.revokeAllForChild("child", "child-lost");
      expect((await pending).events).toContainEqual(
        expect.objectContaining({
          kind: "embed-revoked",
          reason: "child-lost",
        }),
      );
      expect(closer).toHaveBeenCalledOnce();
      expect(f.manager.getActiveAttachmentCount()).toBe(0);
    });

    it("returns current snapshots on caller abort and poll expiry without revoking the attachment", async () => {
      vi.useFakeTimers();
      const f = fixture();
      const h = await f.attach();
      const controller = new AbortController();
      controller.abort();
      expect(
        (
          await f.manager.pollEmbedEvents(
            "parent",
            {
              embedId: h.embedId,
              afterSeq: 0,
              timeoutMs: 1000,
            },
            controller.signal,
          )
        ).snapshot.sessionId,
      ).toBe("child");
      const pending = f.manager.pollEmbedEvents("parent", {
        embedId: h.embedId,
        afterSeq: 0,
        timeoutMs: 10,
      });
      await vi.advanceTimersByTimeAsync(10);
      expect((await pending).events).toEqual([]);
      const liveController = new AbortController();
      const cancelled = f.manager.pollEmbedEvents(
        "parent",
        {
          embedId: h.embedId,
          afterSeq: 0,
          timeoutMs: 1000,
        },
        liveController.signal,
      );
      liveController.abort();
      expect((await cancelled).seq).toBe(0);
      expect(f.manager.getAttachment(h.embedId)).toBeDefined();
      await f.manager.detachEmbed("parent", { embedId: h.embedId });
    });

    it.each(["rejected", "timed_out"] as const)(
      "preserves dirty ephemeral work when shutdown is %s without an app reason",
      async (outcome) => {
        const f = fixture();
        const h = await f.spawn();
        f.patch("child", { dirty: true, sdkDirty: true });
        f.host.closeSessionForEmbed.mockResolvedValueOnce({
          sessionId: "child",
          status: "active",
          saved: false,
          outputCid: null,
          negotiation: {
            outcome,
            decision: outcome === "rejected" ? "rejected" : "no_response",
            appReason: null,
            appCode: null,
            timeoutPhase:
              outcome === "timed_out" ? "negotiation_response" : null,
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
        });
        await expect(
          f.manager.detachEmbed("parent", {
            embedId: h.embedId,
            dirtyPolicy: "negotiate-close",
            graceMs: 0,
          }),
        ).resolves.toEqual({
          embedId: h.embedId,
          childSessionId: "child",
          outcome: {
            kind: "kept-dirty-detached",
            reason:
              outcome === "timed_out"
                ? "Embedded child session did not exit within shutdown grace period; kept running in background."
                : "Embedded child session rejected shutdown; kept running in background.",
          },
        });
        expect(f.records.get("child")!.ephemeralLifecycle.kind).toBe("managed");
        expect(f.records.get("child")!.status).toBe("active");
        expect(f.host.callTool).not.toHaveBeenCalled();
        expect(f.host.closeSessionForEmbed).toHaveBeenCalledWith(
          "child",
          "embed_parent_cleanup",
        );
        expect(f.host.onEmbeddedViewportDetached).toHaveBeenCalledWith("child");
        expect(f.host.persistSessionState).toHaveBeenCalledOnce();
      },
    );

    it("fails closed when a scoped token outlives its parent, child, or allowed nesting", async () => {
      for (const change of [
        "parent-lost",
        "child-lost",
        "parent-closed",
        "child-closed",
        "console-recursion",
        "ordinary-recursion",
      ] as const) {
        const f = fixture();
        const h = await f.attach();
        if (h.uiKind !== "mcp-app") throw new Error("Expected MCP view");
        const token = new URL(
          h.embedShellUrl,
          "http://127.0.0.1",
        ).searchParams.get("embedToken")!;
        expect(f.manager.verifyEmbedToken("child", token).ok).toBe(true);
        if (change === "parent-lost") f.records.delete("parent");
        if (change === "child-lost") f.records.delete("child");
        if (change === "parent-closed")
          f.patch("parent", { status: "finished" });
        if (change === "child-closed") f.patch("child", { status: "finished" });
        if (change === "console-recursion")
          f.host.isConsoleSession.mockReturnValue(true);
        if (change === "ordinary-recursion")
          f.patch("child", { appCid: "parent-app" });
        expect(f.manager.verifyEmbedToken("child", token)).toMatchObject({
          ok: false,
          code:
            change === "console-recursion" || change === "ordinary-recursion"
              ? "EMBED_NESTING_FORBIDDEN"
              : "EMBED_REVOKED",
        });
        f.manager.revokeAllForChild("child", "cleanup");
      }
      const f = fixture();
      for (const token of [null, undefined, "", " "]) {
        expect(f.manager.verifyEmbedToken("child", token).ok).toBe(false);
      }
      f.patch("parent", { appCid: null });
      f.patch("child", { views: [], appCid: null });
      const headless = await f.attach();
      expect(
        f.manager.verifyEmbedToken("child", "not-a-surface-token").ok,
      ).toBe(false);
      await expect(
        f.manager.handleEmbedRpc("parent", {
          embedId: headless.embedId,
          payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        }),
      ).rejects.toMatchObject({ code: "EMBED_FORBIDDEN" });
      await f.manager.detachEmbed("parent", { embedId: headless.embedId });
      f.manager.registerEmbedSseCloser(headless.embedId, () => {})();
    });

    it("preserves a token for deeper children with distinct App identities", async () => {
      const f = fixture();
      const h = await f.attach();
      if (h.uiKind !== "mcp-app") throw new Error("Expected MCP view");
      const token = new URL(
        h.embedShellUrl,
        "http://127.0.0.1",
      ).searchParams.get("embedToken")!;
      f.records.set("grandchild", {
        ...f.records.get("child")!,
        sessionId: "grandchild",
        appCid: "grandchild-app",
        childEmbedIds: new Set(),
        embeddedViewports: new Map(),
      });
      await f.manager.openEmbed(
        "child",
        { kind: "session", sessionId: "grandchild" },
        { kind: "privileged-console" },
      );
      expect(f.manager.verifyEmbedToken("child", token)).toMatchObject({
        ok: true,
      });
      await f.manager.detachAllForParent("child");
      await f.manager.detachAllForParent("parent");
    });

    it.each([
      "parent-lost",
      "parent-closed",
      "child-lost",
      "child-closed",
    ] as const)(
      "revalidates attachment registration after view loading races with %s",
      async (change) => {
        const f = fixture();
        const fetch = f.host.fetchViewHtml.getMockImplementation()!;
        f.host.fetchViewHtml.mockImplementationOnce(() => {
          if (change === "parent-lost") f.records.delete("parent");
          if (change === "parent-closed")
            f.patch("parent", { status: "finished" });
          if (change === "child-lost") f.records.delete("child");
          if (change === "child-closed")
            f.patch("child", { status: "finished" });
          return fetch("child");
        });
        await expect(f.attach()).rejects.toBeInstanceOf(HostError);
        expect(f.manager.getActiveAttachmentCount()).toBe(0);
      },
    );

    it("does not spawn twice when its own in-flight Open resolves to an available child", async () => {
      const f = fixture();
      f.host.getInFlightOpenForEmbed.mockReturnValue({
        promise: Promise.resolve("child"),
        ownerSessionId: "parent",
      });
      const handle = await f.spawn();
      expect(handle.attachMode).toBe("attach");
      expect(f.host.spawnOpenTargetForEmbed).not.toHaveBeenCalled();
      await f.manager.detachEmbed("parent", { embedId: handle.embedId });
      f.host.getInFlightOpenForEmbed.mockReturnValue({
        promise: Promise.resolve("child"),
        ownerSessionId: "other-parent",
      });
      const shared = await f.spawn();
      expect(f.records.get("child")!.ephemeralLifecycle.kind).toBe("managed");
      await f.manager.detachEmbed("parent", { embedId: shared.embedId });
      f.host.getInFlightOpenForEmbed.mockImplementationOnce(() => ({
        promise: Promise.resolve().then(() => {
          f.records.delete("parent");
          return "child";
        }),
        ownerSessionId: "parent",
      }));
      await expect(f.spawn()).rejects.toMatchObject({
        code: "SESSION_NOT_FOUND",
      });
    });

    it.each([
      "child-lost",
      "child-closed",
      "promoted",
      "other-owner",
      "external-client",
    ] as const)(
      "does not close ephemeral work after grace cleanup observes %s",
      async (change) => {
        vi.useFakeTimers();
        const f = fixture();
        const handle = await f.spawn();
        await f.manager.detachEmbed("parent", {
          embedId: handle.embedId,
          graceMs: 20,
        });
        if (change === "child-lost") f.records.delete("child");
        if (change === "child-closed") f.patch("child", { status: "finished" });
        if (change === "promoted")
          f.patch("child", { ephemeralLifecycle: { kind: "managed" } });
        if (change === "other-owner")
          f.patch("child", {
            ephemeralLifecycle: {
              kind: "ephemeral-active",
              ownerSessionId: "another-parent",
            },
          });
        if (change === "external-client")
          f.host.hasActiveSessionClients.mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(20);
        expect(f.host.closeSessionForEmbed).not.toHaveBeenCalled();
      },
    );

    it("stops forwarding RPC and reports a lost snapshot after a child disappears", async () => {
      const f = fixture();
      const h = await f.attach();
      f.records.delete("child");
      await expect(
        f.manager.handleEmbedRpc("parent", {
          embedId: h.embedId,
          payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        }),
      ).rejects.toMatchObject({ code: "EMBED_REVOKED" });
      await expect(
        f.manager.pollEmbedEvents("parent", {
          embedId: h.embedId,
          timeoutMs: 0,
        }),
      ).rejects.toMatchObject({ code: "EMBED_REVOKED" });
      expect(f.host.inspectSession).not.toHaveBeenCalled();
      expect(
        await f.manager.detachEmbed("parent", { embedId: h.embedId }),
      ).toMatchObject({ outcome: { kind: "detached" } });
    });

    it("wakes event polls on fresh state, but waits through older state until the child becomes terminal", async () => {
      const f = fixture();
      const h = await f.attach();
      const fresh = f.manager.pollEmbedEvents("parent", {
        embedId: h.embedId,
        afterSeq: 0,
        timeoutMs: 1000,
      });
      f.emit();
      expect((await fresh).seq).toBe(1);
      const controller = new AbortController();
      const future = f.manager.pollEmbedEvents(
        "parent",
        { embedId: h.embedId, afterSeq: 100, timeoutMs: 1000 },
        controller.signal,
      );
      f.emit();
      f.emit({ status: "finished" });
      expect((await future).snapshot.status).toBe("finished");
      await f.manager.detachEmbed("parent", { embedId: h.embedId });
    });

    it("promotes a directly attached ephemeral child owned by another parent and cleans up orphaned parent handles", async () => {
      const f = fixture();
      f.patch("parent", { appCid: " " });
      f.patch("child", {
        ephemeralLifecycle: {
          kind: "ephemeral-active",
          ownerSessionId: "other-parent",
        },
      });
      const h = await f.attach();
      expect(f.records.get("child")!.ephemeralLifecycle.kind).toBe("managed");
      f.records.delete("parent");
      await f.manager.detachAllForParent("parent");
      expect(f.manager.getAttachment(h.embedId)).toBeUndefined();
      expect(f.host.closeSessionForEmbed).not.toHaveBeenCalled();
    });

    it("resolves lazy view metadata and ignores legacy depth metadata", async () => {
      const f = fixture();
      f.host.resolveViewFramePath.mockReturnValueOnce(null);
      f.host.fetchViewHtml.mockResolvedValueOnce({
        sessionId: "child",
        webUrl: null,
        viewUri: "ui://note",
        mimeType: "text/html",
        html: "<html>Note</html>",
        meta: { ui: { prefersBorder: true } },
      });
      const h = await f.attach();
      expect(h).toMatchObject({ uiKind: "mcp-app", prefersBorder: true });
      await f.manager.detachEmbed("parent", { embedId: h.embedId });
      await expect(f.attach()).resolves.toMatchObject({ uiKind: "mcp-app" });
    });

    it("keeps duplicate view attachments independent when composing a shared child subtree", async () => {
      const f = fixture();
      const first = await f.attach();
      const second = await f.attach();
      f.records.set("outer", {
        ...f.records.get("parent")!,
        sessionId: "outer",
        appCid: "outer-app",
        childEmbedIds: new Set(),
        embeddedViewports: new Map(),
      });
      const outer = await f.manager.openEmbed(
        "outer",
        {
          kind: "session",
          sessionId: "parent",
        },
        { kind: "privileged-console" },
      );
      f.records.set("leaf", {
        ...f.records.get("child")!,
        sessionId: "leaf",
        appCid: "leaf-app",
        childEmbedIds: new Set(),
        embeddedViewports: new Map(),
      });
      const leaf = await f.manager.openEmbed(
        "child",
        {
          kind: "session",
          sessionId: "leaf",
        },
        { kind: "privileged-console" },
      );
      await f.manager.detachEmbed("parent", { embedId: first.embedId });
      expect(f.manager.getAttachment(second.embedId)).toBeDefined();
      expect(f.records.get("child")!.embeddedViewports.size).toBe(1);
      f.records.delete("outer");
      const leafToken =
        leaf.uiKind === "mcp-app"
          ? new URL(leaf.embedShellUrl, "http://127.0.0.1").searchParams.get(
              "embedToken",
            )
          : null;
      expect(f.manager.verifyEmbedToken("leaf", leafToken).ok).toBe(true);
      await f.manager.detachAllForParent("child");
      await f.manager.detachAllForParent("parent");
      await f.manager.detachAllForParent("outer");
      expect(f.manager.getAttachment(outer.embedId)).toBeUndefined();
    });

    it("TC-09/TC-10: layers target spawn timeout above initHandshakeTimeoutMs and distinguishes EMBED_INIT_TIMEOUT from EMBED_REVOKED", async () => {
      vi.useFakeTimers();
      const f = fixture({ initHandshakeTimeoutMs: 60 });
      f.host.getStartupTimeoutMs = vi.fn(() => 120);

      // 1. kind: "session" uses initHandshakeTimeoutMs (60ms) -> EMBED_INIT_TIMEOUT
      const sessionGate = deferred();
      f.host.ensureSessionReady.mockReturnValueOnce(sessionGate.promise);
      const sessionOpening = f.manager.openEmbed(
        "parent",
        { kind: "session", sessionId: "child" },
        { kind: "privileged-console" },
      );
      const sessionRejection = expect(sessionOpening).rejects.toMatchObject({
        code: "EMBED_INIT_TIMEOUT",
        details: { timeoutMs: 60, kind: "session" },
      });
      await vi.advanceTimersByTimeAsync(65);
      await sessionRejection;
      sessionGate.resolve();

      // 2. kind: "target" uses startupTimeoutMs + initHandshakeTimeoutMs (180ms),
      // so a 100ms cold spawn succeeds without tripping the 60ms initHandshakeTimeoutMs
      const targetGate = deferred();
      f.host.spawnOpenTargetForEmbed.mockImplementationOnce(async () => {
        await targetGate.promise;
        f.patch("child", {
          ephemeralLifecycle: {
            kind: "ephemeral-active",
            ownerSessionId: "parent",
          },
        });
        return "child";
      });
      const targetOpening = f.manager.openEmbed(
        "parent",
        { kind: "target", target: "note" },
        { kind: "privileged-console" },
      );
      await vi.advanceTimersByTimeAsync(100);
      targetGate.resolve();
      const opened = await targetOpening;
      expect(opened.childSessionId).toBe("child");
      await f.manager.detachEmbed("parent", { embedId: opened.embedId });

      // 3. Explicit spawnOpenTimeoutMs option overrides target budget and reports EMBED_INIT_TIMEOUT
      const customManager = new EmbedSessionManager(
        f.host,
        { initHandshakeTimeoutMs: 60 },
        { spawnOpenTimeoutMs: 90 },
      );
      const slowSpawn = deferred();
      let capturedSignal: AbortSignal | undefined;
      f.host.spawnOpenTargetForEmbed.mockImplementationOnce(
        async (_spec, _pre, _parent, sig) => {
          capturedSignal = sig;
          await slowSpawn.promise;
          return "child";
        },
      );
      const slowTarget = customManager.openEmbed(
        "parent",
        { kind: "target", target: "note" },
        { kind: "privileged-console" },
      );
      const slowRejection = expect(slowTarget).rejects.toMatchObject({
        code: "EMBED_INIT_TIMEOUT",
        details: { timeoutMs: 90, kind: "target" },
      });
      await vi.advanceTimersByTimeAsync(95);
      await slowRejection;
      expect(capturedSignal?.aborted).toBe(true);
      slowSpawn.resolve();

      // 4. Real scope revocation takes priority over timeout and returns EMBED_REVOKED
      const scope = new AbortController();
      const revokeGate = deferred();
      f.host.ensureSessionReady.mockReturnValueOnce(revokeGate.promise);
      const revokingOpen = f.manager.openEmbed(
        "parent",
        { kind: "session", sessionId: "child" },
        { kind: "privileged-console" },
        scope.signal,
      );
      scope.abort();
      await expect(revokingOpen).rejects.toMatchObject({
        code: "EMBED_REVOKED",
      });
      revokeGate.resolve();
    });

    it("TC-10/TC-11: surfaces EMBED_INIT_TIMEOUT over JSON-RPC channel, frees pending quota, and cleans up late orphan spawns", async () => {
      vi.useFakeTimers();
      const f = fixture({ maxEmbedsPerParent: 1, initHandshakeTimeoutMs: 50 });
      const manager = new EmbedSessionManager(
        f.host,
        { maxEmbedsPerParent: 1, initHandshakeTimeoutMs: 50 },
        { spawnOpenTimeoutMs: 50 },
      );
      const sent: JsonRpcMessage[] = [];
      let receive: (msg: JsonRpcMessage) => void = () => {};
      const endpoint: KernelChannelEndpoint = {
        channelId: "ch-timeout",
        name: "ipab.embed/v1",
        closed: false,
        send: vi.fn((msg: JsonRpcMessage) => {
          sent.push(msg);
          return Promise.resolve();
        }),
        onMessage: (listener) => {
          receive = listener;
          return () => {};
        },
        onClose: () => () => {},
        close: () => Promise.resolve(),
      };
      const lateSpawn = deferred();
      f.host.spawnOpenTargetForEmbed.mockImplementationOnce(async () => {
        await lateSpawn.promise;
        f.patch("child", {
          status: "active",
          ephemeralLifecycle: {
            kind: "ephemeral-active",
            ownerSessionId: "parent",
          },
        });
        return "child";
      });
      const handler = createEmbedKernelChannelHandler({
        manager,
        callerSessionId: "parent",
        resolveTarget: () =>
          Promise.resolve({
            reuseKey: "note",
            kind: "cid",
            targetLabel: "note",
            normalizedTarget: "note",
            bundleCid: "note",
            appCid: "child-app",
            swarmUrl: null,
            openTarget: null,
          }),
      });
      void handler.onOpen(endpoint, {
        appCid: "parent-app",
        signal: new AbortController().signal,
      });

      receive({
        jsonrpc: "2.0",
        id: 42,
        method: "open",
        params: { kind: "target", target: "note" },
      });
      await vi.advanceTimersByTimeAsync(55);
      await Promise.resolve();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        jsonrpc: "2.0",
        id: 42,
        error: {
          code: -32000,
          data: {
            errorCode: "EMBED_INIT_TIMEOUT",
            timeoutMs: 50,
            kind: "target",
          },
        },
      });

      // Late spawn completion cleans up orphan child automatically
      lateSpawn.resolve();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(f.host.closeSessionForEmbed).toHaveBeenCalledWith(
        "child",
        "embed_parent_cleanup",
      );

      // Pending quota slot was released so subsequent open succeeds
      f.patch("child", { status: "active" });
      f.host.spawnOpenTargetForEmbed.mockImplementationOnce(() => {
        f.patch("child", {
          ephemeralLifecycle: {
            kind: "ephemeral-active",
            ownerSessionId: "parent",
          },
        });
        return Promise.resolve("child");
      });
      receive({
        jsonrpc: "2.0",
        id: 43,
        method: "open",
        params: { kind: "target", target: "note" },
      });
      for (let i = 0; i < 12; i++) await Promise.resolve();
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({
        jsonrpc: "2.0",
        id: 43,
        result: { childSessionId: "child" },
      });
    });

    it("TC-11: does not cancel shared in-flight spawn when one coalesced parent times out while another parent is still waiting", async () => {
      vi.useFakeTimers();
      const f = fixture({ initHandshakeTimeoutMs: 50 });
      f.records.set("parent-b", {
        ...f.records.get("parent")!,
        sessionId: "parent-b",
        appCid: "parent-b-app",
        childEmbedIds: new Set(),
        embeddedViewports: new Map(),
      });
      const sharedGate = deferred();
      const sharedPromise = sharedGate.promise.then(() => {
        f.patch("child", {
          ephemeralLifecycle: {
            kind: "ephemeral-active",
            ownerSessionId: "parent",
          },
        });
        return "child";
      });
      let waiterCount = 0;
      let sharedAborted = false;
      const trackWaiter = (sig?: AbortSignal) => {
        waiterCount++;
        sig?.addEventListener(
          "abort",
          () => {
            waiterCount--;
            if (waiterCount <= 0) sharedAborted = true;
          },
          { once: true },
        );
      };
      f.host.spawnOpenTargetForEmbed.mockImplementationOnce(
        (_spec, _pre, _parent, sig) => {
          trackWaiter(sig);
          return sharedPromise;
        },
      );
      f.host.getInFlightOpenForEmbed
        .mockReturnValueOnce(null)
        .mockImplementationOnce((_key, sig) => {
          trackWaiter(sig);
          return { promise: sharedPromise, ownerSessionId: "parent" };
        });

      const sharedManager = new EmbedSessionManager(
        f.host,
        { initHandshakeTimeoutMs: 50 },
        { spawnOpenTimeoutMs: 50 },
      );
      // Parent A starts at t=0 (times out at t=50); Parent B joins at t=30 (times out at t=80)
      const openA = sharedManager.openEmbed(
        "parent",
        { kind: "target", target: "note" },
        { kind: "privileged-console" },
      );
      await vi.advanceTimersByTimeAsync(30);
      const openB = sharedManager.openEmbed(
        "parent-b",
        { kind: "target", target: "note" },
        { kind: "privileged-console" },
      );
      const rejectA = expect(openA).rejects.toMatchObject({
        code: "EMBED_INIT_TIMEOUT",
      });
      await vi.advanceTimersByTimeAsync(25);
      await rejectA;
      expect(sharedAborted).toBe(false);
      sharedGate.resolve();
      const handleB = await openB;
      expect(handleB.childSessionId).toBe("child");
      expect(f.host.closeSessionForEmbed).not.toHaveBeenCalled();
    });
  },
);
