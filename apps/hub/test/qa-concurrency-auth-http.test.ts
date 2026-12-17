import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import * as rawCodec from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import {
  MAX_JOIN_REQUEST_BODY_BYTES,
  decodeDagCborBlock,
  encodeBlocksToCar,
  signHubAuthority,
  signHubHttpRequest,
  signHubMemberProfile,
  type HubHead,
  type HubPathConflict,
  type HubSnapshot,
  type Identity,
} from "@ipab/hub-protocol";
import {
  encodeUnixfsDirectory,
  resolveUnixfsPath,
} from "@ipab/hub-protocol/unixfs";
import { runHubCli } from "../src/cli.js";
import {
  initHub,
  startHubServer,
  type RunningHubServer,
} from "../src/server.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-hub-qa-"));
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
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  swarmId?: string;
  owner?: string;
  identity: Identity;
  signerOverride?: Identity;
  body?: unknown;
  rawBody?: Uint8Array;
  headers?: Record<string, string>;
  ts?: number;
  nonce?: string;
}): Promise<Response> {
  const fullUrl = `${input.url}${input.path}`;
  const host = new URL(fullUrl).host;
  const bodyBytes =
    input.rawBody ??
    (input.body !== undefined
      ? new TextEncoder().encode(JSON.stringify(input.body))
      : new Uint8Array());
  let auth = await signHubHttpRequest({
    method: input.method,
    pathAndQuery: input.path,
    ...(input.swarmId ? { swarmId: input.swarmId } : {}),
    ...(input.owner ? { owner: input.owner, host } : {}),
    bodyBytes,
    identity: input.signerOverride ?? input.identity,
    ...(input.ts !== undefined ? { ts: input.ts } : {}),
    ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
  });
  if (input.signerOverride) {
    auth = auth.replace(
      input.signerOverride.publicKey,
      input.identity.publicKey,
    );
  }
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
    ...(input.method === "POST" || input.method === "PUT"
      ? { body: Buffer.from(bodyBytes) }
      : {}),
  });
}

async function resolveCurrentPath(
  server: RunningHubServer,
  path: string,
): Promise<string | null> {
  const headCid = CID.parse(server.engine.headCid).toV1();
  const head = decodeDagCborBlock<HubHead>(
    headCid,
    await server.engine.store.block.get(headCid.toString()),
  );
  const snapCid = head.current.toV1();
  const snap = decodeDagCborBlock<HubSnapshot>(
    snapCid,
    await server.engine.store.block.get(snapCid.toString()),
  );
  const resolved = await resolveUnixfsPath(
    server.engine.store,
    snap.fsRootCid.toV1(),
    path,
  );
  return resolved ? resolved.toV1().toString() : null;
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
  "@ipab/hub QA: concurrency, PATH_CONFLICT, auth, and HTTP resilience",
  { tags: ["unit"], timeout: 30_000 },
  () => {
    it("merges non-conflicting concurrent publishes across disjoint, nested/sibling, and delete+create paths", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub");
      const owner = await createIdentity();
      const alice = await createIdentity();
      const bob = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Merge Hub",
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

        const bA = await rawBlock("alice-v1");
        const bB = await rawBlock("bob-v1");
        const bC = await rawBlock("charlie-v1");
        const bD = await rawBlock("delta-v1");
        const bA2 = await rawBlock("alice-v2");
        const putRes = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/put",
          swarmId: init.swarmId,
          identity: alice,
          rawBody: encodeBlocksToCar([bA, bB, bC, bD, bA2]),
        });
        expect(putRes.status).toBe(200);

        // 1. Concurrent disjoint + nested vs sibling publishes
        const [r1, r2, r3] = await Promise.all([
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/fs/mutate",
            swarmId: init.swarmId,
            identity: alice,
            body: {
              idempotencyKey: "k-disjoint",
              ops: [
                {
                  op: "set",
                  path: "alpha/nested/deep/a.txt",
                  expectedCid: null,
                  targetCid: bA.cid.toString(),
                },
              ],
            },
          }),
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/fs/mutate",
            swarmId: init.swarmId,
            identity: bob,
            body: {
              idempotencyKey: "k-disjoint", // same key as Alice, different caller -> must not collide
              ops: [
                {
                  op: "set",
                  path: "alpha/sibling.txt",
                  expectedCid: null,
                  targetCid: bB.cid.toString(),
                },
              ],
            },
          }),
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/fs/mutate",
            swarmId: init.swarmId,
            identity: owner,
            body: {
              idempotencyKey: "k-beta",
              ops: [
                {
                  op: "set",
                  path: "beta/c.txt",
                  expectedCid: null,
                  targetCid: bC.cid.toString(),
                },
              ],
            },
          }),
        ]);
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        expect(r3.status).toBe(200);

        expect(
          await resolveCurrentPath(server, "alpha/nested/deep/a.txt"),
        ).toBe(bA.cid.toString());
        expect(await resolveCurrentPath(server, "alpha/sibling.txt")).toBe(
          bB.cid.toString(),
        );
        expect(await resolveCurrentPath(server, "beta/c.txt")).toBe(
          bC.cid.toString(),
        );

        // 2. Concurrent delete of sole file in `beta/c.txt` + create of sibling `beta/d.txt`
        const [rDel, rAdd] = await Promise.all([
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/fs/mutate",
            swarmId: init.swarmId,
            identity: alice,
            body: {
              idempotencyKey: "k-del-c",
              ops: [
                {
                  op: "delete",
                  path: "beta/c.txt",
                  expectedCid: bC.cid.toString(),
                },
              ],
            },
          }),
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/fs/mutate",
            swarmId: init.swarmId,
            identity: bob,
            body: {
              idempotencyKey: "k-add-d",
              ops: [
                {
                  op: "set",
                  path: "beta/d.txt",
                  expectedCid: null,
                  targetCid: bD.cid.toString(),
                },
              ],
            },
          }),
        ]);
        expect(rDel.status).toBe(200);
        expect(rAdd.status).toBe(200);
        expect(await resolveCurrentPath(server, "beta/c.txt")).toBeNull();
        expect(await resolveCurrentPath(server, "beta/d.txt")).toBe(
          bD.cid.toString(),
        );
      } finally {
        await server.close();
      }
    });

    it("returns accurate PATH_CONFLICT 3-way merge payloads with atomic rejection across modify/delete/parent-child collisions", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub");
      const owner = await createIdentity();
      const alice = await createIdentity();
      const bob = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Conflict Hub",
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

        const v1 = await rawBlock("v1");
        const v2 = await rawBlock("v2");
        const v3 = await rawBlock("v3");
        const extra = await rawBlock("extra");
        await server.engine.putBlocksCar(
          alice.publicKey,
          encodeBlocksToCar([v1, v2, v3, extra]),
        );

        // Seed docs/file.txt = v1 and docs/dir/child.txt = v1
        await server.engine.mutateFs(alice.publicKey, {
          idempotencyKey: "seed",
          ops: [
            {
              op: "set",
              path: "docs/file.txt",
              expectedCid: null,
              targetCid: v1.cid.toString(),
            },
            {
              op: "set",
              path: "docs/dir/child.txt",
              expectedCid: null,
              targetCid: v1.cid.toString(),
            },
          ],
        });

        // Alice updates docs/file.txt to v2
        await server.engine.mutateFs(alice.publicKey, {
          idempotencyKey: "alice-v2",
          ops: [
            {
              op: "set",
              path: "docs/file.txt",
              expectedCid: v1.cid.toString(),
              targetCid: v2.cid.toString(),
            },
          ],
        });

        const seqBeforeConflict = server.engine.seq;

        // 1. Atomic multi-op rejection: op 1 is valid, op 2 conflicts -> 409, zero partial overwrite
        const modConflictResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: bob,
          body: {
            idempotencyKey: "bob-atomic-fail",
            ops: [
              {
                op: "set",
                path: "docs/should-not-exist.txt",
                expectedCid: null,
                targetCid: extra.cid.toString(),
              },
              {
                op: "set",
                path: "docs/file.txt",
                expectedCid: v1.cid.toString(),
                targetCid: v3.cid.toString(),
              },
            ],
          },
        });
        expect(modConflictResp.status).toBe(409);
        const modConflictJson = (await modConflictResp.json()) as {
          error: {
            code: string;
            details: {
              seq: number;
              headCid: string;
              conflicts: HubPathConflict[];
            };
          };
        };
        expect(modConflictJson.error.code).toBe("PATH_CONFLICT");
        expect(modConflictJson.error.details.seq).toBe(seqBeforeConflict);
        expect(modConflictJson.error.details.conflicts).toEqual([
          {
            path: "docs/file.txt",
            expectedCid: v1.cid.toString(),
            actualCid: v2.cid.toString(),
            baseCid: v1.cid.toString(),
            oursCid: v3.cid.toString(),
            theirsCid: v2.cid.toString(),
          },
        ]);
        // Zero partial overwrite
        expect(server.engine.seq).toBe(seqBeforeConflict);
        expect(
          await resolveCurrentPath(server, "docs/should-not-exist.txt"),
        ).toBeNull();

        // Failed idempotencyKey is NOT cached: Bob can retry with same key after rebasing
        const retryResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: bob,
          body: {
            idempotencyKey: "bob-atomic-fail",
            ops: [
              {
                op: "set",
                path: "docs/file.txt",
                expectedCid: v2.cid.toString(),
                targetCid: v3.cid.toString(),
              },
            ],
          },
        });
        expect(retryResp.status).toBe(200);

        // 2. Delete vs modify conflict (oursCid = null, theirsCid = v3)
        const delVsModResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "alice-del-stale",
            ops: [
              {
                op: "delete",
                path: "docs/file.txt",
                expectedCid: v2.cid.toString(),
              },
            ],
          },
        });
        expect(delVsModResp.status).toBe(409);
        const delVsModJson = (await delVsModResp.json()) as {
          error: { details: { conflicts: HubPathConflict[] } };
        };
        expect(delVsModJson.error.details.conflicts[0]).toEqual({
          path: "docs/file.txt",
          expectedCid: v2.cid.toString(),
          actualCid: v3.cid.toString(),
          baseCid: v2.cid.toString(),
          oursCid: null,
          theirsCid: v3.cid.toString(),
        });

        // 3. Delete docs/file.txt, then stale modify & stale delete -> theirsCid = null
        await server.engine.mutateFs(bob.publicKey, {
          idempotencyKey: "bob-del",
          ops: [
            {
              op: "delete",
              path: "docs/file.txt",
              expectedCid: v3.cid.toString(),
            },
          ],
        });
        const modAfterDel = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "alice-mod-after-del",
            ops: [
              {
                op: "set",
                path: "docs/file.txt",
                expectedCid: v3.cid.toString(),
                targetCid: v1.cid.toString(),
              },
            ],
          },
        });
        expect(modAfterDel.status).toBe(409);
        const modAfterDelJson = (await modAfterDel.json()) as {
          error: { details: { conflicts: HubPathConflict[] } };
        };
        expect(modAfterDelJson.error.details.conflicts[0]).toEqual({
          path: "docs/file.txt",
          expectedCid: v3.cid.toString(),
          actualCid: null,
          baseCid: v3.cid.toString(),
          oursCid: v1.cid.toString(),
          theirsCid: null,
        });

        // 4. Parent-dir vs child-file collisions
        const dirCid = await resolveCurrentPath(server, "docs/dir");
        expect(dirCid).toBeTruthy();

        // Trying to place a file at existing dir `docs/dir` with expectedCid=null -> 409 PATH_CONFLICT
        const fileOverDir = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "file-over-dir",
            ops: [
              {
                op: "set",
                path: "docs/dir",
                expectedCid: null,
                targetCid: v1.cid.toString(),
              },
            ],
          },
        });
        expect(fileOverDir.status).toBe(409);
        const fileOverDirJson = (await fileOverDir.json()) as {
          error: { details: { conflicts: HubPathConflict[] } };
        };
        expect(fileOverDirJson.error.details.conflicts[0]).toEqual({
          path: "docs/dir",
          expectedCid: null,
          actualCid: dirCid,
          baseCid: null,
          oursCid: v1.cid.toString(),
          theirsCid: dirCid,
        });

        // Parent-dir delete vs child-file modify: modify child first, then stale parent delete -> 409
        await server.engine.mutateFs(bob.publicKey, {
          idempotencyKey: "bob-mod-child",
          ops: [
            {
              op: "set",
              path: "docs/dir/child.txt",
              expectedCid: v1.cid.toString(),
              targetCid: v2.cid.toString(),
            },
          ],
        });
        const newDirCid = await resolveCurrentPath(server, "docs/dir");
        expect(newDirCid).not.toBe(dirCid);
        const staleParentDel = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "alice-del-dir-stale",
            ops: [
              {
                op: "delete",
                path: "docs/dir",
                expectedCid: dirCid,
              },
            ],
          },
        });
        expect(staleParentDel.status).toBe(409);

        // Parent-file vs child-dir: place file at `docs/leaf`, then attempt `docs/leaf/sub.txt` -> 409 PATH_CONFLICT with zero partial overwrite
        await server.engine.mutateFs(alice.publicKey, {
          idempotencyKey: "create-leaf",
          ops: [
            {
              op: "set",
              path: "docs/leaf",
              expectedCid: null,
              targetCid: v1.cid.toString(),
            },
          ],
        });
        const seqBeforeLeafErr = server.engine.seq;
        const childUnderFile = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: bob,
          body: {
            idempotencyKey: "child-under-file",
            ops: [
              {
                op: "set",
                path: "docs/unrelated.txt",
                expectedCid: null,
                targetCid: extra.cid.toString(),
              },
              {
                op: "set",
                path: "docs/leaf/sub.txt",
                expectedCid: null,
                targetCid: v2.cid.toString(),
              },
            ],
          },
        });
        expect(childUnderFile.status).toBe(409);
        const childUnderFileJson = (await childUnderFile.json()) as {
          error: { code: string; details: { conflicts: HubPathConflict[] } };
        };
        expect(childUnderFileJson.error.code).toBe("PATH_CONFLICT");
        expect(childUnderFileJson.error.details.conflicts[0]).toEqual({
          path: "docs/leaf/sub.txt",
          expectedCid: null,
          actualCid: v1.cid.toString(),
          baseCid: null,
          oursCid: v2.cid.toString(),
          theirsCid: v1.cid.toString(),
        });
        expect(server.engine.seq).toBe(seqBeforeLeafErr);
        expect(
          await resolveCurrentPath(server, "docs/unrelated.txt"),
        ).toBeNull();

        // Protected root paths vs nested allowed paths + invalid path chars over HTTP
        for (const badPath of [
          ".bundle-type.yaml",
          "entry.json",
          "entry.json/sub",
          "docs/",
          "docs/../escape.txt",
          "docs/bad\u0000name.txt",
        ]) {
          const resp = await signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/fs/mutate",
            swarmId: init.swarmId,
            identity: alice,
            body: {
              idempotencyKey: `bad-${badPath}`,
              ops: [
                {
                  op: "set",
                  path: badPath,
                  expectedCid: null,
                  targetCid: v1.cid.toString(),
                },
              ],
            },
          });
          expect(resp.status, `path=${badPath}`).toBe(400);
        }

        // Nested entry.json is allowed
        const nestedEntryResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "nested-entry-ok",
            ops: [
              {
                op: "set",
                path: "docs/entry.json",
                expectedCid: null,
                targetCid: v1.cid.toString(),
              },
            ],
          },
        });
        expect(nestedEntryResp.status).toBe(200);
      } finally {
        await server.close();
      }
    });

    it("enforces auth, permission matrix, revoked members, stale authority epoch, and join request races", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub");
      const owner = await createIdentity();
      const reader = await createIdentity();
      const writer = await createIdentity();
      const applicant = await createIdentity();
      const outsider = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Auth Hub",
        ownerIdentity: owner,
      });

      let nowMs = Date.now();
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        trustProxy: false,
        rateLimitMax: 2,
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

        // 1. Forged signature (claims Owner key, signed by outsider) -> 401
        const forgedResp = await signedFetch({
          url: server.url,
          method: "GET",
          path: "/v1/info",
          swarmId: init.swarmId,
          identity: owner,
          signerOverride: outsider,
        });
        expect(forgedResp.status).toBe(401);

        // 2. Bootstrap auth scope rejected on non-bootstrap endpoints -> 401
        for (const path of [
          "/v1/membership/members",
          "/v1/fs/mutate",
          "/v1/blocks/put",
        ]) {
          const resp = await signedFetch({
            url: server.url,
            method: path === "/v1/membership/members" ? "GET" : "POST",
            path,
            owner: owner.publicKey,
            identity: owner,
            ...(path === "/v1/blocks/put"
              ? { rawBody: new Uint8Array() }
              : path === "/v1/fs/mutate"
                ? { body: {} }
                : {}),
          });
          expect(resp.status, `bootstrap on ${path}`).toBe(401);
        }

        // 3. Permission matrix: read-only member denied write & owner endpoints; writer denied owner endpoints
        const blk = await rawBlock("perm-test");
        const car = encodeBlocksToCar([blk]);

        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/blocks/has",
              swarmId: init.swarmId,
              identity: reader,
              body: { cids: [blk.cid.toString()] },
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/blocks/put",
              swarmId: init.swarmId,
              identity: reader,
              rawBody: car,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "GET",
              path: "/v1/membership/requests",
              swarmId: init.swarmId,
              identity: writer,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/membership/requests/review",
              swarmId: init.swarmId,
              identity: writer,
              body: { requestId: "x", decision: "approve" },
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/membership/members/mutate",
              swarmId: init.swarmId,
              identity: writer,
              body: {
                op: "remove",
                publicKey: reader.publicKey,
              },
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/authority/update",
              swarmId: init.swarmId,
              identity: writer,
              body: {},
            })
          ).status,
        ).toBe(403);

        // 4. Stale & non-owner-signed authority epochs rejected
        const epoch2 = await signHubAuthority(
          {
            v: 1,
            swarmId: init.swarmId,
            owner: owner.publicKey,
            authorityEpoch: 2,
            authorizedHubKeys: [init.hubPublicKey],
            updatedAt: new Date(nowMs).toISOString(),
          },
          owner.privateKey,
        );
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/authority/update",
              swarmId: init.swarmId,
              identity: owner,
              body: epoch2,
            })
          ).status,
        ).toBe(200);

        // Replaying epoch 2 (stale) -> 409 INVALID_AUTHORITY_EPOCH
        const staleResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/authority/update",
          swarmId: init.swarmId,
          identity: owner,
          body: epoch2,
        });
        expect(staleResp.status).toBe(409);
        const staleJson = (await staleResp.json()) as {
          error: { code: string; details: { expectedAuthorityEpoch: number } };
        };
        expect(staleJson.error.code).toBe("INVALID_AUTHORITY_EPOCH");
        expect(staleJson.error.details.expectedAuthorityEpoch).toBe(3);

        // Epoch 3 signed with wrong private key -> 401
        const badSignedEpoch3 = await signHubAuthority(
          {
            v: 1,
            swarmId: init.swarmId,
            owner: owner.publicKey,
            authorityEpoch: 3,
            authorizedHubKeys: [init.hubPublicKey],
            updatedAt: new Date(nowMs).toISOString(),
          },
          writer.privateKey,
        );
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/authority/update",
              swarmId: init.swarmId,
              identity: owner,
              body: badSignedEpoch3,
            })
          ).status,
        ).toBe(401);

        // 5. Revoked member excluded from every member endpoint
        await server.engine.mutateMember(owner.publicKey, {
          op: "remove",
          publicKey: writer.publicKey,
        });
        const profilePayload = await signHubMemberProfile(
          {
            v: 1,
            swarmId: init.swarmId,
            publicKey: writer.publicKey,
            seq: 1,
            name: "Revoked",
            updatedAt: new Date(nowMs).toISOString(),
          },
          writer.privateKey,
        );
        const revokedCalls: Array<Promise<Response>> = [
          signedFetch({
            url: server.url,
            method: "GET",
            path: "/v1/info",
            swarmId: init.swarmId,
            identity: writer,
          }),
          signedFetch({
            url: server.url,
            method: "GET",
            path: "/v1/membership/members",
            swarmId: init.swarmId,
            identity: writer,
          }),
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/profile/update",
            swarmId: init.swarmId,
            identity: writer,
            body: profilePayload,
          }),
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/blocks/get",
            swarmId: init.swarmId,
            identity: writer,
            body: { cids: [blk.cid.toString()] },
          }),
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/blocks/has",
            swarmId: init.swarmId,
            identity: writer,
            body: { cids: [blk.cid.toString()] },
          }),
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/blocks/put",
            swarmId: init.swarmId,
            identity: writer,
            rawBody: car,
          }),
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/fs/mutate",
            swarmId: init.swarmId,
            identity: writer,
            body: {
              idempotencyKey: "revoked-mut",
              ops: [
                {
                  op: "set",
                  path: "a.txt",
                  expectedCid: null,
                  targetCid: blk.cid.toString(),
                },
              ],
            },
          }),
        ];
        for (const call of revokedCalls) {
          const resp = await call;
          expect(resp.status).toBe(403);
          const json = (await resp.json()) as { error: { code: string } };
          expect(json.error.code).toBe("MEMBER_EXCLUDED");
        }

        // 6. Join request lifecycle: trustProxy=false ignores spoofed headers, concurrent approval race, expiry
        const j1 = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: applicant,
          body: { name: "Applicant" },
          headers: {
            "cf-connecting-ip": "198.51.100.1",
            "x-forwarded-for": "198.51.100.1",
          },
        });
        expect(j1.status).toBe(202);
        const { requestId } = (await j1.json()) as { requestId: string };

        // 2nd request with different spoofed IP still counts against loopback IP
        const j2 = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: outsider,
          body: { name: "Outsider" },
          headers: {
            "cf-connecting-ip": "198.51.100.2",
            "x-forwarded-for": "198.51.100.2",
          },
        });
        expect(j2.status).toBe(202);
        const { requestId: outsiderReqId } = (await j2.json()) as {
          requestId: string;
        };

        // 3rd request from same loopback socket -> 429 despite new spoofed IP (trustProxy=false)
        const j3 = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: outsider,
          body: { name: "Outsider 2" },
          headers: {
            "cf-connecting-ip": "198.51.100.3",
            "x-forwarded-for": "198.51.100.3",
          },
        });
        expect(j3.status).toBe(429);

        // Concurrent approvals of the SAME requestId -> exactly one 200 and one 404
        const [appA, appB] = await Promise.all([
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/membership/requests/review",
            swarmId: init.swarmId,
            identity: owner,
            body: {
              requestId,
              decision: "approve",
              permissions: ["read"],
            },
          }),
          signedFetch({
            url: server.url,
            method: "POST",
            path: "/v1/membership/requests/review",
            swarmId: init.swarmId,
            identity: owner,
            body: {
              requestId,
              decision: "approve",
              permissions: ["read"],
            },
          }),
        ]);
        expect([appA.status, appB.status].sort()).toEqual([200, 404]);

        // Rejecting an already-approved request -> 404
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/membership/requests/review",
              swarmId: init.swarmId,
              identity: owner,
              body: { requestId, decision: "reject" },
            })
          ).status,
        ).toBe(404);

        // Expired join request is pruned and cannot be approved
        nowMs += 61_000;
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/membership/requests/review",
              swarmId: init.swarmId,
              identity: owner,
              body: { requestId: outsiderReqId, decision: "approve" },
            })
          ).status,
        ).toBe(404);
      } finally {
        await server.close();
      }
    });

    it("enforces HTTP/storage resilience: CID mismatch not cached, DAG closure, invalid methods, oversized bodies, no Web UI, and no Owner key on serve", async () => {
      const dir = await makeTempDir();
      const hubDir = join(dir, "hub");
      const owner = await createIdentity();
      const alice = await createIdentity();

      const init = await initHub({
        hubDir,
        name: "Resilience Hub",
        ownerIdentity: owner,
      });

      // Verify Owner private key is NEVER persisted in hub-state.json or hub-identity.json
      const stateRaw = await readFile(join(hubDir, "hub-state.json"), "utf8");
      const identityRaw = await readFile(
        join(hubDir, "hub-identity.json"),
        "utf8",
      );
      expect(stateRaw).not.toContain(owner.privateKey);
      expect(identityRaw).not.toContain(owner.privateKey);

      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        limits: {
          maxBlockBytes: 256,
          maxBatchBytes: 1024,
        },
      });

      let committedTargetCid!: string;
      try {
        await server.engine.mutateMember(owner.publicKey, {
          op: "set",
          publicKey: alice.publicKey,
          permissions: ["write"],
        });

        // 1. Web UI routes never mounted (401 unauthenticated, 404 JSON authenticated)
        for (const uiPath of ["/", "/index.html", "/ui", "/assets/app.js"]) {
          const unauth = await fetch(`${server.url}${uiPath}`);
          expect(unauth.status, `unauth ${uiPath}`).toBe(401);
          expect(unauth.headers.get("content-type")).toContain(
            "application/json",
          );

          const authResp = await signedFetch({
            url: server.url,
            method: "GET",
            path: uiPath,
            swarmId: init.swarmId,
            identity: owner,
          });
          expect(authResp.status, `auth ${uiPath}`).toBe(404);
          expect(authResp.headers.get("content-type")).toContain(
            "application/json",
          );
        }

        // 2. Invalid HTTP methods on valid paths -> 404 JSON
        const wrongMethods: Array<{
          method: "GET" | "POST" | "PUT" | "DELETE";
          path: string;
        }> = [
          { method: "POST", path: "/v1/info" },
          { method: "GET", path: "/v1/fs/mutate" },
          { method: "PUT", path: "/v1/blocks/put" },
          { method: "DELETE", path: "/v1/membership/members" },
        ];
        for (const { method, path } of wrongMethods) {
          const resp = await signedFetch({
            url: server.url,
            method,
            path,
            swarmId: init.swarmId,
            identity: owner,
          });
          expect(resp.status, `${method} ${path}`).toBe(404);
        }

        // 3. Invalid UTF-8 body & malformed CAR payload -> 400
        const badUtf8 = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/has",
          swarmId: init.swarmId,
          identity: alice,
          rawBody: new Uint8Array([0xff, 0xfe, 0xfd]),
        });
        expect(badUtf8.status).toBe(400);

        const badCar = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/put",
          swarmId: init.swarmId,
          identity: alice,
          rawBody: new Uint8Array([0x01, 0x02, 0x03]),
        });
        expect(badCar.status).toBe(400);

        // 4. CID mismatch on block upload MUST reject (400 BLOCK_HASH_MISMATCH) and NOT cache ANY block in batch
        const validBlk = await rawBlock("valid-block-in-bad-car");
        const targetBlk = await rawBlock("expected-payload");
        const mismatchedCar = encodeBlocksToCar([
          validBlk,
          {
            cid: targetBlk.cid,
            bytes: new TextEncoder().encode("corrupted-payload"),
          },
        ]);
        const mismatchResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/put",
          swarmId: init.swarmId,
          identity: alice,
          rawBody: mismatchedCar,
        });
        expect(mismatchResp.status).toBe(400);
        const mismatchJson = (await mismatchResp.json()) as {
          error: { code: string };
        };
        expect(mismatchJson.error.code).toBe("BLOCK_HASH_MISMATCH");

        // Neither validBlk nor targetBlk may be cached
        const hasAfterMismatch = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/has",
          swarmId: init.swarmId,
          identity: alice,
          body: { cids: [validBlk.cid.toString(), targetBlk.cid.toString()] },
        });
        expect(hasAfterMismatch.status).toBe(200);
        expect(await hasAfterMismatch.json()).toEqual({
          present: [],
          missing: [validBlk.cid.toString(), targetBlk.cid.toString()],
        });

        // 5. Block > maxBlockBytes -> 413 BLOCK_TOO_LARGE
        const bigBlock = await rawBlock("x".repeat(300));
        const bigBlockResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/blocks/put",
          swarmId: init.swarmId,
          identity: alice,
          rawBody: encodeBlocksToCar([bigBlock]),
        });
        expect(bigBlockResp.status).toBe(413);
        const bigBlockJson = (await bigBlockResp.json()) as {
          error: { code: string };
        };
        expect(bigBlockJson.error.code).toBe("BLOCK_TOO_LARGE");

        // 6. Oversized join request (> MAX_JOIN_REQUEST_BODY_BYTES) -> 413 PAYLOAD_TOO_LARGE
        const hugeJoin = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/membership/requests/create",
          owner: owner.publicKey,
          identity: await createIdentity(),
          rawBody: new TextEncoder().encode(
            JSON.stringify({
              name: "Big",
              note: "a".repeat(MAX_JOIN_REQUEST_BODY_BYTES + 100),
            }),
          ),
        });
        expect(hugeJoin.status).toBe(413);

        // 7. Partial DAG closure (parent UnixFS dir uploaded, child block missing) -> 422 MISSING_BLOCKS
        const missingChild = await rawBlock("missing-child");
        const parentDir = await encodeUnixfsDirectory([
          {
            Name: "child.txt",
            Hash: missingChild.cid,
            Tsize: missingChild.bytes.byteLength,
          },
        ]);
        expect(
          (
            await signedFetch({
              url: server.url,
              method: "POST",
              path: "/v1/blocks/put",
              swarmId: init.swarmId,
              identity: alice,
              rawBody: encodeBlocksToCar([
                { cid: parentDir.cid, bytes: parentDir.bytes },
              ]),
            })
          ).status,
        ).toBe(200);

        const missingClosureResp = await signedFetch({
          url: server.url,
          method: "POST",
          path: "/v1/fs/mutate",
          swarmId: init.swarmId,
          identity: alice,
          body: {
            idempotencyKey: "partial-dag",
            ops: [
              {
                op: "set",
                path: "bundle",
                expectedCid: null,
                targetCid: parentDir.cid.toString(),
              },
            ],
          },
        });
        expect(missingClosureResp.status).toBe(422);
        const missingClosureJson = (await missingClosureResp.json()) as {
          error: { code: string; details: { missingCids: string[] } };
        };
        expect(missingClosureJson.error.code).toBe("MISSING_BLOCKS");
        expect(missingClosureJson.error.details.missingCids).toEqual([
          missingChild.cid.toString(),
        ]);

        // Upload validBlk and commit so we can verify persistence across restart
        committedTargetCid = validBlk.cid.toString();
        await server.engine.putBlocksCar(
          alice.publicKey,
          encodeBlocksToCar([validBlk]),
        );
        const commitReceipt = await server.engine.mutateFs(alice.publicKey, {
          idempotencyKey: "persist-check",
          ops: [
            {
              op: "set",
              path: "persisted/a.txt",
              expectedCid: null,
              targetCid: committedTargetCid,
            },
          ],
        });
        expect(commitReceipt.seq).toBeGreaterThan(1);
      } finally {
        await server.close();
      }

      // 8. Serve via CLI with IPAB_HUB_OWNER_KEY_FILE pointing to a corrupted file -> must still succeed (serve never reads Owner key)
      const corruptOwnerFile = join(dir, "corrupt-owner.json");
      await writeFile(corruptOwnerFile, "{corrupt-not-json", "utf8");
      const ac = new AbortController();
      let resolveReady!: (payload: {
        url: string;
        seq: number;
        headCid: string;
      }) => void;
      const readyPromise = new Promise<{
        url: string;
        seq: number;
        headCid: string;
      }>((res) => {
        resolveReady = res;
      });
      const cliServe = runHubCli(
        ["serve", "--dir", hubDir, "--listen", "127.0.0.1:0", "--json"],
        {
          io: {
            out: (text) => {
              resolveReady(
                JSON.parse(text) as {
                  url: string;
                  seq: number;
                  headCid: string;
                },
              );
            },
            err: () => {},
          },
          env: {
            HOME: dir,
            IPAB_HUB_OWNER_KEY_FILE: corruptOwnerFile,
          },
          signal: ac.signal,
        },
      );
      const ready = await readyPromise;
      // Verify persisted state & idempotency survived restart (same payload -> 200; different payload -> 409)
      const replayAfterRestart = await signedFetch({
        url: ready.url,
        method: "POST",
        path: "/v1/fs/mutate",
        swarmId: init.swarmId,
        identity: alice,
        body: {
          idempotencyKey: "persist-check",
          ops: [
            {
              op: "set",
              path: "persisted/a.txt",
              expectedCid: null,
              targetCid: committedTargetCid,
            },
          ],
        },
      });
      expect(replayAfterRestart.status).toBe(200);
      expect(
        (await replayAfterRestart.json()) as { seq: number },
      ).toMatchObject({
        seq: ready.seq,
        headCid: ready.headCid,
      });

      const conflictAfterRestart = await signedFetch({
        url: ready.url,
        method: "POST",
        path: "/v1/fs/mutate",
        swarmId: init.swarmId,
        identity: alice,
        body: {
          idempotencyKey: "persist-check",
          ops: [
            {
              op: "set",
              path: "persisted/a.txt",
              expectedCid: null,
              targetCid:
                "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
            },
          ],
        },
      });
      expect(conflictAfterRestart.status).toBe(409);
      expect(
        ((await conflictAfterRestart.json()) as { error: { code: string } })
          .error.code,
      ).toBe("IDEMPOTENCY_KEY_CONFLICT");

      ac.abort();
      expect(await cliServe).toBe(0);
    });
  },
);
