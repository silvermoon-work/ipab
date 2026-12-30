import { KernelApiError, type KernelClient } from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import {
  ActivityManagerError,
  computeInstanceKey,
  L1ActivityManager,
} from "../src/l1-activity-manager.js";
import { L1Store } from "../src/l1-store.js";

function createMockActivityKernel(
  options: {
    startDelayMs?: number;
    trusted?: boolean;
    trustError?: Error;
    requestError?: Error;
  } = {},
) {
  let sessionSeq = 0;
  const started: { sessionId: string; appCid: string; argv: string[] }[] = [];
  const stopped: string[] = [];
  const killed: string[] = [];
  const notified: { sessionId: string; data: string }[] = [];

  const client: Pick<KernelClient, "session" | "trust"> = {
    trust: {
      inspect: vi.fn(),
      install: vi.fn(),
      apply: vi.fn(),
      list: vi.fn(),
      evaluate: vi.fn(() => {
        if (options.trustError) return Promise.reject(options.trustError);
        return Promise.resolve({
          trusted: options.trusted ?? true,
          epoch: "1",
          barrier: "bar-1",
        });
      }),
    },
    session: {
      inspect: vi.fn(),
      list: vi.fn(),
      start: vi.fn(async (req: { appCid: string; argv: readonly string[] }) => {
        if (options.startDelayMs) {
          await new Promise((r) => setTimeout(r, options.startDelayMs));
        }
        sessionSeq += 1;
        const sessionId = `act-sess-${String(sessionSeq)}`;
        started.push({
          sessionId,
          appCid: req.appCid,
          argv: [...req.argv],
        });
        return {
          cursor: `boot-1:${String(sessionSeq)}`,
          process: {
            sessionId,
            appCid: req.appCid,
            argv: [...req.argv],
            startedAt: "2026-12-20T00:00:00.000Z",
            state: { kind: "running" as const },
          },
        };
      }),
      stop: vi.fn((req: { sessionId: string }) => {
        stopped.push(req.sessionId);
        return Promise.resolve({
          cursor: "boot-1:50",
          process: {
            sessionId: req.sessionId,
            appCid: "bafyapp1",
            argv: [],
            startedAt: "2026-12-20T00:00:00.000Z",
            state: {
              kind: "exited" as const,
              endedAt: "2026-12-20T00:01:00.000Z",
              exit: { kind: "code" as const, code: 0 },
            },
          },
        });
      }),
      kill: vi.fn((req: { sessionId: string }) => {
        killed.push(req.sessionId);
        return Promise.resolve({
          cursor: "boot-1:51",
          process: {
            sessionId: req.sessionId,
            appCid: "bafyapp1",
            argv: [],
            startedAt: "2026-12-20T00:00:00.000Z",
            state: {
              kind: "exited" as const,
              endedAt: "2026-12-20T00:01:00.000Z",
              exit: { kind: "killed" as const },
            },
          },
        });
      }),
      request: vi.fn((req: { payload: { data: string } }) => {
        if (options.requestError) return Promise.reject(options.requestError);
        return Promise.resolve({ data: req.payload.data });
      }),
      notify: vi.fn((req: { sessionId: string; payload: { data: string } }) => {
        notified.push({ sessionId: req.sessionId, data: req.payload.data });
        return Promise.resolve({});
      }),
      readLogs: vi.fn(() =>
        Promise.resolve({
          first: "0",
          next: "5",
          end: "5",
          data: Buffer.from("hello", "utf8").toString("base64url"),
          cursor: "boot-1:52",
        }),
      ),
    },
  };

  return { client, started, stopped, killed, notified };
}

describe(
  "l1-activity-manager instance keys, coalescing, leases, LRU eviction, and single 5s exit",
  { tags: ["mock"] },
  () => {
    it("computes deterministic instance keys and rejects singleton + forceNew", async () => {
      expect(
        computeInstanceKey({
          workspaceHash: "ws1",
          mode: "singleton",
          stableAppIdentity: "app-a",
        }),
      ).toBe("singleton:ws1:app-a");
      expect(
        computeInstanceKey({
          workspaceHash: "ws1",
          mode: "target",
          stableAppIdentity: "app-a",
          canonicalTargetIdentity: "/docs/a.md",
        }),
      ).toBe("target:ws1:app-a:/docs/a.md");

      const store = new L1Store(":memory:");
      const mock = createMockActivityKernel();
      const mgr = new L1ActivityManager({
        store,
        client: mock.client,
        workspaceHash: "ws1",
        deviceId: "dev-1",
      });
      try {
        await expect(
          mgr.open({ appCid: "bafyapp1", singleton: true, forceNew: true }),
        ).rejects.toMatchObject({
          code: "SINGLETON_FORCE_NEW_REJECTED",
        });
        await expect(mgr.open({ appCid: "   " })).rejects.toMatchObject({
          code: "INVALID_INPUT",
        });
      } finally {
        store.close();
      }
    });

    it("coalesces concurrent open calls on the same target key and supports reuse/resume/independent", async () => {
      const store = new L1Store(":memory:");
      store.bindWorkspace({
        stateHash: "ws1",
        deviceId: "dev-1",
        workbenchRunId: "wb-1",
        kernelBoot: "boot-1",
      });

      const mock = createMockActivityKernel({ startDelayMs: 30 });
      const mgr = new L1ActivityManager({
        store,
        client: mock.client,
        workspaceHash: "ws1",
        deviceId: "dev-1",
      });

      try {
        // Two concurrent opens on the same target coalesce into ONE session.start
        const [r1, r2] = await Promise.all([
          mgr.open({
            appCid: "bafyapp1",
            targetId: "/docs/spec.md",
            participantId: "p1",
          }),
          mgr.open({
            appCid: "bafyapp1",
            targetId: "/docs/spec.md",
            participantId: "p2",
          }),
        ]);
        expect(mock.started).toHaveLength(1);
        expect(r1.activityId).toBe(r2.activityId);
        expect(r1.sessionId).toBe("act-sess-1");
        // open() never creates an implicit attachment; attachment is browser-only
        expect(r1.attachmentId).toBeNull();
        expect(r2.attachmentId).toBeNull();
        expect([r1.disposition, r2.disposition].sort()).toEqual([
          "created",
          "reused",
        ]);
        expect(mgr.inspect(r1.activityId).activity.linkState).toBe("detached");
        expect(
          mgr.inspect(r1.activityId).activity.detachedSince,
        ).not.toBeNull();

        // Sequential open reuses running session
        const r3 = await mgr.open({
          appCid: "bafyapp1",
          targetId: "/docs/spec.md",
          participantId: "p3",
        });
        expect(r3.disposition).toBe("reused");
        expect(r3.activityId).toBe(r1.activityId);
        expect(mock.started).toHaveLength(1);

        // Explicit suspend uses L0 session.stop (single 5s window), seals old activityId terminally
        await mgr.suspend(r1.activityId);
        expect(mock.stopped).toEqual(["act-sess-1"]);
        expect(mgr.inspect(r1.activityId).activity.lifecycle).toBe("stopped");
        expect(store.getActivityTerminalEvent(r1.activityId)?.reason).toBe(
          "suspended",
        );

        // Re-opening the same target allocates a NEW activityId (immutable terminal activityId)
        const reopened = await mgr.open({
          appCid: "bafyapp1",
          targetId: "/docs/spec.md",
          participantId: "p4",
        });
        expect(reopened.disposition).toBe("created");
        expect(reopened.activityId).not.toBe(r1.activityId);
        expect(reopened.sessionId).toBe("act-sess-2");

        // Independent multi-instance via forceNew creates a separate activityId
        const indep = await mgr.open({
          appCid: "bafyapp1",
          targetId: "/docs/spec.md",
          forceNew: true,
          participantId: "p5",
        });
        expect(indep.disposition).toBe("created");
        expect(indep.activityId).not.toBe(reopened.activityId);
      } finally {
        store.close();
      }
    });

    it("manages independent participant leases, expiry pruning, and background LRU eviction with tie-breaking", async () => {
      let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
      const store = new L1Store(":memory:", {
        now: () => new Date(nowMs).toISOString(),
      });
      store.bindWorkspace({
        stateHash: "ws1",
        deviceId: "dev-1",
        workbenchRunId: "wb-1",
        kernelBoot: "boot-1",
      });

      const mock = createMockActivityKernel();
      const mgr = new L1ActivityManager({
        store,
        client: mock.client,
        workspaceHash: "ws1",
        deviceId: "dev-1",
        leaseTtlMs: 45_000,
        maxBackgroundActivities: 2,
        backgroundIdleTtlMs: 30 * 60 * 1_000,
        maxConcurrentEvictions: 2,
        now: () => nowMs,
      });

      try {
        // Open 3 independent activities (all start detached with detachedSince)
        const a1 = await mgr.open({
          appCid: "bafyapp1",
          forceNew: true,
          participantId: "u1",
        });
        nowMs += 1_000;
        const a2 = await mgr.open({
          appCid: "bafyapp1",
          forceNew: true,
          participantId: "u2",
        });
        nowMs += 1_000;
        const a3 = await mgr.open({
          appCid: "bafyapp1",
          forceNew: true,
          participantId: "u3",
        });

        // Explicitly attach two participants to a1; detaching first keeps a1 attached
        const a1First = mgr.attach(a1.activityId, "u1");
        const a1Second = mgr.attach(a1.activityId, "u1-second");
        const detach1 = mgr.detach(a1First.attachmentId);
        expect(detach1.remainingAttachments).toBe(1);
        expect(mgr.inspect(a1.activityId).activity.linkState).toBe("attached");
        expect(mgr.inspect(a1.activityId).activity.detachedSince).toBeNull();

        // Heartbeat extends lease
        nowMs += 15_000;
        const hb = mgr.heartbeat(a1Second.attachmentId);
        expect(Date.parse(hb.expiresAt)).toBe(nowMs + 45_000);

        // Detaching last participant transitions to detached/idle and stamps detachedSince
        const detach2 = mgr.detach(a1Second.attachmentId);
        expect(detach2.remainingAttachments).toBe(0);
        expect(mgr.inspect(a1.activityId).activity.linkState).toBe("detached");
        expect(mgr.inspect(a1.activityId).activity.lifecycle).toBe("idle");
        expect(mgr.inspect(a1.activityId).activity.detachedSince).toBe(
          new Date(nowMs).toISOString(),
        );

        // Also attach a2 & a3 and let their leases expire (> 45s)
        mgr.attach(a2.activityId, "u2");
        nowMs += 1_000;
        mgr.attach(a3.activityId, "u3");
        nowMs += 50_000;
        const pruned = mgr.pruneExpiredLeases();
        expect(pruned.prunedCount).toBeGreaterThanOrEqual(2);
        expect(pruned.detachedActivityIds).toContain(a2.activityId);
        expect(pruned.detachedActivityIds).toContain(a3.activityId);

        // Now all 3 are detached running; maxBackgroundActivities=2 -> oldest detachedSince (a1) evicted
        const evicted = await mgr.evictBackgroundLru();
        expect(evicted.evictedActivityIds).toEqual([a1.activityId]);
        expect(mock.stopped).toContain(a1.sessionId);
        expect(store.getActivityTerminalEvent(a1.activityId)?.reason).toBe(
          "reclaimed",
        );

        // Proxy calls: request, notify, readLogs on running activity a3
        const reqRes = await mgr.request(a3.activityId, { data: "cGluZw" });
        expect(reqRes.data).toBe("cGluZw");
        expect(mgr.inspect(a3.activityId).activity.operationState).toBe("idle");

        // expectedSessionId generation guard: matching succeeds, mismatched rejects 409 SESSION_NOT_RUNNING
        expect(a3.sessionId).toBeTruthy();
        const a3SessionId = a3.sessionId!;
        const reqMatched = await mgr.request(
          a3.activityId,
          { data: "cGluZw" },
          undefined,
          { expectedSessionId: a3SessionId },
        );
        expect(reqMatched.data).toBe("cGluZw");
        await expect(
          mgr.request(a3.activityId, { data: "cGluZw" }, undefined, {
            expectedSessionId: "sess-old",
          }),
        ).rejects.toMatchObject({
          code: "SESSION_NOT_RUNNING",
        });

        await mgr.notify(
          a3.activityId,
          { data: "bm90aWZ5" },
          {
            expectedSessionId: a3SessionId,
          },
        );
        expect(mock.notified).toHaveLength(1);
        await expect(
          mgr.notify(
            a3.activityId,
            { data: "bm90aWZ5" },
            {
              expectedSessionId: "sess-old",
            },
          ),
        ).rejects.toMatchObject({
          code: "SESSION_NOT_RUNNING",
        });
        expect(mock.notified).toHaveLength(1);

        const logs = await mgr.readLogs(a3.activityId);
        expect(Buffer.from(logs.data, "base64url").toString("utf8")).toBe(
          "hello",
        );

        // Explicit kill uses L0 session.kill
        await mgr.kill(a3.activityId, { reason: "trust_revoke" });
        expect(mock.killed).toContain(a3.sessionId);
        expect(mgr.inspect(a3.activityId).activity.lifecycle).toBe(
          "blocked_trust",
        );

        // shutdownAll stops remaining running activity a2 via session.stop and seals host_shutdown
        await mgr.shutdownAll();
        expect(mock.stopped).toContain(a2.sessionId);
        expect(store.getActivityTerminalEvent(a2.activityId)?.reason).toBe(
          "host_shutdown",
        );
        expect(mgr.list()).toHaveLength(3);
      } finally {
        store.close();
      }
    });

    it("handles trust denial, trust unavailable, resume re-grant, mid-stop revocation, and missing activity/attachment error paths", async () => {
      const store = new L1Store(":memory:");

      const deniedMock = createMockActivityKernel({ trusted: false });
      const mgrDenied = new L1ActivityManager({
        store,
        client: deniedMock.client,
        workspaceHash: "ws1",
        deviceId: "dev-1",
      });

      try {
        // Untrusted open rejects BEFORE creating activity so zero orphan rows remain
        await expect(
          mgrDenied.open({ appCid: "bafyapp1", forceNew: true }),
        ).rejects.toMatchObject({ code: "TRUST_DENIED" });
        expect(store.listActivities()).toHaveLength(0);

        const unavailMock = createMockActivityKernel({
          trustError: new KernelApiError({
            code: "trust.unavailable",
            message: "offline",
            httpStatus: 503,
            detail: null,
          }),
        });
        const mgrUnavail = new L1ActivityManager({
          store,
          client: unavailMock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
        });
        await expect(
          mgrUnavail.open({ appCid: "bafyapp1", forceNew: true }),
        ).rejects.toMatchObject({ code: "TRUST_UNAVAILABLE" });
        expect(store.listActivities()).toHaveLength(0);

        // Non-unavailable KernelApiError rethrows directly
        const badTrustMock = createMockActivityKernel({
          trustError: new KernelApiError({
            code: "protocol.invalidRequest",
            message: "bad cid",
            httpStatus: 400,
            detail: null,
          }),
        });
        const mgrBadTrust = new L1ActivityManager({
          store,
          client: badTrustMock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
        });
        await expect(
          mgrBadTrust.open({ appCid: "bafyapp1", forceNew: true }),
        ).rejects.toThrow(KernelApiError);

        expect(() => mgrDenied.inspect("missing")).toThrow(
          ActivityManagerError,
        );
        expect(() => mgrDenied.heartbeat("missing")).toThrow(
          ActivityManagerError,
        );
        expect(() => mgrDenied.detach("missing")).toThrow(ActivityManagerError);
        await expect(
          mgrDenied.request("missing", { data: "AA" }),
        ).rejects.toThrow(ActivityManagerError);

        // Request error marks operationState='failed', and stopped activity rejects request/notify
        const failReqMock = createMockActivityKernel({
          requestError: new Error("rpc timeout"),
        });
        const mgrReq = new L1ActivityManager({
          store,
          client: failReqMock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
          maxBackgroundActivities: 8,
          backgroundIdleTtlMs: 1_000,
        });
        const opened = await mgrReq.open({
          appCid: "bafyapp1",
          forceNew: true,
          participantId: "p-req",
        });
        await expect(
          mgrReq.request(opened.activityId, { data: "AA" }),
        ).rejects.toThrow(/rpc timeout/);
        expect(mgrReq.inspect(opened.activityId).activity.operationState).toBe(
          "failed",
        );

        // Suspend -> notify/request fail with SESSION_NOT_RUNNING
        await mgrReq.suspend(opened.activityId);
        await expect(
          mgrReq.request(opened.activityId, { data: "AA" }),
        ).rejects.toMatchObject({ code: "SESSION_NOT_RUNNING" });
        await expect(
          mgrReq.notify(opened.activityId, { data: "AA" }),
        ).rejects.toMatchObject({ code: "SESSION_NOT_RUNNING" });
        // Suspending or killing an already-stopped activity is idempotent
        await mgrReq.suspend(opened.activityId);
        await mgrReq.kill(opened.activityId);
        expect(() => mgrReq.attach(opened.activityId, "   ")).toThrow(
          ActivityManagerError,
        );
        // ISS-013: attaching to a stopped/exited activity must reject with ACTIVITY_NOT_RUNNING
        // and must NOT mutate lifecycle to 'active' or create an attachment
        expect(() => mgrReq.attach(opened.activityId, "p-extra")).toThrow(
          expect.objectContaining({ code: "ACTIVITY_NOT_RUNNING" }),
        );
        expect(mgrReq.inspect(opened.activityId).activity.lifecycle).toBe(
          "stopped",
        );
        expect(mgrReq.inspect(opened.activityId).activity.processState).toBe(
          "exited",
        );
        expect(mgrReq.inspect(opened.activityId).attachments).toHaveLength(0);

        // ISS-013: attaching to a blocked_trust activity must also reject with ACTIVITY_NOT_RUNNING
        store.updateActivity(opened.activityId, { lifecycle: "blocked_trust" });
        expect(() => mgrReq.attach(opened.activityId, "p-blocked")).toThrow(
          expect.objectContaining({ code: "ACTIVITY_NOT_RUNNING" }),
        );
        expect(mgrReq.inspect(opened.activityId).activity.lifecycle).toBe(
          "blocked_trust",
        );

        // Idle TTL eviction when detached >= backgroundIdleTtlMs even if count <= maxBackground
        let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
        const idleStore = new L1Store(":memory:", {
          now: () => new Date(nowMs).toISOString(),
        });
        const idleMock = createMockActivityKernel();
        const mgrIdle = new L1ActivityManager({
          store: idleStore,
          client: idleMock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
          maxBackgroundActivities: 8,
          backgroundIdleTtlMs: 10_000,
          now: () => nowMs,
        });
        try {
          const idleAct = await mgrIdle.open({
            appCid: "bafyapp1",
            forceNew: true,
            participantId: "p-idle",
          });
          nowMs += 15_000;
          const evictedIdle = await mgrIdle.evictBackgroundLru();
          expect(evictedIdle.evictedActivityIds).toContain(idleAct.activityId);

          // Singleton mode reuses the same instance across opens
          const s1 = await mgrIdle.open({
            appCid: "bafyapp1",
            singleton: true,
            participantId: "p-s1",
          });
          // Browser attach moves running activity to lifecycle='active'; detach moves to 'idle'
          mgrIdle.markBrowserAttached(s1.activityId);
          expect(mgrIdle.inspect(s1.activityId).activity.lifecycle).toBe(
            "active",
          );
          mgrIdle.markBrowserDetached(s1.activityId);
          expect(mgrIdle.inspect(s1.activityId).activity.lifecycle).toBe(
            "idle",
          );
          const reattached = mgrIdle.attach(s1.activityId, "p-s1-reattach");
          expect(reattached.activityId).toBe(s1.activityId);
          expect(mgrIdle.inspect(s1.activityId).activity.lifecycle).toBe(
            "active",
          );
          const s2 = await mgrIdle.open({
            appCid: "bafyapp1",
            singleton: true,
            participantId: "p-s2",
          });
          expect(s1.activityId).toBe(s2.activityId);
          expect(s2.disposition).toBe("reused");

          // Transport error on session.start -> startUnknown (sessionId=null, processState='starting')
          const lostMock = createMockActivityKernel();
          lostMock.client.session.start = vi
            .fn()
            .mockRejectedValue(new Error("transport reset"));
          const mgrLost = new L1ActivityManager({
            store: idleStore,
            client: lostMock.client,
            workspaceHash: "ws1",
            deviceId: "dev-1",
          });
          const lostOpened = await mgrLost.open({
            appCid: "bafyapp1",
            forceNew: true,
          });
          expect(lostOpened.sessionId).toBeNull();
          expect(
            mgrLost.inspect(lostOpened.activityId).activity.processState,
          ).toBe("starting");

          // session.stop error marks linkState='degraded' and rethrows
          const errStopMock = createMockActivityKernel();
          errStopMock.client.session.stop = vi
            .fn()
            .mockRejectedValue(new Error("stop timeout"));
          const mgrErrStop = new L1ActivityManager({
            store: idleStore,
            client: errStopMock.client,
            workspaceHash: "ws1",
            deviceId: "dev-1",
          });
          await expect(mgrErrStop.suspend(s1.activityId)).rejects.toThrow(
            /stop timeout/,
          );
          expect(mgrErrStop.inspect(s1.activityId).activity.linkState).toBe(
            "degraded",
          );

          // session.notFound on session.stop cleanly marks exited without throwing
          const nfStopMock = createMockActivityKernel();
          nfStopMock.client.session.stop = vi.fn().mockRejectedValue(
            new KernelApiError({
              code: "session.notFound",
              message: "already gone",
              httpStatus: 404,
              detail: null,
            }),
          );
          const mgrNfStop = new L1ActivityManager({
            store: idleStore,
            client: nfStopMock.client,
            workspaceHash: "ws1",
            deviceId: "dev-1",
          });
          const nfOpen = await mgrNfStop.open({
            appCid: "bafyapp1",
            forceNew: true,
          });
          await mgrNfStop.suspend(nfOpen.activityId);
          expect(mgrNfStop.inspect(nfOpen.activityId).activity.lifecycle).toBe(
            "stopped",
          );

          // LRU tie-breaking by activityId ASC when detachedSince is identical
          const tieA = await mgrIdle.open({
            appCid: "bafyapp1",
            forceNew: true,
          });
          const tieB = await mgrIdle.open({
            appCid: "bafyapp1",
            forceNew: true,
          });
          const sameTs = new Date(nowMs - 20_000).toISOString();
          idleStore.updateActivity(tieA.activityId, {
            detachedSince: sameTs,
          });
          idleStore.updateActivity(tieB.activityId, {
            detachedSince: sameTs,
          });
          const tieEvicted = await mgrIdle.evictBackgroundLru();
          expect(tieEvicted.evictedActivityIds).toHaveLength(2);

          // LRU race guard: if a new attachment arrives while eviction awaits lock, eviction is skipped
          const raceAct = await mgrIdle.open({
            appCid: "bafyapp1",
            forceNew: true,
            signal: AbortSignal.timeout(5_000),
          });
          idleStore.updateActivity(raceAct.activityId, {
            detachedSince: new Date(nowMs - 20_000).toISOString(),
          });
          const origListAtt = idleStore.listActiveAttachments.bind(idleStore);
          let injected = false;
          idleStore.listActiveAttachments = (aid: string, iso?: string) => {
            if (aid === raceAct.activityId && !injected) {
              injected = true;
              mgrIdle.attach(raceAct.activityId, "late-arriver");
            }
            return origListAtt(aid, iso);
          };
          const raceEvicted = await mgrIdle.evictBackgroundLru();
          expect(raceEvicted.evictedActivityIds).not.toContain(
            raceAct.activityId,
          );
          idleStore.listActiveAttachments = origListAtt;

          // Resume after revocation + re-approval with new barrier re-issues launch_grant
          const revTarget = "/docs/reapprove.md";
          const revOpened = await mgrIdle.open({
            appCid: "bafyapp1",
            targetId: revTarget,
            participantId: "p-rev",
          });
          await mgrIdle.suspend(revOpened.activityId);
          // Revoke old grant & mark blocked_trust
          const oldGrant = idleStore.getActiveLaunchGrant(
            "activity",
            revOpened.activityId,
          )!;
          idleStore.revokeLaunchGrant(oldGrant.grantId, "trust_revoked");
          idleStore.updateActivity(revOpened.activityId, {
            lifecycle: "blocked_trust",
          });

          // Attempting resume while still untrusted keeps blocked_trust
          const untrustedResumeMgr = new L1ActivityManager({
            store: idleStore,
            client: createMockActivityKernel({ trusted: false }).client,
            workspaceHash: "ws1",
            deviceId: "dev-1",
          });
          await expect(
            untrustedResumeMgr.open({
              appCid: "bafyapp1",
              targetId: revTarget,
            }),
          ).rejects.toMatchObject({ code: "TRUST_DENIED" });
          expect(idleStore.getActivity(revOpened.activityId)?.lifecycle).toBe(
            "blocked_trust",
          );

          // After re-approval with new barrier, explicit open allocates a new activityId with approvedBarrier='bar-2'
          const newBarrierMock = createMockActivityKernel();
          newBarrierMock.client.trust.evaluate = vi.fn(() =>
            Promise.resolve({ trusted: true, epoch: "1", barrier: "bar-2" }),
          );
          const reopenedNewBarrier = await new L1ActivityManager({
            store: idleStore,
            client: newBarrierMock.client,
            workspaceHash: "ws1",
            deviceId: "dev-1",
          }).open({
            appCid: "bafyapp1",
            targetId: revTarget,
          });
          expect(reopenedNewBarrier.disposition).toBe("created");
          expect(reopenedNewBarrier.activityId).not.toBe(revOpened.activityId);
          expect(
            idleStore.getActiveLaunchGrant(
              "activity",
              reopenedNewBarrier.activityId,
            )?.approvedBarrier,
          ).toBe("bar-2");

          // Mid-stop trust revocation race in suspend(): must preserve blocked_trust
          const midStore = new L1Store(":memory:");
          try {
            const midStopMock = createMockActivityKernel();
            const midMgr = new L1ActivityManager({
              store: midStore,
              client: midStopMock.client,
              workspaceHash: "ws1",
              deviceId: "dev-1",
            });
            const midOpen = await midMgr.open({
              appCid: "bafyapp1",
              forceNew: true,
            });
            const midRun = midStore.listRunsByOwner(
              "activity",
              midOpen.activityId,
            )[0]!;
            midStopMock.client.session.stop = vi.fn(() => {
              midStore.updateRun(midRun.runId, {
                status: "blocked_trust",
                stopIntent: "trust_revoke",
              });
              midStore.updateActivity(midOpen.activityId, {
                lifecycle: "blocked_trust",
              });
              return Promise.resolve({
                cursor: "boot-1:88",
                process: {
                  sessionId: midOpen.sessionId!,
                  appCid: "bafyapp1",
                  argv: [],
                  startedAt: "2026-12-20T00:00:00.000Z",
                  state: {
                    kind: "exited" as const,
                    endedAt: "2026-12-20T00:01:00.000Z",
                    exit: { kind: "killed" as const },
                  },
                },
              });
            });
            const afterMidSuspend = await midMgr.suspend(midOpen.activityId);
            expect(afterMidSuspend.activity.lifecycle).toBe("blocked_trust");
            expect(midStore.getRun(midRun.runId)?.status).toBe("blocked_trust");
          } finally {
            midStore.close();
          }
        } finally {
          idleStore.close();
        }
      } finally {
        store.close();
      }
    });

    it("rolls back newly created activity and launch metadata on deterministic startup failure", async () => {
      const store = new L1Store(":memory:");
      try {
        // 1. session.invalidProgram (HTTP 422) on new open leaves no orphan activity, run, grant, or claim
        const invalidProgramError = new KernelApiError({
          code: "session.invalidProgram",
          message: "App bundle has no valid executable entrypoint",
          httpStatus: 422,
          detail: null,
        });
        const mock = createMockActivityKernel();
        mock.client.session.start = vi
          .fn()
          .mockRejectedValue(invalidProgramError);

        const mgr = new L1ActivityManager({
          store,
          client: mock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
        });

        await expect(
          mgr.open({
            appCid: "bafyinvalid",
            singleton: true,
            participantId: "p-1",
          }),
        ).rejects.toMatchObject({
          code: "session.invalidProgram",
          httpStatus: 422,
        });

        expect(mgr.list()).toEqual([]);
        expect(store.listActivities()).toEqual([]);
        expect(store.listActiveLaunchGrants()).toEqual([]);
        expect(
          store.getInstanceClaim(
            computeInstanceKey({
              workspaceHash: "ws1",
              mode: "singleton",
              stableAppIdentity: "bafyinvalid",
            }),
          ),
        ).toBeNull();

        // 2. Concurrent coalesced opens both reject and leave no orphan records
        const [r1, r2] = await Promise.allSettled([
          mgr.open({
            appCid: "bafyinvalid",
            singleton: true,
            participantId: "p-a",
          }),
          mgr.open({
            appCid: "bafyinvalid",
            singleton: true,
            participantId: "p-b",
          }),
        ]);
        expect(r1.status).toBe("rejected");
        expect(r2.status).toBe("rejected");
        expect(mgr.list()).toEqual([]);
        expect(store.listActivities()).toEqual([]);
        expect(store.listActiveLaunchGrants()).toEqual([]);

        // 3. Subsequent open succeeds cleanly once kernel accepts the program
        const okMock = createMockActivityKernel();
        const okMgr = new L1ActivityManager({
          store,
          client: okMock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
        });
        const opened = await okMgr.open({
          appCid: "bafyinvalid",
          singleton: true,
          participantId: "p-ok",
        });
        expect(opened.disposition).toBe("created");
        expect(opened.sessionId).toBeTruthy();
        expect(okMgr.list()).toHaveLength(1);

        // 4. Trust revocation between evaluateTrustForGrant and verifyLaunchGates rolls back cleanly
        const raceMock = createMockActivityKernel();
        let evalCount = 0;
        raceMock.client.trust.evaluate = vi.fn(() => {
          evalCount += 1;
          return Promise.resolve(
            evalCount === 1
              ? { trusted: true, epoch: "1", barrier: "bar-1" }
              : { trusted: false, epoch: "1", barrier: "bar-1" },
          );
        });
        const raceMgr = new L1ActivityManager({
          store,
          client: raceMock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
        });
        await expect(
          raceMgr.open({
            appCid: "bafyrace",
            forceNew: true,
            participantId: "p-race",
          }),
        ).rejects.toMatchObject({ code: "TRUST_DENIED" });
        expect(
          store.listActivities().filter((a) => a.appCid === "bafyrace"),
        ).toEqual([]);
        expect(store.listActiveLaunchGrants("bafyrace")).toEqual([]);

        // 5. Resuming an existing stopped activity that fails with session.invalidProgram preserves the existing activity
        await okMgr.suspend(opened.activityId);
        expect(okMgr.inspect(opened.activityId).activity.lifecycle).toBe(
          "stopped",
        );
        const failResumeMock = createMockActivityKernel();
        failResumeMock.client.session.start = vi
          .fn()
          .mockRejectedValue(invalidProgramError);
        const failResumeMgr = new L1ActivityManager({
          store,
          client: failResumeMock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
        });
        await expect(
          failResumeMgr.open({
            appCid: "bafyinvalid",
            singleton: true,
            participantId: "p-resume",
          }),
        ).rejects.toMatchObject({ code: "session.invalidProgram" });
        expect(store.getActivity(opened.activityId)?.lifecycle).toBe("stopped");
        expect(okMgr.list()).toHaveLength(1);
      } finally {
        store.close();
      }
    });

    it("Bug #42: suspend emits 'suspended' even when handleRunExited fires before session.stop returns, with dual waiters and replay", async () => {
      const { L1ActivityEventLog } =
        await import("../src/l1-activity-event-log.js");
      const store = new L1Store(":memory:");
      try {
        const eventLog = new L1ActivityEventLog({ store });
        const mock = createMockActivityKernel();
        const mgr = new L1ActivityManager({
          store,
          client: mock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
          onActivityEvent: (ev) => {
            eventLog.notifyEvent(ev);
          },
        });

        const opened = await mgr.open({
          appCid: "bafysuspendrace",
          singleton: true,
          participantId: "p-1",
        });
        const run = store.listRunsByOwner("activity", opened.activityId)[0]!;

        // Two concurrent waiters subscribed before suspend
        const waiter1 = eventLog.wait({
          activityId: opened.activityId,
          afterSeq: 0,
          timeoutMs: 5_000,
        });
        const waiter2 = eventLog.wait({
          activityId: opened.activityId,
          afterSeq: 0,
          timeoutMs: 5_000,
        });

        // Simulate L0 emitting exited event BEFORE session.stop RPC resolves
        mock.client.session.stop = vi.fn(() => {
          store.updateRun(run.runId, { status: "exited" });
          mgr.handleRunExited(run.runId);
          return Promise.resolve({
            cursor: "boot-1:99",
            process: {
              sessionId: run.sessionId!,
              appCid: run.appCid,
              argv: [...run.argv],
              startedAt: "2026-12-20T00:00:00.000Z",
              state: {
                kind: "exited" as const,
                endedAt: "2026-12-20T00:01:00.000Z",
                exit: { kind: "killed" as const },
              },
            },
          });
        });

        const suspended = await mgr.suspend(opened.activityId);
        expect(suspended.activity.lifecycle).toBe("stopped");
        expect(store.getRun(run.runId)?.stopIntent).toBe("user_suspend");

        const [w1, w2] = await Promise.all([waiter1, waiter2]);
        expect(w1.terminated).toBe(true);
        expect(w1.reason).toBe("suspended");
        expect(w1.events).toHaveLength(1);
        expect(w1.events[0]).toMatchObject({
          kind: "terminal",
          reason: "suspended",
        });
        expect(w2.terminated).toBe(true);
        expect(w2.reason).toBe("suspended");
        expect(w2.events).toHaveLength(1);

        // Replay from old cursor (afterSeq=0) returns the exact same single suspended terminal event
        const replay = await eventLog.wait({
          activityId: opened.activityId,
          afterSeq: 0,
          timeoutMs: 1_000,
        });
        expect(replay.terminated).toBe(true);
        expect(replay.reason).toBe("suspended");
        expect(replay.events).toHaveLength(1);
        expect(replay.events[0]?.seq).toBe(w1.events[0]?.seq);

        // Contrast: kill() with exit-before-stop-return still records 'killed'
        const openedKill = await mgr.open({
          appCid: "bafykillrace",
          singleton: true,
          participantId: "p-2",
        });
        const killRun = store.listRunsByOwner(
          "activity",
          openedKill.activityId,
        )[0]!;
        mock.client.session.stop = vi.fn(() => {
          store.updateRun(killRun.runId, { status: "exited" });
          mgr.handleRunExited(killRun.runId);
          return Promise.resolve({
            cursor: "boot-1:100",
            process: {
              sessionId: killRun.sessionId!,
              appCid: killRun.appCid,
              argv: [...killRun.argv],
              startedAt: "2026-12-20T00:00:00.000Z",
              state: {
                kind: "exited" as const,
                endedAt: "2026-12-20T00:01:00.000Z",
                exit: { kind: "killed" as const },
              },
            },
          });
        });
        await mgr.kill(openedKill.activityId);
        const killReplay = await eventLog.wait({
          activityId: openedKill.activityId,
          afterSeq: 0,
          timeoutMs: 1_000,
        });
        expect(killReplay.reason).toBe("killed");
      } finally {
        store.close();
      }
    });

    it("Bug #43: reconcileBoot cleans up start_unknown orphan via launch markers, retries on stop error, and leaves service runs untouched", async () => {
      const { L1Reconciler } = await import("../src/l1-reconciler.js");
      const store = new L1Store(":memory:");
      try {
        store.bindWorkspace({
          stateHash: "ws1",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
          kernelBoot: "boot-1",
        });

        // Seed an unsealed activity with a start_unknown run (sessionId: null)
        // whose launch markers match a live L0 process (lost session.start response).
        const actId = "act-lost-start";
        const runId = "run-lost-start";
        const orphanArgv = [
          `--ipab-run-id=${runId}`,
          `--ipab-activity-id=${actId}`,
        ];
        store.createActivity({
          activityId: actId,
          appCid: "bafy-orphan-app",
          targetId: null,
          lifecycle: "active",
          processState: "running",
        });
        store.createRunIntent({
          runId,
          ownerKind: "activity",
          ownerId: actId,
          runGeneration: 1,
          appCid: "bafy-orphan-app",
          argv: orphanArgv,
          grantId: null,
          approvedEpoch: "e1",
          approvedBarrier: "b1",
          kernelBoot: "boot-1",
        });
        store.updateRun(runId, { status: "start_unknown" });

        // Also seed an unrelated live service run that reconcileBoot must NOT touch
        const svcArgv = [
          "--ipab-run-id",
          "run-svc-1",
          "--ipab-service-id",
          "svc-1",
        ];
        let orphanExited = false;
        let stopAttempt = 0;

        const mock = createMockActivityKernel();
        mock.client.session.list = vi.fn(() =>
          Promise.resolve({
            cursor: "boot-1:10",
            processes: [
              {
                sessionId: "l0-orphan-sess",
                appCid: "bafy-orphan-app",
                argv: orphanArgv,
                startedAt: "2026-12-20T00:00:00.000Z",
                state: orphanExited
                  ? {
                      kind: "exited" as const,
                      endedAt: "2026-12-20T00:01:00.000Z",
                      exit: { kind: "killed" as const },
                    }
                  : { kind: "running" as const },
              },
              {
                sessionId: "l0-service-sess",
                appCid: "bafy-svc-app",
                argv: svcArgv,
                startedAt: "2026-12-20T00:00:00.000Z",
                state: { kind: "running" as const },
              },
            ],
          }),
        );

        mock.client.session.stop = vi.fn((req: { sessionId: string }) => {
          stopAttempt += 1;
          if (stopAttempt === 1) {
            return Promise.reject(new Error("transient L0 stop error"));
          }
          orphanExited = true;
          return Promise.resolve({
            cursor: "boot-1:11",
            process: {
              sessionId: req.sessionId,
              appCid: "bafy-orphan-app",
              argv: orphanArgv,
              startedAt: "2026-12-20T00:00:00.000Z",
              state: {
                kind: "exited" as const,
                endedAt: "2026-12-20T00:01:00.000Z",
                exit: { kind: "killed" as const },
              },
            },
          });
        });

        const mgr = new L1ActivityManager({
          store,
          client: mock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
        });

        // First attempt fails transiently: activity stays unsealed, sessionId persisted, run is stopping
        const first = await mgr.reconcileBoot();
        expect(first.sealedActivityIds).toEqual([]);
        expect(first.failedActivityIds).toEqual([actId]);
        expect(store.getActivityTerminalEvent(actId)).toBeNull();
        expect(store.getRun(runId)).toMatchObject({
          sessionId: "l0-orphan-sess",
          status: "stopping",
          stopIntent: "shutdown",
        });
        expect(mock.client.session.stop).toHaveBeenCalledTimes(1);
        expect(mock.client.session.stop).toHaveBeenCalledWith(
          { sessionId: "l0-orphan-sess" },
          undefined,
        );

        // Retry succeeds: orphan is stopped, run marked lost, activity sealed host_restarted
        const second = await mgr.reconcileBoot();
        expect(second.failedActivityIds).toEqual([]);
        expect(second.sealedActivityIds).toEqual([actId]);
        expect(store.getRun(runId)).toMatchObject({
          sessionId: "l0-orphan-sess",
          status: "lost",
          exitAttribution: "host_restarted",
        });
        expect(store.getActivityTerminalEvent(actId)).toMatchObject({
          kind: "terminal",
          reason: "host_restarted",
        });
        // Service session was never stopped
        expect(mock.client.session.stop).not.toHaveBeenCalledWith(
          { sessionId: "l0-service-sess" },
          expect.anything(),
        );

        // Subsequent L1Reconciler snapshot does NOT revive the sealed activity's run
        const reconcilerClient = {
          ...mock.client,
          kernel: {
            inspect: vi.fn(() =>
              Promise.resolve({
                cursor: "boot-1:11",
                abiVersion: "2.0.0",
                implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
                deviceId: "dev-1",
              }),
            ),
          },
        } as unknown as ConstructorParameters<typeof L1Reconciler>[0]["client"];
        const reconciler = new L1Reconciler({
          store,
          client: reconcilerClient,
        });
        const summary = await reconciler.reconcileOnce();
        expect(summary.recoveredStartUnknownIds).toEqual([]);
        expect(store.getRun(runId)?.status).toBe("exited");
        expect(store.getActivity(actId)?.lifecycle).toBe("stopped");
        expect(store.getActivityTerminalEvent(actId)?.reason).toBe(
          "host_restarted",
        );
      } finally {
        store.close();
      }
    });

    it("Bug #47: live Web Host browser attachment prevents lease pruning and idle eviction until detach + TTL", async () => {
      const store = new L1Store(":memory:");
      try {
        let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
        const browserAttachedIds = new Set<string>();
        const mock = createMockActivityKernel();
        const mgr = new L1ActivityManager({
          store,
          client: mock.client,
          workspaceHash: "ws1",
          deviceId: "dev-1",
          backgroundIdleTtlMs: 8_000,
          now: () => nowMs,
          hasBrowserAttachment: (id: string) => browserAttachedIds.has(id),
        });

        const opened = await mgr.open({
          appCid: "bafywebhost47",
          forceNew: true,
        });
        expect(mgr.inspect(opened.activityId).activity.linkState).toBe(
          "detached",
        );

        // Browser connects via Web Host (no SQLite activity_attachment row)
        browserAttachedIds.add(opened.activityId);
        mgr.markBrowserAttached(opened.activityId);
        expect(mgr.inspect(opened.activityId).activity.linkState).toBe(
          "attached",
        );
        expect(
          mgr.inspect(opened.activityId).activity.detachedSince,
        ).toBeNull();

        // Repeated maintenance ticks beyond bgIdleTtlMs must NOT detach or evict
        for (let i = 0; i < 4; i++) {
          nowMs += 4_000;
          const pruned = mgr.pruneExpiredLeases();
          expect(pruned.detachedActivityIds).not.toContain(opened.activityId);
          const evicted = await mgr.evictBackgroundLru();
          expect(evicted.evictedActivityIds).not.toContain(opened.activityId);
          expect(mgr.inspect(opened.activityId).activity.linkState).toBe(
            "attached",
          );
          expect(mgr.inspect(opened.activityId).activity.lifecycle).toBe(
            "active",
          );
        }

        // Detaching an orthogonal legacy attachment while browser is still connected keeps attached
        const legacy = mgr.attach(opened.activityId, "p-legacy");
        mgr.detach(legacy.attachmentId);
        expect(mgr.inspect(opened.activityId).activity.linkState).toBe(
          "attached",
        );

        // After final browser tab closes + reconnect grace expires -> detached, then reclaimed after TTL
        browserAttachedIds.delete(opened.activityId);
        mgr.markBrowserDetached(opened.activityId);
        expect(mgr.inspect(opened.activityId).activity.linkState).toBe(
          "detached",
        );
        expect(
          mgr.inspect(opened.activityId).activity.detachedSince,
        ).not.toBeNull();

        // Before TTL elapses -> still running
        nowMs += 4_000;
        const beforeTtl = await mgr.evictBackgroundLru();
        expect(beforeTtl.evictedActivityIds).not.toContain(opened.activityId);

        // Past TTL -> evicted with reason='reclaimed'
        nowMs += 5_000;
        const afterTtl = await mgr.evictBackgroundLru();
        expect(afterTtl.evictedActivityIds).toContain(opened.activityId);
        expect(store.getActivityTerminalEvent(opened.activityId)).toMatchObject(
          {
            kind: "terminal",
            reason: "reclaimed",
          },
        );
      } finally {
        store.close();
      }
    });
  },
);
