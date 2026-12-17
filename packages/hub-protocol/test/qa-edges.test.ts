import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import * as rawCodec from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  AUTH_TIMESTAMP_SKEW_MS,
  DEFAULT_HUB_LIMITS,
  HubError,
  NonceReplayCache,
  decodeBlocksFromCar,
  encodeBlocksToCar,
  signHubAuthority,
  signHubHttpRequest,
  signHubMemberProfile,
  verifyHubAuthority,
  verifyHubHttpRequestSignature,
  verifyHubMemberProfile,
  type HubAuthority,
  type HubMemberProfile,
  type Identity,
} from "../src/index.js";
import {
  applyUnixfsMutations,
  encodeUnixfsDirectory,
  listUnixfsDirectory,
  normalizeSwarmFsPath,
  resolveUnixfsPath,
} from "../src/unixfs.js";

const tempDirs: string[] = [];

async function createIdentity(): Promise<Identity> {
  const pair = await generateKeyPair();
  return { publicKey: pair.publicRaw, privateKey: pair.privatePkcs8 };
}

async function createTempStore(): Promise<IpfsStore> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-hub-protocol-qa-"));
  tempDirs.push(dir);
  return new IpfsStore({ dataDir: dir });
}

async function putRaw(store: IpfsStore, text: string): Promise<CID> {
  const bytes = new TextEncoder().encode(text);
  const cid = CID.createV1(rawCodec.code, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("@ipab/hub-protocol QA edge cases", { tags: ["unit"] }, () => {
  it("enforces path traversal, control chars, forbidden chars, length, and Unicode boundaries in normalizeSwarmFsPath", () => {
    // Valid edge paths
    expect(normalizeSwarmFsPath("a".repeat(1024)).path).toBe("a".repeat(1024));
    expect(normalizeSwarmFsPath("docs/.hidden").segments).toEqual([
      "docs",
      ".hidden",
    ]);
    expect(normalizeSwarmFsPath("docs/..foo").segments).toEqual([
      "docs",
      "..foo",
    ]);
    expect(normalizeSwarmFsPath("docs/ leading-space").segments).toEqual([
      "docs",
      " leading-space",
    ]);
    expect(normalizeSwarmFsPath(".", { allowRoot: true })).toEqual({
      path: "",
      segments: [],
      isRoot: true,
    });
    expect(normalizeSwarmFsPath(undefined, { allowRoot: true })).toEqual({
      path: "",
      segments: [],
      isRoot: true,
    });
    expect(
      normalizeSwarmFsPath("/docs/sub/", { allowTrailingSlash: true }),
    ).toEqual({
      path: "docs/sub",
      segments: ["docs", "sub"],
      isRoot: false,
    });

    // Unicode: CJK, emoji, and NFC vs NFD preserved without mangling
    const nfc = "docs/caf\u00e9.md";
    const nfd = "docs/cafe\u0301.md";
    expect(normalizeSwarmFsPath(nfc).path).toBe(nfc);
    expect(normalizeSwarmFsPath(nfd).path).toBe(nfd);
    expect(normalizeSwarmFsPath(nfc).path).not.toBe(
      normalizeSwarmFsPath(nfd).path,
    );
    expect(normalizeSwarmFsPath("文档/测试-🚀.md").segments).toEqual([
      "文档",
      "测试-🚀.md",
    ]);

    // Invalid paths: traversal, root, trailing slash, empty, control & forbidden chars
    const invalidPaths: Array<string | undefined> = [
      undefined,
      "",
      "/",
      ".",
      "..",
      "/..",
      "../secret",
      "docs/..",
      "docs/../secret",
      "docs/.",
      "./docs",
      "/.",
      "docs/",
      "/docs/",
      "//docs",
      "docs//file.md",
      "docs/sub./file.md",
      "docs/sub /file.md",
      "docs/file.",
      "docs/file ",
      "docs\\file.md",
      "docs:file.md",
      "docs%20file.md",
      "docs*file.md",
      "docs?file.md",
      'docs"file.md',
      "docs<file.md",
      "docs>file.md",
      "docs|file.md",
      "docs/a\u0000b",
      "docs/a\u0007b",
      "docs/a\nb",
      "docs/a\rb",
      "docs/a\u001fb",
      "docs/a\u007fb",
      "a".repeat(1025),
    ];
    for (const bad of invalidPaths) {
      expect(() => normalizeSwarmFsPath(bad), `path=${String(bad)}`).toThrow(
        HubError,
      );
    }
    // "/." and "./" remain invalid even with allowRoot/allowTrailingSlash
    expect(() =>
      normalizeSwarmFsPath("/.", { allowRoot: true, allowTrailingSlash: true }),
    ).toThrow(HubError);
    expect(() =>
      normalizeSwarmFsPath("./", { allowRoot: true, allowTrailingSlash: true }),
    ).toThrow(HubError);
  });

  it("prunes deep empty chains, preserves directories on simultaneous delete+create, and writes zero blocks on failed batches", async () => {
    const store = await createTempStore();
    try {
      const emptyRoot = await encodeUnixfsDirectory([]);
      await store.put(emptyRoot.cid, emptyRoot.bytes);

      const c1 = await putRaw(store, "one");
      const c2 = await putRaw(store, "two");
      const c3 = await putRaw(store, "three");

      // Deep create -> deep delete prunes entire ancestor chain back to empty root
      const rDeep = await applyUnixfsMutations(store, emptyRoot.cid, [
        { op: "set", path: "a/b/c/d.txt", targetCid: c1 },
      ]);
      const rPruned = await applyUnixfsMutations(store, rDeep.newRootCid, [
        { op: "delete", path: "a/b/c/d.txt" },
      ]);
      expect(rPruned.newRootCid.equals(emptyRoot.cid)).toBe(true);
      expect(
        await resolveUnixfsPath(store, rPruned.newRootCid, "a"),
      ).toBeUndefined();

      // Simultaneous delete + sibling create in same directory retains the directory
      const rSimul = await applyUnixfsMutations(store, rDeep.newRootCid, [
        { op: "delete", path: "a/b/c/d.txt" },
        { op: "set", path: "a/b/c/e.txt", targetCid: c2 },
      ]);
      expect(
        await resolveUnixfsPath(store, rSimul.newRootCid, "a/b/c/d.txt"),
      ).toBeUndefined();
      expect(
        (
          await resolveUnixfsPath(store, rSimul.newRootCid, "a/b/c/e.txt")
        )?.equals(c2),
      ).toBe(true);

      // Delete one branch while creating a sibling branch under shared parent
      const rBranch = await applyUnixfsMutations(store, rSimul.newRootCid, [
        { op: "delete", path: "a/b/c/e.txt" },
        { op: "set", path: "a/x/y.txt", targetCid: c3 },
      ]);
      expect(
        await resolveUnixfsPath(store, rBranch.newRootCid, "a/b"),
      ).toBeUndefined();
      expect(
        (
          await resolveUnixfsPath(store, rBranch.newRootCid, "a/x/y.txt")
        )?.equals(c3),
      ).toBe(true);

      // Atomic failure: valid op + file-as-parent op writes ZERO blocks
      const written: string[] = [];
      await expect(
        applyUnixfsMutations(
          store,
          rBranch.newRootCid,
          [
            { op: "set", path: "ok/new.txt", targetCid: c1 },
            { op: "set", path: "a/x/y.txt/child.txt", targetCid: c2 },
          ],
          async (cid, bytes) => {
            written.push(cid.toString());
            await store.put(cid, bytes);
          },
        ),
      ).rejects.toThrow(HubError);
      expect(written).toHaveLength(0);

      // Unicode NFC vs NFD remain distinct entries in UnixFS directory
      const nfcPath = "uni/caf\u00e9.md";
      const nfdPath = "uni/cafe\u0301.md";
      const rUni = await applyUnixfsMutations(store, emptyRoot.cid, [
        { op: "set", path: nfcPath, targetCid: c1 },
        { op: "set", path: nfdPath, targetCid: c2 },
      ]);
      const uniDir = await resolveUnixfsPath(store, rUni.newRootCid, "uni");
      const entries = await listUnixfsDirectory(store, uniDir!);
      expect(entries.size).toBe(2);
      expect(entries.get("caf\u00e9.md")?.equals(c1)).toBe(true);
      expect(entries.get("cafe\u0301.md")?.equals(c2)).toBe(true);
    } finally {
      await store.close();
    }
  });

  it("enforces HTTP auth timestamp boundaries, method/path/key binding, and per-key nonce isolation", async () => {
    const alice = await createIdentity();
    const bob = await createIdentity();
    const now = 1_700_000_000_000;
    const bodyBytes = new TextEncoder().encode('{"x":1}');
    const swarmId = "0123456789abcdef";

    const header = await signHubHttpRequest({
      method: "POST",
      pathAndQuery: "/v1/fs/mutate?v=1",
      swarmId,
      bodyBytes,
      identity: alice,
      ts: now,
      nonce: "same-nonce",
    });

    // Exact +/- AUTH_TIMESTAMP_SKEW_MS boundary accepted; +/- (SKEW + 1) rejected
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: header,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate?v=1",
        swarmId,
        bodyBytes,
        nowMs: now + AUTH_TIMESTAMP_SKEW_MS,
      }),
    ).resolves.toMatchObject({ publicKey: alice.publicKey });
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: header,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate?v=1",
        swarmId,
        bodyBytes,
        nowMs: now - AUTH_TIMESTAMP_SKEW_MS,
      }),
    ).resolves.toMatchObject({ publicKey: alice.publicKey });

    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: header,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate?v=1",
        swarmId,
        bodyBytes,
        nowMs: now - AUTH_TIMESTAMP_SKEW_MS - 1,
      }),
    ).rejects.toThrow("outside the allowed 120s window");
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: header,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate?v=1",
        swarmId,
        bodyBytes,
        nowMs: now + AUTH_TIMESTAMP_SKEW_MS + 1,
      }),
    ).rejects.toThrow("outside the allowed 120s window");

    // Method mismatch, path/query mismatch, swarmId mismatch
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: header,
        method: "GET",
        pathAndQuery: "/v1/fs/mutate?v=1",
        swarmId,
        bodyBytes,
        nowMs: now,
      }),
    ).rejects.toThrow("Invalid Ed25519 request signature.");
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: header,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate",
        swarmId,
        bodyBytes,
        nowMs: now,
      }),
    ).rejects.toThrow("Invalid Ed25519 request signature.");
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: header,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate?v=1",
        swarmId: "fedcba9876543210",
        bodyBytes,
        nowMs: now,
      }),
    ).rejects.toThrow("Invalid Ed25519 request signature.");

    // Wrong key claimed in header (claims Bob, signed by Alice)
    const forgedHeader = header.replace(alice.publicKey, bob.publicKey);
    await expect(
      verifyHubHttpRequestSignature({
        authorizationHeader: forgedHeader,
        method: "POST",
        pathAndQuery: "/v1/fs/mutate?v=1",
        swarmId,
        bodyBytes,
        nowMs: now,
      }),
    ).rejects.toThrow("Invalid Ed25519 request signature.");

    // NonceReplayCache scopes nonces per publicKey
    const cache = new NonceReplayCache();
    expect(cache.checkAndRecord(alice.publicKey, "shared-n", now)).toBe(true);
    expect(cache.checkAndRecord(bob.publicKey, "shared-n", now)).toBe(true);
    expect(cache.checkAndRecord(alice.publicKey, "shared-n", now)).toBe(false);
  });

  it("rejects malformed HubAuthority, HubMemberProfile, and multi-block CAR with CID mismatch", async () => {
    const owner = await createIdentity();
    const member = await createIdentity();
    const hub = await createIdentity();
    const swarmId = "0123456789abcdef";

    const validAuth = await signHubAuthority(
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
      verifyHubAuthority(
        { ...validAuth, v: 2 } as unknown as HubAuthority,
        swarmId,
        owner.publicKey,
      ),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubAuthority(validAuth, "fedcba9876543210", owner.publicKey),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubAuthority(
        { ...validAuth, authorizedHubKeys: [""] },
        swarmId,
        owner.publicKey,
      ),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubAuthority(
        { ...validAuth, authorityEpoch: 1.5 },
        swarmId,
        owner.publicKey,
      ),
    ).rejects.toThrow(HubError);

    // MemberProfile validation boundaries
    const validProfile = await signHubMemberProfile(
      {
        v: 1,
        swarmId,
        publicKey: member.publicKey,
        seq: 1,
        name: "A".repeat(64),
        description: "D".repeat(256),
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      member.privateKey,
    );
    await expect(
      verifyHubMemberProfile(validProfile, swarmId),
    ).resolves.toBeUndefined();
    await expect(
      verifyHubMemberProfile({ ...validProfile, name: "   " }, swarmId),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubMemberProfile(
        { ...validProfile, name: "A".repeat(65) },
        swarmId,
      ),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubMemberProfile(
        { ...validProfile, description: "D".repeat(257) },
        swarmId,
      ),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubMemberProfile({ ...validProfile, seq: 0 }, swarmId),
    ).rejects.toThrow(HubError);
    await expect(
      verifyHubMemberProfile(
        { ...validProfile, v: 2 } as unknown as HubMemberProfile,
        swarmId,
      ),
    ).rejects.toThrow(HubError);

    // Multi-block CAR where block 1 is valid and block 2 has CID hash mismatch
    const goodBytes = new TextEncoder().encode("good-block");
    const goodCid = CID.createV1(rawCodec.code, await sha256.digest(goodBytes));
    const badExpectedBytes = new TextEncoder().encode("expected-block");
    const badCid = CID.createV1(
      rawCodec.code,
      await sha256.digest(badExpectedBytes),
    );
    const tamperedCar = encodeBlocksToCar([
      { cid: goodCid, bytes: goodBytes },
      { cid: badCid, bytes: new TextEncoder().encode("tampered-bytes") },
    ]);
    await expect(
      decodeBlocksFromCar(tamperedCar, DEFAULT_HUB_LIMITS),
    ).rejects.toMatchObject({
      status: 400,
      code: "BLOCK_HASH_MISMATCH",
    });
  });
});
