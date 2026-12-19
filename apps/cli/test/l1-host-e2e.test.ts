import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { deriveKernelEndpoint } from "../src/kernel-host.js";
import { acquireWorkbenchLock, deriveL1Endpoint } from "../src/l1-endpoint.js";
import { L1Reconciler, parseCursor } from "../src/l1-reconciler.js";
import { getL1StorePath, L1Store } from "../src/l1-store.js";
import { L1TrustMonitor, verifyLaunchGates } from "../src/l1-trust-monitor.js";
import { L1KernelWatchdog } from "../src/l1-watchdog.js";

const SAMPLE_UNTRUSTED_APP_CID =
  "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";

describe(
  "L1 host shell integration against real ipab-kernel binary",
  { tags: ["release-e2e"] },
  () => {
    it(
      "boots L0 via watchdog, binds L1 store, reconciles snapshot+cursor, verifies untrusted block, and shuts down cleanly",
      { timeout: 60_000 },
      async () => {
        const stateDir = await mkdtemp(
          path.join(tmpdir(), "ipab-l1-host-e2e-"),
        );
        const store = new L1Store(getL1StorePath(stateDir));
        const lock = await acquireWorkbenchLock(stateDir, {
          verifyDirectory: false,
        });

        let shutdownFencePersisted = false;
        const watchdog = new L1KernelWatchdog({
          stateDir,
          initTrust: true,
          probeIntervalMs: 500,
          callbacks: {
            onShutdownFence: () => {
              if (store.getWorkspace()) {
                store.updateWorkspaceState({ shutdownFence: true });
                shutdownFencePersisted = true;
              }
            },
          },
        });

        let reconciler: L1Reconciler | null = null;
        let trustMonitor: L1TrustMonitor | null = null;

        try {
          const l0Endpoint = deriveKernelEndpoint(stateDir);
          const l1EndpointInfo = deriveL1Endpoint(stateDir);
          expect(l1EndpointInfo.endpoint).not.toBe(l0Endpoint);
          expect(l1EndpointInfo.stateHash).toMatch(/^[0-9a-f]{32}$/);

          // 1. Watchdog starts real ipab-kernel L0
          const info = await watchdog.start();
          expect(info.deviceId).toBeTruthy();
          expect(watchdog.getStatus().state).toBe("healthy");

          // 2. Bind L1 SQLite workspace to (stateHash, deviceId, kernelBoot)
          const boot = parseCursor(info.cursor).boot;
          const bound = store.bindWorkspace({
            stateHash: l1EndpointInfo.stateHash,
            deviceId: info.deviceId,
            workbenchRunId: lock.workbenchRunId,
            kernelBoot: boot,
          });
          expect(bound.deviceChanged).toBe(false);
          expect(bound.workspace.deviceId).toBe(info.deviceId);

          // 3. Reconciler performs Snapshot + Cursor reconciliation against real L0
          const client = watchdog.getClient();
          reconciler = new L1Reconciler({
            store,
            client,
            reconcileIntervalMs: 30_000,
          });
          const snapshot = await reconciler.start();
          expect(snapshot.boot).toBe(boot);
          expect(store.getWorkspace()?.kernelBoot).toBe(boot);
          expect(store.getWorkspace()?.lastCursor).toBe(snapshot.minCursor);

          // 4. Trust dual-gate & monitor verify untrusted app is blocked against real L0 trust.evaluate
          store.upsertService({
            serviceId: "untrusted-svc",
            appCid: SAMPLE_UNTRUSTED_APP_CID,
            argvTemplate: [],
            restartPolicy: "never",
            desired: "stopped",
          });
          store.createLaunchGrant({
            ownerKind: "service",
            ownerId: "untrusted-svc",
            deviceId: info.deviceId,
            appCid: SAMPLE_UNTRUSTED_APP_CID,
            argv: [],
            contractVersion: "1",
            approvedEpoch: "0",
            approvedBarrier: "test",
          });

          const gate = await verifyLaunchGates(store, client, {
            ownerKind: "service",
            ownerId: "untrusted-svc",
            deviceId: info.deviceId,
            appCid: SAMPLE_UNTRUSTED_APP_CID,
            argv: [],
          });
          expect(gate.allowed).toBe(false);
          if (!gate.allowed) {
            expect(["untrusted", "trust_unavailable"]).toContain(gate.reason);
          }

          trustMonitor = new L1TrustMonitor({
            store,
            client,
            deviceId: info.deviceId,
            fallbackPollIntervalMs: 2_000,
            fullSweepIntervalMs: 30_000,
          });
          const scan = await trustMonitor.scanOnce();
          expect(scan.evaluatedAppCids).toContain(SAMPLE_UNTRUSTED_APP_CID);

          // 5. Orderly shutdown with shutdown fence
          await reconciler.stop();
          reconciler = null;
          await trustMonitor.stop();
          trustMonitor = null;
          await watchdog.stop();

          expect(shutdownFencePersisted).toBe(true);
          expect(store.getWorkspace()?.shutdownFence).toBe(true);
          expect(watchdog.getStatus().state).toBe("stopped");
        } finally {
          await reconciler?.stop().catch(() => {});
          await trustMonitor?.stop().catch(() => {});
          await watchdog.stop().catch(() => {});
          store.close();
          await lock.release().catch(() => {});
          await rm(stateDir, { recursive: true, force: true });
        }
      },
    );
  },
);
