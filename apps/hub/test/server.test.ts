import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import * as rawCodec from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openBundle, type BundleType } from "@ipab/bundle";
import { generateKeyPair } from "@ipab/hub-protocol/crypto";
import { requireAccountOnly } from "@ipab/hub-protocol/node/protected-files";
import {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  SWARM_ROOT_SCHEMA_CID,
  artifactType,
  parseSwarmRootState,
} from "@ipab/bundle/swarm-state";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  DEFAULT_HUB_LIMITS,
  HubError,
  decodeBlocksFromCar,
  decodeDagCborBlock,
  encodeBlocksToCar,
  signHubAuthority,
  signHubHttpRequest,
  signHubMemberProfile,
  type HubHead,
  type HubSnapshot,
  type Identity,
} from "@ipab/hub-protocol";
import { createJsonBundle } from "@ipab/hub-protocol/unixfs";
import { loadOrCreateOwnerIdentity } from "../src/identity.js";
import {
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  HubEngine,
  initHub,
  startHubServer,
  type HubRequestLogEntry,
} from "../src/server.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-hub-server-"));
  tempDirs.push(dir);
  return dir;
}

async function createIdentity(): Promise<Identity> {
  const pair = await generateKeyPair();
  return { publicKey: pair.publicRaw, privateKey: pair.privatePkcs8 };
}

async function rawBlock(
  text: string,
): Promise<{ cid: CID; bytes: Uint8Array }> {
  const bytes = new TextEncoder().encode(text);
  const cid = CID.createV1(rawCodec.code, await sha256.digest(bytes));
  return { cid, bytes };
}

async function signedFetch(input: {
  url: string;
  method: "GET" | "POST";
  path: string;
  swarmId?: string;
  owner?: string;
  identity: Identity;
  body?: unknown;
  rawBody?: Uint8Array;
  headers?: Record<string, string>;
  ts?: number;
}): Promise<Response> {
  const fullUrl = `${input.url}${input.path}`;
  const host = new URL(fullUrl).host;
  const bodyBytes =
    input.rawBody ??
    (input.body !== undefined
      ? new TextEncoder().encode(JSON.stringify(input.body))
      : new Uint8Array());
  const auth = await signHubHttpRequest({
    method: input.method,
    pathAndQuery: input.path,
    ...(input.swarmId ? { swarmId: input.swarmId } : {}),
    ...(input.owner ? { owner: input.owner, host } : {}),
    bodyBytes,
    identity: input.identity,
    ...(input.ts !== undefined ? { ts: input.ts } : {}),
  });
  return fetch(fullUrl, {
    method: input.method,
    headers: {
      authorization: auth,
      ...(input.rawBody
        ? { "content-type": "application/vnd.ipld.car; version=1" }
        : input.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
      ...(input.headers ?? {}),
    },
    ...(input.method === "POST" ? { body: Buffer.from(bodyBytes) } : {}),
  });
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

describe(
  "@ipab/hub server & engine",
  { tags: ["unit"], timeout: 30_000 },
  () => {
    it("validates initHub options and identity file corruption errors", async () => {
      const dir = await makeTempDir();
      const owner = await createIdentity();

      await expect(
        initHub({ hubDir: dir, name: "   ", ownerIdentity: owner }),
      ).rejects.toThrow(HubError);
      await expect(
        initHub({
          hubDir: dir,
          name: "ok",
          ownerIdentity: owner,
          maxHistory: 0,
        }),
      ).rejects.toThrow(HubError);
      await expect(
        initHub({
          hubDir: dir,
          name: "ok",
          ownerIdentity: owner,
          swarmId: "bad",
        }),
      ).rejects.toThrow(HubError);

      // Corrupted owner key file checks
      const badJson = join(dir, "bad.json");
      await writeFile(badJson, "{not-json", "utf8");
      await expect(
        loadOrCreateOwnerIdentity({ IPAB_HUB_OWNER_KEY_FILE: badJson }),
      ).rejects.toThrow(HubError);

      const badObj = join(dir, "bad-obj.json");
      await writeFile(badObj, "[]", "utf8");
      await expect(
        loadOrCreateOwnerIdentity({ IPAB_HUB_OWNER_KEY_FILE: badObj }),
      ).rejects.toThrow(HubError);

      const missingKeys = join(dir, "missing.json");
      await writeFile(missingKeys, JSON.stringify({ publicKey: "a" }), "utf8");
      await expect(
        loadOrCreateOwnerIdentity({ IPAB_HUB_OWNER_KEY_FILE: missingKeys }),
      ).rejects.toThrow(HubError);

      const other = await createIdentity();
      const mismatch = join(dir, "mismatch.json");
      await writeFile(
        mismatch,
        JSON.stringify({
          publicKey: other.publicKey,
          privateKey: owner.privateKey,
        }),
        "utf8",
      );
      await expect(
        loadOrCreateOwnerIdentity({ IPAB_HUB_OWNER_KEY_FILE: mismatch }),
      ).rejects.toThrow(HubError);
    });

    it("runs full HTTP API lifecycle: join, review, member mutate, authority update, profile, blocks, fs mutate, conflict & gc", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub");
      const owner = await createIdentity();
      const alice = await createIdentity();
      const bob = await createIdentity();
      const newHubKey = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Integration Hub",
        ownerIdentity: owner,
        maxHistory: 3,
      });

      let nowMs = Date.now();
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        joinCode: "secret",
        trustProxy: true,
        rateLimitMax: 3,
        now: () => nowMs,
      });

      try {
        // Unknown route -> 404
        const notFound = await signedFetch({
          url: server.url,
          method: "GET",
          path: "/v1/unknown",
          swarmId: init.swarmId,
          identity: owner,
        });
        expect(notFound.status).toBe(404);

        // Join request with wrong joinCode -> 403
        const badCode = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: alice,
          body: { name: "Alice", joinCode: "wrong" },
          headers: { "cf-connecting-ip": "203.0.113.10" },
        });
        expect(badCode.status).toBe(403);

        // Valid join request for Alice and Bob
        const joinAlice = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: alice,
          body: { name: "Alice", note: "hello", joinCode: "secret" },
          headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.11" },
        });
        expect(joinAlice.status).toBe(202);
        const aliceReq = (await joinAlice.json()) as { requestId: string };

        const joinBob = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: bob,
          body: { name: "Bob", joinCode: "secret" },
          headers: { "cf-connecting-ip": "203.0.113.12" },
        });
        expect(joinBob.status).toBe(202);
        const bobReq = (await joinBob.json()) as { requestId: string };

        // Owner lists requests
        const listReq = await signedFetch({
          url: server.url,
          method: "GET",
          path: "/v1/membership/requests",
          swarmId: init.swarmId,
          identity: owner,
        });
        expect(listReq.status).toBe(200);
        expect(
          ((await listReq.json()) as { requests: unknown[] }).requests,
        ).toHaveLength(2);

        // Owner approves Alice (read,write) and rejects Bob
        const approveAlice = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/review",
          swarmId: init.swarmId,
          identity: owner,
          body: {
            requestId: aliceReq.requestId,
            decision: "approve",
            permissions: ["write"],
          },
        });
        expect(approveAlice.status).toBe(200);

        const rejectBob = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/review",
          swarmId: init.swarmId,
          identity: owner,
          body: { requestId: bobReq.requestId, decision: "reject" },
        });
        expect(rejectBob.status).toBe(200);

        // Owner adds Bob directly as read-only via members/mutate
        const addBob = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/members/mutate",
          swarmId: init.swarmId,
          identity: owner,
          body: { op: "set", publicKey: bob.publicKey, permissions: ["read"] },
        });
        expect(addBob.status).toBe(200);

        // Alice updates her profile
        const aliceProfile = await signHubMemberProfile(
          {
            v: 1,
            swarmId: init.swarmId,
            publicKey: alice.publicKey,
            seq: 1,
            name: "Alice Dev",
            description: "Agent",
            updatedAt: new Date(nowMs).toISOString(),
          },
          alice.privateKey,
        );
        const profResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/profile/update",
          swarmId: init.swarmId,
          identity: alice,
          body: aliceProfile,
        });
        expect(profResp.status).toBe(200);

        // List members includes profile
        const membersResp = await signedFetch({
          url: server.url,
          method: "GET",
          path: "/v1/membership/members",
          swarmId: init.swarmId,
          identity: bob,
        });
        expect(membersResp.status).toBe(200);
        const membersJson = (await membersResp.json()) as {
          members: Array<{ publicKey: string; profile?: { name: string } }>;
        };
        expect(
          membersJson.members.find((m) => m.publicKey === alice.publicKey)
            ?.profile?.name,
        ).toBe("Alice Dev");

        // Owner updates authority to epoch 2
        const nextAuth = await signHubAuthority(
          {
            v: 1,
            swarmId: init.swarmId,
            owner: owner.publicKey,
            authorityEpoch: 2,
            authorizedHubKeys: [init.hubPublicKey, newHubKey.publicKey],
            updatedAt: new Date(nowMs).toISOString(),
          },
          owner.privateKey,
        );
        const authResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/authority/update",
          swarmId: init.swarmId,
          identity: owner,
          body: nextAuth,
        });
        expect(authResp.status).toBe(200);

        // Blocks has / put / get + FS mutate + conflict + idempotency + delete
        const blockA = await rawBlock("hello-a");
        const blockB = await rawBlock("hello-b");
        const orphanBlock = await rawBlock("orphan-block");

        const hasBefore = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/has",
          swarmId: init.swarmId,
          identity: alice,
          body: { cids: [blockA.cid.toString()] },
        });
        expect(hasBefore.status).toBe(200);
        expect(await hasBefore.json()).toEqual({
          present: [],
          missing: [blockA.cid.toString()],
        });

        const putResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/put",
          swarmId: init.swarmId,
          identity: alice,
          rawBody: encodeBlocksToCar([blockA, blockB, orphanBlock]),
        });
        expect(putResp.status).toBe(200);
        expect(await putResp.json()).toEqual({ stored: 3, alreadyPresent: 0 });

        const getResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/get",
          swarmId: init.swarmId,
          identity: bob,
          body: { cids: [blockA.cid.toString()] },
        });
        expect(getResp.status).toBe(200);
        const fetched = await decodeBlocksFromCar(
          new Uint8Array(await getResp.arrayBuffer()),
          DEFAULT_HUB_LIMITS,
        );
        expect(fetched).toHaveLength(1);
        expect(fetched[0]!.cid.equals(blockA.cid)).toBe(true);

        // Bob (read-only) cannot mutate FS -> 403
        const bobMutate = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: bob,
          body: {
            idempotencyKey: "bob-1",
            ops: [
              {
                op: "set",
                path: "docs/a.txt",
                expectedCid: null,
                targetCid: blockA.cid.toString(),
              },
            ],
          },
        });
        expect(bobMutate.status).toBe(403);

        // Alice mutates FS + idempotency replay
        const mut1 = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "alice-1",
            ops: [
              {
                op: "set",
                path: "docs/a.txt",
                expectedCid: null,
                targetCid: blockA.cid.toString(),
              },
            ],
          },
        });
        expect(mut1.status).toBe(200);
        const receipt1 = (await mut1.json()) as {
          seq: number;
          headCid: string;
        };

        const mut1Replay = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "alice-1",
            ops: [
              {
                op: "set",
                path: "docs/a.txt",
                expectedCid: null,
                targetCid: blockA.cid.toString(),
              },
            ],
          },
        });
        expect(await mut1Replay.json()).toEqual(receipt1);

        // Path conflict -> 409
        const conflict = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "alice-conflict",
            ops: [
              {
                op: "set",
                path: "docs/a.txt",
                expectedCid: null,
                targetCid: blockB.cid.toString(),
              },
            ],
          },
        });
        expect(conflict.status).toBe(409);

        // Protected root file rejected -> 400
        const prot = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "alice-prot",
            ops: [
              {
                op: "set",
                path: ".bundle.yaml",
                expectedCid: null,
                targetCid: blockA.cid.toString(),
              },
            ],
          },
        });
        expect(prot.status).toBe(400);

        // Delete path
        const delResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "alice-del",
            ops: [
              {
                op: "delete",
                path: "docs/a.txt",
                expectedCid: blockA.cid.toString(),
              },
            ],
          },
        });
        expect(delResp.status).toBe(200);
        expect((await server.engine.listFsRootNames()).has("docs")).toBe(false);

        // Remove Bob via members/mutate
        const rmBob = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/members/mutate",
          swarmId: init.swarmId,
          identity: owner,
          body: { op: "remove", publicKey: bob.publicKey },
        });
        expect(rmBob.status).toBe(200);

        // GC after staging TTL expires reclaims orphanBlock
        nowMs += 25 * 60 * 60 * 1000;
        const gcRes = await server.engine.gc();
        expect(gcRes.removedBlocks).toBeGreaterThanOrEqual(1);
      } finally {
        await server.close();
      }
    });

    it("covers HubEngine validation, rate limiting, limits, DAG closure, and HTTP error branches", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-edges");
      const owner = await createIdentity();
      const alice = await createIdentity();
      const bob = await createIdentity();
      const charlie = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Edge Hub",
        ownerIdentity: owner,
        maxHistory: 2,
      });

      // 1. Disabled join requests
      const disabledServer = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        allowJoinRequests: false,
      });
      try {
        const resp = await signedFetch({
          url: disabledServer.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: alice,
          body: { name: "Alice" },
        });
        expect(resp.status).toBe(403);
      } finally {
        await disabledServer.close();
      }

      // 2. Active server with tight limits for testing error branches
      const nowMs = Date.now();
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        maxPendingRequests: 1,
        rateLimitMax: 2,
        limits: {
          maxBatchCids: 2,
          maxBatchBytes: 512,
          maxMutationOps: 2,
        },
        now: () => nowMs,
      });

      try {
        // Join request validation + queue full + rate limit
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/membership/requests/create",
              owner: owner.publicKey,
              identity: alice,
              body: { name: "" },
            })
          ).status,
        ).toBe(400);

        // Valid request from Alice (2nd hit from same IP)
        const r1 = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: alice,
          body: { name: "Alice" },
        });
        expect(r1.status).toBe(202);
        const aliceReq = (await r1.json()) as { requestId: string };

        // 3rd hit from same IP -> 429 with retry-after
        const rRate = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: bob,
          body: { name: "Bob" },
        });
        expect(rRate.status).toBe(429);
        expect(rRate.headers.get("retry-after")).toBeTruthy();

        // Direct engine calls for join request edge cases (different IPs)
        await expect(
          server.engine.createJoinRequest(alice.publicKey, "10.0.0.1", []),
        ).rejects.toThrow(HubError);
        await expect(
          server.engine.createJoinRequest(alice.publicKey, "10.0.0.2", {
            name: "Alice",
            note: 123,
          }),
        ).rejects.toThrow(HubError);
        // Duplicate pending request updates in place
        const updatedReq = await server.engine.createJoinRequest(
          alice.publicKey,
          "10.0.0.3",
          { name: "Alice Updated" },
        );
        expect(updatedReq.requestId).toBe(aliceReq.requestId);
        // Queue full for new applicant
        await expect(
          server.engine.createJoinRequest(bob.publicKey, "10.0.0.4", {
            name: "Bob",
          }),
        ).rejects.toThrow("Pending join request queue is full");
        // Owner already member
        await expect(
          server.engine.createJoinRequest(owner.publicKey, "10.0.0.5", {
            name: "Owner",
          }),
        ).rejects.toThrow("already an approved Swarm member");

        // reviewJoinRequest errors & default permissions
        await expect(
          server.engine.reviewJoinRequest(owner.publicKey, []),
        ).rejects.toThrow(HubError);
        await expect(
          server.engine.reviewJoinRequest(owner.publicKey, {
            requestId: aliceReq.requestId,
            decision: "maybe",
          }),
        ).rejects.toThrow(HubError);
        await expect(
          server.engine.reviewJoinRequest(owner.publicKey, {
            requestId: "missing-id",
            decision: "approve",
          }),
        ).rejects.toThrow(HubError);
        // Approve with default permissions
        await server.engine.reviewJoinRequest(owner.publicKey, {
          requestId: aliceReq.requestId,
          decision: "approve",
        });

        // Unapproved member Charlie -> 403 MEMBER_EXCLUDED
        await expect(server.engine.getInfo(charlie.publicKey)).rejects.toThrow(
          "not an approved Swarm member",
        );

        // updateAuthority errors
        await expect(
          server.engine.updateAuthority(alice.publicKey, {}),
        ).rejects.toThrow("Owner authorization required");
        await expect(
          server.engine.updateAuthority(owner.publicKey, []),
        ).rejects.toThrow(HubError);
        const badEpochAuth = await signHubAuthority(
          {
            v: 1,
            swarmId: init.swarmId,
            owner: owner.publicKey,
            authorityEpoch: 5,
            authorizedHubKeys: [init.hubPublicKey],
            updatedAt: new Date(nowMs).toISOString(),
          },
          owner.privateKey,
        );
        await expect(
          server.engine.updateAuthority(owner.publicKey, badEpochAuth),
        ).rejects.toThrow("Expected authorityEpoch");

        // mutateMember errors
        await expect(
          server.engine.mutateMember(owner.publicKey, []),
        ).rejects.toThrow(HubError);
        await expect(
          server.engine.mutateMember(owner.publicKey, {
            op: "bad",
            publicKey: "x",
          }),
        ).rejects.toThrow(HubError);
        await expect(
          server.engine.mutateMember(owner.publicKey, {
            op: "remove",
            publicKey: owner.publicKey,
          }),
        ).rejects.toThrow("Owner membership cannot be modified");

        // updateProfile errors
        await expect(
          server.engine.updateProfile(alice.publicKey, []),
        ).rejects.toThrow(HubError);
        const p1 = await signHubMemberProfile(
          {
            v: 1,
            swarmId: init.swarmId,
            publicKey: alice.publicKey,
            seq: 1,
            name: "Alice",
            updatedAt: new Date(nowMs).toISOString(),
          },
          alice.privateKey,
        );
        await expect(
          server.engine.updateProfile(owner.publicKey, p1),
        ).rejects.toThrow("only update their own profile");
        await server.engine.updateProfile(alice.publicKey, p1);
        await expect(
          server.engine.updateProfile(alice.publicKey, p1),
        ).rejects.toThrow("Profile seq must be greater");

        // Blocks validation errors
        await expect(
          server.engine.hasBlocks(alice.publicKey, []),
        ).rejects.toThrow(HubError);
        await expect(
          server.engine.hasBlocks(alice.publicKey, { cids: "not-array" }),
        ).rejects.toThrow(HubError);
        await expect(
          server.engine.hasBlocks(alice.publicKey, { cids: ["a", "b", "c"] }),
        ).rejects.toThrow("exceeds maxBatchCids");
        await expect(
          server.engine.hasBlocks(alice.publicKey, { cids: [123] }),
        ).rejects.toThrow("Each CID must be a string");
        await expect(
          server.engine.hasBlocks(alice.publicKey, { cids: ["not-a-cid"] }),
        ).rejects.toThrow("Invalid CID");

        // putBlocksCar oversized & duplicate alreadyPresent
        await expect(
          server.engine.putBlocksCar(alice.publicKey, new Uint8Array(600)),
        ).rejects.toThrow("exceeds maxBatchBytes");
        const blk = await rawBlock("small-block");
        const car = encodeBlocksToCar([blk]);
        expect(await server.engine.putBlocksCar(alice.publicKey, car)).toEqual({
          stored: 1,
          alreadyPresent: 0,
        });
        expect(await server.engine.putBlocksCar(alice.publicKey, car)).toEqual({
          stored: 0,
          alreadyPresent: 1,
        });

        // getBlocksCar with missing CID returns empty CAR
        const missingBlk = await rawBlock("never-uploaded");
        const emptyCar = await server.engine.getBlocksCar(alice.publicKey, {
          cids: [missingBlk.cid.toString()],
        });
        expect(
          await decodeBlocksFromCar(emptyCar, DEFAULT_HUB_LIMITS),
        ).toHaveLength(0);

        // mutateFs validation errors
        const badMutates: unknown[] = [
          [],
          { idempotencyKey: "", ops: [] },
          { idempotencyKey: "k1", ops: [] },
          { idempotencyKey: "k1", ops: [{}, {}, {}] },
          { idempotencyKey: "k1", ops: [null] },
          { idempotencyKey: "k1", ops: [{ op: "noop" }] },
          { idempotencyKey: "k1", ops: [{ op: "set", path: 123 }] },
          { idempotencyKey: "k1", ops: [{ op: "set", path: "../bad" }] },
          {
            idempotencyKey: "k1",
            ops: [{ op: "set", path: "a.txt", expectedCid: 123 }],
          },
          {
            idempotencyKey: "k1",
            ops: [{ op: "set", path: "a.txt", expectedCid: "bad-cid" }],
          },
          {
            idempotencyKey: "k1",
            ops: [{ op: "set", path: "a.txt", expectedCid: null }],
          },
          {
            idempotencyKey: "k1",
            ops: [
              {
                op: "set",
                path: "a.txt",
                expectedCid: null,
                targetCid: "bad-cid",
              },
            ],
          },
        ];
        for (const body of badMutates) {
          await expect(
            server.engine.mutateFs(alice.publicKey, body),
          ).rejects.toThrow(HubError);
        }

        // Missing blocks -> 422
        await expect(
          server.engine.mutateFs(alice.publicKey, {
            idempotencyKey: "missing-1",
            ops: [
              {
                op: "set",
                path: "a.txt",
                expectedCid: null,
                targetCid: missingBlk.cid.toString(),
              },
            ],
          }),
        ).rejects.toThrow("Missing 1 referenced block");

        // Delete non-existent path -> 404
        await expect(
          server.engine.mutateFs(alice.publicKey, {
            idempotencyKey: "del-missing",
            ops: [{ op: "delete", path: "no-such.txt", expectedCid: null }],
          }),
        ).rejects.toThrow("does not exist");

        // HTTP invalid JSON body -> 400
        const badJsonResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/has",
          swarmId: init.swarmId,
          identity: alice,
          rawBody: new TextEncoder().encode("{bad-json"),
        });
        expect(badJsonResp.status).toBe(400);

        // HTTP body too large -> 413
        const hugeResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/put",
          swarmId: init.swarmId,
          identity: alice,
          rawBody: new Uint8Array(600),
        });
        expect(hugeResp.status).toBe(413);

        // Replayed nonce -> 401
        const nonceAuth = await signHubHttpRequest({
          method: "GET",
          pathAndQuery: "/v1/info",
          swarmId: init.swarmId,
          bodyBytes: new Uint8Array(),
          identity: owner,
          ts: nowMs,
          nonce: "fixed-replay-nonce",
        });
        const firstInfo = await fetch(`${server.url}/v1/info`, {
          headers: { authorization: nonceAuth },
        });
        expect(firstInfo.status).toBe(200);
        const replayInfo = await fetch(`${server.url}/v1/info`, {
          headers: { authorization: nonceAuth },
        });
        expect(replayInfo.status).toBe(401);
        expect(server.engine.nonceCacheSize).toBeGreaterThan(0);
      } finally {
        await server.close();
      }
    });

    it("UT-ROOT-04: initHub creates a validated Swarm root bundle with four default directories", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-root-init");
      const owner = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Root Init Hub",
        ownerIdentity: owner,
      });

      const store = new IpfsStore({ dataDir: join(hubDir, "blocks") });
      const scoped = store.scope();
      try {
        const headCid = CID.parse(init.headCid);
        const headBytes = await scoped.block.get(headCid.toString());
        const head = decodeDagCborBlock<HubHead>(headCid, headBytes);
        const snapshotBytes = await scoped.block.get(head.current.toString());
        const snapshot = decodeDagCborBlock<HubSnapshot>(
          head.current,
          snapshotBytes,
        );

        const rootBundle = await openBundle(snapshot.fsRootCid, {
          resolveCid: async (cid) => scoped.block.get(cid.toString()),
        });
        expect(rootBundle.schemaKey).toBe(SWARM_ROOT_SCHEMA_CID);
        expect(rootBundle.validation.status).toBe("validated");

        const entryText = await new Response(
          await rootBundle.readFile("entry.json"),
        ).text();
        const rootState = parseSwarmRootState(JSON.parse(entryText));
        expect(rootState).toEqual({
          appPath: DEFAULT_SWARM_APP_PATH,
          bindingPath: DEFAULT_SWARM_BINDING_PATH,
          skillPath: DEFAULT_SWARM_SKILL_PATH,
          templatePath: DEFAULT_SWARM_TEMPLATE_PATH,
        });
      } finally {
        await scoped.close();
        await store.close();
      }
    });

    it("UT-ROOT-05: rejects user set and delete mutations on protected root files", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-protected-root");
      const owner = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Protected Root Hub",
        ownerIdentity: owner,
      });

      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });

      try {
        const payload = await rawBlock("tampered-content");
        const uploadResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/put",
          swarmId: init.swarmId,
          identity: owner,
          rawBody: encodeBlocksToCar([payload]),
        });
        expect(uploadResp.status).toBe(200);

        const readCurrentRoot = async (): Promise<{
          fsRootCid: string;
          entryText: string;
        }> => {
          const headResp = await signedFetch({
            url: server.url,
            method: "GET",
            path: "/v1/info",
            swarmId: init.swarmId,
            identity: owner,
          });
          expect(headResp.status).toBe(200);
          const headBody = (await headResp.json()) as { headCid: string };
          const store = new IpfsStore({ dataDir: join(hubDir, "blocks") });
          const scoped = store.scope();
          try {
            const headCid = CID.parse(headBody.headCid);
            const head = decodeDagCborBlock<HubHead>(
              headCid,
              await scoped.block.get(headCid.toString()),
            );
            const snapshot = decodeDagCborBlock<HubSnapshot>(
              head.current,
              await scoped.block.get(head.current.toString()),
            );
            const bundle = await openBundle(snapshot.fsRootCid, {
              resolveCid: async (cid) => scoped.block.get(cid.toString()),
            });
            const entryText = await new Response(
              await bundle.readFile("entry.json"),
            ).text();
            return { fsRootCid: snapshot.fsRootCid.toString(), entryText };
          } finally {
            await scoped.close();
            await store.close();
          }
        };

        const before = await readCurrentRoot();
        const protectedPaths = [
          "entry.json",
          ".bundle.yaml",
          ".bundle-type.yaml",
        ];

        for (const [idx, path] of protectedPaths.entries()) {
          const setResp = await signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/fs/mutate",
            swarmId: init.swarmId,
            identity: owner,
            body: {
              idempotencyKey: `protected-set-${idx}`,
              ops: [
                {
                  op: "set",
                  path,
                  expectedCid: null,
                  targetCid: payload.cid.toString(),
                },
              ],
            },
          });
          expect(setResp.status).toBe(400);
          const setErr = (await setResp.json()) as {
            error: { code: string; message: string };
          };
          expect(setErr.error.code).toBe("INVALID_REQUEST");

          const delResp = await signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/fs/mutate",
            swarmId: init.swarmId,
            identity: owner,
            body: {
              idempotencyKey: `protected-del-${idx}`,
              ops: [
                {
                  op: "delete",
                  path,
                  expectedCid: null,
                },
              ],
            },
          });
          expect(delResp.status).toBe(400);
          const delErr = (await delResp.json()) as {
            error: { code: string; message: string };
          };
          expect(delErr.error.code).toBe("INVALID_REQUEST");
        }

        const after = await readCurrentRoot();
        expect(after.fsRootCid).toBe(before.fsRootCid);
        expect(after.entryText).toBe(before.entryText);
      } finally {
        await server.close();
      }
    });

    it("rejects idempotencyKey reuse with different ops (409 IDEMPOTENCY_KEY_CONFLICT) (ARCH-006)", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-idem-conflict");
      const owner = await createIdentity();
      const alice = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Idem Conflict Hub",
        ownerIdentity: owner,
      });
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });

      try {
        await server.engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: alice.publicKey,
          permissions: ["write"],
        });

        const b1 = await rawBlock("payload-1");
        const b2 = await rawBlock("payload-2");
        await server.engine.putBlocksCar(
          alice.publicKey,
          encodeBlocksToCar([b1, b2]),
        );

        const firstOps = [
          {
            op: "set" as const,
            path: "docs/a.txt",
            expectedCid: null,
            targetCid: b1.cid.toString(),
          },
        ];
        const firstRes = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: { idempotencyKey: "k-shared", ops: firstOps },
        });
        expect(firstRes.status).toBe(200);
        const firstReceipt = (await firstRes.json()) as {
          seq: number;
          headCid: string;
        };

        // Replaying exact same ops returns the original receipt
        const replayRes = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: { idempotencyKey: "k-shared", ops: firstOps },
        });
        expect(replayRes.status).toBe(200);
        expect(await replayRes.json()).toEqual(firstReceipt);

        // Reusing same idempotencyKey with different ops is rejected with 409 IDEMPOTENCY_KEY_CONFLICT
        const conflictRes = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "k-shared",
            ops: [
              {
                op: "set",
                path: "docs/b.txt",
                expectedCid: null,
                targetCid: b2.cid.toString(),
              },
            ],
          },
        });
        expect(conflictRes.status).toBe(409);
        const conflictErr = (await conflictRes.json()) as {
          error: { code: string };
        };
        expect(conflictErr.error.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
      } finally {
        await server.close();
      }
    });

    it("isolates member idempotency quotas across flood mutations (ARCH-006)", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-idem-quota");
      const owner = await createIdentity();
      const alice = await createIdentity();
      const bob = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Idem Quota Hub",
        ownerIdentity: owner,
      });
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });

      try {
        await server.engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: alice.publicKey,
          permissions: ["write"],
        });
        await server.engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: bob.publicKey,
          permissions: ["write"],
        });

        const aliceBlock = await rawBlock("alice-payload");
        const bobBlock = await rawBlock("bob-flood-shared");
        await server.engine.putBlocksCar(
          alice.publicKey,
          encodeBlocksToCar([aliceBlock]),
        );
        await server.engine.putBlocksCar(
          bob.publicKey,
          encodeBlocksToCar([bobBlock]),
        );

        const aliceOps = [
          {
            op: "set" as const,
            path: "docs/a.txt",
            expectedCid: null,
            targetCid: aliceBlock.cid.toString(),
          },
        ];
        const aliceRes = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: { idempotencyKey: "k-shared", ops: aliceOps },
        });
        expect(aliceRes.status).toBe(200);
        const aliceReceipt = (await aliceRes.json()) as {
          seq: number;
          headCid: string;
        };

        // Per-member quota isolation: Bob flooding 140 keys (> 128 per-member cap)
        // reuses a pre-uploaded block across distinct paths.
        const bobCid = bobBlock.cid.toString();
        let lastBobReceipt: { seq: number; headCid: string } | undefined;
        for (let i = 0; i < 140; i++) {
          lastBobReceipt = await server.engine.mutateFs(bob.publicKey, {
            idempotencyKey: `bob-flood-${i}`,
            ops: [
              {
                op: "set",
                path: `flood/f-${i}.txt`,
                expectedCid: null,
                targetCid: bobCid,
              },
            ],
          });
        }

        // Alice's key survives Bob's flood
        const aliceReplayAfterFlood = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: { idempotencyKey: "k-shared", ops: aliceOps },
        });
        expect(aliceReplayAfterFlood.status).toBe(200);
        expect(await aliceReplayAfterFlood.json()).toEqual(aliceReceipt);

        // Bob's oldest key (bob-flood-0) was evicted by his own per-member quota
        const bobOldestReplay = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: bob,
          body: {
            idempotencyKey: "bob-flood-0",
            ops: [
              {
                op: "set",
                path: "flood/f-0.txt",
                expectedCid: null,
                targetCid: bobCid,
              },
            ],
          },
        });
        expect(bobOldestReplay.status).toBe(409);
        const bobOldestErr = (await bobOldestReplay.json()) as {
          error: { code: string };
        };
        expect(bobOldestErr.error.code).toBe("PATH_CONFLICT");

        // Bob's newest key (bob-flood-139) is still retained
        const bobNewestReplay = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: bob,
          body: {
            idempotencyKey: "bob-flood-139",
            ops: [
              {
                op: "set",
                path: "flood/f-139.txt",
                expectedCid: null,
                targetCid: bobCid,
              },
            ],
          },
        });
        expect(bobNewestReplay.status).toBe(200);
        expect(await bobNewestReplay.json()).toEqual(lastBobReceipt);
      } finally {
        await server.close();
      }
    });

    it("returns 409 PATH_CONFLICT for Dir-vs-File collisions, short-circuits no-op mutations, and atomically persists idempotency with snapshot (ARCH-011)", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-arch011");
      const owner = await createIdentity();
      const init = await initHub({
        hubDir,
        name: "ARCH-011 Hub",
        ownerIdentity: owner,
      });
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });

      try {
        const fileBlk = await rawBlock("docs-as-file");
        const childBlk = await rawBlock("readme-content");
        await server.engine.putBlocksCar(
          owner.publicKey,
          encodeBlocksToCar([fileBlk, childBlk]),
        );

        const setFile = await server.engine.mutateFs(owner.publicKey, {
          idempotencyKey: "set-docs-file",
          ops: [
            {
              op: "set",
              path: "docs",
              expectedCid: null,
              targetCid: fileBlk.cid.toString(),
            },
          ],
        });
        expect(setFile.seq).toBe(2);

        // Verify persisted hub-state.json atomically has both seq=2 and idempotency entry
        const stateAfterSet = JSON.parse(
          await readFile(join(hubDir, "hub-state.json"), "utf8"),
        ) as {
          seq: number;
          headCid: string;
          idempotency: Record<string, { seq: number; headCid: string }>;
        };
        expect(stateAfterSet.seq).toBe(2);
        expect(
          stateAfterSet.idempotency[`${owner.publicKey}:set-docs-file`],
        ).toMatchObject({ seq: 2, headCid: setFile.headCid });

        // Dir-vs-File: setting docs/readme.md when docs is a file returns 409 PATH_CONFLICT
        const dirVsFile = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: owner,
          body: {
            idempotencyKey: "dir-vs-file",
            ops: [
              {
                op: "set",
                path: "docs/readme.md",
                expectedCid: null,
                targetCid: childBlk.cid.toString(),
              },
            ],
          },
        });
        expect(dirVsFile.status).toBe(409);
        const dirVsFileErr = (await dirVsFile.json()) as {
          error: {
            code: string;
            details: {
              conflicts: Array<{
                path: string;
                expectedCid: string | null;
                actualCid: string | null;
              }>;
            };
          };
        };
        expect(dirVsFileErr.error.code).toBe("PATH_CONFLICT");
        expect(dirVsFileErr.error.details.conflicts[0]).toMatchObject({
          path: "docs/readme.md",
          expectedCid: null,
          actualCid: fileBlk.cid.toString(),
        });

        // No-op mutation (setting docs to the same CID it already holds) does NOT advance seq
        const noopReceipt = await server.engine.mutateFs(owner.publicKey, {
          idempotencyKey: "noop-set",
          ops: [
            {
              op: "set",
              path: "docs",
              expectedCid: fileBlk.cid.toString(),
              targetCid: fileBlk.cid.toString(),
            },
          ],
        });
        expect(noopReceipt).toEqual(setFile);
        expect(server.engine.seq).toBe(2);
      } finally {
        await server.close();
      }
    });

    it("enforces Artifact/App JSON CID closure in verifyBlockClosurePresent and gc, aborts gc on missing blocks, and persists staging across restart (ARCH-009)", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-arch009");
      const localStoreDir = join(dir, "local-store");
      const owner = await createIdentity();
      await initHub({
        hubDir,
        name: "ARCH-009 Hub",
        ownerIdentity: owner,
      });

      const appBundleType: BundleType = {
        contentType: "application/json",
        schema: {
          $id: "urn:ipab:node-app.v1",
          type: "object",
          additionalProperties: false,
          required: ["name", "version", "entry"],
          properties: {
            name: { type: "string" },
            version: { type: "string" },
            description: { type: "string" },
            entry: { type: "string" },
            source: {
              type: "object",
              additionalProperties: false,
              required: ["cid"],
              properties: { cid: { type: "string" } },
            },
            supportedSchemas: { type: "string" },
            author: {
              type: "object",
              additionalProperties: false,
              required: ["name"],
              properties: {
                name: { type: "string" },
                email: { type: "string" },
              },
            },
            license: { type: "string" },
            icon: { type: "string" },
            i18n: {
              type: "object",
              additionalProperties: {
                type: "object",
                additionalProperties: false,
                properties: {
                  name: { type: "string" },
                  description: { type: "string" },
                },
              },
            },
          },
        },
      };
      const plainType: BundleType = { contentType: "application/json" };

      // Build Artifact v2 -> { value: App Bundle (source.cid -> Source Bundle), previous: Artifact v1 (value -> Content v1) }
      const localStore = new IpfsStore({ dataDir: localStoreDir });
      let sourceCid: string;
      let contentV1Cid: string;
      let artifactV1Cid: string;
      let appCid: string;
      let artifactV2Cid: string;
      const collectDagOnly = async (
        rootCidStr: string,
      ): Promise<Array<{ cid: CID; bytes: Uint8Array }>> => {
        const seen = new Set<string>();
        const out: Array<{ cid: CID; bytes: Uint8Array }> = [];
        const walk = async (c: CID): Promise<void> => {
          const v1 = c.toV1();
          const k = v1.toString();
          if (seen.has(k)) return;
          seen.add(k);
          const bytes = await localStore.block.get(k);
          out.push({ cid: v1, bytes });
          if (v1.code === dagPb.code) {
            for (const link of dagPb.decode(bytes).Links) {
              await walk(link.Hash);
            }
          }
        };
        await walk(CID.parse(rootCidStr));
        return out;
      };

      let blocksByBundle: {
        artifactV2: Array<{ cid: CID; bytes: Uint8Array }>;
        all: Array<{ cid: CID; bytes: Uint8Array }>;
      };
      try {
        sourceCid = await createJsonBundle(localStore, plainType, {
          sourceCode: "console.log('hi')",
        });
        contentV1Cid = await createJsonBundle(localStore, plainType, {
          v: 1,
        });
        artifactV1Cid = await createJsonBundle(localStore, artifactType, {
          value: contentV1Cid,
          timestamp: "2026-12-17T00:00:00.000Z",
        });
        appCid = await createJsonBundle(localStore, appBundleType, {
          name: "demo-app",
          version: "1.0.0",
          entry: "index.js",
          source: { cid: sourceCid },
        });
        artifactV2Cid = await createJsonBundle(localStore, artifactType, {
          value: appCid,
          previous: artifactV1Cid,
          timestamp: "2026-12-17T00:01:00.000Z",
        });
        const allMap = new Map<string, { cid: CID; bytes: Uint8Array }>();
        for (const root of [
          sourceCid,
          contentV1Cid,
          artifactV1Cid,
          appCid,
          artifactV2Cid,
        ]) {
          for (const blk of await collectDagOnly(root)) {
            allMap.set(blk.cid.toString(), blk);
          }
        }
        blocksByBundle = {
          artifactV2: await collectDagOnly(artifactV2Cid),
          all: [...allMap.values()],
        };
      } finally {
        await localStore.close();
      }

      let nowMs = Date.now();
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        stagingTtlMs: 60_000,
        now: () => nowMs,
      });

      try {
        // 1. Uploading ONLY Artifact v2 without referenced value/previous/source blocks -> 422 MISSING_BLOCKS
        await server.engine.putBlocksCar(
          owner.publicKey,
          encodeBlocksToCar(blocksByBundle.artifactV2),
        );
        let missingErr: unknown;
        try {
          await server.engine.mutateFs(owner.publicKey, {
            idempotencyKey: "missing-artifact-refs",
            ops: [
              {
                op: "set",
                path: "releases/app",
                expectedCid: null,
                targetCid: artifactV2Cid,
              },
            ],
          });
        } catch (cause) {
          missingErr = cause;
        }
        expect(missingErr).toBeInstanceOf(HubError);
        const missingHubErr = missingErr as HubError;
        expect(missingHubErr.status).toBe(422);
        expect(missingHubErr.code).toBe("MISSING_BLOCKS");
        expect(missingHubErr.details?.missingCids).toContain(appCid);
        expect(missingHubErr.details?.missingCids).toContain(artifactV1Cid);

        // 2. Upload all referenced blocks -> mutateFs succeeds and ALL JSON-referenced payloads survive GC
        await server.engine.putBlocksCar(
          owner.publicKey,
          encodeBlocksToCar(blocksByBundle.all),
        );
        await server.engine.mutateFs(owner.publicKey, {
          idempotencyKey: "complete-artifact-refs",
          ops: [
            {
              op: "set",
              path: "releases/app",
              expectedCid: null,
              targetCid: artifactV2Cid,
            },
          ],
        });

        const orphan = await rawBlock("unrelated-orphan");
        await server.engine.putBlocksCar(
          owner.publicKey,
          encodeBlocksToCar([orphan]),
        );

        // Expire staging TTL and run GC: orphan is deleted, Artifact/App/Source/Previous payloads survive!
        nowMs += 120_000;
        const gcRes = await server.engine.gc();
        expect(gcRes.removedBlocks).toBeGreaterThanOrEqual(1);
        const checkAfterGc = await server.engine.hasBlocks(owner.publicKey, {
          cids: [
            artifactV2Cid,
            appCid,
            sourceCid,
            artifactV1Cid,
            contentV1Cid,
            orphan.cid.toString(),
          ],
        });
        expect(checkAfterGc.present).toEqual([
          artifactV2Cid,
          appCid,
          sourceCid,
          artifactV1Cid,
          contentV1Cid,
        ]);
        expect(checkAfterGc.missing).toEqual([orphan.cid.toString()]);

        // 3. Concurrent putBlocksCar + gc() never deletes freshly staged block
        const concurrentBlk = await rawBlock("concurrent-upload-block");
        await Promise.all([
          server.engine.putBlocksCar(
            owner.publicKey,
            encodeBlocksToCar([concurrentBlk]),
          ),
          server.engine.gc(),
        ]);
        expect(
          (
            await server.engine.hasBlocks(owner.publicKey, {
              cids: [concurrentBlk.cid.toString()],
            })
          ).present,
        ).toEqual([concurrentBlk.cid.toString()]);
      } finally {
        await server.close();
      }

      // 4. Restart Hub: previously staged block survives GC within stagingTtlMs
      const restarted = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        stagingTtlMs: 60_000,
        now: () => nowMs + 10_000,
      });
      try {
        await restarted.engine.gc();
        const concurrentBlk = await rawBlock("concurrent-upload-block");
        expect(
          (
            await restarted.engine.hasBlocks(owner.publicKey, {
              cids: [concurrentBlk.cid.toString()],
            })
          ).present,
        ).toEqual([concurrentBlk.cid.toString()]);

        // 5. Missing reachable block causes gc() to abort with INCOMPLETE_CLOSURE and delete ZERO blocks
        const keepOrphan = await rawBlock("must-not-delete-when-incomplete");
        await restarted.engine.putBlocksCar(
          owner.publicKey,
          encodeBlocksToCar([keepOrphan]),
        );
        // Simulate corrupted/missing reachable block (sourceCid) on disk
        await unlink(join(hubDir, "blocks", "blocks", sourceCid));
        nowMs += 200_000;
        let gcErr: unknown;
        try {
          await restarted.engine.gc();
        } catch (cause) {
          gcErr = cause;
        }
        expect(gcErr).toBeInstanceOf(HubError);
        const gcHubErr = gcErr as HubError;
        expect(gcHubErr.status).toBe(500);
        expect(gcHubErr.code).toBe("INCOMPLETE_CLOSURE");
        expect(gcHubErr.details?.missingCids).toContain(sourceCid);
        expect(
          (
            await restarted.engine.hasBlocks(owner.publicKey, {
              cids: [keepOrphan.cid.toString(), artifactV2Cid, appCid],
            })
          ).present,
        ).toEqual([keepOrphan.cid.toString(), artifactV2Cid, appCid]);
      } finally {
        await restarted.close();
      }
    });

    it("ignores spoofed CF-Connecting-IP under --trust-proxy, honors it under cloudflare mode, and isolates join nonces until joinCode passes (ARCH-039)", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-arch039");
      const owner = await createIdentity();
      const u1 = await createIdentity();
      const u2 = await createIdentity();
      const u3 = await createIdentity();

      await initHub({
        hubDir,
        name: "ARCH-039 Hub",
        ownerIdentity: owner,
      });

      // 1. trustProxy: true ignores spoofed CF-Connecting-IP (rate-limits by socket / XFF)
      const proxyServer = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        trustProxy: true,
        joinCode: "top-secret",
        rateLimitMax: 2,
      });
      try {
        // Wrong joinCode must NOT record nonce in joinNonceCache or member nonceCache
        const badCode1 = await signedFetch({
          url: proxyServer.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: u1,
          body: { name: "U1", joinCode: "wrong" },
          headers: { "cf-connecting-ip": "198.51.100.1" },
        });
        expect(badCode1.status).toBe(403);
        expect(proxyServer.engine.joinNonceCacheSize).toBe(0);
        expect(proxyServer.engine.nonceCacheSize).toBe(0);

        // Valid joinCode records nonce ONLY in joinNonceCache (not member nonceCache)
        const okJoin = await signedFetch({
          url: proxyServer.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: u2,
          body: { name: "U2", joinCode: "top-secret" },
          headers: { "cf-connecting-ip": "198.51.100.2" },
        });
        expect(okJoin.status).toBe(202);
        expect(proxyServer.engine.joinNonceCacheSize).toBe(1);
        expect(proxyServer.engine.nonceCacheSize).toBe(0);

        // 3rd request from same socket with a DIFFERENT spoofed CF-Connecting-IP must STILL hit 429 RATE_LIMITED!
        const spoofedCf = await signedFetch({
          url: proxyServer.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: u3,
          body: { name: "U3", joinCode: "top-secret" },
          headers: { "cf-connecting-ip": "198.51.100.99" },
        });
        expect(spoofedCf.status).toBe(429);
        expect(
          ((await spoofedCf.json()) as { error: { code: string } }).error.code,
        ).toBe("RATE_LIMITED");
      } finally {
        await proxyServer.close();
      }

      // 2. trustProxy: "cloudflare" honors CF-Connecting-IP for distinct IP buckets
      const cfServer = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        trustProxy: "cloudflare",
        joinCode: "top-secret",
        rateLimitMax: 1,
      });
      try {
        const cf1 = await signedFetch({
          url: cfServer.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: u1,
          body: { name: "CF1", joinCode: "top-secret" },
          headers: { "cf-connecting-ip": "203.0.113.1" },
        });
        expect(cf1.status).toBe(202);

        const cf2 = await signedFetch({
          url: cfServer.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: u3,
          body: { name: "CF2", joinCode: "top-secret" },
          headers: { "cf-connecting-ip": "203.0.113.2" },
        });
        expect(cf2.status).toBe(202);
      } finally {
        await cfServer.close();
      }
    });

    it("prevents cross-Hub bootstrap replay via publicHost and bound listen host, and compares joinCode in constant time (ARCH-043)", async () => {
      const dir = await makeTempDir();
      const hubADir = join(dir, "hub-a");
      const hubBDir = join(dir, "hub-b");
      const owner = await createIdentity();
      const applicant = await createIdentity();

      await initHub({ hubDir: hubADir, name: "Hub A", ownerIdentity: owner });
      await initHub({ hubDir: hubBDir, name: "Hub B", ownerIdentity: owner });

      const sendRawHttp = (
        port: number,
        method: "GET" | "POST",
        path: string,
        headers: Record<string, string>,
        body?: Buffer,
      ): Promise<{ status: number; text: string }> =>
        new Promise((resolve, reject) => {
          const req = httpRequest(
            { hostname: "127.0.0.1", port, method, path, headers },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => {
                resolve({
                  status: res.statusCode ?? 0,
                  text: Buffer.concat(chunks).toString("utf8"),
                });
              });
            },
          );
          req.on("error", reject);
          if (body) req.write(body);
          req.end();
        });

      // 1. Explicit publicHost binds bootstrapScope regardless of attacker-supplied Host header
      const hubA = await startHubServer({
        hubDir: hubADir,
        host: "127.0.0.1",
        port: 0,
        publicHost: "hub-a.example.com",
        joinCode: "exact-secret-code",
      });
      const hubB = await startHubServer({
        hubDir: hubBDir,
        host: "127.0.0.1",
        port: 0,
        publicHost: "hub-b.example.com",
        joinCode: "exact-secret-code",
      });
      try {
        const bodyBytes = Buffer.from(
          JSON.stringify({ name: "Bob", joinCode: "exact-secret-code" }),
          "utf8",
        );
        const signedForHubA = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/membership/requests/create",
          owner: owner.publicKey,
          host: "hub-a.example.com",
          bodyBytes,
          identity: applicant,
        });

        // Succeeds on Hub A
        const onA = await sendRawHttp(
          hubA.port,
          "POST",
          "/v1/membership/requests/create",
          {
            host: "hub-a.example.com",
            authorization: signedForHubA,
            "content-type": "application/json",
            "content-length": String(bodyBytes.byteLength),
          },
          bodyBytes,
        );
        expect(onA.status).toBe(202);

        // Replaying the EXACT signed request to Hub B with spoofed Host: hub-a.example.com -> 401 UNAUTHORIZED!
        const replayedOnB = await sendRawHttp(
          hubB.port,
          "POST",
          "/v1/membership/requests/create",
          {
            host: "hub-a.example.com",
            authorization: signedForHubA,
            "content-type": "application/json",
            "content-length": String(bodyBytes.byteLength),
          },
          bodyBytes,
        );
        expect(replayedOnB.status).toBe(401);

        // Legitimate request signed for hub-b.example.com succeeds on Hub B even behind a proxy rewriting Host
        const signedForHubB = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/membership/requests/create",
          owner: owner.publicKey,
          host: "hub-b.example.com",
          bodyBytes,
          identity: applicant,
        });
        const legitimateOnB = await sendRawHttp(
          hubB.port,
          "POST",
          "/v1/membership/requests/create",
          {
            host: `127.0.0.1:${hubB.port}`,
            authorization: signedForHubB,
            "content-type": "application/json",
            "content-length": String(bodyBytes.byteLength),
          },
          bodyBytes,
        );
        expect(legitimateOnB.status).toBe(202);

        // Constant-time joinCode rejects both shorter and same-length wrong codes
        for (const wrongCode of ["short", "exact-secret-codx"]) {
          const wrongBody = Buffer.from(
            JSON.stringify({ name: "Bob", joinCode: wrongCode }),
            "utf8",
          );
          const wrongSig = await signHubHttpRequest({
            method: "POST",
            pathAndQuery: "/v1/membership/requests/create",
            owner: owner.publicKey,
            host: "hub-b.example.com",
            bodyBytes: wrongBody,
            identity: applicant,
          });
          const res = await sendRawHttp(
            hubB.port,
            "POST",
            "/v1/membership/requests/create",
            {
              host: "hub-b.example.com",
              authorization: wrongSig,
              "content-type": "application/json",
              "content-length": String(wrongBody.byteLength),
            },
            wrongBody,
          );
          expect(res.status).toBe(403);
        }
      } finally {
        await hubA.close();
        await hubB.close();
      }

      // 2. Without publicHost on loopback servers, Hub B still rejects spoofed Host matching Hub A's port
      const localA = await startHubServer({
        hubDir: hubADir,
        host: "127.0.0.1",
        port: 0,
      });
      const localB = await startHubServer({
        hubDir: hubBDir,
        host: "127.0.0.1",
        port: 0,
      });
      try {
        const infoSigA = await signHubHttpRequest({
          method: "GET",
          pathAndQuery: "/v1/info",
          owner: owner.publicKey,
          host: `127.0.0.1:${localA.port}`,
          bodyBytes: new Uint8Array(),
          identity: owner,
        });
        const okA = await sendRawHttp(localA.port, "GET", "/v1/info", {
          host: `127.0.0.1:${localA.port}`,
          authorization: infoSigA,
        });
        expect(okA.status).toBe(200);

        const spoofedOnB = await sendRawHttp(localB.port, "GET", "/v1/info", {
          host: `127.0.0.1:${localA.port}`,
          authorization: infoSigA,
        });
        expect(spoofedOnB.status).toBe(401);
      } finally {
        await localA.close();
        await localB.close();
      }
    });

    it("writes hub-identity.json without TOCTOU, enforces fail-closed permissions in HubEngine.open, and cleans up failed writes (ARCH-042)", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-arch042");
      const owner = await createIdentity();

      await initHub({ hubDir, name: "ARCH-042 Hub", ownerIdentity: owner });
      const identityPath = join(hubDir, "hub-identity.json");

      // Both hubDir and hub-identity.json must satisfy account-only protection immediately after initHub
      await expect(requireAccountOnly(hubDir)).resolves.toBeUndefined();
      await expect(requireAccountOnly(identityPath)).resolves.toBeUndefined();
      if (process.platform !== "win32") {
        expect((await stat(identityPath)).mode & 0o077).toBe(0);
        expect((await stat(hubDir)).mode & 0o077).toBe(0);
      }

      // Opening with intact permissions succeeds
      const engine = await HubEngine.open({ hubDir });
      await engine.close();

      // Degrade permissions on hub-identity.json -> HubEngine.open MUST reject fail-closed
      if (process.platform === "win32") {
        await execFileAsync(
          "icacls.exe",
          [identityPath, "/grant", "*S-1-1-0:(R)"],
          { windowsHide: true },
        );
      } else {
        await chmod(identityPath, 0o644);
      }
      await expect(HubEngine.open({ hubDir })).rejects.toThrow(
        /accessible only by the current OS account/i,
      );

      // Failed rename during initHub propagates error and leaves zero plaintext .tmp files behind
      const badHubDir = join(dir, "hub-arch042-fail");
      await mkdir(join(badHubDir, "hub-identity.json"), { recursive: true });
      await expect(
        initHub({ hubDir: badHubDir, name: "Fail Hub", ownerIdentity: owner }),
      ).rejects.toThrow();
      const leftovers = (await readdir(badHubDir)).filter((name) =>
        name.endsWith(".tmp"),
      );
      expect(leftovers).toEqual([]);

      // loadOrCreateOwnerIdentity creates an account-only owner key without swallowing protection errors
      const ownerKeyPath = join(dir, "nested-owner", "key.json");
      await loadOrCreateOwnerIdentity({
        IPAB_HUB_OWNER_KEY_FILE: ownerKeyPath,
      });
      await expect(requireAccountOnly(ownerKeyPath)).resolves.toBeUndefined();
    });

    it("caches verified immutable DAG closures, verifies outside write lock, and invalidates cache on GC (ARCH-051)", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-arch051");
      const owner = await createIdentity();
      await initHub({ hubDir, name: "ARCH-051 Hub", ownerIdentity: owner });

      let nowMs = Date.now();
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        stagingTtlMs: 1000,
        now: () => nowMs,
      });

      try {
        // Build a shared diamond DAG-PB + raw leaf blocks + an orphan block
        const sharedLeaf = await rawBlock("shared-leaf-content");
        const leaf2 = await rawBlock("leaf-2-content");
        const orphan = await rawBlock("orphan-to-reclaim");
        const parentBytes = dagPb.encode({
          Links: [
            {
              Name: "a",
              Hash: sharedLeaf.cid,
              Tsize: sharedLeaf.bytes.byteLength,
            },
            {
              Name: "b",
              Hash: sharedLeaf.cid,
              Tsize: sharedLeaf.bytes.byteLength,
            },
            { Name: "c", Hash: leaf2.cid, Tsize: leaf2.bytes.byteLength },
          ],
        });
        const parentCid = CID.createV1(
          dagPb.code,
          await sha256.digest(parentBytes),
        );

        await server.engine.putBlocksCar(
          owner.publicKey,
          encodeBlocksToCar([
            sharedLeaf,
            leaf2,
            orphan,
            { cid: parentCid, bytes: parentBytes },
          ]),
        );

        // First mutateFs verifies the full DAG closure and populates verifiedClosureCache
        expect(server.engine.verifiedClosureCacheSize).toBe(0);
        await server.engine.mutateFs(owner.publicKey, {
          idempotencyKey: "m1",
          ops: [
            {
              op: "set",
              path: "dag/first",
              expectedCid: null,
              targetCid: parentCid.toString(),
            },
          ],
        });
        expect(server.engine.verifiedClosureCacheSize).toBeGreaterThanOrEqual(
          3,
        );

        // Second mutateFs referencing the SAME immutable parentCid hits verifiedClosureCache:
        // zero disk reads for leaf blocks, and parentCid is read at most once (by applyUnixfsMutations for Tsize)
        const targetBlockReads: string[] = [];
        const trackedCids = new Set([
          parentCid.toString(),
          sharedLeaf.cid.toString(),
          leaf2.cid.toString(),
        ]);
        const origScope = server.engine.store.scope.bind(server.engine.store);
        const scopeSpy = vi
          .spyOn(server.engine.store, "scope")
          .mockImplementation(() => {
            const scoped = origScope();
            const origGet = scoped.block.get.bind(scoped.block);
            scoped.block.get = async (cidStr: string) => {
              if (trackedCids.has(cidStr)) targetBlockReads.push(cidStr);
              return origGet(cidStr);
            };
            return scoped;
          });
        try {
          await server.engine.mutateFs(owner.publicKey, {
            idempotencyKey: "m2",
            ops: [
              {
                op: "set",
                path: "dag/second",
                expectedCid: null,
                targetCid: parentCid.toString(),
              },
            ],
          });
          expect(targetBlockReads).not.toContain(sharedLeaf.cid.toString());
          expect(targetBlockReads).not.toContain(leaf2.cid.toString());
          expect(
            targetBlockReads.filter((cid) => cid === parentCid.toString()),
          ).toHaveLength(1);
        } finally {
          scopeSpy.mockRestore();
        }

        // GC reclaiming orphan block clears verifiedClosureCache and bumps gcEpoch
        nowMs += 5_000;
        const gcRes = await server.engine.gc();
        expect(gcRes.removedBlocks).toBeGreaterThanOrEqual(1);
        expect(server.engine.verifiedClosureCacheSize).toBe(0);

        // Subsequent mutateFs re-verifies cleanly and repopulates cache
        await server.engine.mutateFs(owner.publicKey, {
          idempotencyKey: "m3",
          ops: [
            {
              op: "set",
              path: "dag/third",
              expectedCid: null,
              targetCid: parentCid.toString(),
            },
          ],
        });
        expect(server.engine.verifiedClosureCacheSize).toBeGreaterThanOrEqual(
          3,
        );

        // Fast-path idempotency replay and concurrent same-key race return same receipt without advancing seq
        const seqBeforeReplay = server.engine.seq;
        const replay = await server.engine.mutateFs(owner.publicKey, {
          idempotencyKey: "m3",
          ops: [
            {
              op: "set",
              path: "dag/third",
              expectedCid: null,
              targetCid: parentCid.toString(),
            },
          ],
        });
        expect(replay.seq).toBe(seqBeforeReplay);

        // Concurrent duplicate mutateFs with same idempotencyKey coalesces safely inside write lock
        const [dupA, dupB] = await Promise.all([
          server.engine.mutateFs(owner.publicKey, {
            idempotencyKey: "m-dup-concurrent",
            ops: [
              {
                op: "set",
                path: "dag/fourth",
                expectedCid: null,
                targetCid: parentCid.toString(),
              },
            ],
          }),
          server.engine.mutateFs(owner.publicKey, {
            idempotencyKey: "m-dup-concurrent",
            ops: [
              {
                op: "set",
                path: "dag/fourth",
                expectedCid: null,
                targetCid: parentCid.toString(),
              },
            ],
          }),
        ]);
        expect(dupA).toEqual(dupB);
        expect(server.engine.seq).toBe(seqBeforeReplay + 1);
      } finally {
        await server.close();
      }
    });

    it("rejects unauthorized/oversized requests before buffering body, caches head metadata, streams /v1/blocks/get, and avoids write lock in read-only listJoinRequests (ARCH-045)", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-arch045");
      const owner = await createIdentity();
      const reader = await createIdentity();
      const writer = await createIdentity();
      const outsider = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "ARCH-045 Hub",
        ownerIdentity: owner,
      });

      let nowMs = Date.now();
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        requestTtlMs: 60_000,
        now: () => nowMs,
      });

      try {
        await server.engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: reader.publicKey,
          permissions: ["read"],
        });
        await server.engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: writer.publicKey,
          permissions: ["write"],
        });

        // 1. Pre-body rejection: body iterator MUST NEVER be consumed on 401/403/404/413 preflight failures
        const invokeMockHttp = async (input: {
          method: string;
          url: string;
          headers: Record<string, string>;
        }): Promise<{ status: number; bodyConsumed: boolean }> => {
          let bodyConsumed = false;
          let status = 0;
          const req = {
            method: input.method,
            url: input.url,
            headers: input.headers,
            socket: { remoteAddress: "127.0.0.1" },
            [Symbol.asyncIterator]: () => ({
              next: () => {
                bodyConsumed = true;
                return Promise.resolve({ done: true, value: undefined });
              },
            }),
          } as unknown as IncomingMessage;
          let headersSent = false;
          const res = {
            get headersSent() {
              return headersSent;
            },
            destroyed: false,
            writeHead: (code: number) => {
              status = code;
              headersSent = true;
              return res;
            },
            end: () => res,
            destroy: () => res,
          } as unknown as ServerResponse;
          await server.engine.handleHttpRequest(req, res);
          return { status, bodyConsumed };
        };

        // Missing Authorization on /v1/blocks/put -> 401, body never read
        expect(
          await invokeMockHttp({
            method: "POST",
            url: "/v1/blocks/put",
            headers: { "content-length": String(10 * 1024 * 1024) },
          }),
        ).toEqual({ status: 401, bodyConsumed: false });

        // Expired timestamp on /v1/blocks/put -> 401, body never read
        const expiredAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/blocks/put",
          swarmId: init.swarmId,
          bodyBytes: new Uint8Array(),
          identity: writer,
          ts: nowMs - 300_000,
        });
        expect(
          await invokeMockHttp({
            method: "POST",
            url: "/v1/blocks/put",
            headers: { authorization: expiredAuth },
          }),
        ).toEqual({ status: 401, bodyConsumed: false });

        // Read-only member on /v1/blocks/put -> 403, body never read
        const readerPutAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/blocks/put",
          swarmId: init.swarmId,
          bodyBytes: new Uint8Array(),
          identity: reader,
          ts: nowMs,
        });
        expect(
          await invokeMockHttp({
            method: "POST",
            url: "/v1/blocks/put",
            headers: { authorization: readerPutAuth },
          }),
        ).toEqual({ status: 403, bodyConsumed: false });

        // Non-member on /v1/blocks/put -> 403, body never read
        const outsiderPutAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/blocks/put",
          swarmId: init.swarmId,
          bodyBytes: new Uint8Array(),
          identity: outsider,
          ts: nowMs,
        });
        expect(
          await invokeMockHttp({
            method: "POST",
            url: "/v1/blocks/put",
            headers: { authorization: outsiderPutAuth },
          }),
        ).toEqual({ status: 403, bodyConsumed: false });

        // Authorized writer with declared Content-Length > maxBatchBytes -> 413, body never read
        const writerPutAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/blocks/put",
          swarmId: init.swarmId,
          bodyBytes: new Uint8Array(),
          identity: writer,
          ts: nowMs,
        });
        expect(
          await invokeMockHttp({
            method: "POST",
            url: "/v1/blocks/put",
            headers: {
              authorization: writerPutAuth,
              "content-length": String(server.engine.limits.maxBatchBytes + 1),
            },
          }),
        ).toEqual({ status: 413, bodyConsumed: false });

        // Unknown route with valid auth header -> 404, body never read
        const unknownAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/no-such-route",
          swarmId: init.swarmId,
          bodyBytes: new Uint8Array(),
          identity: writer,
          ts: nowMs,
        });
        expect(
          await invokeMockHttp({
            method: "POST",
            url: "/v1/no-such-route",
            headers: { authorization: unknownAuth },
          }),
        ).toEqual({ status: 404, bodyConsumed: false });

        // 2. Metadata block cache: concurrent cold loads coalesce into a single disk load,
        //    and repeated member requests do ZERO extra metadata disk loads
        const freshEngine = await HubEngine.open({ hubDir });
        try {
          await Promise.all([
            freshEngine.listMembers(owner.publicKey),
            freshEngine.listMembers(owner.publicKey),
          ]);
          expect(freshEngine.metadataLoadCount).toBe(1);
        } finally {
          await freshEngine.close();
        }

        const loadsBefore = server.engine.metadataLoadCount;
        for (let i = 0; i < 5; i++) {
          const r = await signedFetch({
            url: server.url,
            method: "GET",
            path: "/v1/info",
            swarmId: init.swarmId,
            identity: writer,
            ts: nowMs,
          });
          expect(r.status).toBe(200);
        }
        expect(server.engine.metadataLoadCount).toBe(loadsBefore);

        // Revoking writer immediately updates cache (0 extra disk loads) and blocks next request
        await server.engine.mutateMember(owner.publicKey, {
          op: "remove",
          publicKey: writer.publicKey,
        });
        expect(server.engine.metadataLoadCount).toBe(loadsBefore);
        const revokedInfo = await signedFetch({
          url: server.url,
          method: "GET",
          path: "/v1/info",
          swarmId: init.swarmId,
          identity: writer,
          ts: nowMs,
        });
        expect(revokedInfo.status).toBe(403);

        // 3. Streaming /v1/blocks/get returns valid CARv1 bytes
        const b1 = await rawBlock("stream-block-1");
        const b2 = await rawBlock("stream-block-2");
        const putRes = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/put",
          swarmId: init.swarmId,
          identity: owner,
          rawBody: encodeBlocksToCar([b1, b2]),
          ts: nowMs,
        });
        expect(putRes.status).toBe(200);
        const streamRes = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/get",
          swarmId: init.swarmId,
          identity: reader,
          body: { cids: [b1.cid.toString(), b2.cid.toString()] },
          ts: nowMs,
        });
        expect(streamRes.status).toBe(200);
        expect(streamRes.headers.get("content-type")).toBe(
          "application/vnd.ipld.car; version=1",
        );
        const streamedBlocks = await decodeBlocksFromCar(
          new Uint8Array(await streamRes.arrayBuffer()),
          DEFAULT_HUB_LIMITS,
        );
        expect(streamedBlocks.map((b) => b.cid.toString())).toEqual([
          b1.cid.toString(),
          b2.cid.toString(),
        ]);

        // Chunked body (no Content-Length) exceeding maxBytes mid-stream -> 413 PAYLOAD_TOO_LARGE
        const chunkedAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/membership/requests/create",
          owner: owner.publicKey,
          host: "127.0.0.1",
          bodyBytes: new Uint8Array(),
          identity: outsider,
          ts: nowMs,
        });
        let chunkedStatus = 0;
        const chunkedChunks = [Buffer.alloc(3000, 65), Buffer.alloc(3000, 66)];
        let chunkedIdx = 0;
        const chunkedReq = {
          method: "POST",
          url: "/v1/membership/requests/create",
          headers: { authorization: chunkedAuth, host: "127.0.0.1" },
          socket: { remoteAddress: "127.0.0.1" },
          [Symbol.asyncIterator]: () => ({
            next: () =>
              chunkedIdx < chunkedChunks.length
                ? Promise.resolve({
                    done: false,
                    value: chunkedChunks[chunkedIdx++]!,
                  })
                : Promise.resolve({ done: true, value: undefined }),
          }),
        } as unknown as IncomingMessage;
        let chunkedHeadersSent = false;
        const chunkedRes = {
          get headersSent() {
            return chunkedHeadersSent;
          },
          destroyed: false,
          writeHead: (code: number) => {
            chunkedStatus = code;
            chunkedHeadersSent = true;
            return chunkedRes;
          },
          end: () => chunkedRes,
          destroy: () => chunkedRes,
        } as unknown as ServerResponse;
        await server.engine.handleHttpRequest(chunkedReq, chunkedRes);
        expect(chunkedStatus).toBe(413);

        // Multi-chunk valid JSON body on /v1/blocks/has succeeds
        const hasBodyBytes = Buffer.from(JSON.stringify({ cids: [] }), "utf8");
        const multiChunkAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/blocks/has",
          swarmId: init.swarmId,
          bodyBytes: hasBodyBytes,
          identity: owner,
          ts: nowMs,
        });
        let multiStatus = 0;
        const multiChunks = [
          hasBodyBytes.subarray(0, 4),
          hasBodyBytes.subarray(4),
        ];
        let multiIdx = 0;
        const multiReq = {
          method: "POST",
          url: "/v1/blocks/has",
          headers: { authorization: multiChunkAuth },
          socket: { remoteAddress: "127.0.0.1" },
          [Symbol.asyncIterator]: () => ({
            next: () =>
              multiIdx < multiChunks.length
                ? Promise.resolve({
                    done: false,
                    value: multiChunks[multiIdx++]!,
                  })
                : Promise.resolve({ done: true, value: undefined }),
          }),
        } as unknown as IncomingMessage;
        let multiHeadersSent = false;
        const multiRes = {
          get headersSent() {
            return multiHeadersSent;
          },
          destroyed: false,
          writeHead: (code: number) => {
            multiStatus = code;
            multiHeadersSent = true;
            return multiRes;
          },
          end: () => multiRes,
          destroy: () => multiRes,
        } as unknown as ServerResponse;
        await server.engine.handleHttpRequest(multiReq, multiRes);
        expect(multiStatus).toBe(200);

        // Streaming /v1/blocks/get truncates cleanly at maxBatchBytes
        const smallBatchServer = await startHubServer({
          hubDir,
          host: "127.0.0.1",
          port: 0,
          limits: { maxBatchBytes: 80 },
          apiRateLimitMax: 0,
          maxConcurrentRequests: 0,
          gcIntervalMs: 0,
          now: () => nowMs,
        });
        try {
          const truncRes = await signedFetch({
            url: smallBatchServer.url,
            method: "POST",
            path: "/v1/blocks/get",
            swarmId: init.swarmId,
            identity: reader,
            body: { cids: [b1.cid.toString(), b2.cid.toString()] },
            ts: nowMs,
          });
          expect(truncRes.status).toBe(200);
          const truncBlocks = await decodeBlocksFromCar(
            new Uint8Array(await truncRes.arrayBuffer()),
            DEFAULT_HUB_LIMITS,
          );
          expect(truncBlocks.length).toBeLessThan(2);
        } finally {
          await smallBatchServer.close();
        }

        // Pre-body 403 when allowJoinRequests is disabled
        const closedJoinServer = await startHubServer({
          hubDir,
          host: "127.0.0.1",
          port: 0,
          allowJoinRequests: false,
          gcIntervalMs: 0,
          now: () => nowMs,
        });
        try {
          const closedResp = await signedFetch({
            url: closedJoinServer.url,
            method: "POST",
            path: "/v1/membership/requests/create",
            owner: owner.publicKey,
            identity: outsider,
            body: { name: "Blocked" },
            ts: nowMs,
          });
          expect(closedResp.status).toBe(403);
        } finally {
          await closedJoinServer.close();
        }

        // 4. Read-only listJoinRequests returns immediately without writing hub-state.json when unexpired,
        //    and prunes + persists when expired
        await server.engine.createJoinRequest(outsider.publicKey, "127.0.0.1", {
          name: "Outsider",
        });
        const statePath = join(hubDir, "hub-state.json");
        const mtimeBefore = (await stat(statePath)).mtimeMs;
        const activeReqs = await server.engine.listJoinRequests(
          owner.publicKey,
        );
        expect(activeReqs.requests).toHaveLength(1);
        expect((await stat(statePath)).mtimeMs).toBe(mtimeBefore);

        // Advance past requestTtlMs -> prunes and persists
        nowMs += 120_000;
        const prunedReqs = await server.engine.listJoinRequests(
          owner.publicKey,
        );
        expect(prunedReqs.requests).toHaveLength(0);
        const persisted = JSON.parse(await readFile(statePath, "utf8")) as {
          pendingRequests: unknown[];
        };
        expect(persisted.pendingRequests).toHaveLength(0);
      } finally {
        await server.close();
      }
    });

    it("enforces HTTP timeouts, keep-alive graceful shutdown, /healthz, structured logs, all-route rate/concurrency limits, storage quota, lazy staging prune, backup point, and auto-GC (ARCH-044)", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-arch044");
      const owner = await createIdentity();
      const init = await initHub({
        hubDir,
        name: "ARCH-044 Hub",
        ownerIdentity: owner,
      });

      // Invalid maxStorageBytes rejected
      await expect(
        startHubServer({
          hubDir,
          host: "127.0.0.1",
          port: 0,
          maxStorageBytes: 0,
        }),
      ).rejects.toThrow(HubError);

      // 1. Default HTTP timeouts, /healthz, structured request logs, all-route rate limit, keep-alive close
      const logs: HubRequestLogEntry[] = [];
      const server = await startHubServer({
        hubDir,
        host: "localhost",
        port: 0,
        apiRateLimitMax: 2,
        apiRateLimitWindowMs: 60_000,
        gcIntervalMs: 0,
        onRequestLog: (entry) => logs.push(entry),
      });

      const keepAliveAgent = new HttpAgent({ keepAlive: true });
      try {
        expect(server.server.headersTimeout).toBe(DEFAULT_HEADERS_TIMEOUT_MS);
        expect(server.server.requestTimeout).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
        expect(server.server.keepAliveTimeout).toBe(
          DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
        );

        // GET & HEAD /healthz (unauthenticated, no swarmId leak)
        const healthGet = await new Promise<{ status: number; body: string }>(
          (resolve, reject) => {
            const req = httpRequest(
              {
                hostname: server.host,
                port: server.port,
                method: "GET",
                path: "/healthz",
                agent: keepAliveAgent,
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () => {
                  resolve({
                    status: res.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString("utf8"),
                  });
                });
              },
            );
            req.on("error", reject);
            req.end();
          },
        );
        expect(healthGet.status).toBe(200);
        const healthJson = JSON.parse(healthGet.body) as {
          ok: boolean;
          status: string;
          uptimeMs: number;
          swarmId?: string;
        };
        expect(healthJson.ok).toBe(true);
        expect(healthJson.status).toBe("ok");
        expect(healthJson.uptimeMs).toBeGreaterThanOrEqual(0);
        expect(healthJson.swarmId).toBeUndefined();

        const healthHead = await fetch(`${server.url}/healthz`, {
          method: "HEAD",
        });
        expect(healthHead.status).toBe(200);

        // All-route API rate limiting on /v1/info & /v1/blocks/get
        const r1 = await signedFetch({
          url: server.url,
          method: "GET",
          path: "/v1/info",
          swarmId: init.swarmId,
          identity: owner,
        });
        expect(r1.status).toBe(200);
        const r2 = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/get",
          swarmId: init.swarmId,
          identity: owner,
          body: { cids: [] },
        });
        expect(r2.status).toBe(200);
        const r3 = await signedFetch({
          url: server.url,
          method: "GET",
          path: "/v1/info",
          swarmId: init.swarmId,
          identity: owner,
        });
        expect(r3.status).toBe(429);
        expect(r3.headers.get("retry-after")).toBeTruthy();

        // Structured request logs recorded every call with status, clientIp, callerKey & errorCode
        expect(
          logs.some((l) => l.path === "/healthz" && l.status === 200),
        ).toBe(true);
        expect(
          logs.some(
            (l) =>
              l.path === "/v1/info" &&
              l.status === 429 &&
              l.errorCode === "RATE_LIMITED" &&
              l.callerKey === owner.publicKey,
          ),
        ).toBe(true);

        // Consistent backup point aligns with current headCid
        const backup = await server.engine.getConsistentBackupPoint();
        expect(backup.swarmId).toBe(init.swarmId);
        expect(backup.headCid).toBe(server.engine.headCid);
        expect(backup.seq).toBe(server.engine.seq);

        // setBoundListenAddress handles wildcard, IPv6 loopback, and explicit host formats cleanly
        server.engine.setBoundListenAddress("0.0.0.0", 8787);
        server.engine.setBoundListenAddress("::1", 8787);
        server.engine.setBoundListenAddress("2001:db8::1", 8787);
        server.engine.setBoundListenAddress("hub.internal", 8787);

        // beginShutdown switches /healthz and API endpoints to 503 with Connection: close
        server.engine.beginShutdown();
        const shuttingHealth = await fetch(`${server.url}/healthz`);
        expect(shuttingHealth.status).toBe(503);
        expect(
          (await shuttingHealth.json()) as { status: string },
        ).toMatchObject({ ok: false, status: "shutting_down" });
        const shuttingApi = await signedFetch({
          url: server.url,
          method: "GET",
          path: "/v1/info",
          swarmId: init.swarmId,
          identity: owner,
        });
        expect(shuttingApi.status).toBe(503);

        // Keep-Alive idle socket MUST NOT hang server.close() (drains rapidly + close() is idempotent)
        const closeStart = Date.now();
        await Promise.all([server.close(), server.close()]);
        expect(Date.now() - closeStart).toBeLessThan(3_000);
      } finally {
        keepAliveAgent.destroy();
        await server.close();
      }

      // 2. Storage quota (507), lazy staging pruning, auto-GC scheduling, and concurrency limit (503)
      let nowMs = Date.now();
      const gcEvents: Array<{ removedBlocks: number; reclaimedBytes: number }> =
        [];
      const quotaServer = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        stagingTtlMs: 1_000,
        maxStorageBytes: 12_000,
        maxConcurrentRequests: 1,
        gcIntervalMs: 30,
        shutdownTimeoutMs: 50,
        now: () => nowMs,
        onGcComplete: (result) => gcEvents.push(result),
      });
      try {
        const blkSmall = await rawBlock("small-orphan");
        const blkLarge = await rawBlock("x".repeat(15_000));
        await quotaServer.engine.putBlocksCar(
          owner.publicKey,
          encodeBlocksToCar([blkSmall]),
        );
        expect(quotaServer.engine.stagedBlockCount).toBe(1);

        // Exceeding maxStorageBytes -> 507 STORAGE_QUOTA_EXCEEDED
        await expect(
          quotaServer.engine.putBlocksCar(
            owner.publicKey,
            encodeBlocksToCar([blkLarge]),
          ),
        ).rejects.toMatchObject({
          status: 507,
          code: "STORAGE_QUOTA_EXCEEDED",
        });

        // Lazy staging pruning during putBlocksCar clears expired staging entries (even on empty CAR upload)
        nowMs += 5_000;
        const emptyPutRes = await quotaServer.engine.putBlocksCar(
          owner.publicKey,
          encodeBlocksToCar([]),
        );
        expect(emptyPutRes).toEqual({ stored: 0, alreadyPresent: 0 });
        expect(quotaServer.engine.stagedBlockCount).toBe(0);

        const blkNext = await rawBlock("fresh-after-expiry");
        await quotaServer.engine.putBlocksCar(
          owner.publicKey,
          encodeBlocksToCar([blkNext]),
        );
        expect(quotaServer.engine.stagedBlockCount).toBe(1);

        // Advance clock past stagingTtlMs and wait for auto-GC interval to reclaim orphans automatically
        nowMs += 5_000;
        const totalRemoved = () =>
          gcEvents.reduce((sum, e) => sum + e.removedBlocks, 0);
        await new Promise<void>((resolve) => {
          const started = Date.now();
          const poll = () => {
            if (totalRemoved() >= 2 || Date.now() - started > 3_000) {
              resolve();
              return;
            }
            setTimeout(poll, 20);
          };
          poll();
        });
        expect(totalRemoved()).toBeGreaterThanOrEqual(2);

        // Concurrency saturation (maxConcurrentRequests: 1) rejects concurrent 2nd request with 503
        let releaseBody!: () => void;
        const bodyBlocker = new Promise<void>((r) => {
          releaseBody = r;
        });
        const validAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/blocks/has",
          swarmId: init.swarmId,
          bodyBytes: new Uint8Array(),
          identity: owner,
          ts: nowMs,
        });
        let slowStatus = 0;
        const slowReq = {
          method: "POST",
          url: "/v1/blocks/has",
          headers: { authorization: validAuth },
          socket: { remoteAddress: "127.0.0.1" },
          [Symbol.asyncIterator]: () => {
            let done = false;
            return {
              next: async () => {
                if (done) return { done: true, value: undefined };
                await bodyBlocker;
                done = true;
                return { done: true, value: undefined };
              },
            };
          },
        } as unknown as IncomingMessage;
        let slowHeadersSent = false;
        const slowRes = {
          get headersSent() {
            return slowHeadersSent;
          },
          destroyed: false,
          writeHead: (code: number) => {
            slowStatus = code;
            slowHeadersSent = true;
            return slowRes;
          },
          end: () => slowRes,
          destroy: () => slowRes,
        } as unknown as ServerResponse;

        const firstInFlight = quotaServer.engine.handleHttpRequest(
          slowReq,
          slowRes,
        );
        // Wait a tick for slowReq to enter concurrency slot
        await new Promise((r) => setTimeout(r, 10));
        const saturated = await signedFetch({
          url: quotaServer.url,
          method: "GET",
          path: "/v1/info",
          swarmId: init.swarmId,
          identity: owner,
          ts: nowMs,
        });
        expect(saturated.status).toBe(503);
        expect(saturated.headers.get("retry-after")).toBe("1");
        releaseBody();
        await firstInFlight;
        expect(slowStatus).toBe(400);

        // Forced closeAllConnections fallback: an active unfinished HTTP request cannot hang server.close() past shutdownTimeoutMs
        const hangingAuth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/blocks/put",
          swarmId: init.swarmId,
          bodyBytes: new Uint8Array(),
          identity: owner,
          ts: nowMs,
        });
        const hangingReq = httpRequest({
          hostname: "127.0.0.1",
          port: quotaServer.port,
          method: "POST",
          path: "/v1/blocks/put",
          headers: {
            authorization: hangingAuth,
            "transfer-encoding": "chunked",
          },
        });
        hangingReq.on("error", () => {});
        hangingReq.write("partial-");
        await new Promise((r) => setTimeout(r, 20));
        const forceCloseStart = Date.now();
        await quotaServer.close();
        expect(Date.now() - forceCloseStart).toBeLessThan(3_000);
        hangingReq.destroy();
      } finally {
        await quotaServer.close();
      }
    });

    it("recovers stale state lock files, clears pending join requests on direct mutateMember, and serves getBlocksCar", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub-lock-and-blocks");
      const owner = await createIdentity();
      const applicant = await createIdentity();
      await initHub({
        hubDir,
        name: "Lock Recovery Hub",
        ownerIdentity: owner,
      });

      const engine = await HubEngine.open({ hubDir });
      try {
        const lockPath = join(hubDir, "hub-state.json.lock");

        // 1. Stale lock held by dead PID is reclaimed automatically
        await writeFile(
          lockPath,
          JSON.stringify({ pid: 999_999_999, createdAt: Date.now() }),
          "utf8",
        );
        await engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: applicant.publicKey,
          permissions: ["read"],
        });

        // 2. Stale lock with non-positive PID is reclaimed via isProcessAlive guard
        await writeFile(
          lockPath,
          JSON.stringify({ pid: -1, createdAt: Date.now() }),
          "utf8",
        );
        await engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: applicant.publicKey,
          permissions: ["write"],
        });

        // 3. Stale lock older than LOCK_STALE_MS is reclaimed via mtime check
        await writeFile(
          lockPath,
          JSON.stringify({ pid: process.pid, createdAt: Date.now() - 60_000 }),
          "utf8",
        );
        const staleTime = new Date(Date.now() - 60_000);
        await utimes(lockPath, staleTime, staleTime);
        await engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: applicant.publicKey,
          permissions: ["read"],
        });

        // 4. Mid-write corrupt lock file retries via sleepMs until released
        await writeFile(lockPath, "{", "utf8");
        setTimeout(() => {
          void unlink(lockPath).catch(() => {});
        }, 25);
        await engine.mutateMember(owner.publicKey, {
          op: "remove",
          publicKey: applicant.publicKey,
        });

        // 5. Direct mutateMember(set) removes matching pending join request
        await engine.createJoinRequest(applicant.publicKey, "127.0.0.1", {
          name: "Applicant",
        });
        expect(
          (await engine.listJoinRequests(owner.publicKey)).requests,
        ).toHaveLength(1);
        await engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: applicant.publicKey,
          permissions: ["read"],
        });
        expect(
          (await engine.listJoinRequests(owner.publicKey)).requests,
        ).toHaveLength(0);

        // 6. Direct engine.getBlocksCar returns a valid CAR containing requested blocks
        const blk = await rawBlock("direct-car-block");
        await engine.putBlocksCar(owner.publicKey, encodeBlocksToCar([blk]));
        const carBytes = await engine.getBlocksCar(owner.publicKey, {
          cids: [blk.cid.toString()],
        });
        expect(carBytes.byteLength).toBeGreaterThan(0);
      } finally {
        await engine.close();
      }
    });
  },
);
