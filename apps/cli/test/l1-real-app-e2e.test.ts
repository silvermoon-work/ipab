import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { chmod, link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
interface PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
}
import { describe, expect, it } from "vitest";
import { bundleImportKernel } from "../src/kernel-content.js";
import { L1Host } from "@ipab/host";
import { L1IpcClient } from "@ipab/host";
import { parseCursor } from "@ipab/host";
import { getL1StorePath, L1Store } from "@ipab/host";

interface Ed25519Identity {
  readonly publicJwk: PublicJwk;
  readonly privateKey: KeyObject;
  readonly keyId: string;
}

function generateEd25519Identity(): Ed25519Identity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as {
    kty: string;
    crv: string;
    x: string;
  };
  const publicJwk: PublicJwk = { kty: "OKP", crv: "Ed25519", x: jwk.x };
  const canonical = JSON.stringify({
    crv: "Ed25519",
    kty: "OKP",
    x: publicJwk.x,
  });
  const keyId = createHash("sha256").update(canonical).digest("base64url");
  return { publicJwk, privateKey, keyId };
}

function signJws(
  signer: Ed25519Identity,
  typ: "ipab-roster-v1+jws" | "ipab-decision-v1+jws",
  payload: Record<string, unknown>,
): string {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: "EdDSA", kid: signer.keyId, typ }),
    "utf8",
  ).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
  const sigB64 = cryptoSign(null, signingInput, signer.privateKey).toString(
    "base64url",
  );
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

function signRoster(
  root: Ed25519Identity,
  generation: string,
  epoch: string,
  members: readonly { deviceId: string; key: PublicJwk }[],
): string {
  const sorted = [...members].sort((a, b) =>
    a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0,
  );
  return signJws(root, "ipab-roster-v1+jws", {
    root: root.keyId,
    generation,
    epoch,
    members: sorted,
  });
}

function signApprove(
  issuer: Ed25519Identity,
  rootKeyId: string,
  epoch: string,
  appCid: string,
  deviceId: string | null,
  counter: string,
  barrier: string,
): string {
  return signJws(issuer, "ipab-decision-v1+jws", {
    root: rootKeyId,
    epoch,
    appCid,
    deviceId,
    action: "approve",
    counter,
    barrier,
  });
}

function signRevoke(
  issuer: Ed25519Identity,
  rootKeyId: string,
  epoch: string,
  appCid: string,
  deviceId: string | null,
  counter: string,
): string {
  return signJws(issuer, "ipab-decision-v1+jws", {
    root: rootKeyId,
    epoch,
    appCid,
    deviceId,
    action: "revoke",
    counter,
  });
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out after ${String(timeoutMs)}ms waiting for condition.`,
  );
}

async function writeReadOnlyRootJwk(
  dir: string,
  root: Ed25519Identity,
): Promise<string> {
  const filePath = path.join(dir, "root.jwk.json");
  await writeFile(filePath, JSON.stringify(root.publicJwk), "utf8");
  await chmod(filePath, 0o400);
  return filePath;
}

const ECHO_APP_SCRIPT = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.kind === "request") {
    const text = Buffer.from(msg.payload.data, "base64url").toString("utf8");
    const reply = Buffer.from("echo:" + text, "utf8").toString("base64url");
    process.stdout.write(JSON.stringify({ kind: "response", id: msg.id, payload: { data: reply } }) + "\\n");
  } else if (msg.kind === "notify") {
    const text = Buffer.from(msg.payload.data, "base64url").toString("utf8");
    process.stderr.write("notify:" + text + "\\n");
  } else if (msg.kind === "stop") {
    process.stderr.write("graceful-stop\\n");
    process.exit(0);
  }
});
`;

const CRASH_APP_SCRIPT = `
process.stderr.write("crashing-now\\n");
setTimeout(() => { process.exit(42); }, 50);
`;

const STUCK_APP_SCRIPT = `
process.stdin.resume();
setInterval(() => {}, 1000);
`;

async function buildAndImportAppBundle(
  workDir: string,
  name: string,
  script: string,
  host: L1Host,
): Promise<string> {
  const appDir = path.join(workDir, `bundle-${name}`);
  await mkdir(appDir, { recursive: true });
  await writeFile(
    path.join(appDir, ".bundle.yaml"),
    `title: ${name}\ndescription: Real E2E ${name}\nentry: index.mjs\ntype: type.yaml\n`,
    "utf8",
  );
  await writeFile(
    path.join(appDir, "type.yaml"),
    "contentType: text/javascript\n",
    "utf8",
  );
  await writeFile(path.join(appDir, "index.mjs"), script, "utf8");
  const imported = await bundleImportKernel(
    new L1IpcClient({ endpoint: host.getEndpoint() }),
    appDir,
  );
  return imported.cid;
}

describe(
  "L1 + L0 0.3.0 real .mjs App Bundle full lifecycle E2E",
  { tags: ["release-e2e"] },
  () => {
    it(
      "enforces trust.changed real-time kill-switch, pure expansion continuity, rapid revoke+reapprove barrier invalidation, and mid-stop revocation upgrade",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-l1-real-trust-"),
        );
        const stateDir = path.join(workDir, "state");
        const root = generateEd25519Identity();
        const dev1 = generateEd25519Identity();
        const dev2 = generateEd25519Identity();
        const rootPath = await writeReadOnlyRootJwk(workDir, root);

        const host = new L1Host({
          stateDir,
          trustRoot: rootPath,
          initTrust: true,
          verifyDirectory: false,
          maintenanceIntervalMs: 500,
          trustMonitorOptions: { fullSweepIntervalMs: 30_000 },
        });

        try {
          const status = await host.start();
          expect(status.kernel?.implementation.version).toMatch(
            /^0\.3\.\d+(?:-[0-9A-Za-z.-]+)?$/,
          );
          const client = new L1IpcClient({ endpoint: host.getEndpoint() });

          const echoCid = await buildAndImportAppBundle(
            workDir,
            "echo",
            ECHO_APP_SCRIPT,
            host,
          );
          const stuckCid = await buildAndImportAppBundle(
            workDir,
            "stuck",
            STUCK_APP_SCRIPT,
            host,
          );

          // 1. Install roster gen=1 epoch=1 & approve echo-app
          await client.trustInstall({
            roster: signRoster(root, "1", "1", [
              { deviceId: status.deviceId, key: dev1.publicJwk },
            ]),
          });
          const v0 = await client.trustEvaluate({ appCid: echoCid });
          expect(v0.trusted).toBe(false);
          await client.trustApply({
            decision: signApprove(
              dev1,
              root.keyId,
              "1",
              echoCid,
              null,
              "1",
              v0.barrier,
            ),
          });

          // Launch both an interactive activity and a resident service
          const act1 = await client.activityOpen({
            appCid: echoCid,
            targetId: "/docs/echo.md",
            participantId: "qa-1",
          });
          expect(act1.disposition).toBe("created");
          const reply1 = await client.activityRequest({
            activityId: act1.activityId,
            payload: {
              data: Buffer.from("ping-1", "utf8").toString("base64url"),
            },
          });
          expect(Buffer.from(reply1.data, "base64url").toString("utf8")).toBe(
            "echo:ping-1",
          );

          await client.serviceRegister({
            serviceId: "svc-echo",
            appCid: echoCid,
            restartPolicy: "on-failure",
          });
          await client.serviceAuthorize("svc-echo");
          await client.serviceEnable("svc-echo");
          const svcStarted = await client.serviceStart("svc-echo");
          expect(svcStarted.runtime.status).toBe("running");

          // 2. Pure expansion (gen=2, epoch=1) must NOT interrupt running activity or service
          await client.trustInstall({
            roster: signRoster(root, "2", "1", [
              { deviceId: status.deviceId, key: dev1.publicJwk },
              { deviceId: randomUUID(), key: dev2.publicJwk },
            ]),
          });
          await new Promise((r) => setTimeout(r, 400));
          const reply2 = await client.activityRequest({
            activityId: act1.activityId,
            payload: {
              data: Buffer.from("ping-2", "utf8").toString("base64url"),
            },
          });
          expect(Buffer.from(reply2.data, "base64url").toString("utf8")).toBe(
            "echo:ping-2",
          );
          expect((await client.serviceInspect("svc-echo")).runtime.status).toBe(
            "running",
          );

          // 3. Revoke echo-app -> real-time trust.changed SSE kills both within < 3s (not 30s sweep!)
          const tRevoke0 = Date.now();
          await client.trustApply({
            decision: signRevoke(dev1, root.keyId, "1", echoCid, null, "2"),
          });
          await waitFor(async () => {
            const a = await client.activityInspect(act1.activityId);
            const s = await client.serviceInspect("svc-echo");
            return (
              a.activity.lifecycle === "blocked_trust" &&
              a.activity.processState === "exited" &&
              s.runtime.status === "blocked_trust" &&
              s.activeGrant === null &&
              s.activeRun === null
            );
          }, 3_500);
          expect(Date.now() - tRevoke0).toBeLessThan(3_500);

          // 4. Re-approve, authorize & start svc-echo, then perform rapid revoke + re-approve
          const v1 = await client.trustEvaluate({ appCid: echoCid });
          expect(v1.trusted).toBe(false);
          await client.trustApply({
            decision: signApprove(
              dev1,
              root.keyId,
              "1",
              echoCid,
              null,
              "3",
              v1.barrier,
            ),
          });
          await client.serviceAuthorize("svc-echo");
          const svcReStarted = await client.serviceStart("svc-echo");
          expect(svcReStarted.runtime.status).toBe("running");

          // Rapid revoke + immediate re-approve -> barrier advances so old grant must be rejected
          await client.trustApply({
            decision: signRevoke(dev1, root.keyId, "1", echoCid, null, "4"),
          });
          const v2 = await client.trustEvaluate({ appCid: echoCid });
          await client.trustApply({
            decision: signApprove(
              dev1,
              root.keyId,
              "1",
              echoCid,
              null,
              "5",
              v2.barrier,
            ),
          });

          await waitFor(async () => {
            const s = await client.serviceInspect("svc-echo");
            return (
              s.runtime.status === "blocked_trust" && s.activeGrant === null
            );
          }, 3_500);

          // Direct start without explicit re-authorization MUST fail with TRUST_DENIED
          await expect(client.serviceStart("svc-echo")).rejects.toMatchObject({
            code: "TRUST_DENIED",
          });
          // Explicit authorize + start succeeds
          await client.serviceAuthorize("svc-echo");
          expect((await client.serviceStart("svc-echo")).runtime.status).toBe(
            "running",
          );

          // 5. Mid-stop revocation on stuck-app upgrades 5s stop to immediate kill & preserves blocked_trust
          const vs0 = await client.trustEvaluate({ appCid: stuckCid });
          await client.trustApply({
            decision: signApprove(
              dev1,
              root.keyId,
              "1",
              stuckCid,
              null,
              "1",
              vs0.barrier,
            ),
          });
          const stuckAct = await client.activityOpen({
            appCid: stuckCid,
            forceNew: true,
            participantId: "qa-stuck",
          });
          const tMid0 = Date.now();
          const suspendPromise = client.activitySuspend(stuckAct.activityId);
          await new Promise((r) => setTimeout(r, 300));
          await client.trustApply({
            decision: signRevoke(dev1, root.keyId, "1", stuckCid, null, "2"),
          });
          await suspendPromise;
          expect(Date.now() - tMid0).toBeLessThan(3_500);
          const stuckAfter = await client.activityInspect(stuckAct.activityId);
          expect(stuckAfter.activity.lifecycle).toBe("blocked_trust");
          expect(stuckAfter.activity.processState).toBe("exited");
        } finally {
          await host.stop().catch(() => {});
          await chmod(rootPath, 0o666).catch(() => {});
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );

    it(
      "covers service circuit-breaker, manual-stop recovery, interactive coalescing/LRU/resume/5s-kill, handoff note CAS, and clean shutdown",
      { timeout: 90_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-l1-real-orch-"),
        );
        const stateDir = path.join(workDir, "state");
        const root = generateEd25519Identity();
        const dev1 = generateEd25519Identity();
        const rootPath = await writeReadOnlyRootJwk(workDir, root);

        const host = new L1Host({
          stateDir,
          trustRoot: rootPath,
          initTrust: true,
          verifyDirectory: false,
          maintenanceIntervalMs: 300,
          activityOptions: {
            leaseTtlMs: 1_200,
            maxBackgroundActivities: 2,
            backgroundIdleTtlMs: 600_000,
          },
        });

        try {
          const status = await host.start();
          const client = new L1IpcClient({ endpoint: host.getEndpoint() });

          const echoCid = await buildAndImportAppBundle(
            workDir,
            "echo",
            ECHO_APP_SCRIPT,
            host,
          );
          const crashCid = await buildAndImportAppBundle(
            workDir,
            "crash",
            CRASH_APP_SCRIPT,
            host,
          );
          const stuckCid = await buildAndImportAppBundle(
            workDir,
            "stuck",
            STUCK_APP_SCRIPT,
            host,
          );

          await client.trustInstall({
            roster: signRoster(root, "1", "1", [
              { deviceId: status.deviceId, key: dev1.publicJwk },
            ]),
          });

          // 1. Register defaults disabled/stopped; untrusted enable/start denied
          const reg = await client.serviceRegister({
            serviceId: "svc-gate",
            appCid: echoCid,
            restartPolicy: "on-failure",
          });
          expect(reg.service.enabled).toBe(false);
          expect(reg.service.desired).toBe("stopped");
          await expect(client.serviceEnable("svc-gate")).rejects.toMatchObject({
            code: "TRUST_DENIED",
          });

          // Approve all three apps
          for (const cid of [echoCid, crashCid, stuckCid]) {
            const v = await client.trustEvaluate({ appCid: cid });
            await client.trustApply({
              decision: signApprove(
                dev1,
                root.keyId,
                "1",
                cid,
                null,
                "1",
                v.barrier,
              ),
            });
          }

          // Still missing grant -> both enable and start denied until explicit authorize
          await expect(client.serviceEnable("svc-gate")).rejects.toMatchObject({
            code: "TRUST_DENIED",
          });
          await expect(client.serviceStart("svc-gate")).rejects.toMatchObject({
            code: "TRUST_DENIED",
          });
          await client.serviceAuthorize("svc-gate");
          await client.serviceEnable("svc-gate");
          expect((await client.serviceStart("svc-gate")).runtime.status).toBe(
            "running",
          );
          await client.serviceStop("svc-gate");

          // 2. Crash service circuit-breaker (5 failures within 120s -> failed -> resetFailed)
          await client.serviceRegister({
            serviceId: "svc-crash",
            appCid: crashCid,
            restartPolicy: "on-failure",
          });
          await client.serviceAuthorize("svc-crash");
          await client.serviceEnable("svc-crash");
          await client.serviceStart("svc-crash");
          await waitFor(
            async () =>
              (await client.serviceInspect("svc-crash")).runtime.status ===
              "failed",
            45_000,
            250,
          );
          await expect(client.serviceStart("svc-crash")).rejects.toMatchObject({
            code: "CIRCUIT_OPEN",
          });
          const resetView = await client.serviceResetFailed("svc-crash");
          expect(resetView.runtime.status).toBe("stopped");
          expect(resetView.runtime.consecutiveFailures).toBe(0);

          // 3. Concurrent open coalescing (3 parallel opens -> 1 created + 2 reused)
          const [o1, o2, o3] = await Promise.all([
            client.activityOpen({
              appCid: echoCid,
              targetId: "/docs/coalesce.md",
              canonicalTargetIdentity: "/docs/coalesce.md",
              participantId: "p1",
              leaseTtlMs: 60_000,
            }),
            client.activityOpen({
              appCid: echoCid,
              targetId: "/docs/coalesce.md",
              canonicalTargetIdentity: "/docs/coalesce.md",
              participantId: "p2",
              leaseTtlMs: 60_000,
            }),
            client.activityOpen({
              appCid: echoCid,
              targetId: "/docs/coalesce.md",
              canonicalTargetIdentity: "/docs/coalesce.md",
              participantId: "p3",
              leaseTtlMs: 60_000,
            }),
          ]);
          expect(o1.activityId).toBe(o2.activityId);
          expect(o2.activityId).toBe(o3.activityId);
          expect(o1.sessionId).toBe(o2.sessionId);
          expect(
            [o1.disposition, o2.disposition, o3.disposition].sort(),
          ).toEqual(["created", "reused", "reused"]);
          expect(o1.attachmentId).toBeNull();
          expect(o2.attachmentId).toBeNull();
          expect(o3.attachmentId).toBeNull();
          expect(o1.webUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/a\//);
          expect(o2.webUrl).toBe(o1.webUrl);
          expect(o3.webUrl).toBe(o1.webUrl);

          // Singleton rejects forceNew
          await expect(
            client.activityOpen({
              appCid: echoCid,
              singleton: true,
              forceNew: true,
            }),
          ).rejects.toMatchObject({ code: "SINGLETON_FORCE_NEW_REJECTED" });

          // Suspend seals o1 as terminal; reopening same target creates a new activityId
          await client.activityNotify({
            activityId: o1.activityId,
            payload: {
              data: Buffer.from("log-check", "utf8").toString("base64url"),
            },
          });
          await waitFor(async () => {
            const logs = await client.activityLogs({
              activityId: o1.activityId,
            });
            return Buffer.from(logs.data, "base64url")
              .toString("utf8")
              .includes("notify:log-check");
          }, 3_000);

          await client.activitySuspend(o1.activityId);
          const reopened = await client.activityOpen({
            appCid: echoCid,
            targetId: "/docs/coalesce.md",
            canonicalTargetIdentity: "/docs/coalesce.md",
            participantId: "p4",
            leaseTtlMs: 60_000,
          });
          expect(reopened.disposition).toBe("created");
          expect(reopened.activityId).not.toBe(o1.activityId);
          expect(reopened.sessionId).not.toBe(o1.sessionId);
          const reopenedReply = await client.activityRequest({
            activityId: reopened.activityId,
            payload: {
              data: Buffer.from("after-reopen", "utf8").toString("base64url"),
            },
          });
          expect(
            Buffer.from(reopenedReply.data, "base64url").toString("utf8"),
          ).toBe("echo:after-reopen");
          await client.activitySuspend(reopened.activityId);

          // 4. Handoff Note offline CAS, concurrent conflict, clear with history, idempotency
          const note0 = await client.noteGet(o1.activityId);
          expect(note0.version).toBe(0);
          expect(note0.text).toBeNull();

          const note1 = await client.noteSet({
            activityId: o1.activityId,
            expectedVersion: 0,
            text: "draft v1",
            operationId: "op-1",
            author: "alice",
          });
          expect(note1.note.version).toBe(1);

          // Concurrent same-version conflict
          const conflictResults = await Promise.allSettled([
            client.noteSet({
              activityId: o1.activityId,
              expectedVersion: 1,
              text: "v2-a",
              operationId: "op-2a",
            }),
            client.noteSet({
              activityId: o1.activityId,
              expectedVersion: 1,
              text: "v2-b",
              operationId: "op-2b",
            }),
          ]);
          const fulfilled = conflictResults.filter(
            (r) => r.status === "fulfilled",
          );
          const rejected = conflictResults.filter(
            (r) => r.status === "rejected",
          );
          expect(fulfilled).toHaveLength(1);
          expect(rejected).toHaveLength(1);
          expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
            code: "note_conflict",
            statusCode: 409,
          });

          // Clear preserves append-only history
          await client.noteSet({
            activityId: o1.activityId,
            expectedVersion: 2,
            text: null,
            operationId: "op-3",
            author: "bob",
          });
          expect((await client.noteGet(o1.activityId)).text).toBeNull();
          expect(
            (await client.noteHistory(o1.activityId)).entries,
          ).toHaveLength(3);

          // Idempotent replay vs tampered replay
          const replay = await client.noteSet({
            activityId: o1.activityId,
            expectedVersion: 0,
            text: "draft v1",
            operationId: "op-1",
            author: "alice",
          });
          expect(replay.idempotentReplay).toBe(true);
          expect(replay.note.version).toBe(1);

          await expect(
            client.noteSet({
              activityId: o1.activityId,
              expectedVersion: 3,
              text: "tampered",
              operationId: "op-1",
              author: "alice",
            }),
          ).rejects.toMatchObject({
            code: "idempotency_conflict",
            statusCode: 409,
          });

          // 5. Detached background LRU eviction (maxBackgroundActivities=2)
          const lru1 = await client.activityOpen({
            appCid: echoCid,
            forceNew: true,
            participantId: "lru-1",
          });
          await new Promise((r) => setTimeout(r, 150));
          const lru2 = await client.activityOpen({
            appCid: echoCid,
            forceNew: true,
            participantId: "lru-2",
          });
          await new Promise((r) => setTimeout(r, 150));
          const lru3 = await client.activityOpen({
            appCid: echoCid,
            forceNew: true,
            participantId: "lru-3",
          });

          await waitFor(async () => {
            const v1 = await client.activityInspect(lru1.activityId);
            const v2 = await client.activityInspect(lru2.activityId);
            const v3 = await client.activityInspect(lru3.activityId);
            return (
              v1.activity.lifecycle === "stopped" &&
              v1.activity.processState === "exited" &&
              v2.activity.linkState === "detached" &&
              v2.activity.processState === "running" &&
              v3.activity.linkState === "detached" &&
              v3.activity.processState === "running"
            );
          }, 8_000);

          // 6. Single 5s exit window on stuck-app
          const stuckAct = await client.activityOpen({
            appCid: stuckCid,
            forceNew: true,
            participantId: "stuck-5s",
            leaseTtlMs: 60_000,
          });
          const tStuck0 = Date.now();
          await client.activitySuspend(stuckAct.activityId);
          const stuckElapsed = Date.now() - tStuck0;
          expect(stuckElapsed).toBeGreaterThanOrEqual(4_500);
          expect(stuckElapsed).toBeLessThanOrEqual(9_500);
          expect(
            (await client.activityInspect(stuckAct.activityId)).activity
              .processState,
          ).toBe("exited");

          // 7. Orderly shutdown persists shutdownFence=true and stops cleanly
          await host.stop();
          const verifyStore = new L1Store(getL1StorePath(stateDir));
          try {
            expect(verifyStore.getWorkspace()?.shutdownFence).toBe(true);
          } finally {
            verifyStore.close();
          }
        } finally {
          await host.stop().catch(() => {});
          await chmod(rootPath, 0o666).catch(() => {});
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );

    it(
      "recovers desired=running service with strictly one new-boot run and at most one running L0 session after L0 crash (ISS-015, ISS-019)",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-l1-real-boot-recovery-"),
        );
        const stateDir = path.join(workDir, "state");
        const root = generateEd25519Identity();
        const dev1 = generateEd25519Identity();
        const rootPath = await writeReadOnlyRootJwk(workDir, root);

        const host = new L1Host({
          stateDir,
          initTrust: true,
          trustRoot: rootPath,
          verifyDirectory: false,
          maintenanceIntervalMs: 200,
          watchdogOptions: {
            probeIntervalMs: 200,
            disconnectThreshold: 1,
            initialBackoffMs: 100,
            maxBackoffMs: 500,
          },
        });

        try {
          const initialStatus = await host.start();
          const deviceId = initialStatus.deviceId;
          const oldBoot = parseCursor(initialStatus.kernel!.cursor).boot;
          const oldL0Pid = initialStatus.watchdog.pid;
          expect(oldL0Pid).toBeTypeOf("number");
          expect(oldL0Pid!).toBeGreaterThan(0);

          const client = new L1IpcClient({ endpoint: host.getEndpoint() });
          const echoCid = await buildAndImportAppBundle(
            workDir,
            "echo-boot-rec",
            ECHO_APP_SCRIPT,
            host,
          );

          await client.trustInstall({
            roster: signRoster(root, "1", "1", [
              { deviceId, key: dev1.publicJwk },
            ]),
          });
          const v0 = await client.trustEvaluate({ appCid: echoCid });
          await client.trustApply({
            decision: signApprove(
              dev1,
              root.keyId,
              "1",
              echoCid,
              null,
              "1",
              v0.barrier,
            ),
          });

          // svc-keep: desired=running; svc-stopped: enabled=true, desired=stopped
          await client.serviceRegister({
            serviceId: "svc-keep",
            appCid: echoCid,
            restartPolicy: "on-failure",
          });
          await client.serviceAuthorize("svc-keep");
          await client.serviceEnable("svc-keep");
          const keepView1 = await client.serviceStart("svc-keep");
          expect(keepView1.runtime.status).toBe("running");
          expect(keepView1.runtime.runGeneration).toBe(1);
          const oldRunId = keepView1.activeRun!.runId;

          await client.serviceRegister({
            serviceId: "svc-stopped",
            appCid: echoCid,
            restartPolicy: "on-failure",
          });
          await client.serviceAuthorize("svc-stopped");
          await client.serviceEnable("svc-stopped");
          await client.serviceStart("svc-stopped");
          await client.serviceStop("svc-stopped");

          // Force-kill ONLY the L0 kernel PID and continuously observe session.list during recovery
          let maxRunningSessions = 0;
          const pollState = { active: true };
          const poller = (async () => {
            while (pollState.active) {
              try {
                const listed = await host
                  .getKernelClient()
                  .session.list({ signal: AbortSignal.timeout(1_000) });
                const running = listed.processes.filter(
                  (p) => p.state.kind === "running",
                ).length;
                if (running > maxRunningSessions) {
                  maxRunningSessions = running;
                }
              } catch {
                // Expected transiently while L0 is restarting.
              }
              await new Promise((r) => setTimeout(r, 30));
            }
          })();

          process.kill(oldL0Pid!);

          let newBoot = oldBoot;
          try {
            await waitFor(
              async () => {
                try {
                  const st = await client.hostStatus();
                  if (!st.kernel) return false;
                  const curBoot = parseCursor(st.kernel.cursor).boot;
                  if (curBoot === oldBoot) return false;
                  const keep = await client.serviceInspect("svc-keep");
                  if (
                    keep.runtime.status === "running" &&
                    keep.activeRun?.kernelBoot === curBoot
                  ) {
                    newBoot = curBoot;
                    return true;
                  }
                  return false;
                } catch {
                  return false;
                }
              },
              20_000,
              100,
            );

            // Continue observing for 500ms after recovery to ensure no delayed duplicate launch
            await new Promise((r) => setTimeout(r, 500));
          } finally {
            pollState.active = false;
            await poller;
          }

          expect(newBoot).not.toBe(oldBoot);
          expect(maxRunningSessions).toBeLessThanOrEqual(1);

          const store = host.getStore();
          const oldRun = store.getRun(oldRunId);
          expect(oldRun?.status).toBe("lost");
          expect(oldRun?.exitAttribution).toBe("kernel_boot_changed");

          const allKeepRuns = store.listRunsByOwner("service", "svc-keep");
          const newBootRuns = allKeepRuns.filter(
            (r) => r.kernelBoot === newBoot,
          );
          expect(newBootRuns).toHaveLength(1);
          expect(newBootRuns[0]?.runGeneration).toBe(2);
          expect(newBootRuns[0]?.status).toBe("running");
          expect(
            allKeepRuns.some((r) => r.stopIntent === "reconcile_dedup"),
          ).toBe(false);

          const finalList = await host.getKernelClient().session.list();
          expect(
            finalList.processes.filter((p) => p.state.kind === "running"),
          ).toHaveLength(1);

          // Manually stopped service remains stopped (never revived)
          const stoppedView = await client.serviceInspect("svc-stopped");
          expect(stoppedView.service.enabled).toBe(true);
          expect(stoppedView.service.desired).toBe("stopped");
          expect(stoppedView.runtime.status).toBe("stopped");
          expect(stoppedView.activeRun).toBeNull();

          await host.stop();
        } finally {
          await host.stop().catch(() => {});
          await chmod(rootPath, 0o666).catch(() => {});
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "rejects non-0400 and hard-linked --trust-root files on POSIX with trust.unavailable (REG-02)",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-l1-real-trust-neg-"),
        );
        const root = generateEd25519Identity();
        const broadRootPath = path.join(workDir, "root-broad.jwk.json");
        const linkedRootPath = path.join(workDir, "root-linked.jwk.json");
        const hardlinkPath = path.join(workDir, "root-hardlink.jwk.json");
        let hostBroad: L1Host | undefined;
        let hostLinked: L1Host | undefined;

        try {
          // 1. Overly broad 0444 trust-root file rejected by real L0 kernel
          const stateBroad = path.join(workDir, "state-broad");
          await writeFile(
            broadRootPath,
            JSON.stringify(root.publicJwk),
            "utf8",
          );
          await chmod(broadRootPath, 0o444);

          hostBroad = new L1Host({
            stateDir: stateBroad,
            initTrust: true,
            trustRoot: broadRootPath,
            verifyDirectory: false,
          });
          await hostBroad.start();
          const clientBroad = new L1IpcClient({
            endpoint: hostBroad.getEndpoint(),
          });
          await expect(clientBroad.trustInspect()).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await hostBroad.stop();
          hostBroad = undefined;

          // 2. Hard-linked 0400 trust-root file rejected by real L0 kernel
          const stateLinked = path.join(workDir, "state-linked");
          await writeFile(
            linkedRootPath,
            JSON.stringify(root.publicJwk),
            "utf8",
          );
          await chmod(linkedRootPath, 0o400);
          await link(linkedRootPath, hardlinkPath);

          hostLinked = new L1Host({
            stateDir: stateLinked,
            initTrust: true,
            trustRoot: linkedRootPath,
            verifyDirectory: false,
          });
          await hostLinked.start();
          const clientLinked = new L1IpcClient({
            endpoint: hostLinked.getEndpoint(),
          });
          await expect(clientLinked.trustInspect()).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await hostLinked.stop();
          hostLinked = undefined;
        } finally {
          await hostBroad?.stop().catch(() => {});
          await hostLinked?.stop().catch(() => {});
          await chmod(broadRootPath, 0o666).catch(() => {});
          await chmod(linkedRootPath, 0o666).catch(() => {});
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );
  },
);
