import { describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import * as rawCodec from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import {
  AUTH_TIMESTAMP_SKEW_MS,
  DEFAULT_HUB_LIMITS,
  HubError,
  NonceReplayCache,
  bootstrapAuthScope,
  canonicalJson,
  decodeBlocksFromCar,
  decodeDagCborBlock,
  encodeBlocksToCar,
  encodeDagCborBlock,
  hashFsMutationOps,
  normalizeHubUrl,
  parseHubPermissions,
  sha256Hex,
  signHubAuthority,
  signHubHeadAttestation,
  signHubHttpRequest,
  signHubMemberProfile,
  verifyCidBytes,
  verifyHubAuthority,
  verifyHubHeadAttestation,
  verifyHubHttpRequest,
  verifyHubHttpRequestSignature,
  verifyHubMemberProfile,
  type Identity,
} from "../src/index.js";

async function createIdentity(): Promise<Identity> {
  const pair = await generateKeyPair();
  return { publicKey: pair.publicRaw, privateKey: pair.privatePkcs8 };
}

describe("@ipab/hub-protocol (TC-01)", { tags: ["unit"] }, () => {
  it("canonicalizes JSON deterministically and hashes bytes", () => {
    const a = canonicalJson({
      b: 2,
      a: 1,
      c: undefined,
      nested: [{ z: 1, a: 2 }],
    });
    const b = canonicalJson({ nested: [{ a: 2, z: 1 }], a: 1, b: 2 });
    expect(a).toBe(b);
    expect(canonicalJson(null)).toBe("null");
    expect(() => canonicalJson(Number.NaN)).toThrow(HubError);
    expect(() => canonicalJson(Number.POSITIVE_INFINITY)).toThrow(HubError);
    expect(() => canonicalJson(Number.NEGATIVE_INFINITY)).toThrow(HubError);
    expect(() => canonicalJson(undefined)).toThrow(HubError);
    expect(() => canonicalJson([1, undefined])).toThrow(HubError);
    expect(sha256Hex(new TextEncoder().encode("hello"))).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    const h1 = hashFsMutationOps([
      { op: "set", path: "docs/a.txt", expectedCid: null, targetCid: "bafy1" },
    ]);
    const h2 = hashFsMutationOps([
      { op: "set", path: "docs/b.txt", expectedCid: null, targetCid: "bafy1" },
    ]);
    expect(h1).not.toBe(h2);
  });

  it("normalizes Hub URLs and rejects invalid URLs", () => {
    expect(normalizeHubUrl("https://hub.example.com/")).toBe(
      "https://hub.example.com",
    );
    expect(normalizeHubUrl("https://hub.example.com:443/base///")).toBe(
      "https://hub.example.com/base",
    );
    expect(normalizeHubUrl("http://127.0.0.1:8787/")).toBe(
      "http://127.0.0.1:8787",
    );
    expect(normalizeHubUrl("http://localhost:8787")).toBe(
      "http://localhost:8787",
    );
    expect(normalizeHubUrl("http://[::1]:8787/")).toBe("http://[::1]:8787");

    expect(() => normalizeHubUrl("not-a-url")).toThrow(HubError);
    expect(() => normalizeHubUrl("http://hub.example.com")).toThrow(HubError);
    expect(() => normalizeHubUrl("ftp://hub.example.com")).toThrow(HubError);
    expect(() => normalizeHubUrl("https://user:pass@hub.example.com")).toThrow(
      HubError,
    );
    expect(() => normalizeHubUrl("https://hub.example.com?a=1")).toThrow(
      HubError,
    );
    expect(() => normalizeHubUrl("https://hub.example.com#frag")).toThrow(
      HubError,
    );
  });

  it("parses and validates Hub permissions", () => {
    expect(parseHubPermissions(["read"])).toEqual(["read"]);
    expect(parseHubPermissions(["write"])).toEqual(["read", "write"]);
    expect(parseHubPermissions(["write", "read", "read"])).toEqual([
      "read",
      "write",
    ]);

    expect(() => parseHubPermissions([])).toThrow(HubError);
    expect(() => parseHubPermissions("read")).toThrow(HubError);
    expect(() => parseHubPermissions(["admin"])).toThrow(HubError);
  });

  it("builds bootstrap auth scope and rejects empty inputs", () => {
    expect(bootstrapAuthScope("ownerKey", " HUB.Example.COM ")).toBe(
      "ownerKey@hub.example.com",
    );
    expect(() => bootstrapAuthScope("", "hub.example.com")).toThrow(HubError);
    expect(() => bootstrapAuthScope("ownerKey", "   ")).toThrow(HubError);
  });

  it("signs and verifies HTTP requests with swarmId and bootstrap scope", async () => {
    const identity = await createIdentity();
    const now = 1_700_000_000_000;
    const bodyBytes = new TextEncoder().encode('{"ok":true}');

    const header = await signHubHttpRequest({
      method: "POST",
      pathAndQuery: "/v1/fs/mutate",
      swarmId: "0123456789abcdef",
      bodyBytes,
      identity,
      ts: now,
      nonce: "nonce-1",
    });

    const verified = await verifyHubHttpRequestSignature({
      authorizationHeader: header,
      method: "POST",
      pathAndQuery: "/v1/fs/mutate",
      swarmId: "0123456789abcdef",
      bodyBytes,
      nowMs: now,
    });
    expect(verified).toEqual({
      publicKey: identity.publicKey,
      ts: now,
      nonce: "nonce-1",
      usedBootstrap: false,
    });

    // Bootstrap scope fallback
    const bootHeader = await signHubHttpRequest({
      method: "GET",
      pathAndQuery: "/v1/info",
      owner: identity.publicKey,
      host: "127.0.0.1:8787",
      bodyBytes: new Uint8Array(),
      identity,
      ts: now,
      nonce: "boot-nonce",
    });
    const bootVerified = await verifyHubHttpRequestSignature({
      authorizationHeader: bootHeader,
      method: "GET",
      pathAndQuery: "/v1/info",
      swarmId: "0123456789abcdef",
      bootstrapScope: bootstrapAuthScope(identity.publicKey, "127.0.0.1:8787"),
      bodyBytes: new Uint8Array(),
      nowMs: now,
    });
    expect(bootVerified.usedBootstrap).toBe(true);

    // Reject missing scope and invalid nonce when signing
    await expect(
      signHubHttpRequest({
        method: "GET",
        pathAndQuery: "/v1/info",
        bodyBytes: new Uint8Array(),
        identity,
      }),
    ).rejects.toThrow(HubError);
    await expect(
      signHubHttpRequest({
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: "0123456789abcdef",
        bodyBytes: new Uint8Array(),
        identity,
        nonce: "bad nonce!",
      }),
    ).rejects.toThrow(HubError);

    // Reject tampered body, wrong header format, expired timestamp, bad key/sig
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: header,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate",
        swarmId: "0123456789abcdef",
        bodyBytes: new TextEncoder().encode('{"ok":false}'),
        nowMs: now,
      }),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: undefined,
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: "0123456789abcdef",
        bodyBytes: new Uint8Array(),
        nowMs: now,
      }),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: "IPAB-Ed25519 broken",
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: "0123456789abcdef",
        bodyBytes: new Uint8Array(),
        nowMs: now,
      }),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader:
          'IPAB-Ed25519 key="k", ts="abc", nonce="n", sig="s"',
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: "0123456789abcdef",
        bodyBytes: new Uint8Array(),
        nowMs: now,
      }),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: header,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate",
        swarmId: "0123456789abcdef",
        bodyBytes,
        nowMs: now + AUTH_TIMESTAMP_SKEW_MS + 1000,
      }),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: `IPAB-Ed25519 key="not-base64-key", ts="${now}", nonce="n1", sig="bad"`,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate",
        swarmId: "0123456789abcdef",
        bodyBytes,
        nowMs: now,
      }),
    ).rejects.toThrow(HubError);
    // Reject duplicate and unknown Authorization header parameters
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: `${header}, extra="1"`,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate",
        swarmId: "0123456789abcdef",
        bodyBytes,
        nowMs: now,
      }),
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: `${header}, nonce="nonce-1"`,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate",
        swarmId: "0123456789abcdef",
        bodyBytes,
        nowMs: now,
      }),
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });

  it("enforces NonceReplayCache TTL expiration, fail-closed capacity, and per-key isolation", async () => {
    const cache = new NonceReplayCache(2, 100);
    expect(cache.checkAndRecord("k1", "n1", 1000, 500)).toBe(true);
    expect(cache.checkAndRecord("k1", "n1", 1200, 500)).toBe(false);
    expect(cache.size).toBe(1);

    // Fill to capacity: unexpired nonces must NEVER be evicted (fail-closed)
    expect(cache.checkAndRecord("k1", "n2", 1200, 500)).toBe(true);
    expect(cache.checkAndRecordDetailed("k1", "n3", 1200, 500)).toBe(
      "capacity_exceeded",
    );
    expect(cache.checkAndRecord("k1", "n3", 1200, 500)).toBe(false);
    expect(cache.size).toBe(2);
    // Original n1 must still be rejected as replayed (not evicted!)
    expect(cache.checkAndRecordDetailed("k1", "n1", 1200, 500)).toBe(
      "replayed",
    );

    // Per-key bucket isolation: k1 hitting its per-key cap cannot starve k2
    const isolated = new NonceReplayCache(4, 100, 2);
    expect(isolated.checkAndRecord("k1", "a", 1000, 500)).toBe(true);
    expect(isolated.checkAndRecord("k1", "b", 1000, 500)).toBe(true);
    expect(isolated.checkAndRecordDetailed("k1", "c", 1000, 500)).toBe(
      "capacity_exceeded",
    );
    expect(isolated.checkAndRecord("k2", "a", 1000, 500)).toBe(true);

    // After TTL expiration, expired entries are pruned and capacity opens again
    expect(cache.checkAndRecord("k1", "n2", 2000, 500)).toBe(true);

    // verifyHubHttpRequest rejects replayed nonces (401) and saturated cache (429)
    const identity = await createIdentity();
    const now = 1_700_000_000_000;
    const reqCache = new NonceReplayCache(1, 100, 1);
    const header = await signHubHttpRequest({
      method: "GET",
      pathAndQuery: "/v1/info",
      swarmId: "0123456789abcdef",
      bodyBytes: new Uint8Array(),
      identity,
      ts: now,
      nonce: "replay-nonce",
    });
    await expect(
      verifyHubHttpRequest({
        authorizationHeader: header,
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: "0123456789abcdef",
        bodyBytes: new Uint8Array(),
        nowMs: now,
        nonceCache: reqCache,
      }),
    ).resolves.toMatchObject({ publicKey: identity.publicKey });

    await expect(
      verifyHubHttpRequest({
        authorizationHeader: header,
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: "0123456789abcdef",
        bodyBytes: new Uint8Array(),
        nowMs: now,
        nonceCache: reqCache,
      }),
    ).rejects.toThrow("Replayed request nonce.");

    const secondHeader = await signHubHttpRequest({
      method: "GET",
      pathAndQuery: "/v1/info",
      swarmId: "0123456789abcdef",
      bodyBytes: new Uint8Array(),
      identity,
      ts: now,
      nonce: "second-nonce",
    });
    await expect(
      verifyHubHttpRequest({
        authorizationHeader: secondHeader,
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: "0123456789abcdef",
        bodyBytes: new Uint8Array(),
        nowMs: now,
        nonceCache: reqCache,
      }),
    ).rejects.toMatchObject({ status: 429, code: "RATE_LIMITED" });
  });

  it("signs and verifies HubAuthority, HubMemberProfile, and HubHeadAttestation", async () => {
    const owner = await createIdentity();
    const other = await createIdentity();
    const hub = await createIdentity();
    const swarmId = "0123456789abcdef";

    const authority = await signHubAuthority(
      {
        v: 1,
        swarmId,
        owner: owner.publicKey,
        authorityEpoch: 1,
        authorizedHubKeys: [hub.publicKey],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      owner.privateKey,
    );
    await expect(
      verifyHubAuthority(authority, swarmId, owner.publicKey),
    ).resolves.toBeUndefined();

    // Tampered payload
    await expect(
      verifyHubAuthority(
        { ...authority, authorityEpoch: 2 },
        swarmId,
        owner.publicKey,
      ),
    ).rejects.toThrow(HubError);
    // Wrong owner key
    await expect(
      verifyHubAuthority(
        { ...authority, owner: other.publicKey },
        swarmId,
        other.publicKey,
      ),
    ).rejects.toThrow(HubError);
    // Invalid schema
    await expect(
      verifyHubAuthority(
        { ...authority, authorityEpoch: 0 },
        swarmId,
        owner.publicKey,
      ),
    ).rejects.toThrow(HubError);
    // Malformed signature
    await expect(
      verifyHubAuthority(
        { ...authority, signature: "not-valid" },
        swarmId,
        owner.publicKey,
      ),
    ).rejects.toThrow(HubError);

    // Member profile
    const profile = await signHubMemberProfile(
      {
        v: 1,
        swarmId,
        publicKey: other.publicKey,
        seq: 1,
        name: "Alice",
        description: "Builder",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      other.privateKey,
    );
    await expect(
      verifyHubMemberProfile(profile, swarmId),
    ).resolves.toBeUndefined();
    await expect(
      verifyHubMemberProfile({ ...profile, name: "Mallory" }, swarmId),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubMemberProfile({ ...profile, name: "" }, swarmId),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubMemberProfile({ ...profile, publicKey: "bad-key" }, swarmId),
    ).rejects.toThrow(HubError);

    // Head attestation
    const headPayload = {
      swarmId,
      seq: 3,
      headCid: "bafyreiexample",
      signedAt: "2026-01-01T00:00:00.000Z",
    };
    const headSig = await signHubHeadAttestation(headPayload, hub.privateKey);
    expect(
      await verifyHubHeadAttestation(headPayload, hub.publicKey, headSig),
    ).toBe(true);
    expect(
      await verifyHubHeadAttestation(
        { ...headPayload, seq: 4 },
        hub.publicKey,
        headSig,
      ),
    ).toBe(false);
    expect(
      await verifyHubHeadAttestation(headPayload, "bad-key", headSig),
    ).toBe(false);
  });

  it("encodes and decodes DAG-CBOR blocks and CARv1 streams with integrity checks", async () => {
    const b1 = await encodeDagCborBlock({ hello: "world", n: 1 });
    const b2 = await encodeDagCborBlock({ link: b1.cid });

    expect(
      decodeDagCborBlock<{ hello: string; n: number }>(b1.cid, b1.bytes),
    ).toEqual({
      hello: "world",
      n: 1,
    });

    const rawBytes = new TextEncoder().encode("raw-leaf");
    const rawCid = CID.createV1(rawCodec.code, await sha256.digest(rawBytes));
    expect(() => decodeDagCborBlock(rawCid, rawBytes)).toThrow(HubError);

    await expect(verifyCidBytes(b1.cid, b1.bytes)).resolves.toBeUndefined();
    await expect(verifyCidBytes(b1.cid, rawBytes)).rejects.toThrow(
      "Block bytes do not match CID",
    );
    // Unsupported multihash codec (identity = 0x00)
    const idCid = CID.createV1(rawCodec.code, {
      code: 0x00,
      size: 2,
      digest: new Uint8Array([1, 2]),
      bytes: new Uint8Array([0x00, 0x02, 1, 2]),
    });
    await expect(verifyCidBytes(idCid, new Uint8Array([1, 2]))).rejects.toThrow(
      "Unsupported multihash codec",
    );

    const car = encodeBlocksToCar([b1, b2]);
    const decoded = await decodeBlocksFromCar(car, DEFAULT_HUB_LIMITS);
    expect(decoded).toHaveLength(2);
    expect(decoded[0]!.cid.equals(b1.cid)).toBe(true);
    expect(decoded[1]!.bytes).toEqual(b2.bytes);

    // maxBytes truncation during encoding
    const truncatedCar = encodeBlocksToCar([b1, b2], car.byteLength - 1);
    const decodedTrunc = await decodeBlocksFromCar(
      truncatedCar,
      DEFAULT_HUB_LIMITS,
    );
    expect(decodedTrunc).toHaveLength(1);

    // Limits enforcement
    await expect(
      decodeBlocksFromCar(car, { maxBlockBytes: 4, maxBatchCids: 10 }),
    ).rejects.toThrow("exceeds maxBlockBytes");
    await expect(
      decodeBlocksFromCar(car, { maxBlockBytes: 1024, maxBatchCids: 1 }),
    ).rejects.toThrow("exceeds maxBatchCids");

    // Corrupted CAR bytes
    await expect(
      decodeBlocksFromCar(
        new Uint8Array([0xff, 0xff, 0x00]),
        DEFAULT_HUB_LIMITS,
      ),
    ).rejects.toThrow("Invalid CARv1 payload.");
    await expect(
      decodeBlocksFromCar(
        car.subarray(0, car.byteLength - 5),
        DEFAULT_HUB_LIMITS,
      ),
    ).rejects.toThrow("Invalid CARv1 payload.");
  });
});
