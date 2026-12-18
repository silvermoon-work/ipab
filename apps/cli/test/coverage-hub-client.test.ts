import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import { HubError, type HubInfoResponse } from "@ipab/hub-protocol";
import { accountIdentity, type Identity } from "../src/identity.js";
import { HubClient, type HubClientObservation } from "../src/hub-client.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function makeRawCid(
  text: string,
): Promise<{ cid: string; bytes: Uint8Array }> {
  const bytes = new TextEncoder().encode(text);
  const cid = CID.createV1(0x55, await sha256.digest(bytes)).toString();
  return { cid, bytes };
}

function makeInfo(
  owner: string,
  overrides: Partial<HubInfoResponse> = {},
): HubInfoResponse {
  return {
    protocolVersion: 1,
    swarmId: "swarm-1",
    owner,
    authorityEpoch: 1,
    seq: 1,
    headCid: "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    signedAt: new Date(1_700_000_000_000).toISOString(),
    ...overrides,
  } as HubInfoResponse;
}

describe(
  "HubClient retry, abort, observation, info validation, and conflict enrichment branches",
  { tags: ["mock"] },
  () => {
    let root: string;
    let identity: Identity;
    let cacheDir: string;

    beforeEach(async () => {
      mkdirSync(resolve(".test-work"), { recursive: true });
      root = await mkdtemp(join(resolve(".test-work"), "cov-hub-client-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      identity = await accountIdentity({ HOME: root, USERPROFILE: root }, true);
      cacheDir = join(root, "cache");
    });

    it("retries on retryable network error codes, TimeoutError, and message-embedded codes, and aborts cleanly", async () => {
      const head = await makeRawCid("head-1");
      const info = makeInfo(identity.publicKey, { headCid: head.cid });

      let attempts = 0;
      const fetchImpl: typeof fetch = vi.fn(() => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error("reset") as Error & { code?: string };
          err.code = "ECONNRESET";
          return Promise.reject(err);
        }
        if (attempts === 2) {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          return Promise.reject(err);
        }
        if (attempts === 3) {
          return Promise.reject(
            new Error("socket failed: UND_ERR_HEADERS_TIMEOUT"),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify(info), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      });

      const client = new HubClient({
        url: "https://hub.example",
        owner: identity.publicKey,
        identity,
        cacheDir,
        fetchImpl,
        maxRetries: 4,
        retryBaseDelayMs: 0,
        retryMaxDelayMs: 0,
        now: () => 1_700_000_000_000,
      });

      const res = await client.getInfo();
      expect(res.seq).toBe(1);
      expect(attempts).toBe(4);

      // Aborted signal with string reason and non-Error/non-string reason
      const acStr = new AbortController();
      acStr.abort("user-stop");
      await expect(client.getInfo(acStr.signal)).rejects.toThrow(
        /aborted|user-stop/i,
      );

      const acNum = new AbortController();
      acNum.abort(12345);
      await expect(client.getInfo(acNum.signal)).rejects.toBe(12345);

      // Abort mid-sleep with real sleepWithSignal
      const slowClient = new HubClient({
        url: "https://hub.example",
        owner: identity.publicKey,
        identity,
        cacheDir,
        fetchImpl: vi.fn(() =>
          Promise.reject(
            Object.assign(new Error("conn"), { code: "ECONNRESET" }),
          ),
        ),
        maxRetries: 2,
        retryBaseDelayMs: 500,
        retryMaxDelayMs: 500,
        now: () => 1_700_000_000_000,
      });
      const acMid = new AbortController();
      setTimeout(() => {
        acMid.abort(new Error("mid-sleep-abort"));
      }, 15);
      await expect(slowClient.getInfo(acMid.signal)).rejects.toThrow(
        /mid-sleep-abort|aborted/i,
      );
    });

    it("rejects invalid /v1/info swarmId mismatch, non-positive seq, invalid signedAt, and rollback", async () => {
      const head = await makeRawCid("head-info");

      const makeClient = (
        payload: Record<string, unknown>,
        opts: {
          swarmId?: string;
          knownSeq?: number;
          knownHeadCid?: string;
        } = {},
      ) =>
        new HubClient({
          url: "https://hub.example",
          owner: identity.publicKey,
          identity,
          cacheDir,
          now: () => 1_700_000_000_000,
          fetchImpl: vi.fn(() =>
            Promise.resolve(
              new Response(JSON.stringify(payload), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          ),
          ...opts,
        });

      // swarmId mismatch
      const infoWrongSwarm = makeInfo(identity.publicKey, {
        swarmId: "swarm-other",
        headCid: head.cid,
      });
      await expect(
        makeClient(infoWrongSwarm as unknown as Record<string, unknown>, {
          swarmId: "swarm-expected",
        }).fetchVerifiedInfo(),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED", status: 403 });

      // seq < 1
      const infoBadSeq = makeInfo(identity.publicKey, {
        seq: 0,
        headCid: head.cid,
      });
      await expect(
        makeClient(
          infoBadSeq as unknown as Record<string, unknown>,
        ).fetchVerifiedInfo(),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });

      // non-string signedAt
      const infoBadSignedAt = {
        ...makeInfo(identity.publicKey, { headCid: head.cid }),
        signedAt: 99999,
      };
      await expect(
        makeClient(
          infoBadSignedAt as unknown as Record<string, unknown>,
        ).fetchVerifiedInfo(),
      ).rejects.toMatchObject({ status: 401 });

      // knownSeq override clears instance knownHeadCid -> fails on rollback check if seq < knownSeq
      const infoSeq1 = makeInfo(identity.publicKey, {
        seq: 1,
        headCid: head.cid,
      });
      await expect(
        makeClient(infoSeq1 as unknown as Record<string, unknown>, {
          knownSeq: 1,
          knownHeadCid: "bafkreiold",
        }).fetchVerifiedInfo({ knownSeq: 3 }),
      ).rejects.toMatchObject({ code: "HEAD_ROLLBACK", status: 409 });
    });

    it("emits observations on mutateFs success, non-HubError failure, and enriches PATH_CONFLICT 3-way fields", async () => {
      const observations: HubClientObservation[] = [];

      // 1. Success with empty ops (firstPath === null) and receipt without seq/headCid
      const okClient = new HubClient({
        url: "https://hub.example",
        owner: identity.publicKey,
        identity,
        cacheDir,
        onObservation: (obs) => observations.push(obs),
        fetchImpl: vi.fn(() =>
          Promise.resolve(
            new Response(JSON.stringify({}), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      });
      await okClient.mutateFs([]);
      expect(observations[0]).toMatchObject({
        status: "succeeded",
        swarmId: null,
        path: null,
        seq: null,
        headCid: null,
      });

      // 2. Non-HubError failure (throws string)
      const failClient = new HubClient({
        url: "https://hub.example",
        owner: identity.publicKey,
        identity,
        cacheDir,
        maxRetries: 0,
        onObservation: (obs) => observations.push(obs),
        fetchImpl: vi.fn(() => Promise.reject(new Error("raw-failure"))),
      });
      await expect(failClient.mutateFs([])).rejects.toBeDefined();
      expect(observations.at(-1)).toMatchObject({
        status: "failed",
        code: "HUB_UNAVAILABLE",
        httpStatus: 503,
      });

      // 3. 409 PATH_CONFLICT enrichment for set op, delete op, non-string fields, and explicit baseCid/oursCid/theirsCid
      const conflictClient = new HubClient({
        url: "https://hub.example",
        owner: identity.publicKey,
        identity,
        cacheDir,
        maxRetries: 0,
        onObservation: (obs) => observations.push(obs),
        fetchImpl: vi.fn(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code: "PATH_CONFLICT",
                  message: "conflict",
                  details: {
                    conflicts: [
                      {
                        path: "docs/a",
                        expectedCid: "bafkreibase",
                        actualCid: "bafkreitheirs",
                      },
                      {
                        path: "docs/b",
                        expectedCid: null,
                        actualCid: 123,
                        baseCid: 456,
                        oursCid: 789,
                        theirsCid: 101,
                      },
                      {
                        path: 999,
                        expectedCid: "bafkreiexp",
                        actualCid: "bafkreiact",
                      },
                    ],
                  },
                },
              }),
              {
                status: 409,
                headers: { "content-type": "application/json" },
              },
            ),
          ),
        ),
      });

      try {
        await conflictClient.mutateFs([
          {
            op: "set",
            path: "docs/a",
            targetCid: "bafkreiours",
            expectedCid: "bafkreibase",
          },
          {
            op: "delete",
            path: "docs/b",
            expectedCid: null,
          },
        ]);
        expect.unreachable("should have thrown PATH_CONFLICT");
      } catch (err) {
        expect(err).toBeInstanceOf(HubError);
        const he = err as HubError;
        const conflicts = he.details?.conflicts as Array<
          Record<string, unknown>
        >;
        expect(conflicts).toEqual([
          {
            path: "docs/a",
            expectedCid: "bafkreibase",
            actualCid: "bafkreitheirs",
            baseCid: "bafkreibase",
            oursCid: "bafkreiours",
            theirsCid: "bafkreitheirs",
          },
          {
            path: "docs/b",
            expectedCid: null,
            actualCid: null,
            baseCid: null,
            oursCid: null,
            theirsCid: null,
          },
          {
            path: "",
            expectedCid: "bafkreiexp",
            actualCid: "bafkreiact",
            baseCid: "bafkreiexp",
            oursCid: null,
            theirsCid: "bafkreiact",
          },
        ]);
      }
    });

    it("rejects oversized blocks exceeding maxBlockBytes on uploadDag", async () => {
      const store = new IpfsStore({ dataDir: join(root, "upload-store") });
      cleanups.push(() => store.close());
      const big = new Uint8Array(64).fill(7);
      const cidObj = CID.createV1(0x55, await sha256.digest(big));
      await store.put(cidObj, big);

      const client = new HubClient({
        url: "https://hub.example",
        owner: identity.publicKey,
        identity,
        cacheDir,
        fetchImpl: vi.fn(() =>
          Promise.resolve(
            new Response(JSON.stringify({ missing: [cidObj.toString()] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      });
      client.limits = { ...client.limits, maxBlockBytes: 16 };
      await expect(client.uploadDag(store, cidObj)).rejects.toMatchObject({
        code: "BLOCK_TOO_LARGE",
      });
    });
  },
);
