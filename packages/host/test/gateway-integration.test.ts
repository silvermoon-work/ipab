import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importGatewayIdentity } from "@ipab/gateway";
import type { HostApi, HostCallContext } from "@ipab/host-client";
import { KernelProtocolError, type KernelClient } from "@ipab/kernel-client";
import { doctorDevice } from "../src/doctor.js";
import {
  GatewayLifecycle,
  createEmbeddedGatewayController,
  diagnoseGatewayConfig,
} from "../src/gateway-controller.js";
import { GatewayMembershipSource } from "../src/gateway-membership.js";
import { HandoffNoteError } from "../src/l1-handoff-note.js";
import { createL1HostApi, type L1HostApiDeps } from "../src/l1-host-api.js";
import { L1StoreError } from "../src/l1-store.js";
import {
  createTestAuthorityFixture,
  createTestLeafIdentity,
} from "./helpers/pki-fixture.js";

function createTestRosterFixture(): {
  rootKeyId: string;
  signRoster(input: {
    generation: number;
    epoch: number;
    members: string[];
  }): string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  const rootKeyId = `ed25519:${createHash("sha256").update(rawPub).digest("hex")}`;
  return {
    rootKeyId,
    signRoster(input) {
      const header = Buffer.from(
        JSON.stringify({ alg: "EdDSA", typ: "ipab-roster-v1+jws" }),
        "utf8",
      ).toString("base64url");
      const payload = Buffer.from(
        JSON.stringify({
          root: rootKeyId,
          generation: input.generation,
          epoch: input.epoch,
          members: input.members,
        }),
        "utf8",
      ).toString("base64url");
      const signingInput = `${header}.${payload}`;
      const sig = sign(
        null,
        Buffer.from(signingInput, "utf8"),
        privateKey,
      ).toString("base64url");
      return `${signingInput}.${sig}`;
    },
  };
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-host-gw-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("@ipab/host Gateway integration (GW-25..GW-28)", () => {
  it("GW-25 & GW-26: GatewayMembershipSource verifies L0 roster JWS and fans out invalidations", async () => {
    const auth = createTestRosterFixture();
    const roster = auth.signRoster({
      generation: 3,
      epoch: 7,
      members: ["dev-a", "dev-b"],
    });

    const inspect = vi.fn().mockResolvedValue({
      root: auth.rootKeyId,
      generation: "3",
      epoch: "7",
      roster,
    });

    const source = new GatewayMembershipSource({
      getKernelClient: () =>
        ({ trust: { inspect } }) as unknown as KernelClient,
    });

    const snap = await source.readCurrent();
    expect(snap.root).toBe(auth.rootKeyId);
    expect(snap.generation).toBe(3n);
    expect(snap.epoch).toBe(7n);
    expect(snap.members.has("dev-a")).toBe(true);
    expect(snap.members.has("dev-b")).toBe(true);

    // Invalidation fan-out (including resilience to throwing listener)
    const onInv = vi.fn();
    const unsubThrow = source.onInvalidate(() => {
      throw new Error("boom");
    });
    const unsub = source.onInvalidate(onInv);
    source.invalidate();
    expect(onInv).toHaveBeenCalledTimes(1);
    unsub();
    unsubThrow();
    source.invalidate();
    expect(onInv).toHaveBeenCalledTimes(1);

    // D1: Inconsistent Authority vs signed roster generation/epoch must fail closed
    const mismatchedRoster = auth.signRoster({
      generation: 5,
      epoch: 9,
      members: ["dev-a"],
    });
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "3",
      epoch: "7",
      roster: mismatchedRoster,
    });
    const ac = new AbortController();
    await expect(source.readCurrent(ac.signal)).rejects.toThrow(
      /Inconsistent L0 Authority/,
    );

    // Null roster after seeing a signed roster fails closed (anti-rollback)
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "3",
      epoch: "7",
      roster: null,
    });
    await expect(source.readCurrent()).rejects.toThrow(
      /no active signed roster/,
    );

    // Fresh source with no prior watermark and no selfDeviceId yields empty member set
    const freshSource = new GatewayMembershipSource({
      getKernelClient: () =>
        ({ trust: { inspect } }) as unknown as KernelClient,
    });
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "0",
      epoch: "0",
      roster: null,
    });
    const emptySnap = await freshSource.readCurrent();
    expect(emptySnap.members.size).toBe(0);
    expect(emptySnap.rawRosterJws).toBe("");
  });

  it("GW-06 & GW-25: enforces host self-membership and persisted anti-rollback / same-generation divergence across restarts", async () => {
    const dir = await makeTempDir();
    const watermarkPath = join(dir, "gateway", "roster-watermark.json");
    const auth = createTestRosterFixture();
    const otherAuth = createTestRosterFixture();

    const gen2Roster = auth.signRoster({
      generation: 2,
      epoch: 2,
      members: ["dev-self", "dev-peer"],
    });
    const gen2Divergent = auth.signRoster({
      generation: 2,
      epoch: 2,
      members: ["dev-self"],
    });
    const gen1Rollback = auth.signRoster({
      generation: 1,
      epoch: 2,
      members: ["dev-self", "dev-peer"],
    });
    const epochRollback = auth.signRoster({
      generation: 3,
      epoch: 1,
      members: ["dev-self", "dev-peer"],
    });
    const gen3Valid = auth.signRoster({
      generation: 3,
      epoch: 2,
      members: ["dev-self", "dev-peer"],
    });

    const inspect = vi.fn();
    const makeSource = () =>
      new GatewayMembershipSource({
        getKernelClient: () =>
          ({ trust: { inspect } }) as unknown as KernelClient,
        selfDeviceId: "dev-self",
        watermarkPath,
      });

    // Initial boot persists watermark at (gen=2, epoch=2)
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "2",
      epoch: "2",
      roster: gen2Roster,
    });
    const s1 = makeSource();
    const snap1 = await s1.readCurrent();
    expect(snap1.generation).toBe(2n);

    // Null roster fails closed when selfDeviceId/watermark is active
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "3",
      epoch: "3",
      roster: null,
    });
    await expect(s1.readCurrent()).rejects.toThrow(/no active signed roster/);

    // Simulated restart: fresh GatewayMembershipSource loads persisted watermark (gen=2, epoch=2)
    const s2 = makeSource();
    // Generation rollback rejected across restart
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "1",
      epoch: "2",
      roster: gen1Rollback,
    });
    await expect(s2.readCurrent()).rejects.toThrow(/Roster rollback detected/);

    // Epoch rollback rejected across restart
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "3",
      epoch: "1",
      roster: epochRollback,
    });
    await expect(s2.readCurrent()).rejects.toThrow(/Roster rollback detected/);

    // Same-generation digest divergence rejected across restart
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "2",
      epoch: "2",
      roster: gen2Divergent,
    });
    await expect(s2.readCurrent()).rejects.toThrow(
      /Same-generation roster divergence/,
    );

    // Root mismatch rejected across restart
    const otherRoster = otherAuth.signRoster({
      generation: 3,
      epoch: 3,
      members: ["dev-self"],
    });
    inspect.mockResolvedValueOnce({
      root: otherAuth.rootKeyId,
      generation: "3",
      epoch: "3",
      roster: otherRoster,
    });
    await expect(s2.readCurrent()).rejects.toThrow(
      /does not match persisted watermark root/,
    );

    // Strictly higher generation advances persisted watermark cleanly
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "3",
      epoch: "2",
      roster: gen3Valid,
    });
    const snap3 = await s2.readCurrent();
    expect(snap3.generation).toBe(3n);

    // Explicit tuple serial recording (idempotent when <= existing) and epoch-gap persistence across restart
    s2.setDirectorySerial(2n);
    const tupleKey = `${auth.rootKeyId}|dev-peer|test-x`;
    await s2.recordRevokedTupleSerial(tupleKey, 2n);
    await s2.recordRevokedTupleSerial(tupleKey, 1n);

    const gen6EpochGap = auth.signRoster({
      generation: 6,
      epoch: 5,
      members: ["dev-self"],
    });
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "6",
      epoch: "5",
      roster: gen6EpochGap,
    });
    const snap6 = await s2.readCurrent();
    expect(snap6.requiredDirectoryMinGeneration).toBe(6n);
    expect(snap6.revokedTupleMinSerials?.get(tupleKey)).toBe(2n);

    const sReloaded = makeSource();
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "6",
      epoch: "5",
      roster: gen6EpochGap,
    });
    const snap6Reloaded = await sReloaded.readCurrent();
    expect(snap6Reloaded.requiredDirectoryMinGeneration).toBe(6n);
    expect(snap6Reloaded.revokedTupleMinSerials?.get(tupleKey)).toBe(2n);

    // Self-removal on refresh fails closed AND persists watermark (gen=7, epoch=7) before rejecting
    const selfRemovedGen7 = auth.signRoster({
      generation: 7,
      epoch: 7,
      members: ["dev-peer"],
    });
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "7",
      epoch: "7",
      roster: selfRemovedGen7,
    });
    await expect(sReloaded.readCurrent()).rejects.toThrow(
      /not present in the active/,
    );

    // Rolling back to gen=6 epoch=5 after persisted self-removal is rejected across restart
    const sAfterSelfRemoval = makeSource();
    inspect.mockResolvedValueOnce({
      root: auth.rootKeyId,
      generation: "6",
      epoch: "5",
      roster: gen6EpochGap,
    });
    await expect(sAfterSelfRemoval.readCurrent()).rejects.toThrow(
      /Roster rollback detected/,
    );

    // Corrupt watermark file fails closed on restart
    await writeFile(watermarkPath, "{not-valid-json", "utf8");
    const s3 = makeSource();
    await expect(s3.readCurrent()).rejects.toThrow(
      /Failed to load persisted roster watermark/,
    );
  });

  it("GW-27: L1HostApi enforces ctx.source='local' on host.shutdown and trust.install, allows remote trust.apply({ roster }), and fires onTrustMutated", async () => {
    const trustApply = vi.fn().mockResolvedValue({ applied: true });
    const auth = createTestAuthorityFixture();
    const rosterGen1 = auth.signRoster({
      generation: 1,
      epoch: 1,
      members: ["dev-local", "dev-peer", "dev-other"],
    });
    const rosterGen2 = auth.signRoster({
      generation: 2,
      epoch: 1,
      members: ["dev-local", "dev-peer"],
    });
    const rosterGen2Fork = auth.signRoster({
      generation: 2,
      epoch: 1,
      members: ["dev-local", "dev-other"],
    });
    const rosterDowngradeEpoch = auth.signRoster({
      generation: 3,
      epoch: 0,
      members: ["dev-local", "dev-peer"],
    });
    const otherAuth = createTestAuthorityFixture();
    const wrongRootRoster = otherAuth.signRoster({
      generation: 2,
      epoch: 1,
      members: ["dev-local", "dev-peer"],
    });

    let currentAuthority: {
      root: string;
      generation: string;
      epoch: string;
      roster: string | null;
    } = {
      root: auth.rootKeyId,
      generation: "1",
      epoch: "1",
      roster: rosterGen1,
    };

    const cleanupEvents: string[] = [];
    const trustInstall = vi
      .fn()
      .mockImplementation((inp: { roster?: string }) => {
        cleanupEvents.push("kernel-install");
        if (inp.roster === rosterGen2) {
          currentAuthority = {
            root: auth.rootKeyId,
            generation: "2",
            epoch: "1",
            roster: rosterGen2,
          };
        }
        return Promise.resolve({ root: currentAuthority.root });
      });
    const onTrustMutationStart = vi.fn().mockImplementation(() => {
      cleanupEvents.push("fence-start");
    });
    const onTrustMutated = vi.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      cleanupEvents.push("cleanup-done");
    });
    const onShutdown = vi.fn();

    const deps: L1HostApiDeps = {
      getStatus: () =>
        ({}) as unknown as ReturnType<L1HostApiDeps["getStatus"]>,
      getDeviceId: () => "dev-local",
      getKernelClient: () =>
        ({
          trust: {
            apply: trustApply,
            install: trustInstall,
            inspect: vi
              .fn()
              .mockImplementation(() => Promise.resolve(currentAuthority)),
            evaluate: vi.fn(),
            list: vi.fn(),
          },
        }) as unknown as KernelClient,
      serviceManager: {} as unknown as L1HostApiDeps["serviceManager"],
      activityManager: {} as unknown as L1HostApiDeps["activityManager"],
      handoffNote: {} as unknown as L1HostApiDeps["handoffNote"],
      isStopping: () => false,
      requestShutdown: onShutdown,
      onTrustMutationStart,
      onTrustMutated,
    };
    const api = createL1HostApi(deps);

    const ac = new AbortController();
    const remoteCtx: HostCallContext = {
      source: "remote",
      principal: {
        deviceId: "dev-peer",
        root: auth.rootKeyId,
        generation: 1n,
        epoch: 1n,
      },
      signal: ac.signal,
    };
    const localCtx: HostCallContext = {
      source: "local",
      signal: ac.signal,
    };

    // Remote host.shutdown -> 403 LOCAL_ONLY_OPERATION
    await expect(api.host.shutdown(remoteCtx)).rejects.toMatchObject({
      code: "LOCAL_ONLY_OPERATION",
      statusCode: 403,
    });
    expect(onShutdown).not.toHaveBeenCalled();

    // Remote trust.install -> 403 LOCAL_ONLY_OPERATION
    await expect(
      api.trust.install(
        { root: auth.rootKeyId, roster: rosterGen2 } as unknown as Parameters<
          HostApi["trust"]["install"]
        >[0],
        remoteCtx,
      ),
    ).rejects.toMatchObject({
      code: "LOCAL_ONLY_OPERATION",
      statusCode: 403,
    });
    expect(trustInstall).not.toHaveBeenCalled();

    // Both decision and roster -> 400 INVALID_INPUT
    await expect(
      api.trust.apply(
        { decision: "d", roster: rosterGen2 } as unknown as Parameters<
          HostApi["trust"]["apply"]
        >[0],
        remoteCtx,
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });

    // Local trust.apply({ roster }) -> rejected (400 INVALID_INPUT)
    await expect(
      api.trust.apply({ roster: rosterGen2 }, localCtx),
    ).rejects.toMatchObject({
      statusCode: 400,
    });

    // Wrong root / bad signature -> 403 FORBIDDEN
    await expect(
      api.trust.apply({ roster: wrongRootRoster }, remoteCtx),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    // Replay / non-increasing generation -> 403 FORBIDDEN
    await expect(
      api.trust.apply({ roster: rosterGen1 }, remoteCtx),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    // Decreasing epoch -> 403 FORBIDDEN
    await expect(
      api.trust.apply({ roster: rosterDowngradeEpoch }, remoteCtx),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    // Uninitialized Authority -> 403 FORBIDDEN (no remote bootstrap)
    const savedAuth = currentAuthority;
    currentAuthority = { root: "", generation: "0", epoch: "0", roster: null };
    await expect(
      api.trust.apply({ roster: rosterGen2 }, remoteCtx),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    currentAuthority = savedAuth;

    // Revoked / non-member caller -> 403 MEMBER_REVOKED
    await expect(
      api.trust.apply(
        { roster: rosterGen2 },
        {
          ...remoteCtx,
          principal: { ...remoteCtx.principal, deviceId: "dev-outsider" },
        },
      ),
    ).rejects.toMatchObject({ code: "MEMBER_REVOKED", statusCode: 403 });

    // Serialized concurrent same-generation updates: first succeeds AND awaits cleanup BEFORE resolving; second fails 403!
    const [firstRes, secondRes] = await Promise.allSettled([
      api.trust.apply({ roster: rosterGen2 }, remoteCtx).then((r) => {
        cleanupEvents.push("caller-resolved");
        return r;
      }),
      api.trust.apply({ roster: rosterGen2Fork }, remoteCtx),
    ]);
    expect(firstRes.status).toBe("fulfilled");
    expect(secondRes.status).toBe("rejected");
    if (secondRes.status === "rejected") {
      expect(secondRes.reason).toMatchObject({
        code: "FORBIDDEN",
        statusCode: 403,
      });
    }
    expect(trustInstall).toHaveBeenCalledTimes(1);
    expect(onTrustMutationStart).toHaveBeenCalledTimes(1);
    expect(onTrustMutated).toHaveBeenCalledTimes(1);
    expect(cleanupEvents).toEqual([
      "fence-start",
      "kernel-install",
      "cleanup-done",
      "caller-resolved",
    ]);

    // D3 serialized revalidation edge cases:
    // 0. Empty roster string -> 400 INVALID_INPUT
    await expect(
      api.trust.apply({ roster: "" }, remoteCtx),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });

    // 0b. Corrupted current L0 Authority roster -> 503 TRUST_UNAVAILABLE
    const savedAuth2 = currentAuthority;
    currentAuthority = {
      ...savedAuth2,
      roster: "not-a-valid-jws",
    };
    await expect(
      api.trust.apply({ roster: rosterGen2 }, remoteCtx),
    ).rejects.toMatchObject({ code: "TRUST_UNAVAILABLE", statusCode: 503 });

    // 0c. Mismatched current L0 Authority generation vs signed roster -> 503 TRUST_UNAVAILABLE
    currentAuthority = {
      ...savedAuth2,
      generation: "99",
    };
    await expect(
      api.trust.apply({ roster: rosterGen2 }, remoteCtx),
    ).rejects.toMatchObject({ code: "TRUST_UNAVAILABLE", statusCode: 503 });
    currentAuthority = savedAuth2;

    // 1. Missing authenticated peer deviceId -> 403 FORBIDDEN
    await expect(
      api.trust.apply(
        { roster: rosterGen2 },
        {
          ...remoteCtx,
          principal: { ...remoteCtx.principal, deviceId: "" },
        },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    // Local host.shutdown -> allowed
    const shut = await api.host.shutdown(localCtx);
    expect(shut.stopping).toBe(true);
    expect(onShutdown).toHaveBeenCalledTimes(1);

    // activities.logs with offset & limit
    const logsApi = createL1HostApi({
      ...deps,
      activityManager: {
        readLogs: vi.fn().mockResolvedValue({ entries: [], nextOffset: 0 }),
      } as unknown as L1HostApiDeps["activityManager"],
    });
    await logsApi.activities.logs(
      { activityId: "act-1", offset: "0", limit: 5 },
      localCtx,
    );
    await logsApi.activities.logs({ activityId: "act-1" }, localCtx);

    // mapError coverage: KernelProtocolError -> 502, L1StoreError -> mapped status, unknown Error -> 500, non-Error -> 500
    for (const thrown of [
      new KernelProtocolError("bad proto"),
      new L1StoreError("NOT_FOUND", "missing row"),
      new L1StoreError("UNKNOWN_STORE_CODE" as never, "other"),
      new HandoffNoteError("UNKNOWN_NOTE_CODE" as never, "note err", {
        currentVersion: 1,
        currentText: "existing",
      }),
      new Error("unexpected"),
      "raw-string-error",
    ]) {
      const errApi = createL1HostApi({
        ...deps,
        getKernelClient: () =>
          ({
            trust: {
              inspect: vi.fn().mockRejectedValue(thrown),
            },
          }) as unknown as KernelClient,
      });
      await expect(errApi.trust.inspect(localCtx)).rejects.toThrow();
    }
  });

  it("GW-28: createEmbeddedGatewayController degrades independently to unavailable when credentials are missing without throwing", async () => {
    const dir = await makeTempDir();
    const auth = createTestRosterFixture();

    const controller = createEmbeddedGatewayController({
      stateDir: dir,
      hostApi: {} as unknown as HostApi,
      membership: {
        readCurrent: () =>
          Promise.resolve({
            root: auth.rootKeyId,
            generation: 1n,
            epoch: 1n,
            members: new Set(["dev-host"]),
            rawRosterJws: "",
            rosterDigest: "",
          }),
        onInvalidate: () => () => {},
      },
      deviceId: "dev-host",
    });

    const lifecycle = new GatewayLifecycle({ controller });
    await lifecycle.startAsync(dir);
    const status = lifecycle.getStatus();
    expect(status.state).toBe("disabled");
    expect(status.listening).toBe(false);

    // Pre-aborted start fails closed with GATEWAY_ABORTED
    const abortedAc = new AbortController();
    abortedAc.abort();
    await expect(
      controller.start(
        { host: "127.0.0.1", port: 0, identityRef: "missing-alias" },
        abortedAc.signal,
      ),
    ).rejects.toThrow();

    // Explicitly invoking controller.start with missing identity degrades cleanly (throws GatewayHttpError / RemoteError, never crashes host)
    const ac = new AbortController();
    await expect(
      controller.start(
        { host: "127.0.0.1", port: 0, identityRef: "missing-alias" },
        ac.signal,
      ),
    ).rejects.toThrow();
    expect(controller.status?.().state).toBe("unavailable");
    await lifecycle.stop();
  });

  it("WI102: GatewayLifecycle sanitizes and preserves remote member connection and lastSuccessAt projection", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        "gateway.enabled": true,
        "gateway.host": "127.0.0.1",
        "gateway.port": 8443,
        "gateway.identityRef": "ref:host-a",
      }),
      "utf8",
    );

    const lifecycle = new GatewayLifecycle({
      controller: {
        start: () => Promise.resolve(),
        status: () => ({
          enabled: true,
          state: "listening",
          reason: null,
          listening: true,
          endpoint: "https://127.0.0.1:8443",
          lastSuccessAt: "2026-04-20T00:00:00.000Z",
          members: [
            {
              deviceId: "dev-peer-1",
              authorized: true,
              connected: true,
              activeConnections: 1,
              activeStreams: 0,
              lastSuccessAt: "2026-04-20T00:00:00.000Z",
            },
            // Malformed entry should be stripped by sanitizeControllerStatus
            { deviceId: "" } as unknown as NonNullable<
              ReturnType<GatewayLifecycle["getStatus"]>["members"]
            >[number],
          ],
        }),
        stop: () => Promise.resolve(),
      },
    });

    await lifecycle.startAsync(dir);
    const st = lifecycle.getStatus();
    expect(st.listening).toBe(true);
    expect(st.lastSuccessAt).toBe("2026-04-20T00:00:00.000Z");
    expect(st.members).toEqual([
      {
        deviceId: "dev-peer-1",
        authorized: true,
        connected: true,
        activeConnections: 1,
        activeStreams: 0,
        lastSuccessAt: "2026-04-20T00:00:00.000Z",
      },
    ]);
    await lifecycle.stop();
  });

  it("GW-28b: diagnoseGatewayConfig and GatewayLifecycle cover missing port/identity, timeout, and failure degradation", async () => {
    const dir = await makeTempDir();

    // Corrupt config
    await writeFile(join(dir, "config.json"), "{bad", "utf8");
    const corrupt = await diagnoseGatewayConfig(dir);
    expect(corrupt.validated).toBeNull();
    expect(corrupt.status.state).toBe("unavailable");

    // Enabled without port
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ "gateway.enabled": true }),
      "utf8",
    );
    const noPort = await diagnoseGatewayConfig(dir);
    expect(noPort.status.reason).toBe("PORT_REQUIRED");

    // Enabled with port, without identityRef
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ "gateway.enabled": true, "gateway.port": 9443 }),
      "utf8",
    );
    const noId = await diagnoseGatewayConfig(dir);
    expect(noId.status.reason).toBe("IDENTITY_REQUIRED");

    // Enabled with valid port, host, identityRef
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        "gateway.enabled": true,
        "gateway.port": 9443,
        "gateway.host": "127.0.0.1",
        "gateway.identityRef": "ref:srv",
      }),
      "utf8",
    );
    const valid = await diagnoseGatewayConfig(dir);
    expect(valid.validated).toEqual({
      host: "127.0.0.1",
      port: 9443,
      identityRef: "ref:srv",
    });

    // Lifecycle timeout degradation
    const slowLifecycle = new GatewayLifecycle({
      initTimeoutMs: 25,
      stopTimeoutMs: 50,
      controller: {
        start: () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 200);
          }),
        stop: () => Promise.resolve(),
      },
    });
    await slowLifecycle.startAsync(dir);
    expect(slowLifecycle.getStatus().reason).toBe("GATEWAY_TIMEOUT");
    await slowLifecycle.stop();

    // Lifecycle listening + status throws fallback
    let throwStatus = false;
    const activeLifecycle = new GatewayLifecycle({
      controller: {
        start: () => Promise.resolve(),
        status: () => {
          if (throwStatus) throw new Error("status boom");
          return {
            enabled: true,
            state: "listening",
            reason: null,
            listening: true,
            endpoint: "https://127.0.0.1:9443",
          };
        },
        stop: () => Promise.resolve(),
      },
    });
    await activeLifecycle.startAsync(dir);
    expect(activeLifecycle.getStatus()).toMatchObject({
      state: "listening",
      listening: true,
      endpoint: "https://127.0.0.1:9443",
    });
    throwStatus = true;
    expect(activeLifecycle.getStatus().state).toBe("unavailable");
    await activeLifecycle.stop();

    // Lifecycle start error degradation
    const errLifecycle = new GatewayLifecycle({
      controller: {
        start: () => {
          throw new Error("sync boom");
        },
        stop: () => Promise.resolve(),
      },
    });
    await errLifecycle.startAsync(dir);
    expect(errLifecycle.getStatus().state).toBe("unavailable");
    await errLifecycle.stop();
    // Lifecycle with no controller
    const noCtrl = new GatewayLifecycle();
    await noCtrl.startAsync(dir);
    expect(noCtrl.getStatus().state).toBe("unavailable");
    await noCtrl.stop();

    // Lifecycle with throwing status() and failing start()
    const badStatus = new GatewayLifecycle({
      controller: {
        start: () => Promise.resolve(),
        status: () => {
          throw new Error("boom");
        },
        stop: () => Promise.reject(new Error("stop-boom")),
      },
    });
    await badStatus.startAsync(dir);
    expect(badStatus.getStatus().reason).toBe("GATEWAY_FAILED");
    await badStatus.stop();

    const failStart = new GatewayLifecycle({
      controller: {
        start: () => Promise.reject(new Error("start-boom")),
        stop: () => Promise.resolve(),
      },
    });
    await failStart.startAsync(dir);
    expect(failStart.getStatus().state).toBe("unavailable");
    await failStart.stop();

    // doctorDevice basic paths: missing dir, fix creates dir, non-directory file
    const missingDir = join(dir, "missing-state");
    const docMissing = await doctorDevice(missingDir, process.env);
    expect(
      docMissing.checks.some(
        (c) => c.id === "state-dir" && c.status === "missing",
      ),
    ).toBe(true);
    const docFixed = await doctorDevice(missingDir, process.env, { fix: true });
    expect(
      docFixed.checks.some((c) => c.id === "state-dir" && c.status === "ok"),
    ).toBe(true);
    const notADir = join(dir, "not-a-dir");
    await writeFile(notADir, "file", "utf8");
    const docFile = await doctorDevice(notADir, process.env);
    expect(
      docFile.checks.some(
        (c) => c.id === "state-dir" && c.status === "invalid",
      ),
    ).toBe(true);
  });

  it("GW-28c: createEmbeddedGatewayController exercises mismatch, missing dir/key, and live start/stop", async () => {
    const dir = await makeTempDir();
    const credsDir = join(dir, "creds");
    const env = { ...process.env, IPAB_GATEWAY_CREDENTIALS_DIR: credsDir };
    const auth = createTestAuthorityFixture();
    const leaf = createTestLeafIdentity({ deviceId: "dev-host" });
    const otherLeaf = createTestLeafIdentity({ deviceId: "dev-other" });
    const dirRaw = auth.signDirectory({
      serial: 1,
      members: [leaf],
    });

    const membership = {
      readCurrent: () =>
        Promise.resolve({
          root: auth.rootKeyId,
          generation: 1n,
          epoch: 1n,
          members: new Set(["dev-host"]),
          memberKeys: new Map([["dev-host", leaf.memberX]]),
          rawRosterJws: auth.signRoster({
            generation: 1,
            epoch: 1,
            members: ["dev-host"],
          }),
          rosterDigest: "d",
        }),
      onInvalidate: () => () => {},
    };

    // 1. Device ID mismatch
    await importGatewayIdentity({
      alias: "wrong",
      deviceId: "dev-other",
      keyPem: otherLeaf.keyPem,
      leafDer: otherLeaf.certDer,
      credentialsDir: credsDir,
    });
    const ctrl = createEmbeddedGatewayController({
      stateDir: dir,
      hostApi: {} as unknown as HostApi,
      membership,
      deviceId: "dev-host",
      env,
    });
    await expect(
      ctrl.start(
        { host: "127.0.0.1", port: 0, identityRef: "ref:wrong" },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "IDENTITY_DEVICE_MISMATCH" });

    // 2. Missing directory file
    await importGatewayIdentity({
      alias: "nodir",
      deviceId: "dev-host",
      keyPem: leaf.keyPem,
      leafDer: leaf.certDer,
      credentialsDir: credsDir,
    });
    await expect(
      ctrl.start(
        { host: "127.0.0.1", port: 0, identityRef: "ref:nodir" },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "DIRECTORY_MISSING" });

    // 3. Directory file present on disk, but missing pinned directory key
    const dirFile = join(dir, "custom-directory.json");
    await writeFile(dirFile, dirRaw);
    await expect(
      ctrl.start(
        {
          host: "127.0.0.1",
          port: 0,
          identityRef: "ref:nodir",
          directoryPath: dirFile,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "DIRECTORY_KEY_MISSING" });

    // 4. Full valid embedded start, status, mutation barrier, and stop
    await importGatewayIdentity({
      alias: "valid",
      deviceId: "dev-host",
      keyPem: leaf.keyPem,
      leafDer: leaf.certDer,
      directoryJson: dirRaw,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      credentialsDir: credsDir,
    });
    ctrl.beginTrustMutationBarrier?.();
    await ctrl.endTrustMutationBarrier?.();
    await ctrl.start(
      { host: "127.0.0.1", port: 0, identityRef: "ref:valid" },
      new AbortController().signal,
    );
    expect(ctrl.status?.().listening).toBe(true);
    ctrl.beginTrustMutationBarrier?.();
    await ctrl.endTrustMutationBarrier?.();
    await ctrl.stop(new AbortController().signal);
    // Calling stop again is a no-op; status reports NOT_STARTED
    await ctrl.stop(new AbortController().signal);
    expect(ctrl.status?.().reason).toBe("NOT_STARTED");

    // GatewayLifecycle barrier forwarding (both native barrier and refreshMembership fallback)
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        "gateway.enabled": true,
        "gateway.port": 9443,
        "gateway.host": "127.0.0.1",
        "gateway.identityRef": "ref:valid",
      }),
      "utf8",
    );
    let barrierBegan = 0;
    let barrierEnded = 0;
    const barrierLc = new GatewayLifecycle({
      controller: {
        start: () => Promise.resolve(),
        beginTrustMutationBarrier: () => {
          barrierBegan += 1;
        },
        endTrustMutationBarrier: () => {
          barrierEnded += 1;
          return Promise.resolve();
        },
        stop: () => Promise.resolve(),
      },
    });
    barrierLc.beginTrustMutationBarrier();
    await barrierLc.endTrustMutationBarrier();
    expect(barrierBegan).toBe(0);
    await barrierLc.startAsync(dir);
    barrierLc.beginTrustMutationBarrier();
    await barrierLc.endTrustMutationBarrier();
    expect(barrierBegan).toBe(1);
    expect(barrierEnded).toBe(1);
    await barrierLc.stop();

    let fallbackRefreshed = 0;
    const fallbackLc = new GatewayLifecycle({
      controller: {
        start: () => Promise.resolve(),
        refreshMembership: () => {
          fallbackRefreshed += 1;
          return Promise.resolve();
        },
        stop: () => Promise.resolve(),
      },
    });
    await fallbackLc.startAsync(dir);
    fallbackLc.beginTrustMutationBarrier();
    await fallbackLc.endTrustMutationBarrier();
    expect(fallbackRefreshed).toBe(1);
    await fallbackLc.stop();

    // Bare alias (no ref: prefix) also resolves cleanly
    await ctrl.start(
      { host: "127.0.0.1", port: 0, identityRef: "valid" },
      new AbortController().signal,
    );
    expect(ctrl.status?.().listening).toBe(true);
    await ctrl.stop(new AbortController().signal);

    // GatewayLifecycle with concurrent stop() deduplication and sync-throwing controller.start
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        "gateway.enabled": true,
        "gateway.port": 9443,
        "gateway.host": "127.0.0.1",
        "gateway.identityRef": "ref:valid",
      }),
      "utf8",
    );
    const syncThrow = new GatewayLifecycle({
      controller: {
        start: () => {
          throw new Error("sync-boom");
        },
        stop: () => Promise.resolve(),
      },
    });
    await syncThrow.startAsync(dir);
    expect(syncThrow.getStatus().state).toBe("unavailable");
    await Promise.all([syncThrow.stop(), syncThrow.stop()]);

    // Non-Error rejection in controller.start
    const nonErr = new GatewayLifecycle({
      controller: {
        start: () => Promise.reject(new Error("string-err")),
        status: () => ({
          enabled: true,
          state: "listening",
          reason: null,
          listening: true,
        }),
        stop: () => Promise.resolve(),
      },
    });
    await nonErr.startAsync(dir);
    await nonErr.stop();

    // Enabled config with invalid host
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        "gateway.enabled": true,
        "gateway.port": 9443,
        "gateway.host": "not-an-ip",
        "gateway.identityRef": "ref:valid",
      }),
      "utf8",
    );
    const badHost = await diagnoseGatewayConfig(dir);
    expect(badHost.validated).toBeNull();

    // GatewayMembershipSource: null roster, higher verified gen/epoch, and throwing listener
    const nullRosterSrc = new GatewayMembershipSource({
      getKernelClient: () =>
        ({
          trust: {
            inspect: () =>
              Promise.resolve({
                root: auth.rootKeyId,
                generation: "1",
                epoch: "1",
                roster: null,
              }),
          },
        }) as unknown as KernelClient,
    });
    const emptySnap = await nullRosterSrc.readCurrent(
      new AbortController().signal,
    );
    expect(emptySnap.members.size).toBe(0);

    // D1: inconsistent Authority vs signed roster generation/epoch MUST fail closed (never Math.max)
    const mismatchedRoster = auth.signRoster({
      generation: 5,
      epoch: 7,
      members: ["dev-host"],
    });
    const mismatchedSrc = new GatewayMembershipSource({
      getKernelClient: () =>
        ({
          trust: {
            inspect: () =>
              Promise.resolve({
                root: auth.rootKeyId,
                generation: "1",
                epoch: "1",
                roster: mismatchedRoster,
              }),
          },
        }) as unknown as KernelClient,
    });
    await expect(mismatchedSrc.readCurrent()).rejects.toThrow(
      /Inconsistent L0 Authority/i,
    );
    const unsubThrow = mismatchedSrc.onInvalidate(() => {
      throw new Error("listener-err");
    });
    mismatchedSrc.invalidate();
    unsubThrow();
  });

  it("GW-06 Host L0 refresh: GatewayMembershipSource atomically refreshes matching identity localVerifiedProjection on disk including member removals", async () => {
    const { loadGatewayIdentity } = await import("@ipab/gateway");
    const dir = await makeTempDir();
    const credsDir = join(dir, "creds");
    const auth = createTestAuthorityFixture();
    const hostLeaf = createTestLeafIdentity({ deviceId: "dev-host" });
    const peerLeaf = createTestLeafIdentity({ deviceId: "dev-peer" });

    // Import identity WITHOUT any manual localVerifiedProjection
    const dirRaw = auth.signDirectory({
      serial: 1,
      members: [hostLeaf, peerLeaf],
    });
    await importGatewayIdentity({
      alias: "cli-auto",
      deviceId: "dev-peer",
      keyPem: peerLeaf.keyPem,
      leafDer: peerLeaf.certDer,
      directoryJson: dirRaw,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      credentialsDir: credsDir,
    });
    expect(
      (
        await loadGatewayIdentity({
          alias: "cli-auto",
          credentialsDir: credsDir,
        })
      ).localVerifiedProjection,
    ).toBeNull();

    const gen1Roster = auth.signRoster({
      generation: 1,
      epoch: 1,
      members: ["dev-host", "dev-peer"],
    });
    const gen2Shrink = auth.signRoster({
      generation: 2,
      epoch: 2,
      members: ["dev-host"],
    });

    const inspect = vi
      .fn()
      .mockResolvedValueOnce({
        root: auth.rootKeyId,
        generation: "1",
        epoch: "1",
        roster: gen1Roster,
      })
      .mockResolvedValueOnce({
        root: auth.rootKeyId,
        generation: "2",
        epoch: "2",
        roster: gen2Shrink,
      });

    const src = new GatewayMembershipSource({
      getKernelClient: () =>
        ({ trust: { inspect } }) as unknown as KernelClient,
      selfDeviceId: "dev-host",
      watermarkPath: join(dir, "roster-watermark.json"),
      syncCredentialsDir: credsDir,
    });

    // 1. Initial L0 refresh populates localVerifiedProjection with both members
    await src.readCurrent();
    const id1 = await loadGatewayIdentity({
      alias: "cli-auto",
      credentialsDir: credsDir,
    });
    expect(id1.localVerifiedProjection?.generation).toBe("1");
    expect(
      Object.keys(id1.localVerifiedProjection?.members ?? {}).sort(),
    ).toEqual(["dev-host", "dev-peer"]);

    // 2. Local L0 member removal automatically updates localVerifiedProjection on disk (no manual edit)
    await src.readCurrent();
    const id2 = await loadGatewayIdentity({
      alias: "cli-auto",
      credentialsDir: credsDir,
    });
    expect(id2.localVerifiedProjection?.generation).toBe("2");
    expect(id2.localVerifiedProjection?.epoch).toBe("2");
    expect(Object.keys(id2.localVerifiedProjection?.members ?? {})).toEqual([
      "dev-host",
    ]);
  });

  it("GW-06 multi-instance anti-rollback: stale same-root Host B sharing credentialsDir cannot downgrade gen2->gen1 or restore revoked member C", async () => {
    const {
      loadGatewayIdentity,
      writeLocalVerifiedProjection,
      syncLocalVerifiedProjectionsForRoot,
    } = await import("@ipab/gateway");
    const dir = await makeTempDir();
    const credsDir = join(dir, "shared-creds");
    const auth = createTestAuthorityFixture();
    const leafA = createTestLeafIdentity({ deviceId: "dev-a" });
    const leafB = createTestLeafIdentity({ deviceId: "dev-b" });
    const leafC = createTestLeafIdentity({ deviceId: "dev-c" });
    const dirRaw = auth.signDirectory({
      serial: 1,
      members: [leafA, leafB, leafC],
    });

    for (const [alias, leaf] of [
      ["host-a", leafA],
      ["host-b", leafB],
    ] as const) {
      await importGatewayIdentity({
        alias,
        deviceId: leaf.deviceId,
        keyPem: leaf.keyPem,
        leafDer: leaf.certDer,
        directoryJson: dirRaw,
        directoryPublicKeyPem: auth.directoryPublicKeyPem,
        expectedRoot: auth.rootKeyId,
        credentialsDir: credsDir,
      });
    }

    const gen1Roster = auth.signRoster({
      generation: 1,
      epoch: 1,
      members: ["dev-a", "dev-b", "dev-c"],
    });
    const gen2Roster = auth.signRoster({
      generation: 2,
      epoch: 2,
      members: ["dev-a", "dev-b"],
    });
    const gen2Divergent = auth.signRoster({
      generation: 2,
      epoch: 2,
      members: ["dev-a", "dev-c"],
    });

    const hostASource = new GatewayMembershipSource({
      getKernelClient: () =>
        ({
          trust: {
            inspect: () =>
              Promise.resolve({
                root: auth.rootKeyId,
                generation: "2",
                epoch: "2",
                roster: gen2Roster,
              }),
          },
        }) as unknown as KernelClient,
      selfDeviceId: "dev-a",
      watermarkPath: join(dir, "host-a-watermark.json"),
      syncCredentialsDir: credsDir,
    });

    const staleHostBSource = new GatewayMembershipSource({
      getKernelClient: () =>
        ({
          trust: {
            inspect: () =>
              Promise.resolve({
                root: auth.rootKeyId,
                generation: "1",
                epoch: "1",
                roster: gen1Roster,
              }),
          },
        }) as unknown as KernelClient,
      selfDeviceId: "dev-b",
      watermarkPath: join(dir, "host-b-watermark.json"),
      syncCredentialsDir: credsDir,
    });

    // 1. Host A reads gen2/epoch2 {A, B} (C removed) -> updates both shared identities
    await hostASource.readCurrent();
    for (const alias of ["host-a", "host-b"]) {
      const id = await loadGatewayIdentity({ alias, credentialsDir: credsDir });
      expect(id.localVerifiedProjection?.generation).toBe("2");
      expect(id.localVerifiedProjection?.epoch).toBe("2");
      expect(id.localVerifiedProjection?.members["dev-c"]).toBeUndefined();
    }

    // 2. Stale Host B with its own watermark reads gen1/epoch1 {A, B, C} -> MUST NOT downgrade gen2->gen1 or restore C!
    await staleHostBSource.readCurrent();
    for (const alias of ["host-a", "host-b"]) {
      const id = await loadGatewayIdentity({ alias, credentialsDir: credsDir });
      expect(id.localVerifiedProjection?.generation).toBe("2");
      expect(id.localVerifiedProjection?.epoch).toBe("2");
      expect(
        Object.keys(id.localVerifiedProjection?.members ?? {}).sort(),
      ).toEqual(["dev-a", "dev-b"]);
      expect(id.localVerifiedProjection?.members["dev-c"]).toBeUndefined();
    }

    // 3. Direct writeLocalVerifiedProjection rejects rollback & same-generation divergence
    const currentProj = (
      await loadGatewayIdentity({ alias: "host-a", credentialsDir: credsDir })
    ).localVerifiedProjection!;
    await expect(
      writeLocalVerifiedProjection({
        alias: "host-a",
        projection: {
          ...currentProj,
          generation: "1",
          epoch: "1",
          rosterDigest: "1".repeat(64),
        },
        credentialsDir: credsDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_ROLLBACK" });

    await expect(
      writeLocalVerifiedProjection({
        alias: "host-a",
        projection: {
          ...currentProj,
          rosterDigest: "f".repeat(64),
        },
        credentialsDir: credsDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });

    // 4. syncLocalVerifiedProjectionsForRoot rejects same-generation divergence
    await expect(
      syncLocalVerifiedProjectionsForRoot({
        projection: {
          ...currentProj,
          rosterDigest: createHash("sha256")
            .update(gen2Divergent, "utf8")
            .digest("hex"),
        },
        credentialsDir: credsDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });
  });
});
