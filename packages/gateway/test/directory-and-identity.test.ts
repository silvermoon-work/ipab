import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeCertSha256,
  deriveGatewaySanDns,
  verifyDirectoryEnvelope,
  verifyLeafCertificate,
  verifyRosterJws,
} from "../src/directory.js";
import {
  checkOpenSsl3,
  importGatewayIdentity,
  loadGatewayIdentity,
  showGatewayIdentity,
  validateIdentityAlias,
} from "../src/identity.js";
import {
  addRemote,
  getRemote,
  listRemotes,
  normalizeGatewayOrigin,
  removeRemote,
  validateRemoteAlias,
} from "../src/remotes.js";
import {
  createTestAuthorityFixture,
  createTestLeafIdentity,
} from "../../../test-support/gateway-pki.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-gw-id-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Gateway directory, leaf certificate, identity, and remotes (GW-01..GW-09)", () => {
  it("GW-01: validates RFC 5280 P-256 self-signed CA:false leaf certs and rejects non-compliant certs", () => {
    const valid = createTestLeafIdentity({ deviceId: "dev-alpha" });
    const parsed = verifyLeafCertificate(valid.certDer, "dev-alpha");
    expect(parsed.sanDns).toBe(deriveGatewaySanDns("dev-alpha"));
    expect(parsed.certSha256).toBe(computeCertSha256(valid.certDer));

    // Wrong deviceId / SAN mismatch
    expect(() => verifyLeafCertificate(valid.certDer, "dev-other")).toThrow();

    // CA:true rejected
    const caCert = createTestLeafIdentity({
      deviceId: "dev-ca",
      ca: true,
      includeKeyCertSign: true,
    });
    expect(() => verifyLeafCertificate(caCert.certDer, "dev-ca")).toThrow();

    // Missing EKU rejected
    const noEku = createTestLeafIdentity({
      deviceId: "dev-no-eku",
      includeServerAuth: false,
      includeClientAuth: false,
    });
    expect(() => verifyLeafCertificate(noEku.certDer, "dev-no-eku")).toThrow();

    // Expired cert rejected
    const expired = createTestLeafIdentity({
      deviceId: "dev-exp",
      notBefore: new Date(Date.now() - 120_000),
      notAfter: new Date(Date.now() - 60_000),
    });
    expect(() => verifyLeafCertificate(expired.certDer, "dev-exp")).toThrow();

    // Not-yet-valid cert rejected
    const future = createTestLeafIdentity({
      deviceId: "dev-future",
      notBefore: new Date(Date.now() + 60_000),
      notAfter: new Date(Date.now() + 120_000),
    });
    expect(() => verifyLeafCertificate(future.certDer, "dev-future")).toThrow();

    // D1 key-purpose isolation: Ed25519 TLS leaf certificates MUST be rejected (dedicated P-256 only)
    const edCert = createTestLeafIdentity({
      deviceId: "dev-ed",
      keyType: "ed25519",
    });
    expect(() => verifyLeafCertificate(edCert.certDer, "dev-ed")).toThrow(
      /dedicated P-256 EC key/i,
    );
  });

  it("GW-02 & GW-03: verifies signed directory envelope, anti-rollback serial, expiry, and key-purpose isolation", () => {
    const auth = createTestAuthorityFixture();
    const server = createTestLeafIdentity({ deviceId: "dev-server" });
    const client = createTestLeafIdentity({ deviceId: "dev-client" });

    const dirBytes = auth.signDirectory({
      serial: 5,
      members: [server, client],
    });
    const verified = verifyDirectoryEnvelope(dirBytes, {
      directorySigningPublicKey: auth.directoryPublicKey,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      expectedRoot: auth.rootKeyId,
      minSerial: 5n,
    });
    expect(verified.serial).toBe(5n);
    expect(verified.root).toBe(auth.rootKeyId);
    expect(verified.membersByDeviceId.size).toBe(2);
    expect(verified.membersByCertSha256.get(client.certSha256)?.deviceId).toBe(
      "dev-client",
    );

    // Anti-rollback: minSerial > serial rejected
    expect(() =>
      verifyDirectoryEnvelope(dirBytes, {
        directorySigningPublicKey: auth.directoryPublicKey,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
        minSerial: 6n,
      }),
    ).toThrow();

    // Expired directory rejected
    const expiredDir = auth.signDirectory({
      serial: 6,
      members: [server],
      expiresAt: new Date(Date.now() - 10_000)
        .toISOString()
        .replace(/\.\d{3}Z$/, "Z"),
    });
    expect(() =>
      verifyDirectoryEnvelope(expiredDir, {
        directorySigningPublicKey: auth.directoryPublicKey,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      }),
    ).toThrow();

    // GW-03: Key-purpose isolation — signing directory with Cold Root key MUST fail
    const rootSignedDir = auth.signDirectory({
      serial: 7,
      members: [server],
      overrideSigningKey: auth.rootPrivateKey,
    });
    expect(() =>
      verifyDirectoryEnvelope(rootSignedDir, {
        directorySigningPublicKey: auth.rootPublicKey,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      }),
    ).toThrow();

    // Tampered payload rejected
    const obj = JSON.parse(dirBytes.toString("utf8")) as {
      payload: string;
      signature: string;
    };
    const tampered = Buffer.from(
      JSON.stringify({
        ...obj,
        payload: `${obj.payload.slice(0, -2)}AA`,
      }),
      "utf8",
    );
    expect(() =>
      verifyDirectoryEnvelope(tampered, {
        directorySigningPublicKey: auth.directoryPublicKey,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      }),
    ).toThrow();
  });

  it("GW-04: verifies L0 Roster JWS against Cold Root and rejects forged/wrong-root JWS", () => {
    const auth = createTestAuthorityFixture();
    const otherAuth = createTestAuthorityFixture();

    const jws = auth.signRoster({
      generation: 2,
      epoch: 10,
      members: ["dev-server", "dev-client"],
    });
    const verified = verifyRosterJws(jws, auth.rootKeyId);
    expect(verified.root).toBe(auth.rootKeyId);
    expect(verified.generation).toBe(2n);
    expect(verified.epoch).toBe(10n);
    expect(verified.members.has("dev-client")).toBe(true);

    // Wrong expected root rejected
    expect(() => verifyRosterJws(jws, otherAuth.rootKeyId)).toThrow();
    // Malformed JWS rejected
    expect(() => verifyRosterJws("not.a.valid.jws", auth.rootKeyId)).toThrow();
  });

  it("GW-05: checkOpenSsl3 fails closed on missing binary or non-3.x OpenSSL", async () => {
    await expect(
      checkOpenSsl3({ opensslBin: "nonexistent-openssl-binary-xyz" }),
    ).rejects.toThrow();
  });

  it("GW-06: imports, loads, and shows immutable versioned Gateway identity with directory pinning", async () => {
    const dir = await makeTempDir();
    const auth = createTestAuthorityFixture();
    const leaf = createTestLeafIdentity({ deviceId: "dev-host-1" });
    const dirBytes = auth.signDirectory({ serial: 1, members: [leaf] });

    expect(() => validateIdentityAlias("../evil")).toThrow();

    const imported = await importGatewayIdentity({
      alias: "host-1",
      deviceId: "dev-host-1",
      keyPem: leaf.keyPem,
      leafDer: leaf.certDer,
      directoryJson: dirBytes,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      credentialsDir: dir,
    });
    expect(imported.alias).toBe("host-1");
    expect(imported.version).toBe("v1");
    expect(imported.certSha256).toBe(leaf.certSha256);
    expect(imported.hasDirectory).toBe(true);

    const shown = await showGatewayIdentity({
      alias: "host-1",
      credentialsDir: dir,
    });
    expect(shown.certSha256).toBe(leaf.certSha256);

    const loaded = await loadGatewayIdentity({
      alias: "host-1",
      credentialsDir: dir,
    });
    expect(loaded.deviceId).toBe("dev-host-1");
    expect(loaded.directoryRaw).not.toBeNull();
    expect(loaded.lastDirectorySerial).toBe(1n);

    // Mismatched key/cert rejected
    const otherLeaf = createTestLeafIdentity({ deviceId: "dev-host-1" });
    await expect(
      importGatewayIdentity({
        alias: "host-bad",
        deviceId: "dev-host-1",
        keyPem: otherLeaf.keyPem,
        leafDer: leaf.certDer,
        credentialsDir: dir,
      }),
    ).rejects.toThrow();
  });

  it("GW-07: manages remotes.json aliases and strictly validates HTTPS origins", async () => {
    const dir = await makeTempDir();
    const remotesPath = join(dir, "remotes.json");

    expect(normalizeGatewayOrigin("https://127.0.0.1:8443/")).toBe(
      "https://127.0.0.1:8443",
    );
    expect(() => normalizeGatewayOrigin("http://127.0.0.1:8443")).toThrow();
    expect(() =>
      normalizeGatewayOrigin("https://user:pass@127.0.0.1:8443"),
    ).toThrow();
    expect(() =>
      normalizeGatewayOrigin("https://127.0.0.1:8443/api"),
    ).toThrow();
    expect(() => validateRemoteAlias("../bad")).toThrow();

    expect(await listRemotes({ remotesPath })).toEqual([]);
    const added = await addRemote(
      {
        alias: "lab",
        origin: "https://127.0.0.1:8443",
        deviceId: "dev-lab",
        identityRef: "client-1",
      },
      { remotesPath },
    );
    expect(added.alias).toBe("lab");
    // Adding an already-existing alias must fail without silent overwrite
    await expect(
      addRemote(
        {
          alias: "lab",
          origin: "https://127.0.0.1:9443",
          deviceId: "dev-lab-2",
          identityRef: "client-2",
        },
        { remotesPath },
      ),
    ).rejects.toMatchObject({ code: "REMOTE_ALIAS_EXISTS" });
    expect((await getRemote("lab", { remotesPath }))?.origin).toBe(
      "https://127.0.0.1:8443",
    );
    expect((await listRemotes({ remotesPath })).length).toBe(1);
    expect(await removeRemote("lab", { remotesPath })).toBe(true);
    expect(await removeRemote("lab", { remotesPath })).toBe(false);

    // Corrupted JSON fails closed
    await writeFile(remotesPath, "{bad", "utf8");
    await expect(listRemotes({ remotesPath })).rejects.toThrow();
  });

  it("GW-06: verifyRootJwkMatchesId and verifyRosterJws({ requireSignature: true }) fail closed on malformed/missing cold-root pins", async () => {
    const { verifyRootJwkMatchesId, verifyRosterJws } =
      await import("../src/directory.js");
    const auth = createTestAuthorityFixture();

    expect(() => verifyRootJwkMatchesId(null, auth.rootKeyId)).toThrow(
      /missing or malformed/i,
    );
    expect(() => verifyRootJwkMatchesId([], auth.rootKeyId)).toThrow(
      /missing or malformed/i,
    );
    expect(() =>
      verifyRootJwkMatchesId(
        { kty: "RSA", crv: "Ed25519", x: "aa" },
        auth.rootKeyId,
      ),
    ).toThrow(/Ed25519 OKP/i);
    expect(() =>
      verifyRootJwkMatchesId(
        { kty: "OKP", crv: "Ed25519", x: "AAAA" },
        auth.rootKeyId,
      ),
    ).toThrow(/32 bytes/i);
    expect(() =>
      verifyRootJwkMatchesId(auth.rootPublicJwk, "wrong-root-id"),
    ).toThrow(/does not match expected Authority root/i);
    expect(
      verifyRootJwkMatchesId(auth.rootPublicJwk, auth.rootKeyId),
    ).toBeTruthy();

    const roster = auth.signRoster({
      generation: 1,
      epoch: 1,
      members: ["dev-a"],
    });
    expect(() =>
      verifyRosterJws(roster, auth.rootKeyId, undefined, {
        requireSignature: true,
      }),
    ).toThrow(/Pinned cold-root public key is required/i);

    // Reject private JWK fields (d, p, q, dp, dq, qi, oth, k) and unexpected fields
    const { sanitizeEd25519PublicJwk } = await import("../src/directory.js");
    const { validateLocalVerifiedProjection } =
      await import("../src/identity.js");
    for (const privField of ["d", "p", "q", "dp", "dq", "qi", "oth", "k"]) {
      expect(() =>
        sanitizeEd25519PublicJwk({
          ...auth.rootPublicJwk,
          [privField]: "secret-material",
        }),
      ).toThrow(/Private JWK field/i);
    }
    expect(() =>
      sanitizeEd25519PublicJwk({
        ...auth.rootPublicJwk,
        kid: "extra-field",
      }),
    ).toThrow(/Unexpected JWK field/i);
    const cleaned = sanitizeEd25519PublicJwk(auth.rootPublicJwk);
    expect(Object.keys(cleaned).sort()).toEqual(["crv", "kty", "x"]);

    // Reject malformed localVerifiedProjection
    expect(() => validateLocalVerifiedProjection(null)).toThrow(
      /must be a JSON object/i,
    );
    expect(() =>
      validateLocalVerifiedProjection({
        root: auth.rootKeyId,
        generation: "1",
        epoch: "1",
        rosterDigest: "a".repeat(64),
        members: {},
        extra: true,
      }),
    ).toThrow(/Unexpected field/i);
    expect(() =>
      validateLocalVerifiedProjection({
        root: auth.rootKeyId,
        generation: "1",
        epoch: "1",
        rosterDigest: "a".repeat(64),
        members: { "dev-a": "AAAA" },
      }),
    ).toThrow(/32 bytes/i);
    expect(() =>
      validateLocalVerifiedProjection({
        root: "   ",
        generation: "1",
        epoch: "1",
        rosterDigest: "a".repeat(64),
        members: { "dev-a": auth.rootPublicJwk.x },
      }),
    ).toThrow(/invalid or missing fields/i);
    expect(() =>
      validateLocalVerifiedProjection({
        root: auth.rootKeyId,
        generation: "bad",
        epoch: "1",
        rosterDigest: "a".repeat(64),
        members: { "dev-a": auth.rootPublicJwk.x },
      }),
    ).toThrow(/invalid or missing fields/i);
    expect(() =>
      validateLocalVerifiedProjection({
        root: auth.rootKeyId,
        generation: "1",
        epoch: "1",
        rosterDigest: "",
        members: { "dev-a": auth.rootPublicJwk.x },
      }),
    ).toThrow(/invalid or missing fields/i);
    expect(() =>
      validateLocalVerifiedProjection({
        root: auth.rootKeyId,
        generation: "1",
        epoch: "1",
        rosterDigest: "a".repeat(64),
        members: [],
      }),
    ).toThrow(/invalid or missing fields/i);
    expect(
      validateLocalVerifiedProjection({
        root: auth.rootKeyId,
        generation: "1",
        epoch: "1",
        rosterDigest: "a".repeat(64),
        members: {},
      }).members,
    ).toEqual({});
    expect(() =>
      validateLocalVerifiedProjection({
        root: auth.rootKeyId,
        generation: "1",
        epoch: "1",
        rosterDigest: "a".repeat(64),
        members: { "   ": auth.rootPublicJwk.x },
      }),
    ).toThrow(/non-empty deviceId/i);

    // syncLocalVerifiedProjectionsForRoot: missing dir -> 0; updates matching root only; skips unrelated/malformed entries
    const dir = await makeTempDir();
    const { syncLocalVerifiedProjectionsForRoot } =
      await import("../src/identity.js");
    const missingCount = await syncLocalVerifiedProjectionsForRoot({
      projection: {
        root: auth.rootKeyId,
        generation: "1",
        epoch: "1",
        rosterDigest: "a".repeat(64),
        members: { "dev-a": auth.rootPublicJwk.x },
      },
      credentialsDir: join(dir, "does-not-exist"),
    });
    expect(missingCount).toBe(0);

    const syncDir = join(dir, "sync-creds");
    const otherAuth = createTestAuthorityFixture();
    const leafA = createTestLeafIdentity({ deviceId: "dev-a" });
    const leafOther = createTestLeafIdentity({ deviceId: "dev-other" });
    await importGatewayIdentity({
      alias: "match-a",
      deviceId: "dev-a",
      keyPem: leafA.keyPem,
      leafDer: leafA.certDer,
      expectedRoot: auth.rootKeyId,
      rootPublicJwk: auth.rootPublicJwk,
      credentialsDir: syncDir,
    });
    await importGatewayIdentity({
      alias: "other-root",
      deviceId: "dev-other",
      keyPem: leafOther.keyPem,
      leafDer: leafOther.certDer,
      expectedRoot: otherAuth.rootKeyId,
      rootPublicJwk: otherAuth.rootPublicJwk,
      credentialsDir: syncDir,
    });
    // Non-matching filename, plain file with valid alias name, and corrupt instance dir
    await writeFile(join(syncDir, ".ignored"), "x", "utf8");
    await writeFile(join(syncDir, "plain-file"), "x", "utf8");
    const { mkdir: mkDirFs } = await import("node:fs/promises");
    await mkDirFs(join(syncDir, "corrupt-dir"), { recursive: true });
    await writeFile(
      join(syncDir, "corrupt-dir", "instance.json"),
      "{bad-json",
      "utf8",
    );

    const updated = await syncLocalVerifiedProjectionsForRoot({
      projection: {
        root: auth.rootKeyId,
        generation: "2",
        epoch: "2",
        rosterDigest: "b".repeat(64),
        members: { "dev-a": auth.rootPublicJwk.x },
      },
      credentialsDir: syncDir,
    });
    expect(updated).toBe(1);
    const loadedA = await loadGatewayIdentity({
      alias: "match-a",
      credentialsDir: syncDir,
    });
    expect(loadedA.localVerifiedProjection?.generation).toBe("2");
    const loadedOther = await loadGatewayIdentity({
      alias: "other-root",
      credentialsDir: syncDir,
    });
    expect(loadedOther.localVerifiedProjection).toBeNull();

    // Monotonicity: stale sync (gen 1 < gen 2) preserves gen 2 (0 updates); idempotent gen 2 -> 0 updates;
    // same-gen digest divergence throws REMOTE_ROSTER_DIVERGENCE; direct write rollback throws REMOTE_ROSTER_ROLLBACK.
    const { writeLocalVerifiedProjection } = await import("../src/identity.js");
    expect(
      await syncLocalVerifiedProjectionsForRoot({
        projection: {
          root: auth.rootKeyId,
          generation: "1",
          epoch: "1",
          rosterDigest: "1".repeat(64),
          members: { "dev-a": auth.rootPublicJwk.x },
        },
        credentialsDir: syncDir,
      }),
    ).toBe(0);
    expect(
      await syncLocalVerifiedProjectionsForRoot({
        projection: {
          root: auth.rootKeyId,
          generation: "2",
          epoch: "2",
          rosterDigest: "b".repeat(64),
          members: { "dev-a": auth.rootPublicJwk.x },
        },
        credentialsDir: syncDir,
      }),
    ).toBe(0);
    await expect(
      syncLocalVerifiedProjectionsForRoot({
        projection: {
          root: auth.rootKeyId,
          generation: "2",
          epoch: "2",
          rosterDigest: "c".repeat(64),
          members: { "dev-a": auth.rootPublicJwk.x },
        },
        credentialsDir: syncDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });

    // Direct writeLocalVerifiedProjection: idempotent same-digest, rollback rejected, divergence rejected
    await writeLocalVerifiedProjection({
      alias: "match-a",
      projection: {
        root: auth.rootKeyId,
        generation: "2",
        epoch: "2",
        rosterDigest: "b".repeat(64),
        members: { "dev-a": auth.rootPublicJwk.x },
      },
      credentialsDir: syncDir,
    });
    await expect(
      writeLocalVerifiedProjection({
        alias: "match-a",
        projection: {
          root: auth.rootKeyId,
          generation: "1",
          epoch: "1",
          rosterDigest: "1".repeat(64),
          members: { "dev-a": auth.rootPublicJwk.x },
        },
        credentialsDir: syncDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_ROLLBACK" });
    await expect(
      writeLocalVerifiedProjection({
        alias: "match-a",
        projection: {
          root: auth.rootKeyId,
          generation: "2",
          epoch: "2",
          rosterDigest: "d".repeat(64),
          members: { "dev-a": auth.rootPublicJwk.x },
        },
        credentialsDir: syncDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });

    // Stale re-import via importGatewayIdentity must fail closed on rollback & divergence, preserving gen 2
    await expect(
      importGatewayIdentity({
        alias: "match-a",
        deviceId: "dev-a",
        keyPem: leafA.keyPem,
        leafDer: leafA.certDer,
        expectedRoot: auth.rootKeyId,
        rootPublicJwk: auth.rootPublicJwk,
        localVerifiedProjection: {
          root: auth.rootKeyId,
          generation: "1",
          epoch: "1",
          rosterDigest: "1".repeat(64),
          members: { "dev-a": auth.rootPublicJwk.x },
        },
        credentialsDir: syncDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_ROLLBACK" });

    await expect(
      importGatewayIdentity({
        alias: "match-a",
        deviceId: "dev-a",
        keyPem: leafA.keyPem,
        leafDer: leafA.certDer,
        expectedRoot: auth.rootKeyId,
        rootPublicJwk: auth.rootPublicJwk,
        localVerifiedProjection: {
          root: auth.rootKeyId,
          generation: "2",
          epoch: "2",
          rosterDigest: "e".repeat(64),
          members: { "dev-a": auth.rootPublicJwk.x },
        },
        credentialsDir: syncDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });

    // Equal (generation, epoch, rosterDigest) with altered members MUST reject with REMOTE_ROSTER_DIVERGENCE
    // (never silently treated as idempotent or allowed to restore a revoked member).
    const alteredMembersProj = {
      root: auth.rootKeyId,
      generation: "2",
      epoch: "2",
      rosterDigest: "b".repeat(64),
      members: {
        "dev-a": auth.rootPublicJwk.x,
        "dev-revoked": otherAuth.rootPublicJwk.x,
      },
    };
    await expect(
      writeLocalVerifiedProjection({
        alias: "match-a",
        projection: alteredMembersProj,
        credentialsDir: syncDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });
    await expect(
      syncLocalVerifiedProjectionsForRoot({
        projection: alteredMembersProj,
        credentialsDir: syncDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });
    await expect(
      importGatewayIdentity({
        alias: "match-a",
        deviceId: "dev-a",
        keyPem: leafA.keyPem,
        leafDer: leafA.certDer,
        expectedRoot: auth.rootKeyId,
        rootPublicJwk: auth.rootPublicJwk,
        localVerifiedProjection: alteredMembersProj,
        credentialsDir: syncDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });

    // Same member count (1) but altered memberX value also rejects REMOTE_ROSTER_DIVERGENCE
    await expect(
      writeLocalVerifiedProjection({
        alias: "match-a",
        projection: {
          root: auth.rootKeyId,
          generation: "2",
          epoch: "2",
          rosterDigest: "b".repeat(64),
          members: { "dev-a": otherAuth.rootPublicJwk.x },
        },
        credentialsDir: syncDir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });

    // (a) Strictly fail-closed lock: a held lock (even with old mtime > 30s) is NEVER evicted;
    //     competing writer waits until release, or fails closed with REMOTE_IDENTITY_LOCK_TIMEOUT while leaving lock intact.
    const { readFile, utimes } = await import("node:fs/promises");
    const liveLockPath = join(syncDir, "match-a", ".instance.lock");
    await writeFile(
      liveLockPath,
      JSON.stringify({
        pid: process.pid,
        token: "paused-owner-token",
        createdAt: Date.now() - 60_000,
      }),
      "utf8",
    );
    const past = new Date(Date.now() - 60_000);
    await utimes(liveLockPath, past, past);

    // Competing writer times out with REMOTE_IDENTITY_LOCK_TIMEOUT and NEVER evicts paused owner's lock
    await expect(
      writeLocalVerifiedProjection({
        alias: "match-a",
        projection: {
          root: auth.rootKeyId,
          generation: "2",
          epoch: "2",
          rosterDigest: "b".repeat(64),
          members: { "dev-a": auth.rootPublicJwk.x },
        },
        credentialsDir: syncDir,
        lockTimeoutMs: 40,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_LOCK_TIMEOUT" });
    expect(await readFile(liveLockPath, "utf8")).toContain(
      "paused-owner-token",
    );

    // Once released, competing writer proceeds cleanly
    setTimeout(() => {
      void rm(liveLockPath, { force: true });
    }, 20);
    await writeLocalVerifiedProjection({
      alias: "match-a",
      projection: {
        root: auth.rootKeyId,
        generation: "2",
        epoch: "2",
        rosterDigest: "b".repeat(64),
        members: { "dev-a": auth.rootPublicJwk.x },
      },
      credentialsDir: syncDir,
    });

    // (b) Real 6-process concurrency race + concurrent localVerifiedProjection & remoteRosterWatermark updates
    const { spawn } = await import("node:child_process");
    const { pathToFileURL } = await import("node:url");
    const { updateRemoteRosterWatermark } = await import("../src/identity.js");

    const identityModuleUrl = pathToFileURL(
      join(process.cwd(), "dist", "identity.js"),
    ).href;
    const workerScript = `
      import { writeLocalVerifiedProjection } from ${JSON.stringify(identityModuleUrl)};
      const [alias, credsDir, root, gen, digest, memberX] = process.argv.slice(1);
      try {
        await writeLocalVerifiedProjection({
          alias,
          credentialsDir: credsDir,
          projection: {
            root,
            generation: gen,
            epoch: gen,
            rosterDigest: digest,
            members: { "dev-a": memberX },
          },
        });
        process.stdout.write(JSON.stringify({ ok: true, gen }));
      } catch (err) {
        process.stdout.write(JSON.stringify({ ok: false, gen, code: err?.code ?? "UNKNOWN" }));
      }
    `;

    const runWorker = (gen: string, digest: string) =>
      new Promise<{ ok: boolean; gen: string; code?: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              workerScript,
              "match-a",
              syncDir,
              auth.rootKeyId,
              gen,
              digest,
              auth.rootPublicJwk.x,
            ],
            { stdio: ["ignore", "pipe", "pipe"], shell: false },
          );
          let out = "";
          let errOut = "";
          child.stdout.on("data", (d: Buffer) => {
            out += d.toString("utf8");
          });
          child.stderr.on("data", (d: Buffer) => {
            errOut += d.toString("utf8");
          });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code !== 0) {
              reject(new Error(`Worker exited ${String(code)}: ${errOut}`));
              return;
            }
            resolve(
              JSON.parse(out) as { ok: boolean; gen: string; code?: string },
            );
          });
        },
      );

    // Spawn 6 real OS child processes concurrently racing gen 1, 3, 4, 5, 5(divergent), 6
    const procResults = await Promise.all([
      runWorker("1", "1".repeat(64)),
      runWorker("3", "3".repeat(64)),
      runWorker("4", "4".repeat(64)),
      runWorker("5", "5".repeat(64)),
      runWorker("5", "f".repeat(64)),
      runWorker("6", "6".repeat(64)),
    ]);
    for (const r of procResults) {
      if (!r.ok) {
        expect([
          "REMOTE_ROSTER_ROLLBACK",
          "REMOTE_ROSTER_DIVERGENCE",
        ]).toContain(r.code);
      }
    }
    // At least gen 6 must have succeeded
    expect(procResults.some((r) => r.gen === "6" && r.ok)).toBe(true);

    // Also race updateRemoteRosterWatermark across interleaved generations
    const wmResults = await Promise.allSettled(
      [3, 6, 4, 2, 5, 6].map((g) =>
        updateRemoteRosterWatermark({
          alias: "match-a",
          watermark: {
            root: auth.rootKeyId,
            generation: String(g),
            epoch: String(g),
            rosterDigest: String(g).repeat(64),
          },
          credentialsDir: syncDir,
        }),
      ),
    );
    for (const r of wmResults) {
      if (r.status === "rejected") {
        expect((r.reason as { code?: string } | undefined)?.code).toBe(
          "REMOTE_ROSTER_ROLLBACK",
        );
      }
    }

    const finalLoaded = await loadGatewayIdentity({
      alias: "match-a",
      credentialsDir: syncDir,
    });
    expect(finalLoaded.localVerifiedProjection?.generation).toBe("6");
    expect(finalLoaded.localVerifiedProjection?.epoch).toBe("6");
    expect(finalLoaded.remoteRosterWatermark?.generation).toBe("6");
    expect(finalLoaded.remoteRosterWatermark?.epoch).toBe("6");
  });
});
