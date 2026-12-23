import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getL1StorePath, L1Store } from "../src/l1-store.js";

describe(
  "l1-store SQLite schema, pragmas, and 7 entity invariants",
  { tags: ["unit"] },
  () => {
    it("enforces WAL, FULL sync, and foreign_keys pragmas on disk", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-l1-store-"));
      const store = new L1Store(getL1StorePath(dir));
      try {
        const pragmas = store.getPragmas();
        expect(pragmas.journalMode).toBe("wal");
        expect(pragmas.synchronous).toBe(2); // FULL
        expect(pragmas.foreignKeys).toBe(1);
      } finally {
        store.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("enforces workspace identity binding and isolates old launch grants on deviceId change", () => {
      const store = new L1Store(":memory:");
      try {
        expect(() =>
          store.bindWorkspace({
            stateHash: "",
            deviceId: "dev-1",
            workbenchRunId: "wb-1",
          }),
        ).toThrow(/Refusing workbench takeover/);

        const first = store.bindWorkspace({
          stateHash: "hash-a",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
          kernelBoot: "boot-1",
        });
        expect(first.deviceChanged).toBe(false);
        expect(first.workspace.kernelBoot).toBe("boot-1");

        // Different stateHash is rejected
        expect(() =>
          store.bindWorkspace({
            stateHash: "hash-b",
            deviceId: "dev-1",
            workbenchRunId: "wb-2",
          }),
        ).toThrow(/refusing takeover/);

        // Create an active grant under dev-1
        const grant = store.createLaunchGrant({
          ownerKind: "service",
          ownerId: "svc-1",
          deviceId: "dev-1",
          appCid: "bafyapp1",
          argv: ["--port", "0"],
          contractVersion: "1",
          approvedEpoch: "1",
          approvedBarrier: "bar1",
        });
        expect(grant.active).toBe(true);

        // DeviceId change isolates old active grants and resets kernelBoot/lastCursor
        store.updateWorkspaceState({
          lastCursor: "boot-1:42",
          shutdownFence: true,
        });
        const changed = store.bindWorkspace({
          stateHash: "hash-a",
          deviceId: "dev-2",
          workbenchRunId: "wb-2",
        });
        expect(changed.deviceChanged).toBe(true);
        expect(changed.isolatedPreviousGrants).toBe(1);
        expect(changed.workspace.deviceId).toBe("dev-2");
        expect(changed.workspace.lastCursor).toBeNull();
        expect(changed.workspace.shutdownFence).toBe(false);
        expect(store.getActiveLaunchGrant("service", "svc-1")).toBeNull();
        expect(store.getLaunchGrantById(grant.grantId)?.revokedReason).toBe(
          "device_id_changed",
        );
      } finally {
        store.close();
      }
    });

    it("manages service, launch_grant, service_runtime, activity, attachment, instance_claim, run, operation, and notes", () => {
      let tick = 0;
      const store = new L1Store(":memory:", {
        now: () => `2026-12-20T00:00:${String(tick++).padStart(2, "0")}.000Z`,
      });
      try {
        // 2. Service & LaunchGrant
        const svc1 = store.upsertService({
          serviceId: "indexer",
          appCid: "bafyapp1",
          argvTemplate: ["--mode", "watch"],
          restartPolicy: "on-failure",
          desired: "running",
        });
        expect(svc1.configRevision).toBe(1);
        const svc2 = store.upsertService({
          serviceId: "indexer",
          appCid: "bafyapp1",
          argvTemplate: ["--mode", "fast"],
          restartPolicy: "always",
          desired: "running",
        });
        expect(svc2.configRevision).toBe(2);
        expect(store.listServices()).toHaveLength(1);

        const g1 = store.createLaunchGrant({
          ownerKind: "service",
          ownerId: "indexer",
          deviceId: "dev-1",
          appCid: "bafyapp1",
          argv: ["--mode", "fast"],
          contractVersion: "1",
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        const g2 = store.createLaunchGrant({
          ownerKind: "service",
          ownerId: "indexer",
          deviceId: "dev-1",
          appCid: "bafyapp1",
          argv: ["--mode", "fast"],
          contractVersion: "1",
          approvedEpoch: "2",
          approvedBarrier: "b2",
        });
        expect(store.getLaunchGrantById(g1.grantId)?.active).toBe(false);
        expect(store.getActiveLaunchGrant("service", "indexer")?.grantId).toBe(
          g2.grantId,
        );
        expect(store.listActiveLaunchGrants("bafyapp1")).toHaveLength(1);

        // 3. ServiceRuntime
        const rt = store.updateServiceRuntime("indexer", {
          runGeneration: 1,
          status: "retrying",
          consecutiveFailures: 2,
          totalRestarts: 2,
          nextRetryAt: "2026-12-20T00:01:00.000Z",
          lastError: "crashed",
        });
        expect(rt.status).toBe("retrying");
        expect(rt.consecutiveFailures).toBe(2);

        // 4. Activity & Attachment
        const act = store.createActivity({
          activityId: "act-1",
          appCid: "bafyapp2",
          targetId: "/docs/readme.md",
        });
        expect(act.lifecycle).toBe("active");
        expect(act.processState).toBe("absent");
        expect(act.linkState).toBe("detached");
        expect(act.operationState).toBe("idle");

        const updatedAct = store.updateActivity("act-1", {
          processState: "running",
          linkState: "attached",
          operationState: "busy",
        });
        expect(updatedAct.linkState).toBe("attached");

        store.upsertAttachment({
          attachmentId: "att-1",
          activityId: "act-1",
          participantId: "agent-a",
          expiresAt: "2026-12-20T00:05:00.000Z",
        });
        store.upsertAttachment({
          attachmentId: "att-2",
          activityId: "act-1",
          participantId: "agent-b",
          expiresAt: "2026-12-20T00:00:01.000Z",
        });
        expect(
          store.listActiveAttachments("act-1", "2026-12-20T00:01:00.000Z"),
        ).toHaveLength(1);
        expect(store.pruneExpiredAttachments("2026-12-20T00:01:00.000Z")).toBe(
          1,
        );

        // 5. InstanceClaim
        const claim = store.acquireInstanceClaim({
          instanceKey: "app:bafyapp2:/docs/readme.md",
          ownerKind: "activity",
          ownerId: "act-1",
          runGeneration: 1,
        });
        expect(claim.phase).toBe("claiming");
        expect(() =>
          store.acquireInstanceClaim({
            instanceKey: "app:bafyapp2:/docs/readme.md",
            ownerKind: "activity",
            ownerId: "act-2",
            runGeneration: 1,
          }),
        ).toThrow(/already held/);
        expect(
          store.updateInstanceClaimPhase(claim.instanceKey, "running").phase,
        ).toBe("running");
        expect(store.releaseInstanceClaim(claim.instanceKey)).toBe(true);

        // 6. Run & Operation
        const r1 = store.createRunIntent({
          runId: "run-1",
          ownerKind: "service",
          ownerId: "indexer",
          runGeneration: 1,
          appCid: "bafyapp1",
          argv: ["--mode", "fast", "--ipab-run-id=run-1"],
          grantId: g2.grantId,
          approvedEpoch: "2",
          approvedBarrier: "b2",
        });
        store.updateRun(r1.runId, {
          kernelBoot: "boot-1",
          sessionId: "sess-1",
          status: "running",
        });
        expect(store.findRunBySession("boot-1", "sess-1")?.runId).toBe("run-1");

        // Duplicate (kernel_boot, session_id) must be rejected
        const r2 = store.createRunIntent({
          runId: "run-2",
          ownerKind: "service",
          ownerId: "indexer",
          runGeneration: 2,
          appCid: "bafyapp1",
          argv: ["--mode", "fast", "--ipab-run-id=run-2"],
          approvedEpoch: "2",
          approvedBarrier: "b2",
        });
        expect(() =>
          store.updateRun(r2.runId, {
            kernelBoot: "boot-1",
            sessionId: "sess-1",
          }),
        ).toThrow(/uniqueness constraint/);

        const op1 = store.recordOperation({
          operationId: "op-1",
          kind: "service.start",
          targetId: "indexer",
          payloadHash: "sha256:abc",
        });
        expect(op1.idempotentReplay).toBe(false);
        const op1Replay = store.recordOperation({
          operationId: "op-1",
          kind: "service.start",
          targetId: "indexer",
          payloadHash: "sha256:abc",
        });
        expect(op1Replay.idempotentReplay).toBe(true);
        expect(() =>
          store.recordOperation({
            operationId: "op-1",
            kind: "service.start",
            targetId: "indexer",
            payloadHash: "sha256:DIFFERENT",
          }),
        ).toThrow(/different parameters/);
        expect(
          store.completeOperation("op-1", "succeeded", '{"ok":true}').status,
        ).toBe("succeeded");

        // 7. NoteCurrent & NoteHistory (version CAS + operation_id idempotency)
        const n1 = store.appendNote({
          activityId: "act-1",
          expectedVersion: 0,
          content: "v1 handoff",
          author: "agent-a",
          operationId: "note-op-1",
        });
        expect(n1.note.version).toBe(1);
        expect(n1.idempotentReplay).toBe(false);

        // Idempotent replay succeeds even without matching expectedVersion
        const n1Replay = store.appendNote({
          activityId: "act-1",
          expectedVersion: 0,
          content: "v1 handoff",
          author: "agent-a",
          operationId: "note-op-1",
        });
        expect(n1Replay.idempotentReplay).toBe(true);
        expect(n1Replay.note.version).toBe(1);

        // Same operation_id with different content is rejected
        expect(() =>
          store.appendNote({
            activityId: "act-1",
            expectedVersion: 1,
            content: "tampered",
            author: "agent-a",
            operationId: "note-op-1",
          }),
        ).toThrow(/different payload/);

        // Stale expectedVersion is rejected
        expect(() =>
          store.appendNote({
            activityId: "act-1",
            expectedVersion: 0,
            content: "v2 handoff",
            author: "agent-b",
            operationId: "note-op-2",
          }),
        ).toThrow(/version conflict/);

        const n2 = store.appendNote({
          activityId: "act-1",
          expectedVersion: 1,
          content: "v2 handoff",
          author: "agent-b",
          operationId: "note-op-2",
        });
        expect(n2.note.version).toBe(2);
        expect(store.getCurrentNote("act-1")?.content).toBe("v2 handoff");
        expect(store.listNoteHistory("act-1")).toHaveLength(2);
      } finally {
        store.close();
      }
    });

    it("rolls back transactions on failure and validates NOT_FOUND error paths", () => {
      const store = new L1Store(":memory:");
      try {
        expect(() =>
          store.updateWorkspaceState({ shutdownFence: true }),
        ).toThrow(/Workspace is not initialized/);
        expect(() =>
          store.updateServiceRuntime("missing-svc", { status: "failed" }),
        ).toThrow(/Service runtime not found/);
        expect(() =>
          store.updateActivity("missing-act", { lifecycle: "stopped" }),
        ).toThrow(/not found/);
        expect(() =>
          store.updateInstanceClaimPhase("missing-claim", "running"),
        ).toThrow(/not found/);
        expect(() =>
          store.updateRun("missing-run", { status: "lost" }),
        ).toThrow(/not found/);
        expect(() => store.completeOperation("missing-op", "failed")).toThrow(
          /not found/,
        );
        expect(() =>
          store.appendNote({
            activityId: "missing-act",
            expectedVersion: 0,
            content: "x",
            author: "a",
            operationId: "op-missing-act",
          }),
        ).toThrow(/not found/);

        expect(store.getService("missing")).toBeNull();
        expect(store.getLaunchGrantById("missing")).toBeNull();
        expect(store.revokeLaunchGrant("missing", "test")).toBe(false);
        expect(store.getInstanceClaim("missing")).toBeNull();
        expect(store.releaseInstanceClaim("missing")).toBe(false);
        expect(store.findRunBySession("b", "s")).toBeNull();
        expect(store.getCurrentNote("missing")).toBeNull();
        expect(store.listNoteHistory("missing")).toEqual([]);
        expect(store.listActiveLaunchGrants()).toEqual([]);
        expect(store.listRuns({ appCid: "x", kernelBoot: "b" })).toEqual([]);

        // Nested transaction reuses outer transaction cleanly
        store.transaction(() => {
          store.transaction(() => {
            store.createActivity({ activityId: "act-nested", appCid: "bafyn" });
          });
        });
        expect(store.getActivity("act-nested")).not.toBeNull();

        expect(() =>
          store.transaction(() => {
            store.createActivity({
              activityId: "act-rollback",
              appCid: "bafyx",
            });
            throw new Error("boom");
          }),
        ).toThrow("boom");
        expect(store.getActivity("act-rollback")).toBeNull();

        // Same stateHash + same deviceId updates workbenchRunId without isolating grants
        store.bindWorkspace({
          stateHash: "h1",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
        });
        const rebound = store.bindWorkspace({
          stateHash: "h1",
          deviceId: "dev-1",
          workbenchRunId: "wb-2",
          kernelBoot: "boot-2",
        });
        expect(rebound.deviceChanged).toBe(false);
        expect(rebound.workspace.workbenchRunId).toBe("wb-2");
        expect(rebound.workspace.kernelBoot).toBe("boot-2");

        // Default auto-generated IDs & optional service runtime patch fields
        store.upsertService({
          serviceId: "svc-def",
          appCid: "bafydef",
          argvTemplate: [],
          restartPolicy: "never",
        });
        const rtDef = store.updateServiceRuntime("svc-def", {
          failureWindowStartedAt: "2026-12-20T00:00:00.000Z",
          lastError: null,
        });
        expect(rtDef.failureWindowStartedAt).toBe("2026-12-20T00:00:00.000Z");
        const autoAct = store.createActivity({ appCid: "bafydef" });
        const autoAtt = store.upsertAttachment({
          activityId: autoAct.activityId,
          participantId: "p1",
          expiresAt: "2026-12-20T01:00:00.000Z",
        });
        expect(autoAtt.attachmentId.length).toBeGreaterThan(0);
        const autoRun = store.createRunIntent({
          ownerKind: "activity",
          ownerId: autoAct.activityId,
          runGeneration: 1,
          appCid: "bafydef",
          argv: [],
          approvedEpoch: "1",
          approvedBarrier: "b1",
        });
        expect(autoRun.runId.length).toBeGreaterThan(0);

        // kernel_pid persistence & updateWorkspaceState
        const withPid = store.bindWorkspace({
          stateHash: "h1",
          deviceId: "dev-1",
          workbenchRunId: "wb-3",
          kernelBoot: "boot-2",
          kernelPid: 43210,
        });
        expect(withPid.workspace.kernelPid).toBe(43210);
        const clearedPid = store.updateWorkspaceState({ kernelPid: null });
        expect(clearedPid.kernelPid).toBeNull();
      } finally {
        store.close();
        // Idempotent close
        store.close();
      }
    });

    it("migrates legacy workspace table without kernel_pid column transparently (ISS-018)", async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-l1-store-mig-"));
      const dbPath = path.join(dir, "legacy.sqlite");
      const legacyDb = new DatabaseSync(dbPath);
      legacyDb.exec(`
        CREATE TABLE workspace (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          state_hash TEXT NOT NULL,
          device_id TEXT NOT NULL,
          workbench_run_id TEXT NOT NULL,
          kernel_boot TEXT,
          last_cursor TEXT,
          trust_pending_revision TEXT,
          shutdown_fence INTEGER NOT NULL DEFAULT 0 CHECK (shutdown_fence IN (0, 1)),
          updated_at TEXT NOT NULL
        );
        INSERT INTO workspace (id, state_hash, device_id, workbench_run_id, kernel_boot, shutdown_fence, updated_at)
        VALUES (1, 'h-legacy', 'dev-legacy', 'wb-legacy', 'boot-legacy', 0, '2026-12-20T00:00:00.000Z');
      `);
      legacyDb.close();

      const store = new L1Store(dbPath);
      try {
        const ws = store.getWorkspace();
        expect(ws?.stateHash).toBe("h-legacy");
        expect(ws?.kernelBoot).toBe("boot-legacy");
        expect(ws?.kernelPid).toBeNull();
        const updated = store.updateWorkspaceState({ kernelPid: 9876 });
        expect(updated.kernelPid).toBe(9876);
      } finally {
        store.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("migrates legacy run table CHECK constraint to allow user_suspend stop_intent (Bug #42)", async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-l1-store-run-mig-"));
      const dbPath = path.join(dir, "legacy-run.sqlite");
      const legacyDb = new DatabaseSync(dbPath);
      legacyDb.exec(`
        CREATE TABLE run (
          run_id TEXT PRIMARY KEY,
          owner_kind TEXT NOT NULL CHECK (owner_kind IN ('service', 'activity')),
          owner_id TEXT NOT NULL,
          run_generation INTEGER NOT NULL CHECK (run_generation >= 0),
          app_cid TEXT NOT NULL,
          argv_json TEXT NOT NULL,
          grant_id TEXT,
          approved_epoch TEXT NOT NULL,
          approved_barrier TEXT NOT NULL,
          kernel_boot TEXT,
          session_id TEXT,
          status TEXT NOT NULL
            CHECK (status IN ('intent', 'starting', 'running', 'stopping', 'exited', 'lost', 'start_unknown', 'blocked_trust')),
          stop_intent TEXT NOT NULL DEFAULT 'none'
            CHECK (stop_intent IN ('none', 'user_stop', 'trust_revoke', 'shutdown', 'reconcile_dedup', 'evict')),
          exit_kind TEXT,
          exit_code INTEGER,
          exit_signal INTEGER,
          exit_attribution TEXT,
          started_at TEXT,
          ended_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO run (
          run_id, owner_kind, owner_id, run_generation, app_cid, argv_json,
          approved_epoch, approved_barrier, status, stop_intent, created_at, updated_at
        ) VALUES (
          'run-legacy-1', 'activity', 'act-legacy-1', 1, 'bafylegacy', '[]',
          'e1', 'b1', 'running', 'none', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z'
        );
      `);
      legacyDb.close();

      const store = new L1Store(dbPath);
      try {
        const existing = store.getRun("run-legacy-1");
        expect(existing?.stopIntent).toBe("none");
        const updated = store.updateRun("run-legacy-1", {
          stopIntent: "user_suspend",
        });
        expect(updated.stopIntent).toBe("user_suspend");
      } finally {
        store.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);
