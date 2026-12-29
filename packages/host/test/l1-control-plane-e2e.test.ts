import { access, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SseFrameParser, type KernelSseEvent } from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import { L1Host, withL1HostClient } from "../src/l1-host.js";
import { L1IpcClient } from "../src/l1-ipc.js";

const SAMPLE_APP_CID =
  "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";

describe(
  "L1Host control plane E2E over real UDS/Named Pipe + real ipab-kernel",
  { tags: ["release-e2e"] },
  () => {
    it(
      "keeps local private content out of the shared tree across restarts",
      {
        timeout: 60_000,
      },
      async () => {
        const stateDir = await mkdtemp(
          path.join(tmpdir(), "ipab-private-e2e-"),
        );
        const host = new L1Host({ stateDir, verifyDirectory: false });
        const client = new L1IpcClient({ stateDir });
        const target = { root: null, path: "/project/state" };
        const request = <T>(route: string, body?: unknown) =>
          client.requestJson<T>("POST", `/v1/local/${route}`, body ?? {});
        try {
          await host.start();
          const shared = await client.content.snapshot();
          await expect(
            request("content/scope", { space: "private", path: target.path }),
          ).resolves.toEqual({
            space: "private",
            path: target.path,
            boundary: "/",
            origin: "inherited",
          });
          await expect(
            access(path.join(stateDir, "private-v1")),
          ).rejects.toMatchObject({
            code: "ENOENT",
          });
          const [privateBefore, concurrentFirst] = await Promise.all([
            client.localContent.private.content.snapshot(),
            client.localContent.private.content.snapshot(),
          ]);
          expect(concurrentFirst).toEqual(privateBefore);
          const copy = {
            from: { ...target, space: "private" },
            to: { path: "/export", space: "shared" },
            expect: { kind: "absent" },
            expectedHead: null,
          };
          await expect(request("content/copy", copy)).rejects.toMatchObject({
            code: "PRIVATE_COPY_CONFIRM_REQUIRED",
          });
          await expect(request("content/move", copy)).rejects.toMatchObject({
            code: "PRIVATE_MOVE_FORBIDDEN",
          });
          await expect(
            request("content/move", {
              ...copy,
              from: { ...copy.from, space: "shared" },
              to: { ...copy.to, space: "private" },
            }),
          ).rejects.toMatchObject({ code: "PRIVATE_MOVE_FORBIDDEN" });
          await expect(
            request("content/copy", {
              ...copy,
              from: { ...copy.from, path: "/" },
              expose: true,
            }),
          ).rejects.toMatchObject({ code: "INVALID_INPUT" });
          const seed = await client.uploadFile(
            Buffer.from("synthetic transfer fixture"),
          );
          await client.content.commit({
            expectedHead: shared.headCid,
            changes: [
              {
                kind: "bind",
                path: target.path,
                cid: seed.cid,
                expect: { kind: "absent" },
              },
            ],
          });
          const sharedAfterSeed = await client.content.snapshot();
          const committed = await request<{ headCid: string }>("content/copy", {
            from: { ...target, space: "shared" },
            to: { path: target.path, space: "private" },
            expect: { kind: "absent" },
            expectedHead: privateBefore.headCid,
          });
          await request("content/move", {
            from: { ...target, space: "private" },
            to: { path: "/private-only", space: "private" },
            expect: { kind: "absent" },
            expectedHead: committed.headCid,
          });
          await expect(client.content.snapshot()).resolves.toEqual(
            sharedAfterSeed,
          );
          await host.stop();
          await host.start();
          await expect(
            request("private/content/inspect", {
              target: { ...target, root: committed.headCid },
            }),
          ).resolves.toMatchObject({ cid: seed.cid });
          await expect(
            client.content.inspect({
              target: { root: null, path: "/private-only" },
            }),
          ).rejects.toMatchObject({
            code: "content.notFound",
          });

          const privateClient = client.localContent.private;
          const { cid } = await privateClient.uploadFile(
            Buffer.from("synthetic copy-race fixture"),
          );
          const privateHead = await privateClient.content.snapshot();
          const racePath = "/race-source";
          await privateClient.content.commit({
            expectedHead: privateHead.headCid,
            changes: [
              { kind: "bind", path: racePath, cid, expect: { kind: "absent" } },
            ],
          });
          const sharedBeforeRace = await client.content.snapshot();
          const transfer = {
            from: { space: "private", root: null, path: racePath },
            to: { space: "shared", path: target.path },
            expect: { kind: "absent" },
            expectedHead: sharedBeforeRace.headCid,
            expose: true,
          } as const;
          await expect(
            client.localContent.copy(transfer),
          ).rejects.toMatchObject({
            code: "content.pathConflict",
          });
          await expect(
            client.content.probe({ cids: [cid] }),
          ).resolves.toMatchObject({ states: ["missing"] });
          await expect(
            client.requestJson("POST", "/v1/content/commit", {
              expectedHead: sharedBeforeRace.headCid,
              changes: [
                {
                  kind: "bind",
                  path: "/would-be-bound",
                  cid: seed.cid,
                  expect: { kind: "absent" },
                },
                {
                  kind: "bind",
                  path: "/mixed",
                  cid: seed.cid,
                  expect: { kind: "absent" },
                  space: "private",
                },
              ],
            }),
          ).rejects.toMatchObject({
            code: "PRIVATE_SCOPE_OVERRIDE",
          });
          const sharedKernel = host.getKernelClient();
          const uploadCar = sharedKernel.uploadCar.bind(sharedKernel);
          const concurrent = vi
            .spyOn(sharedKernel, "uploadCar")
            .mockImplementationOnce(async (input, options) => {
              const receipt = await uploadCar(input, options);
              await client.content.commit({
                expectedHead: sharedBeforeRace.headCid,
                changes: [
                  {
                    kind: "bind",
                    path: "/concurrent",
                    cid: seed.cid,
                    expect: { kind: "absent" },
                  },
                ],
              });
              return receipt;
            });
          try {
            const racing = client.localContent.copy({
              ...transfer,
              to: { space: "shared", path: "/race-destination" },
            });
            await expect(racing).rejects.toMatchObject({
              code: "content.headConflict",
            });
            await expect(racing).rejects.toThrow(
              "may already be reachable by CID",
            );
          } finally {
            concurrent.mockRestore();
          }
          await expect(
            client.content.inspect({
              target: { root: null, path: "/race-destination" },
            }),
          ).rejects.toMatchObject({
            code: "content.notFound",
          });
          await expect(
            client.content.probe({ cids: [cid] }),
          ).resolves.toMatchObject({ states: ["complete"] });

          await host.stop();
          const privateState = path.join(stateDir, "private-v1");
          const wrongHost = new L1Host({
            stateDir: privateState,
            verifyDirectory: false,
          });
          try {
            await expect(wrongHost.start()).rejects.toMatchObject({
              code: "PRIVATE_LOCAL_ONLY",
            });
          } finally {
            await wrongHost.stop();
          }
          await rename(
            privateState,
            path.join(stateDir, "displaced-private-fixture"),
          );
          await host.start();
          const stillShared = await client.content.snapshot();
          await expect(privateClient.content.snapshot()).rejects.toMatchObject({
            code: "PRIVATE_UNAVAILABLE",
          });
          await expect(client.content.snapshot()).resolves.toEqual(stillShared);
        } finally {
          await host.stop();
          await rm(stateDir, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );

    it(
      "serves service registry, handoff note CAS, trust evaluation, and orderly shutdown over real L1 IPC",
      { timeout: 60_000 },
      async () => {
        const stateDir = await mkdtemp(
          path.join(tmpdir(), "ipab-l1-ctrl-e2e-"),
        );
        const host = new L1Host({
          stateDir,
          initTrust: true,
          verifyDirectory: false,
        });

        try {
          // Pre-start getters throw clearly
          expect(() => host.getEndpoint()).toThrow(/not been started/);
          expect(() => host.getStore()).toThrow(/not been started/);
          expect(() => host.getKernelClient()).toThrow(/not been started/);
          expect(() => host.getStatus()).toThrow(/not been started/);

          const started = await host.start();
          expect(started.deviceId).toBeTruthy();
          expect(started.watchdog.state).toBe("healthy");
          // Idempotent start returns current status
          expect((await host.start()).workbenchRunId).toBe(
            started.workbenchRunId,
          );
          expect(host.getKernelClient()).toBeDefined();

          // withL1HostClient reuses the already-running L1Host over UDS/Named Pipe
          const viaHelper = await withL1HostClient(
            { stateDir, verifyDirectory: false },
            (c) => c.hostStatus(),
          );
          expect(viaHelper.workbenchRunId).toBe(started.workbenchRunId);

          const client = new L1IpcClient({ endpoint: host.getEndpoint() });

          // 1. Host status over real UDS / Named Pipe
          const status = await client.hostStatus();
          expect(status.endpoint).toBe(host.getEndpoint());
          expect(status.deviceId).toBe(started.deviceId);
          expect(status.shutdownFence).toBe(false);

          // 2. Service register (disabled/stopped by default) -> list -> inspect -> enable -> update -> stop -> reset-failed -> disable -> remove
          const registered = await client.serviceRegister({
            serviceId: "e2e-svc",
            appCid: SAMPLE_APP_CID,
            argvTemplate: ["--mode", "test"],
            restartPolicy: "on-failure",
          });
          expect(registered.service.enabled).toBe(false);
          expect(registered.service.desired).toBe("stopped");
          expect(registered.runtime.status).toBe("stopped");

          const listRes = await client.serviceList();
          expect(listRes.services.map((s) => s.service.serviceId)).toEqual([
            "e2e-svc",
          ]);

          const inspected = await client.serviceInspect("e2e-svc");
          expect(inspected.service.serviceId).toBe("e2e-svc");

          // Without prior authorize, enable rejects with TRUST_DENIED (403);
          // without --trust-root, authorize fails-closed with TRUST_UNAVAILABLE (503)
          await expect(client.serviceEnable("e2e-svc")).rejects.toMatchObject({
            code: "TRUST_DENIED",
            statusCode: 403,
          });
          await expect(
            client.serviceAuthorize("e2e-svc"),
          ).rejects.toMatchObject({
            code: "TRUST_UNAVAILABLE",
            statusCode: 503,
          });

          const updated = await client.serviceUpdate("e2e-svc", {
            restartPolicy: "always",
          });
          expect(updated.service.restartPolicy).toBe("always");
          expect(updated.service.configRevision).toBeGreaterThan(1);

          // Starting a service without grant is rejected with TRUST_DENIED (403)
          await expect(client.serviceStart("e2e-svc")).rejects.toMatchObject({
            code: "TRUST_DENIED",
            statusCode: 403,
          });
          await expect(client.serviceRestart("e2e-svc")).rejects.toMatchObject({
            code: "TRUST_DENIED",
            statusCode: 403,
          });

          const stoppedSvc = await client.serviceStop("e2e-svc");
          expect(stoppedSvc.service.desired).toBe("stopped");
          const resetSvc = await client.serviceResetFailed("e2e-svc");
          expect(resetSvc.runtime.status).toBe("stopped");
          const disabledSvc = await client.serviceDisable("e2e-svc");
          expect(disabledSvc.service.enabled).toBe(false);

          const removed = await client.serviceRemove("e2e-svc");
          expect(removed.removed).toBe(true);

          // Minimal serviceRegister/serviceUpdate + 404 on missing service
          await client.serviceRegister({
            serviceId: "e2e-min",
            appCid: SAMPLE_APP_CID,
          });
          await client.serviceUpdate("e2e-min", { appCid: SAMPLE_APP_CID });
          await client.serviceRemove("e2e-min");
          await expect(
            client.serviceInspect("e2e-missing"),
          ).rejects.toMatchObject({
            code: "SERVICE_NOT_FOUND",
            statusCode: 404,
          });
          await expect(
            client.activityOpen({ appCid: SAMPLE_APP_CID }),
          ).rejects.toMatchObject({
            code: "TRUST_UNAVAILABLE",
            statusCode: 503,
          });

          // 3. Activities + Handoff Note CAS + idempotency + clear + append-only history over real L1 IPC
          host.getStore().createActivity({
            activityId: "act-e2e-1",
            appCid: SAMPLE_APP_CID,
            processState: "absent",
            lifecycle: "stopped",
          });

          const actList = await client.activityList();
          expect(
            actList.activities.map((a) => a.activity.activityId),
          ).toContain("act-e2e-1");
          const actInspect = await client.activityInspect("act-e2e-1");
          expect(actInspect.activity.activityId).toBe("act-e2e-1");

          // Public attach/heartbeat/detach are browser-only (managed by Web Host)
          await expect(
            client.activityAttach({
              activityId: "act-e2e-1",
              participantId: "e2e-user",
              leaseTtlMs: 30_000,
            }),
          ).rejects.toMatchObject({
            code: "BROWSER_ONLY_ATTACH",
            statusCode: 400,
          });
          await expect(
            client.activityHeartbeat({
              attachmentId: "att-1",
              leaseTtlMs: 30_000,
            }),
          ).rejects.toMatchObject({
            code: "BROWSER_ONLY_ATTACH",
            statusCode: 400,
          });
          await expect(client.activityDetach("att-1")).rejects.toMatchObject({
            code: "BROWSER_ONLY_ATTACH",
            statusCode: 400,
          });
          expect(
            (await client.activityInspect("act-e2e-1")).activity.lifecycle,
          ).toBe("stopped");

          // Transition act-e2e-1 to a running state with an active run to exercise suspend/kill
          const seedRun = host.getStore().createRunIntent({
            ownerKind: "activity",
            ownerId: "act-e2e-1",
            runGeneration: 1,
            appCid: SAMPLE_APP_CID,
            argv: [],
            approvedEpoch: "1",
            approvedBarrier: "b1",
          });
          host.getStore().updateRun(seedRun.runId, { status: "running" });
          host.getStore().updateActivity("act-e2e-1", {
            lifecycle: "active",
            processState: "running",
          });

          await client.activitySuspend("act-e2e-1");
          await client.activityKill("act-e2e-1");

          // Singleton + forceNew rejection through real L1Host IPC
          await expect(
            client.activityOpen({
              appCid: SAMPLE_APP_CID,
              stableAppIdentity: SAMPLE_APP_CID,
              targetId: "/docs/a.md",
              canonicalTargetIdentity: "/docs/a.md",
              argv: ["--test"],
              contractVersion: "1",
              singleton: true,
              forceNew: true,
              participantId: "e2e-p",
              leaseTtlMs: 30_000,
            }),
          ).rejects.toMatchObject({
            code: "SINGLETON_FORCE_NEW_REJECTED",
            statusCode: 409,
          });

          // Request / notify / logs on stopped activity -> 409 SESSION_NOT_RUNNING (with & without optional params)
          await expect(
            client.activityRequest({
              activityId: "act-e2e-1",
              payload: { data: "AA" },
              timeoutMilliseconds: 5_000,
            }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });
          await expect(
            client.activityRequest({
              activityId: "act-e2e-1",
              payload: { data: "AA" },
            }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });
          await expect(
            client.activityNotify({
              activityId: "act-e2e-1",
              payload: { data: "AA" },
            }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });
          await expect(
            client.activityLogs({
              activityId: "act-e2e-1",
              offset: "0",
              limit: 1024,
            }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });
          await expect(
            client.activityLogs({ activityId: "act-e2e-1" }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });

          // Unknown route / wrong method / invalid input
          await expect(
            client.request("GET", "/v1/services/list"),
          ).rejects.toMatchObject({ statusCode: 405 });
          await expect(
            client.request("POST", "/v1/unknown-route", {}),
          ).rejects.toMatchObject({ statusCode: 404 });
          await expect(
            client.request("POST", "/v1/notes/set", {
              activityId: "act-e2e-1",
              operationId: "bad-text",
              text: 123,
            }),
          ).rejects.toMatchObject({ statusCode: 400 });
          await expect(
            client.request("POST", "/v1/notes/set", {
              activityId: "act-e2e-1",
              operationId: "bad-ver",
              text: "hi",
            }),
          ).rejects.toMatchObject({ statusCode: 400 });

          const n0 = await client.noteGet("act-e2e-1");
          expect(n0.version).toBe(0);
          expect(n0.text).toBeNull();

          const n1 = await client.noteSet({
            activityId: "act-e2e-1",
            expectedVersion: 0,
            text: "Step 1 completed",
            operationId: "e2e-op-1",
            author: "agent-e2e",
          });
          expect(n1.note.version).toBe(1);
          expect(n1.idempotentReplay).toBe(false);

          // Idempotent replay
          const n1Replay = await client.noteSet({
            activityId: "act-e2e-1",
            expectedVersion: 0,
            text: "Step 1 completed",
            operationId: "e2e-op-1",
            author: "agent-e2e",
          });
          expect(n1Replay.idempotentReplay).toBe(true);
          expect(n1Replay.note.version).toBe(1);

          // Stale version conflict
          await expect(
            client.noteSet({
              activityId: "act-e2e-1",
              expectedVersion: 0,
              text: "stale",
              operationId: "e2e-op-stale",
            }),
          ).rejects.toMatchObject({
            code: "note_conflict",
            statusCode: 409,
            details: { currentVersion: 1 },
          });

          // Clear note appends null entry at version 2
          const n2 = await client.noteSet({
            activityId: "act-e2e-1",
            expectedVersion: 1,
            text: null,
            operationId: "e2e-op-2",
            author: "agent-e2e",
          });
          expect(n2.note.version).toBe(2);
          expect(n2.note.text).toBeNull();

          const hist = await client.noteHistory("act-e2e-1");
          expect(hist.entries.map((e) => [e.version, e.text])).toEqual([
            [1, "Step 1 completed"],
            [2, null],
          ]);

          // 4. Trust inspect / evaluate / list / install / apply against real ipab-kernel via L1 IPC
          // Without external --trust-root, real L0 returns structured KernelApiError trust.unavailable (HTTP 503).
          await expect(client.trustInspect()).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await expect(
            client.trustEvaluate({ appCid: SAMPLE_APP_CID }),
          ).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await expect(
            client.trustEvaluate({
              appCid: SAMPLE_APP_CID,
              deviceId: started.deviceId,
            }),
          ).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await expect(
            client.trustList({
              appCid: SAMPLE_APP_CID,
              deviceId: null,
              after: null,
              limit: 10,
            }),
          ).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await expect(
            client.trustInstall({ roster: "invalid" }),
          ).rejects.toMatchObject({ httpStatus: 400 });
          await expect(
            client.trustApply({ decision: "invalid" }),
          ).rejects.toMatchObject({ httpStatus: 400 });

          // Invalid field validation paths
          await expect(
            client.request("POST", "/v1/services/register", {
              serviceId: "",
              appCid: "x",
            }),
          ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });
          await expect(
            client.request("POST", "/v1/services/register", {
              serviceId: "s-bad",
              appCid: "x",
              argvTemplate: [123],
            }),
          ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });
          await expect(
            client.request("POST", "/v1/services/register", {
              serviceId: "s-bad2",
              appCid: "x",
              contractVersion: 123,
            }),
          ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });

          // 4b. Strict SSE ABI E2E using @ipab/kernel-client SseFrameParser over real L1Host IPC
          const beforeSse = await client.content.snapshot();
          const uploaded = await client.uploadFile(
            Buffer.from("host-sse-abi-check", "utf8"),
          );
          const evStream = await client.openEvents({
            topics: ["content.headChanged"],
            sessions: ["*"],
            lastEventId: beforeSse.cursor,
          });
          const sseParser = new SseFrameParser();
          const parsedEvents: KernelSseEvent[] = [];
          const sseReader = (async () => {
            for await (const chunk of evStream.bytes) {
              const events = sseParser.push(
                chunk instanceof Uint8Array ? chunk : Buffer.from(chunk),
              );
              for (const ev of events) {
                parsedEvents.push(ev);
                if (ev.event === "content.headChanged") {
                  evStream.cancel();
                  return;
                }
              }
            }
          })();
          const committed = await client.content.commit({
            expectedHead: null,
            changes: [
              {
                kind: "bind",
                path: "/host-sse-ping",
                cid: uploaded.cid,
                expect: { kind: "absent" },
              },
            ],
          });
          await sseReader;
          const headEv = parsedEvents.find(
            (e) => e.event === "content.headChanged",
          );
          expect(headEv).toBeDefined();
          expect(headEv?.id).toBe(committed.cursor);
          expect(headEv?.data).toEqual({
            previousHead: beforeSse.headCid,
            headCid: committed.headCid,
          });

          // 5. Orderly shutdown via /v1/host/shutdown closes L1 IPC cleanly
          const shutdownRes = await client.hostShutdown();
          expect(shutdownRes.stopping).toBe(true);
          // Wait for the in-flight shutdown triggered by /v1/host/shutdown to complete
          await new Promise((r) => setImmediate(r));
          await host.stop();
          await expect(client.hostStatus()).rejects.toThrow();

          // On-demand withL1HostClient starts & stops an ephemeral L1Host when none is running
          const onDemand = await withL1HostClient(
            { stateDir, initTrust: true, verifyDirectory: false },
            (c) => c.hostStatus(),
          );
          expect(onDemand.deviceId).toBe(started.deviceId);

          // Startup failure rolls back lock and store cleanly
          const badHost = new L1Host({
            stateDir,
            binaryPath: path.join(stateDir, "nonexistent-kernel-bin"),
            verifyDirectory: false,
          });
          await expect(badHost.start()).rejects.toThrow();
        } finally {
          await host.stop().catch(() => {});
          await rm(stateDir, { recursive: true, force: true });
        }
      },
    );
  },
);
