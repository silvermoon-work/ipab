import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import * as dagPb from "@ipld/dag-pb";
import { importer } from "ipfs-unixfs-importer";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import { IpfsStore } from "@ipab/ipfs-store";
import { help, runCli, type IO } from "../src/cli.js";
import {
  HubClient,
  createHubBlockClient,
  getDefaultHubSwarmAlias,
  saveHubSwarm,
} from "../src/hub-client.js";
import { runHubCommand, runHubSwarmOperation } from "../src/hub-cli.js";
import {
  DEFAULT_HUB_LIMITS,
  HubError,
  NonceReplayCache,
  bootstrapAuthScope,
  decodeBlocksFromCar,
  decodeDagCborBlock,
  encodeBlocksToCar,
  encodeDagCborBlock,
  normalizeHubUrl,
  parseHubPermissions,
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
  type HubMemberProfile,
  type HubProfilesMap,
  type HubSnapshot,
} from "@ipab/hub-protocol";
import {
  getHubSwarm,
  hubSwarmsPath,
  listHubSwarms,
  removeHubSwarm,
  resolveHubSwarm,
  setDefaultHubSwarmAlias,
} from "../src/hub-store.js";
import { initHub, startHubServer, type RunningHubServer } from "@ipab/hub";
import type * as IdentityModule from "../src/identity.js";
import type { Identity } from "../src/identity.js";
import * as identities from "../src/identity.js";
import { ExplorerHost } from "../src/explorer-host.js";
import { builtinContent } from "../src/builtins.js";
import { State } from "../src/state.js";
import {
  encodeUnixfsDirectory,
  resolveUnixfsPath,
} from "../src/unixfs-tree.js";

// Zero-Kubo invariant: any attempt to install or launch Kubo during Hub MVP tests must fail immediately.
vi.mock("../src/kubo-install.js", () => ({
  ensureKubo: () => {
    throw new Error("Hub-mode MVP must never download or install Kubo.");
  },
}));
vi.mock("../src/kubo.js", () => ({
  startKubo: () => {
    throw new Error("Hub-mode MVP must never start Kubo.");
  },
}));
vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof IdentityModule>();
  return { ...identity, secureNew: identity.protectedPath };
});
vi.mock("../src/state-storage-windows.js", () => ({
  windowsStateAccess: (root: string, _entries: string[], action: string) => {
    if (action === "prepare") mkdirSync(root, { recursive: true });
    return false;
  },
}));

async function newIdentity(): Promise<Identity> {
  const pair = await generateKeyPair();
  return { publicKey: pair.publicRaw, privateKey: pair.privatePkcs8 };
}

async function makeRawBlock(
  data: Uint8Array | string,
): Promise<{ cid: CID; bytes: Uint8Array }> {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  return { cid, bytes };
}

async function importUnixfsFile(
  store: IpfsStore,
  content: Uint8Array,
): Promise<CID> {
  const mem = new Map<string, Uint8Array>();
  const blockstore = {
    async put(cid: CID, bytes: Uint8Array) {
      const v1 = cid.toV1();
      mem.set(v1.toString(), Uint8Array.from(bytes));
      await store.put(v1, bytes);
      return v1;
    },
    async get(cid: CID) {
      const v1 = cid.toV1();
      const cached = mem.get(v1.toString());
      if (cached) return cached;
      return store.block.get(v1.toString());
    },
  };
  let rootCid: CID | undefined;
  for await (const entry of importer([{ content }], blockstore, {
    cidVersion: 1,
    rawLeaves: true,
  })) {
    rootCid = entry.cid.toV1();
  }
  return rootCid!;
}

async function createTempRoot(prefix: string): Promise<string> {
  return mkdtemp(join(await realpath(tmpdir()), `ipab-${prefix}-`));
}

describe(
  "Swarm self-hosted Hub & zero-Kubo client MVP",
  { tags: ["unit"], timeout: 30_000 },
  () => {
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        const fn = cleanups.pop()!;
        await fn().catch(() => {});
      }
    });

    async function startTestHub(
      options: {
        name?: string;
        owner?: Identity;
        hubIdentity?: Identity;
        authorizedHubKeys?: string[];
        maxHistory?: number;
        server?: Omit<
          Parameters<typeof startHubServer>[0],
          "hubDir" | "host" | "port"
        >;
      } = {},
    ): Promise<{
      root: string;
      hubDir: string;
      owner: Identity;
      hubIdentity: Identity;
      server: RunningHubServer;
      init: Awaited<ReturnType<typeof initHub>>;
    }> {
      const root = await createTempRoot("hub-mvp");
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const hubDir = join(root, "hub");
      const owner = options.owner ?? (await newIdentity());
      const hubIdentity = options.hubIdentity ?? (await newIdentity());
      const init = await initHub({
        hubDir,
        name: options.name ?? "test-hub",
        ownerIdentity: owner,
        hubIdentity,
        ...(options.authorizedHubKeys
          ? { authorizedHubKeys: options.authorizedHubKeys }
          : {}),
        ...(options.maxHistory !== undefined
          ? { maxHistory: options.maxHistory }
          : {}),
      });
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        ...(options.server ?? {}),
      });
      cleanups.push(() => server.close());
      return { root, hubDir, owner, hubIdentity, server, init };
    }

    function clientFor(
      server: RunningHubServer,
      owner: Identity,
      identity: Identity,
      cacheDir: string,
      extra: Partial<ConstructorParameters<typeof HubClient>[0]> = {},
    ): HubClient {
      return new HubClient({
        url: server.url,
        owner: owner.publicKey,
        identity,
        cacheDir,
        ...extra,
      });
    }

    async function approveMember(
      server: RunningHubServer,
      owner: Identity,
      member: Identity,
      cacheDir: string,
      permissions: Array<"read" | "write"> = ["read", "write"],
    ): Promise<void> {
      const ownerClient = clientFor(server, owner, owner, cacheDir);
      await ownerClient.mutateMember({
        op: "set",
        publicKey: member.publicKey,
        permissions,
      });
    }

    it("Explorer keeps local-only reads offline and separates verified HEAD, metadata fetch and retention records", async () => {
      const { root, owner, server } = await startTestHub();
      const builtins = await builtinContent();
      const state = new State(join(root, "explorer-state"), builtins.pins);
      let gatewayRequests = 0;
      const gateway = createServer((_request, response) => {
        gatewayRequests++;
        response.writeHead(500).end("Unexpected Explorer gateway request");
      });
      await new Promise<void>((resolve, reject) => {
        gateway.once("error", reject);
        gateway.listen(0, "127.0.0.1", resolve);
      });
      const address = gateway.address();
      if (!address || typeof address === "string")
        throw new Error("Missing gateway address");
      const store = new IpfsStore({
        dataDir: join(root, "explorer-blocks"),
        gateway: `http://127.0.0.1:${String(address.port)}`,
      });
      const fetcher = vi.fn<typeof fetch>((...args) => fetch(...args));
      const identity = vi
        .spyOn(identities, "accountIdentity")
        .mockResolvedValue(owner);
      const explorer = new ExplorerHost(state, store, builtins, {}, fetcher);
      const signal = new AbortController().signal;
      const source = { url: server.url, owner: owner.publicKey };
      try {
        await saveHubSwarm(state.directory, {
          ...source,
          alias: "explorer",
          knownAuthorityEpoch: 1,
        });
        const registrations = await readFile(
          hubSwarmsPath(state.directory),
          "utf8",
        );
        expect(
          await explorer.handle({ operation: "sources" }, signal),
        ).toMatchObject([{ ...source, alias: "explorer" }]);
        expect(fetcher).not.toHaveBeenCalled();
        await expect(
          explorer.handle({ operation: "check", source }, signal),
        ).rejects.toThrow("authorization");
        const observed = (await explorer.handle(
          { operation: "check", source, allowNetwork: true },
          signal,
        )) as Record<string, unknown>;
        expect(observed.seq).toBe(1);
        expect(observed.headCid).not.toBe(observed.snapshotCid);
        expect(observed.snapshotCid).not.toBe(observed.fsRootCid);
        const count = fetcher.mock.calls.length;
        const rootCid = observed.fsRootCid;
        const missing = await explorer.handle(
          { operation: "status", cid: rootCid },
          signal,
        );
        expect(missing).toMatchObject({
          availability: "missing",
          builtin: false,
          retentionConfirmation: "recorded-only",
        });
        await expect(
          explorer.handle({ operation: "inspect", cid: rootCid }, signal),
        ).rejects.toThrow();
        expect(fetcher).toHaveBeenCalledTimes(count);
        const inspected = await explorer.handle(
          { operation: "inspect", cid: rootCid, source, allowNetwork: true },
          signal,
        );
        expect(inspected).toHaveProperty("cid", rootCid);
        const fetched = fetcher.mock.calls.length;
        expect(
          await explorer.handle({ operation: "inspect", cid: rootCid }, signal),
        ).toEqual(inspected);
        expect(fetcher).toHaveBeenCalledTimes(fetched);
        expect(
          await explorer.handle({ operation: "status", cid: rootCid }, signal),
        ).toMatchObject({ availability: "complete", pins: [], holds: [] });
        expect(fetcher).toHaveBeenCalledTimes(fetched);
        await expect(
          explorer.handle(
            { operation: "status", cid: rootCid, source, allowNetwork: true },
            signal,
          ),
        ).rejects.toThrow("local-only");
        await expect(
          explorer.handle({ operation: "block", cid: rootCid, source }, signal),
        ).rejects.toThrow("Local-only");
        await expect(
          explorer.handle(
            {
              operation: "block",
              cid: rootCid,
              source: { ...source, url: "http://127.0.0.1:8" },
              allowNetwork: true,
            },
            signal,
          ),
        ).rejects.toThrow("Verify");
        const builtin = builtins.pins[0]!;
        expect(
          await explorer.handle(
            { operation: "status", cid: builtin.cid },
            signal,
          ),
        ).toMatchObject({ builtin: true, availability: "unknown" });
        expect(gatewayRequests).toBe(0);
        expect(await readFile(hubSwarmsPath(state.directory), "utf8")).toBe(
          registrations,
        );
      } finally {
        identity.mockRestore();
        state.close();
        await store.close();
        await new Promise<void>((resolve, reject) => {
          gateway.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      }
    });

    it("TC-01: verifies /v1/info exact schema and 2-hop trust chain across Hub switch and rejects untrusted/tampered Hubs", async () => {
      const hubA = await newIdentity();
      const hubB = await newIdentity();
      const hubC = await newIdentity();
      const member = await newIdentity();
      const {
        root,
        hubDir,
        owner,
        server: serverA,
      } = await startTestHub({
        hubIdentity: hubA,
        authorizedHubKeys: [hubA.publicKey, hubB.publicKey],
      });
      await approveMember(serverA, owner, member, join(root, "owner-cache"));

      const memberClientA = clientFor(
        serverA,
        owner,
        member,
        join(root, "member-cache"),
      );

      // 1. Exact 9 top-level keys + 4 limits keys, no redundant DAG pointers.
      const rawInfo = await memberClientA.getInfo();
      expect(Object.keys(rawInfo).sort()).toEqual([
        "headCid",
        "headSignature",
        "hubPublicKey",
        "limits",
        "name",
        "owner",
        "seq",
        "signedAt",
        "swarmId",
      ]);
      expect(Object.keys(rawInfo.limits).sort()).toEqual([
        "maxBatchBytes",
        "maxBatchCids",
        "maxBlockBytes",
        "maxMutationOps",
      ]);

      // 2. 2-hop verification succeeds on Hub A.
      const verifiedA = await memberClientA.fetchVerifiedInfo();
      expect(verifiedA.info.hubPublicKey).toBe(hubA.publicKey);
      expect(verifiedA.authority.authorityEpoch).toBe(1);

      // 3. Switch to authorized Hub B hosting the EXACT same headCid without modifying headCid.
      const serverB = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        hubIdentityOverride: hubB,
      });
      cleanups.push(() => serverB.close());

      const memberClientB = clientFor(
        serverB,
        owner,
        member,
        join(root, "member-cache"),
      );
      const verifiedB = await memberClientB.fetchVerifiedInfo();
      expect(verifiedB.info.hubPublicKey).toBe(hubB.publicKey);
      expect(verifiedB.info.headCid).toBe(verifiedA.info.headCid);

      // 4a. Unauthorized Hub C (key not in authorizedHubKeys) is rejected.
      const serverC = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        hubIdentityOverride: hubC,
      });
      cleanups.push(() => serverC.close());

      const memberClientC = clientFor(
        serverC,
        owner,
        member,
        join(root, "member-cache-c"),
      );
      await expect(memberClientC.fetchVerifiedInfo()).rejects.toMatchObject({
        status: 403,
        code: "FORBIDDEN",
      });

      // 4b. Tampered headSignature is rejected.
      const tamperedSigClient = clientFor(
        serverA,
        owner,
        member,
        join(root, "member-cache-tamper-sig"),
        {
          fetchImpl: async (input, init) => {
            const res = await fetch(input, init);
            const urlStr =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            if (urlStr.endsWith("/v1/info")) {
              const json = (await res.json()) as Record<string, unknown>;
              json.headSignature =
                "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
              return new Response(JSON.stringify(json), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return res;
          },
        },
      );
      await expect(tamperedSigClient.fetchVerifiedInfo()).rejects.toMatchObject(
        {
          status: 401,
          code: "UNAUTHORIZED",
        },
      );
    });

    it("TC-02: bounds headCid history window, avoids Hub/chain links in DAG, and GC reclaims pruned versions", async () => {
      const member = await newIdentity();
      const { root, owner, server } = await startTestHub({ maxHistory: 3 });
      await approveMember(server, owner, member, join(root, "owner-cache"));

      const memberClient = clientFor(
        server,
        owner,
        member,
        join(root, "member-cache"),
      );

      const versionCids: string[] = [];
      let expectedCid: string | null = null;
      for (let i = 1; i <= 5; i++) {
        const blk = await makeRawBlock(`note-version-${i}`);
        await memberClient.putBlocksCar(encodeBlocksToCar([blk]));
        const targetCid = blk.cid.toString();
        await memberClient.mutateFs([
          { op: "set", path: "docs/note", expectedCid, targetCid },
        ]);
        versionCids.push(targetCid);
        expectedCid = targetCid;
      }

      const verified = await memberClient.fetchVerifiedInfo();
      // 1. Check headCid and snapshotCid exact fields (no hubPublicKey/signature, no chain previous link).
      expect(Object.keys(verified.head).sort()).toEqual([
        "current",
        "history",
        "v",
      ]);
      expect(Object.keys(verified.snapshot).sort()).toEqual([
        "authorityCid",
        "fsRootCid",
        "membershipCid",
        "profilesCid",
        "seq",
        "updatedAt",
        "v",
      ]);

      // 2. history length strictly equals maxHistory - 1 = 2 (v4 and v3 snapshots).
      expect(verified.head.history).toHaveLength(2);
      const { store } = memberClient.createHubStore();
      try {
        const histSnap0 = decodeDagCborBlock<HubSnapshot>(
          verified.head.history[0]!.toV1(),
          await store.block.get(verified.head.history[0]!.toV1().toString()),
        );
        const histSnap1 = decodeDagCborBlock<HubSnapshot>(
          verified.head.history[1]!.toV1(),
          await store.block.get(verified.head.history[1]!.toV1().toString()),
        );
        expect(histSnap0.seq).toBe(verified.snapshot.seq - 1);
        expect(histSnap1.seq).toBe(verified.snapshot.seq - 2);
      } finally {
        await store.close();
      }

      // 3. Trigger GC on Hub and verify v1 & v2 exclusive blocks are reclaimed while v3, v4, v5 remain.
      const gcResult = await server.engine.gc();
      expect(gcResult.removedBlocks).toBeGreaterThan(0);

      const hasAfterGc = await memberClient.hasBlocks(versionCids);
      expect(hasAfterGc.missing).toEqual([versionCids[0], versionCids[1]]);
      expect(hasAfterGc.present).toEqual([
        versionCids[2],
        versionCids[3],
        versionCids[4],
      ]);
    });

    it("TC-03: enforces HubAuthority epoch increment, rejects revoked Hub, and prevents authority rollback", async () => {
      const hubA = await newIdentity();
      const hubB = await newIdentity();
      const member = await newIdentity();
      const {
        root,
        hubDir,
        owner,
        server: serverA,
        init,
      } = await startTestHub({
        hubIdentity: hubA,
        authorizedHubKeys: [hubA.publicKey, hubB.publicKey],
      });
      await approveMember(serverA, owner, member, join(root, "owner-cache"));

      const memberClientA = clientFor(
        serverA,
        owner,
        member,
        join(root, "member-cache"),
      );
      const initial = await memberClientA.fetchVerifiedInfo();
      expect(initial.authority.authorityEpoch).toBe(1);

      // 1. Non-owner member cannot update authority -> 403 FORBIDDEN.
      const validEpoch2 = await signHubAuthority(
        {
          v: 1,
          swarmId: init.swarmId,
          owner: owner.publicKey,
          authorityEpoch: 2,
          authorizedHubKeys: [hubB.publicKey],
          updatedAt: new Date().toISOString(),
        },
        owner.privateKey,
      );
      const memberAuthRes = await fetch(`${serverA.url}/v1/authority/update`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: await signHubHttpRequest({
            method: "POST",
            pathAndQuery: "/v1/authority/update",
            swarmId: init.swarmId,
            bodyBytes: new TextEncoder().encode(JSON.stringify(validEpoch2)),
            identity: member,
          }),
        },
        body: JSON.stringify(validEpoch2),
      });
      expect(memberAuthRes.status).toBe(403);
      expect(
        ((await memberAuthRes.json()) as { error: { code: string } }).error
          .code,
      ).toBe("FORBIDDEN");

      // 2a. Non-incrementing epoch (1) -> 409 INVALID_AUTHORITY_EPOCH.
      const staleEpoch1 = await signHubAuthority(
        {
          v: 1,
          swarmId: init.swarmId,
          owner: owner.publicKey,
          authorityEpoch: 1,
          authorizedHubKeys: [hubB.publicKey],
          updatedAt: new Date().toISOString(),
        },
        owner.privateKey,
      );
      const ownerClient = clientFor(
        serverA,
        owner,
        owner,
        join(root, "owner-cache"),
      );
      const staleBody = new TextEncoder().encode(JSON.stringify(staleEpoch1));
      const staleRes = await fetch(`${serverA.url}/v1/authority/update`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: await signHubHttpRequest({
            method: "POST",
            pathAndQuery: "/v1/authority/update",
            swarmId: init.swarmId,
            bodyBytes: staleBody,
            identity: owner,
          }),
        },
        body: staleBody,
      });
      expect(staleRes.status).toBe(409);
      expect(
        ((await staleRes.json()) as { error: { code: string } }).error.code,
      ).toBe("INVALID_AUTHORITY_EPOCH");

      // 2b. Tampered Owner signature -> 401 UNAUTHORIZED.
      const tampered = { ...validEpoch2, authorizedHubKeys: [hubA.publicKey] };
      const tamperedBody = new TextEncoder().encode(JSON.stringify(tampered));
      const tamperedRes = await fetch(`${serverA.url}/v1/authority/update`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: await signHubHttpRequest({
            method: "POST",
            pathAndQuery: "/v1/authority/update",
            swarmId: init.swarmId,
            bodyBytes: tamperedBody,
            identity: owner,
          }),
        },
        body: tamperedBody,
      });
      expect([400, 401]).toContain(tamperedRes.status);

      // 3. Valid Owner authority update revoking hubA (epoch 2 -> [hubB]).
      const receipt = await ownerClient.updateAuthority([hubB.publicKey]);
      expect(receipt.seq).toBeGreaterThan(initial.info.seq);

      // 4. Client verifies on Hub B (advancing knownAuthorityEpoch to 2), then rejects revoked Hub A and epoch 1 rollback.
      const serverB = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        hubIdentityOverride: hubB,
      });
      cleanups.push(() => serverB.close());

      const memberClientB = clientFor(
        serverB,
        owner,
        member,
        join(root, "member-cache"),
      );
      const verified2 = await memberClientB.fetchVerifiedInfo();
      expect(verified2.authority.authorityEpoch).toBe(2);
      expect(verified2.authority.authorizedHubKeys).toEqual([hubB.publicKey]);

      // Revoked Hub A serving the latest headCid is rejected.
      const memberClientRevokedA = clientFor(
        serverA,
        owner,
        member,
        join(root, "member-cache"),
        { knownAuthorityEpoch: 2 },
      );
      await expect(
        memberClientRevokedA.fetchVerifiedInfo(),
      ).rejects.toMatchObject({
        status: 403,
        code: "FORBIDDEN",
      });

      // Rollback to an older epoch 1 Hub state is rejected by client anti-rollback guard.
      const rollbackHub = await startTestHub({
        owner,
        hubIdentity: hubB,
        authorizedHubKeys: [hubB.publicKey],
        name: "rollback-test",
      });
      await approveMember(
        rollbackHub.server,
        owner,
        member,
        join(rollbackHub.root, "owner-cache"),
      );
      const rollbackClient = clientFor(
        rollbackHub.server,
        owner,
        member,
        join(root, "member-rollback-cache"),
        { knownAuthorityEpoch: 2 },
      );
      await expect(rollbackClient.fetchVerifiedInfo()).rejects.toMatchObject({
        status: 409,
        code: "INVALID_AUTHORITY_EPOCH",
      });
    });

    it("TC-04: completes join/review/member lifecycle with immediate permission enforcement and zero epoch disruption", async () => {
      const m1 = await newIdentity();
      const u1 = await newIdentity();
      const u2 = await newIdentity();
      const { root, owner, server } = await startTestHub();
      await approveMember(server, owner, m1, join(root, "owner-cache"));

      const ownerClient = clientFor(
        server,
        owner,
        owner,
        join(root, "owner-cache"),
      );
      const m1Client = clientFor(server, owner, m1, join(root, "m1-cache"));
      const u1Client = clientFor(server, owner, u1, join(root, "u1-cache"));
      const u2Client = clientFor(server, owner, u2, join(root, "u2-cache"));

      // 1. U1 & U2 submit join requests.
      const req1 = await u1Client.join({ name: "User One", note: "Laptop" });
      const req2 = await u2Client.join({ name: "User Two" });
      expect(req1.requestId).toBeTruthy();
      expect(req2.requestId).toBeTruthy();

      // 2. Before approval, U1 cannot read info or blocks.
      await expect(u1Client.getInfo()).rejects.toMatchObject({
        status: 403,
        code: "MEMBER_EXCLUDED",
      });
      await expect(u1Client.fetchBlocksCar([])).rejects.toMatchObject({
        status: 403,
        code: "MEMBER_EXCLUDED",
      });

      // 3. Owner lists pending requests.
      const pending = await ownerClient.listRequests();
      expect(pending.requests.map((r) => r.publicKey)).toEqual([
        u1.publicKey,
        u2.publicKey,
      ]);

      // 4. Owner approves U1 and rejects U2.
      const approved = await ownerClient.reviewRequest(
        req1.requestId,
        "approve",
      );
      expect("headCid" in approved).toBe(true);
      const rejected = await ownerClient.reviewRequest(
        req2.requestId,
        "reject",
      );
      expect(rejected).toEqual({ ok: true });
      expect((await ownerClient.listRequests()).requests).toHaveLength(0);

      // 5. U1 can now read & write; M1 writes seamlessly without refreshing any epoch.
      expect((await u1Client.getInfo()).owner).toBe(owner.publicKey);
      expect(
        (await u1Client.listMembers()).members.some(
          (m) => m.publicKey === u1.publicKey,
        ),
      ).toBe(true);
      const blkU1 = await makeRawBlock("hello from u1");
      await u1Client.putBlocksCar(encodeBlocksToCar([blkU1]));
      await u1Client.mutateFs([
        {
          op: "set",
          path: "docs/u1",
          expectedCid: null,
          targetCid: blkU1.cid.toString(),
        },
      ]);

      const blkM1 = await makeRawBlock("hello from m1");
      await m1Client.putBlocksCar(encodeBlocksToCar([blkM1]));
      await m1Client.mutateFs([
        {
          op: "set",
          path: "docs/m1",
          expectedCid: null,
          targetCid: blkM1.cid.toString(),
        },
      ]);

      // 6. Downgrade U1 to read-only: read succeeds, write fails 403 FORBIDDEN.
      await ownerClient.mutateMember({
        op: "set",
        publicKey: u1.publicKey,
        permissions: ["read"],
      });
      expect((await u1Client.getInfo()).owner).toBe(owner.publicKey);
      await expect(
        u1Client.mutateFs([
          {
            op: "set",
            path: "docs/u1-denied",
            expectedCid: null,
            targetCid: blkU1.cid.toString(),
          },
        ]),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

      // 7. Remove U1: immediately rejected with 403 MEMBER_EXCLUDED, M1 still works.
      await ownerClient.mutateMember({ op: "remove", publicKey: u1.publicKey });
      await expect(u1Client.getInfo()).rejects.toMatchObject({
        status: 403,
        code: "MEMBER_EXCLUDED",
      });
      const blkM1After = await makeRawBlock("m1 still online");
      await m1Client.putBlocksCar(encodeBlocksToCar([blkM1After]));
      await m1Client.mutateFs([
        {
          op: "set",
          path: "docs/m1",
          expectedCid: blkM1.cid.toString(),
          targetCid: blkM1After.cid.toString(),
        },
      ]);
    });

    it("TC-05: enforces join request anti-DoS (idempotent pubkey slot, IP rate limit, proxy spoofing defense, queue cap, 4 KiB cap, joinCode)", async () => {
      const owner = await newIdentity();
      const u1 = await newIdentity();
      const u2 = await newIdentity();
      const u3 = await newIdentity();
      const approved = await newIdentity();

      // Part A: trustProxy = false, rateLimitMax = 3, maxPendingRequests = 2.
      const hubNoProxy = await startTestHub({
        owner,
        server: {
          trustProxy: false,
          rateLimitMax: 3,
          maxPendingRequests: 2,
        },
      });
      await approveMember(
        hubNoProxy.server,
        owner,
        approved,
        join(hubNoProxy.root, "owner-cache"),
      );

      const ownerNoProxy = clientFor(
        hubNoProxy.server,
        owner,
        owner,
        join(hubNoProxy.root, "owner-cache"),
      );
      const u1NoProxy = clientFor(
        hubNoProxy.server,
        owner,
        u1,
        join(hubNoProxy.root, "u1-cache"),
      );

      // 1. Same pubkey overwrites existing slot without consuming extra queue capacity.
      const firstJoin = await u1NoProxy.join({ name: "Alice v1" });
      const secondJoin = await u1NoProxy.join({ name: "Alice v2" });
      expect(secondJoin.requestId).toBe(firstJoin.requestId);
      const listAfterOverwrite = await ownerNoProxy.listRequests();
      expect(listAfterOverwrite.requests).toHaveLength(1);
      expect(listAfterOverwrite.requests[0]!.name).toBe("Alice v2");

      // 2. Spoofing X-Forwarded-For / CF-Connecting-IP when trustProxy=false still hits same socket IP rate limit.
      const postJoinWithHeaders = async (
        url: string,
        identity: Identity,
        bodyObj: unknown,
        extraHeaders: Record<string, string> = {},
      ) => {
        const bodyBytes = new TextEncoder().encode(JSON.stringify(bodyObj));
        const authorization = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/membership/requests/create",
          owner: owner.publicKey,
          host: new URL(url).host,
          bodyBytes,
          identity,
        });
        return fetch(`${url}/v1/membership/requests/create`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization,
            ...extraHeaders,
          },
          body: bodyBytes,
        });
      };

      // 3rd call from same socket IP (still allowed, fills 2nd slot).
      const r3 = await postJoinWithHeaders(
        hubNoProxy.server.url,
        u2,
        { name: "Bob" },
        {
          "x-forwarded-for": "203.0.113.10",
          "cf-connecting-ip": "203.0.113.10",
        },
      );
      expect(r3.status).toBe(202);

      // 4th call from same socket IP with different spoofed headers -> 429 RATE_LIMITED + Retry-After!
      const r4 = await postJoinWithHeaders(
        hubNoProxy.server.url,
        u3,
        { name: "Charlie" },
        {
          "x-forwarded-for": "203.0.113.99",
          "cf-connecting-ip": "203.0.113.99",
        },
      );
      expect(r4.status).toBe(429);
      expect(r4.headers.get("retry-after")).toBeTruthy();
      expect(
        ((await r4.json()) as { error: { code: string } }).error.code,
      ).toBe("RATE_LIMITED");

      // Part B: trustProxy = true -> distinct proxy IPs get independent buckets; queue cap = 2 rejects 3rd distinct pubkey.
      const hubTrustProxy = await startTestHub({
        owner,
        server: {
          trustProxy: true,
          rateLimitMax: 2,
          maxPendingRequests: 2,
        },
      });
      await approveMember(
        hubTrustProxy.server,
        owner,
        approved,
        join(hubTrustProxy.root, "owner-cache"),
      );

      expect(
        (
          await postJoinWithHeaders(
            hubTrustProxy.server.url,
            u1,
            { name: "U1" },
            { "cf-connecting-ip": "198.51.100.1" },
          )
        ).status,
      ).toBe(202);
      expect(
        (
          await postJoinWithHeaders(
            hubTrustProxy.server.url,
            u2,
            { name: "U2" },
            { "cf-connecting-ip": "198.51.100.2" },
          )
        ).status,
      ).toBe(202);
      const queueFullRes = await postJoinWithHeaders(
        hubTrustProxy.server.url,
        u3,
        { name: "U3" },
        { "cf-connecting-ip": "198.51.100.3" },
      );
      expect(queueFullRes.status).toBe(429);
      expect(
        ((await queueFullRes.json()) as { error: { code: string } }).error.code,
      ).toBe("REQUEST_QUEUE_FULL");

      // 4a. Body > 4 KiB -> 413 PAYLOAD_TOO_LARGE.
      const hugeRes = await postJoinWithHeaders(
        hubTrustProxy.server.url,
        u3,
        { name: "Huge", note: "x".repeat(5000) },
        { "cf-connecting-ip": "198.51.100.4" },
      );
      expect(hugeRes.status).toBe(413);
      expect(
        ((await hugeRes.json()) as { error: { code: string } }).error.code,
      ).toBe("PAYLOAD_TOO_LARGE");

      // 4b. Already approved member -> 409 ALREADY_MEMBER.
      const alreadyRes = await postJoinWithHeaders(
        hubTrustProxy.server.url,
        approved,
        { name: "Already" },
        { "cf-connecting-ip": "198.51.100.5" },
      );
      expect(alreadyRes.status).toBe(409);
      expect(
        ((await alreadyRes.json()) as { error: { code: string } }).error.code,
      ).toBe("ALREADY_MEMBER");

      // 5. Join code enforcement.
      const hubWithCode = await startTestHub({
        owner,
        server: { joinCode: "secret123" },
      });
      const badCodeRes = await postJoinWithHeaders(hubWithCode.server.url, u1, {
        name: "Alice",
        joinCode: "wrong",
      });
      expect(badCodeRes.status).toBe(403);
      expect(
        ((await badCodeRes.json()) as { error: { code: string } }).error.code,
      ).toBe("INVALID_JOIN_CODE");

      const goodCodeRes = await postJoinWithHeaders(
        hubWithCode.server.url,
        u1,
        {
          name: "Alice",
          joinCode: "secret123",
        },
      );
      expect(goodCodeRes.status).toBe(202);
    });

    it("TC-06: supports self-signed MemberProfile updates decoupled from fsRootCid and rejects replay/impersonation/tampering", async () => {
      const m1 = await newIdentity();
      const m2 = await newIdentity();
      const { root, owner, server, init } = await startTestHub();
      await approveMember(server, owner, m1, join(root, "owner-cache"));
      await approveMember(server, owner, m2, join(root, "owner-cache"));

      const m1Client = clientFor(server, owner, m1, join(root, "m1-cache"));
      const before = await m1Client.fetchVerifiedInfo();
      const f0 = before.snapshot.fsRootCid.toV1().toString();

      // 1 & 2. M1 updates profile seq 1 then seq 2 without Owner.
      await m1Client.updateProfile({ name: "Alice v1" });
      await m1Client.updateProfile({ name: "Alice v2", description: "Design" });

      // 3a. Replay seq 1 -> 409 INVALID_PROFILE_SEQ.
      const replayProfile = await signHubMemberProfile(
        {
          v: 1,
          swarmId: init.swarmId,
          publicKey: m1.publicKey,
          seq: 1,
          name: "Alice stale",
          updatedAt: new Date().toISOString(),
        },
        m1.privateKey,
      );
      const sendRawProfile = async (caller: Identity, payload: unknown) => {
        const bodyBytes = new TextEncoder().encode(JSON.stringify(payload));
        return fetch(`${server.url}/v1/profile/update`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: await signHubHttpRequest({
              method: "POST",
              pathAndQuery: "/v1/profile/update",
              swarmId: init.swarmId,
              bodyBytes,
              identity: caller,
            }),
          },
          body: bodyBytes,
        });
      };
      const replayRes = await sendRawProfile(m1, replayProfile);
      expect(replayRes.status).toBe(409);
      expect(
        ((await replayRes.json()) as { error: { code: string } }).error.code,
      ).toBe("INVALID_PROFILE_SEQ");

      // 3b. M2 impersonating M1 -> 403 FORBIDDEN.
      const impersonateProfile = await signHubMemberProfile(
        {
          v: 1,
          swarmId: init.swarmId,
          publicKey: m1.publicKey,
          seq: 3,
          name: "Fake Alice",
          updatedAt: new Date().toISOString(),
        },
        m2.privateKey,
      );
      const impRes = await sendRawProfile(m2, impersonateProfile);
      expect(impRes.status).toBe(403);
      expect(
        ((await impRes.json()) as { error: { code: string } }).error.code,
      ).toBe("FORBIDDEN");

      // 3c. Tampered signature -> 401 UNAUTHORIZED.
      const tamperedProfile = {
        ...(await signHubMemberProfile(
          {
            v: 1,
            swarmId: init.swarmId,
            publicKey: m1.publicKey,
            seq: 3,
            name: "Alice v3",
            updatedAt: new Date().toISOString(),
          },
          m1.privateKey,
        )),
        name: "Alice tampered",
      };
      const tamperRes = await sendRawProfile(m1, tamperedProfile);
      expect([400, 401]).toContain(tamperRes.status);

      // 4. Verify members listing, profilesCid block signature, and unchanged fsRootCid.
      const members = await m1Client.listMembers();
      const m1Summary = members.members.find(
        (m) => m.publicKey === m1.publicKey,
      );
      expect(m1Summary?.profile).toEqual({
        name: "Alice v2",
        description: "Design",
      });

      const after = await m1Client.fetchVerifiedInfo();
      expect(after.snapshot.fsRootCid.toV1().toString()).toBe(f0);

      const { store } = m1Client.createHubStore();
      try {
        const profilesMap = decodeDagCborBlock<HubProfilesMap>(
          after.snapshot.profilesCid.toV1(),
          await store.block.get(after.snapshot.profilesCid.toV1().toString()),
        );
        const profileCid = profilesMap.profiles[m1.publicKey]!.toV1();
        const profileObj = decodeDagCborBlock<HubMemberProfile>(
          profileCid,
          await store.block.get(profileCid.toString()),
        );
        await verifyHubMemberProfile(profileObj, init.swarmId);
        expect(profileObj.name).toBe("Alice v2");
        expect(profileObj.seq).toBe(2);
      } finally {
        await store.close();
      }
    });

    it("TC-07: verifies batch blocks/has, blocks/put, blocks/get contracts, CAR boundary slicing, hash mismatch and size limits", async () => {
      const member = await newIdentity();
      const { root, owner, server } = await startTestHub({
        server: {
          limits: {
            maxBlockBytes: 1024,
            maxBatchBytes: 2200,
            maxBatchCids: 4,
          },
        },
      });
      await approveMember(server, owner, member, join(root, "owner-cache"));

      const mClient = clientFor(server, owner, member, join(root, "m-cache"));
      await mClient.fetchVerifiedInfo();

      const b1 = await makeRawBlock(randomBytes(800));
      const b2 = await makeRawBlock(randomBytes(800));
      const b3 = await makeRawBlock(randomBytes(800));
      const bMissing = await makeRawBlock("never-uploaded");

      // 1. Idempotent blocks/put.
      expect(await mClient.putBlocksCar(encodeBlocksToCar([b1, b2]))).toEqual({
        stored: 2,
        alreadyPresent: 0,
      });
      expect(await mClient.putBlocksCar(encodeBlocksToCar([b2, b3]))).toEqual({
        stored: 1,
        alreadyPresent: 1,
      });

      // 2. blocks/has.
      const has = await mClient.hasBlocks([
        b1.cid.toString(),
        b2.cid.toString(),
        b3.cid.toString(),
        bMissing.cid.toString(),
      ]);
      expect(has.present).toEqual([
        b1.cid.toString(),
        b2.cid.toString(),
        b3.cid.toString(),
      ]);
      expect(has.missing).toEqual([bMissing.cid.toString()]);

      // 3. blocks/get returns Content-Type CARv1 with exact B1 and B3.
      const getBody = new TextEncoder().encode(
        JSON.stringify({
          cids: [b1.cid.toString(), b3.cid.toString(), bMissing.cid.toString()],
        }),
      );
      const getRes = await fetch(`${server.url}/v1/blocks/get`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: await signHubHttpRequest({
            method: "POST",
            pathAndQuery: "/v1/blocks/get",
            swarmId: server.engine.swarmId,
            bodyBytes: getBody,
            identity: member,
          }),
        },
        body: getBody,
      });
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("content-type")).toBe(
        "application/vnd.ipld.car; version=1",
      );
      const gotBlocks = await decodeBlocksFromCar(
        new Uint8Array(await getRes.arrayBuffer()),
        mClient.limits,
      );
      expect(gotBlocks.map((b) => b.cid.toString())).toEqual([
        b1.cid.toString(),
        b3.cid.toString(),
      ]);

      // 4. Requesting 3x800B blocks exceeds maxBatchBytes=2200 -> server stops at whole block boundary (2 blocks),
      // and HubBlockClient.prefetchBlocks loops to fetch all 3 cleanly!
      const singleCar = await mClient.fetchBlocksCar([
        b1.cid.toString(),
        b2.cid.toString(),
        b3.cid.toString(),
      ]);
      const partial = await decodeBlocksFromCar(singleCar, mClient.limits);
      expect(partial.length).toBe(2);

      const blockClient = createHubBlockClient(
        mClient,
        join(root, "prefetch-cache"),
      );
      const prefetched = await blockClient.prefetchBlocks([
        b1.cid,
        b2.cid,
        b3.cid,
      ]);
      expect(prefetched).toEqual({ fetched: 3, cached: 0, missing: [] });

      // 5a. Forged block with mismatched hash -> 400 BLOCK_HASH_MISMATCH and NOT stored.
      const forgedBlock = {
        cid: bMissing.cid,
        bytes: new TextEncoder().encode("tampered-bytes-not-matching-cid"),
      };
      await expect(
        mClient.putBlocksCar(encodeBlocksToCar([forgedBlock])),
      ).rejects.toMatchObject({ status: 400, code: "BLOCK_HASH_MISMATCH" });
      expect(
        (await mClient.hasBlocks([bMissing.cid.toString()])).missing,
      ).toEqual([bMissing.cid.toString()]);

      // 5b. Block > maxBlockBytes -> 413 BLOCK_TOO_LARGE.
      const bigBlock = await makeRawBlock(randomBytes(1200));
      await expect(
        mClient.putBlocksCar(encodeBlocksToCar([bigBlock])),
      ).rejects.toMatchObject({ status: 413, code: "BLOCK_TOO_LARGE" });

      // 5c. Batch > maxBatchCids -> 413 PAYLOAD_TOO_LARGE.
      await expect(
        mClient.hasBlocks([
          b1.cid.toString(),
          b2.cid.toString(),
          b3.cid.toString(),
          bMissing.cid.toString(),
          bigBlock.cid.toString(),
        ]),
      ).rejects.toMatchObject({ status: 413, code: "PAYLOAD_TOO_LARGE" });
    });

    it("TC-08: HubBlockClient fetches only needed blocks on demand, hits local cache on repeat, and rejects tampered bytes without caching", async () => {
      const member = await newIdentity();
      const requestedCids: string[] = [];
      const { root, owner, server } = await startTestHub({
        server: {
          onBlocksGet: (cids) => {
            requestedCids.push(...cids);
          },
        },
      });
      await approveMember(server, owner, member, join(root, "owner-cache"));

      // Seed two disjoint subtrees: docs/a.txt and multi-block assets/big.bin (~600 KiB -> 3 chunks).
      const seedStore = new IpfsStore({ dataDir: join(root, "seed-store") });
      cleanups.push(() => seedStore.close());
      const aBytes = new TextEncoder().encode("small-doc-content");
      const bigBytes = randomBytes(600 * 1024);
      const aCid = await importUnixfsFile(seedStore, aBytes);
      const bigCid = await importUnixfsFile(seedStore, bigBytes);

      // Collect chunk CIDs of assets/big.bin so we can assert none are ever requested when reading docs/a.txt.
      const bigRootBytes = await seedStore.block.get(bigCid.toString());
      const bigChunkCids = new Set<string>([
        bigCid.toString(),
        ...dagPb
          .decode(bigRootBytes)
          .Links.map((l) => l.Hash.toV1().toString()),
      ]);
      expect(bigChunkCids.size).toBeGreaterThan(2);

      const seedClient = clientFor(
        server,
        owner,
        owner,
        join(root, "owner-cache"),
      );
      await seedClient.uploadDag(seedStore, aCid);
      await seedClient.uploadDag(seedStore, bigCid);
      await seedClient.mutateFs([
        {
          op: "set",
          path: "docs/a.txt",
          expectedCid: null,
          targetCid: aCid.toString(),
        },
        {
          op: "set",
          path: "assets/big.bin",
          expectedCid: null,
          targetCid: bigCid.toString(),
        },
      ]);

      // 1. Fresh zero-Kubo client reads docs/a.txt.
      requestedCids.length = 0;
      const memberCache = join(root, "member-fresh-cache");
      const memberClient = clientFor(server, owner, member, memberCache);
      const read1 = await memberClient.readFileBytes("docs/a.txt");
      expect(Buffer.from(read1).equals(Buffer.from(aBytes))).toBe(true);
      expect(requestedCids.length).toBeGreaterThan(0);
      for (const cid of requestedCids) {
        expect(bigChunkCids.has(cid)).toBe(false);
      }

      // 2. Second read hits local SharedContent cache -> 0 new blocks/get requests.
      requestedCids.length = 0;
      const read2 = await memberClient.readFileBytes("docs/a.txt");
      expect(Buffer.from(read2).equals(Buffer.from(aBytes))).toBe(true);
      expect(requestedCids).toEqual([]);

      // 3. Corrupted block bytes in /v1/blocks/get response are rejected and NEVER cached locally.
      const corruptCache = join(root, "corrupt-cache");
      const corruptClient = clientFor(server, owner, member, corruptCache, {
        fetchImpl: async (input, init) => {
          const res = await fetch(input, init);
          const urlStr =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (urlStr.endsWith("/v1/blocks/get")) {
            const bodyStr = init?.body
              ? Buffer.from(init.body as Uint8Array).toString("utf8")
              : "";
            if (bodyStr.includes(bigCid.toString())) {
              const forged = encodeBlocksToCar([
                {
                  cid: bigCid,
                  bytes: new TextEncoder().encode("corrupted-payload"),
                },
              ]);
              return new Response(Buffer.from(forged), {
                status: 200,
                headers: {
                  "content-type": "application/vnd.ipld.car; version=1",
                },
              });
            }
          }
          return res;
        },
      });
      const { store: corruptStore } = corruptClient.createHubStore();
      try {
        await expect(
          corruptStore.block.get(bigCid.toString()),
        ).rejects.toThrow();
      } finally {
        await corruptStore.close();
      }
      expect(existsSync(join(corruptCache, "blocks", bigCid.toString()))).toBe(
        false,
      );
    });

    it("TC-09: merges concurrent non-overlapping /v1/fs/mutate calls, handles idempotencyKey replay, and rejects missing blocks (422)", async () => {
      const m1 = await newIdentity();
      const m2 = await newIdentity();
      const { root, owner, server } = await startTestHub();
      await approveMember(server, owner, m1, join(root, "owner-cache"));
      await approveMember(server, owner, m2, join(root, "owner-cache"));

      const m1Client = clientFor(server, owner, m1, join(root, "m1-cache"));
      const m2Client = clientFor(server, owner, m2, join(root, "m2-cache"));

      const baseBlk = await makeRawBlock("base-doc");
      await m1Client.putBlocksCar(encodeBlocksToCar([baseBlk]));
      await m1Client.mutateFs([
        {
          op: "set",
          path: "docs/base",
          expectedCid: null,
          targetCid: baseBlk.cid.toString(),
        },
      ]);

      const aBlk = await makeRawBlock("doc-a");
      const bBlk = await makeRawBlock("doc-b");
      await m1Client.putBlocksCar(encodeBlocksToCar([aBlk]));
      await m2Client.putBlocksCar(encodeBlocksToCar([bBlk]));

      // 1. Concurrent non-overlapping mutations both succeed and auto-merge.
      const idemKey = randomUUID();
      const [res1, res2] = await Promise.all([
        m1Client.mutateFs(
          [
            {
              op: "set",
              path: "docs/a",
              expectedCid: null,
              targetCid: aBlk.cid.toString(),
            },
          ],
          idemKey,
        ),
        m2Client.mutateFs([
          {
            op: "set",
            path: "docs/b",
            expectedCid: null,
            targetCid: bBlk.cid.toString(),
          },
        ]),
      ]);
      expect(res1.headCid).toBeTruthy();
      expect(res2.headCid).toBeTruthy();
      expect(res1.seq).not.toBe(res2.seq);

      const listing = await m1Client.ls("docs");
      expect(listing.entries.map((e) => e.name).sort()).toEqual([
        "a",
        "b",
        "base",
      ]);

      // 2. Replaying M1's idempotencyKey returns original { seq, headCid } without advancing seq.
      const seqBeforeReplay = server.engine.seq;
      const replayRes = await m1Client.mutateFs(
        [
          {
            op: "set",
            path: "docs/a",
            expectedCid: null,
            targetCid: aBlk.cid.toString(),
          },
        ],
        idemKey,
      );
      expect(replayRes).toEqual(res1);
      expect(server.engine.seq).toBe(seqBeforeReplay);

      // 3. Missing block reference -> 422 MISSING_BLOCKS, HEAD unchanged.
      const missingBlk = await makeRawBlock("not-uploaded-block");
      await expect(
        m1Client.mutateFs([
          {
            op: "set",
            path: "docs/missing",
            expectedCid: null,
            targetCid: missingBlk.cid.toString(),
          },
        ]),
      ).rejects.toMatchObject({
        status: 422,
        code: "MISSING_BLOCKS",
        details: { missingCids: [missingBlk.cid.toString()] },
      });
      expect(server.engine.seq).toBe(seqBeforeReplay);
    });

    it("TC-10: atomically rejects same-path conflict (409 PATH_CONFLICT) without partial batch writes", async () => {
      const m1 = await newIdentity();
      const m2 = await newIdentity();
      const { root, owner, server } = await startTestHub();
      await approveMember(server, owner, m1, join(root, "owner-cache"));
      await approveMember(server, owner, m2, join(root, "owner-cache"));

      const m1Client = clientFor(server, owner, m1, join(root, "m1-cache"));
      const m2Client = clientFor(server, owner, m2, join(root, "m2-cache"));

      const v1 = await makeRawBlock("shared-v1");
      const o1 = await makeRawBlock("other-v1");
      const v2 = await makeRawBlock("shared-v2");
      const v3 = await makeRawBlock("shared-v3");
      const o2 = await makeRawBlock("other-v2");
      await m1Client.putBlocksCar(encodeBlocksToCar([v1, o1, v2, v3, o2]));

      await m1Client.mutateFs([
        {
          op: "set",
          path: "docs/shared",
          expectedCid: null,
          targetCid: v1.cid.toString(),
        },
        {
          op: "set",
          path: "docs/other",
          expectedCid: null,
          targetCid: o1.cid.toString(),
        },
      ]);

      // M1 updates docs/shared v1 -> v2.
      const m1Receipt = await m1Client.mutateFs([
        {
          op: "set",
          path: "docs/shared",
          expectedCid: v1.cid.toString(),
          targetCid: v2.cid.toString(),
        },
      ]);

      // M2 submits atomic 2-op batch with stale expectedCid on docs/shared.
      let conflictErr: unknown;
      try {
        await m2Client.mutateFs([
          {
            op: "set",
            path: "docs/other",
            expectedCid: o1.cid.toString(),
            targetCid: o2.cid.toString(),
          },
          {
            op: "set",
            path: "docs/shared",
            expectedCid: v1.cid.toString(),
            targetCid: v3.cid.toString(),
          },
        ]);
      } catch (err) {
        conflictErr = err;
      }
      expect(conflictErr).toBeInstanceOf(HubError);
      const hubErr = conflictErr as HubError;
      expect(hubErr.status).toBe(409);
      expect(hubErr.code).toBe("PATH_CONFLICT");
      expect(hubErr.details).toEqual({
        seq: m1Receipt.seq,
        headCid: m1Receipt.headCid,
        conflicts: [
          {
            path: "docs/shared",
            expectedCid: v1.cid.toString(),
            actualCid: v2.cid.toString(),
          },
        ],
      });

      // Verify atomic rollback: docs/other is still o1, docs/shared is still v2.
      const verified = await m1Client.fetchVerifiedInfo();
      const { store } = m1Client.createHubStore();
      try {
        expect(
          (
            await resolveUnixfsPath(
              store,
              verified.snapshot.fsRootCid,
              "docs/other",
            )
          )
            ?.toV1()
            .toString(),
        ).toBe(o1.cid.toString());
        expect(
          (
            await resolveUnixfsPath(
              store,
              verified.snapshot.fsRootCid,
              "docs/shared",
            )
          )
            ?.toV1()
            .toString(),
        ).toBe(v2.cid.toString());
      } finally {
        await store.close();
      }
    });

    it("TC-11a: enforces Ed25519 HTTP auth anti-replay and body tampering checks", async () => {
      // Part A: Auth boundary tests (missing header, >120s timestamp skew, nonce replay, body tamper).
      const member = await newIdentity();
      const { root, owner, server } = await startTestHub();
      await approveMember(server, owner, member, join(root, "owner-cache"));

      // (a) Missing Authorization header -> 401.
      const noAuth = await fetch(`${server.url}/v1/info`);
      expect(noAuth.status).toBe(401);

      // (b) Timestamp outside +-120s window -> 401.
      const staleAuth = await signHubHttpRequest({
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: server.engine.swarmId,
        bodyBytes: new Uint8Array(0),
        identity: member,
        ts: Date.now() - 180_000,
      });
      const staleRes = await fetch(`${server.url}/v1/info`, {
        headers: { authorization: staleAuth },
      });
      expect(staleRes.status).toBe(401);

      // (c) Same (key, nonce) replay -> first 200, second 401.
      const fixedNonce = randomBytes(16).toString("hex");
      const replayAuth = await signHubHttpRequest({
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: server.engine.swarmId,
        bodyBytes: new Uint8Array(0),
        identity: member,
        nonce: fixedNonce,
      });
      expect(
        (
          await fetch(`${server.url}/v1/info`, {
            headers: { authorization: replayAuth },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${server.url}/v1/info`, {
            headers: { authorization: replayAuth },
          })
        ).status,
      ).toBe(401);

      // (d) Tampered body (bodySha256 mismatch) -> 401.
      const signedBody = new TextEncoder().encode(JSON.stringify({ cids: [] }));
      const tamperedAuth = await signHubHttpRequest({
        method: "POST",
        pathAndQuery: "/v1/blocks/has",
        swarmId: server.engine.swarmId,
        bodyBytes: signedBody,
        identity: member,
      });
      const tamperedBodyRes = await fetch(`${server.url}/v1/blocks/has`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: tamperedAuth,
        },
        body: JSON.stringify({
          cids: ["bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku"],
        }),
      });
      expect(tamperedBodyRes.status).toBe(401);
    });

    it("TC-11b: runs zero-Kubo CLI onboarding, membership, profile, and authority flow via runCli", async () => {
      // Part B: Full zero-Kubo CLI E2E flow via runCli!
      const cliRoot = await createTempRoot("hub-cli-e2e");
      cleanups.push(() => rm(cliRoot, { recursive: true, force: true }));

      const ownerHome = join(cliRoot, "owner-home");
      const ownerState = join(cliRoot, "owner-state");
      const aliceHome = join(cliRoot, "alice-home");
      const aliceState = join(cliRoot, "alice-state");
      const hubDir = join(cliRoot, "hub-data");
      const ownerEnv: NodeJS.ProcessEnv = {
        HOME: ownerHome,
        USERPROFILE: ownerHome,
      };
      const aliceEnv: NodeJS.ProcessEnv = {
        HOME: aliceHome,
        USERPROFILE: aliceHome,
      };

      async function invoke(
        args: string[],
        stateDir: string,
        env: NodeJS.ProcessEnv,
      ): Promise<{ code: number; out: string; err: string }> {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (text) => out.push(text),
          err: (text) => err.push(text),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        const code = await runCli(["--state-dir", stateDir, ...args], io, env);
        return { code, out: out.join("\n"), err: err.join("\n") };
      }

      // Verify help & migration guidance for removed hub init / hub serve (TC-05).
      expect(help()).toContain("hub");
      expect(help("hub")).not.toContain("hub init");
      expect(help("hub")).not.toContain("hub serve");
      expect(help("hub")).toContain("request");
      expect(help("hub")).toContain("member");
      expect(help("hub")).toContain("authority");
      expect(help("hub")).toContain("ui");
      for (const removedArgs of [
        ["hub", "init"],
        ["hub", "init", "--name", "demo", "--dir", hubDir],
        ["--json", "hub", "init"],
        ["hub", "serve"],
        ["hub", "serve", "--listen", "127.0.0.1:8787"],
      ]) {
        const res = await invoke(removedArgs, ownerState, ownerEnv);
        expect(res.code).toBe(2);
        expect(res.err).toContain("@ipab/hub");
        expect(res.err).toContain(
          removedArgs.includes("init") ? "ipab-hub init" : "ipab-hub serve",
        );
      }

      // 1. Initialize standalone Hub via @ipab/hub.
      const initialized = await initHub({
        hubDir,
        name: "E2E Hub",
        ownerIdentity: await identities.accountIdentity(ownerEnv, true),
      });

      // 2. Start Hub HTTP server on 127.0.0.1:0 (zero Kubo).
      const cliHub = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });
      cleanups.push(() => cliHub.close());

      // 3. Owner connects to Hub.
      const connectRes = await invoke(
        [
          "--json",
          "swarm",
          "connect",
          cliHub.url,
          "--owner",
          initialized.owner,
          "--alias",
          "owner-hub",
        ],
        ownerState,
        ownerEnv,
      );
      expect(connectRes.code, connectRes.err).toBe(0);

      // 4. Alice runs `ipab swarm join`.
      const joinRes = await invoke(
        [
          "--json",
          "swarm",
          "join",
          cliHub.url,
          "--owner",
          initialized.owner,
          "--name",
          "Alice",
          "--alias",
          "work",
        ],
        aliceState,
        aliceEnv,
      );
      expect(joinRes.code, joinRes.err).toBe(0);
      const joined = JSON.parse(joinRes.out) as {
        requestId: string;
        publicKey: string;
      };

      // 5. Owner lists and approves Alice's join request.
      const reqListRes = await invoke(
        ["--json", "--swarm", "owner-hub", "hub", "request", "list"],
        ownerState,
        ownerEnv,
      );
      expect(reqListRes.code, reqListRes.err).toBe(0);
      expect(
        (
          JSON.parse(reqListRes.out) as {
            requests: Array<{ requestId: string }>;
          }
        ).requests,
      ).toHaveLength(1);

      const reviewRes = await invoke(
        [
          "--json",
          "--swarm",
          "owner-hub",
          "hub",
          "request",
          "review",
          joined.requestId,
          "--approve",
        ],
        ownerState,
        ownerEnv,
      );
      expect(reviewRes.code, reviewRes.err).toBe(0);

      // 6. Alice updates profile, checks members/status/list (zero daemon, zero Kubo).
      const profRes = await invoke(
        [
          "--json",
          "--swarm",
          "work",
          "swarm",
          "profile",
          "--name",
          "Alice Dev",
        ],
        aliceState,
        aliceEnv,
      );
      expect(profRes.code, profRes.err).toBe(0);

      const membersRes = await invoke(
        ["--json", "--swarm", "work", "swarm", "members"],
        aliceState,
        aliceEnv,
      );
      expect(membersRes.code, membersRes.err).toBe(0);
      expect(
        (
          JSON.parse(membersRes.out) as {
            members: Array<{ publicKey: string; profile?: { name: string } }>;
          }
        ).members.find((m) => m.publicKey === joined.publicKey)?.profile?.name,
      ).toBe("Alice Dev");

      const statusRes = await invoke(
        ["--json", "--swarm", "work", "swarm", "status"],
        aliceState,
        aliceEnv,
      );
      expect(statusRes.code, statusRes.err).toBe(0);
      expect((JSON.parse(statusRes.out) as { mode: string }).mode).toBe("hub");

      const listSwarmsRes = await invoke(
        ["--json", "swarm", "list"],
        aliceState,
        aliceEnv,
      );
      expect(listSwarmsRes.code, listSwarmsRes.err).toBe(0);
      expect(
        (
          JSON.parse(listSwarmsRes.out) as {
            swarms: Array<{ alias: string; hub?: boolean }>;
          }
        ).swarms.some((s) => s.alias === "work" && s.hub === true),
      ).toBe(true);

      // 8. Owner can add/remove members and rotate authority via CLI.
      const extraMember = await newIdentity();
      const addMemberRes = await invoke(
        [
          "--json",
          "--swarm",
          "owner-hub",
          "hub",
          "member",
          "add",
          extraMember.publicKey,
        ],
        ownerState,
        ownerEnv,
      );
      expect(addMemberRes.code, addMemberRes.err).toBe(0);

      const rmMemberRes = await invoke(
        [
          "--json",
          "--swarm",
          "owner-hub",
          "hub",
          "member",
          "remove",
          extraMember.publicKey,
        ],
        ownerState,
        ownerEnv,
      );
      expect(rmMemberRes.code, rmMemberRes.err).toBe(0);

      const extraHubKey = (await newIdentity()).publicKey;
      const authUpdateRes = await invoke(
        [
          "--json",
          "--swarm",
          "owner-hub",
          "hub",
          "authority",
          "update",
          initialized.hubPublicKey,
          extraHubKey,
        ],
        ownerState,
        ownerEnv,
      );
      expect(authUpdateRes.code, authUpdateRes.err).toBe(0);
    });

    it("TC-11c: runs zero-Kubo CLI publish, fs ls/stat/rm, get, and swarm remove flow via runCli", async () => {
      const cliRoot = await createTempRoot("hub-cli-e2e-fs");
      cleanups.push(() => rm(cliRoot, { recursive: true, force: true }));

      const ownerHome = join(cliRoot, "owner-home");
      const aliceHome = join(cliRoot, "alice-home");
      const aliceState = join(cliRoot, "alice-state");
      const hubDir = join(cliRoot, "hub-data");
      const ownerEnv: NodeJS.ProcessEnv = {
        HOME: ownerHome,
        USERPROFILE: ownerHome,
      };
      const aliceEnv: NodeJS.ProcessEnv = {
        HOME: aliceHome,
        USERPROFILE: aliceHome,
      };

      async function invoke(
        args: string[],
        stateDir: string,
        env: NodeJS.ProcessEnv,
      ): Promise<{ code: number; out: string; err: string }> {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (text) => out.push(text),
          err: (text) => err.push(text),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        const code = await runCli(["--state-dir", stateDir, ...args], io, env);
        return { code, out: out.join("\n"), err: err.join("\n") };
      }

      const initialized = await initHub({
        hubDir,
        name: "E2E FS Hub",
        ownerIdentity: await identities.accountIdentity(ownerEnv, true),
      });

      const cliHub = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });
      cleanups.push(() => cliHub.close());

      const joinRes = await invoke(
        [
          "--json",
          "swarm",
          "join",
          cliHub.url,
          "--owner",
          initialized.owner,
          "--name",
          "Alice",
          "--alias",
          "work",
        ],
        aliceState,
        aliceEnv,
      );
      expect(joinRes.code, joinRes.err).toBe(0);
      const joined = JSON.parse(joinRes.out) as { requestId: string };
      await cliHub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joined.requestId,
        decision: "approve",
      });

      // 7. Alice publishes a file, runs fs ls, fs stat, get, and fs rm.
      const srcFile = join(cliRoot, "hello.txt");
      await writeFile(srcFile, "Hello zero-Kubo Hub!", "utf8");

      const pubRes = await invoke(
        ["--json", "--swarm", "work", "publish", "docs/hello", srcFile],
        aliceState,
        aliceEnv,
      );
      expect(pubRes.code, pubRes.err).toBe(0);
      const pubJson = JSON.parse(pubRes.out) as { cid: string; path: string };
      expect(pubJson.path).toBe("docs/hello");

      const lsRes = await invoke(
        ["--json", "--swarm", "work", "fs", "ls", "docs"],
        aliceState,
        aliceEnv,
      );
      expect(lsRes.code, lsRes.err).toBe(0);
      expect(
        (
          JSON.parse(lsRes.out) as { entries: Array<{ name: string }> }
        ).entries.map((e) => e.name),
      ).toEqual(["hello"]);

      const statRes = await invoke(
        ["--json", "--swarm", "work", "fs", "stat", "docs/hello"],
        aliceState,
        aliceEnv,
      );
      expect(statRes.code, statRes.err).toBe(0);
      expect((JSON.parse(statRes.out) as { cid: string }).cid).toBe(
        pubJson.cid,
      );

      const getOutDir = join(cliRoot, "downloaded");
      const getRes = await invoke(
        ["--json", "get", "ipab://work/docs/hello", "-o", getOutDir],
        aliceState,
        aliceEnv,
      );
      expect(getRes.code, getRes.err).toBe(0);
      expect(await readFile(join(getOutDir, "hello.txt"), "utf8")).toBe(
        "Hello zero-Kubo Hub!",
      );

      const rmRes = await invoke(
        ["--json", "--swarm", "work", "fs", "rm", "docs/hello"],
        aliceState,
        aliceEnv,
      );
      expect(rmRes.code, rmRes.err).toBe(0);

      const lsAfterRm = await invoke(
        ["--json", "--swarm", "work", "fs", "ls"],
        aliceState,
        aliceEnv,
      );
      expect(lsAfterRm.code, lsAfterRm.err).toBe(0);
      expect(
        (JSON.parse(lsAfterRm.out) as { entries: unknown[] }).entries,
      ).toEqual([]);

      // 9. Remove Alice's local Hub Swarm registration.
      const removeSwarmRes = await invoke(
        ["--json", "swarm", "remove", "work"],
        aliceState,
        aliceEnv,
      );
      expect(removeSwarmRes.code, removeSwarmRes.err).toBe(0);

      // Assert zero Kubo artifacts were ever created for Alice (unified Daemon handles Hub without Kubo).
      expect(existsSync(join(aliceState, "kubo"))).toBe(false);
    });

    it("TC-11d: routes Hub Swarm fs cat directly to Hub without starting Daemon (single-file Bundle, nested file, URI, offset/limit, raw)", async () => {
      const cliRoot = await createTempRoot("hub-cli-fs-cat");
      cleanups.push(() => rm(cliRoot, { recursive: true, force: true }));

      const ownerHome = join(cliRoot, "owner-home");
      const aliceHome = join(cliRoot, "alice-home");
      const aliceState = join(cliRoot, "alice-state");
      const hubDir = join(cliRoot, "hub-data");
      const ownerEnv: NodeJS.ProcessEnv = {
        HOME: ownerHome,
        USERPROFILE: ownerHome,
      };
      const aliceEnv: NodeJS.ProcessEnv = {
        HOME: aliceHome,
        USERPROFILE: aliceHome,
      };

      async function invoke(
        args: string[],
        stateDir: string,
        env: NodeJS.ProcessEnv,
        options?: { tty?: boolean },
      ): Promise<{ code: number; out: string; bytes: Buffer; err: string }> {
        const out: string[] = [];
        const chunks: Uint8Array[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (text) => out.push(text),
          outBytes: (chunk) => {
            chunks.push(Uint8Array.from(chunk));
          },
          err: (text) => err.push(text),
          tty: options?.tty ?? false,
          confirm: () => Promise.resolve(false),
        };
        const code = await runCli(["--state-dir", stateDir, ...args], io, env);
        return {
          code,
          out: out.join("\n"),
          bytes: Buffer.concat(chunks),
          err: err.join("\n"),
        };
      }

      const initialized = await initHub({
        hubDir,
        name: "FS Cat Hub",
        ownerIdentity: await identities.accountIdentity(ownerEnv, true),
      });
      const cliHub = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });
      cleanups.push(() => cliHub.close());

      const joinRes = await invoke(
        [
          "--json",
          "swarm",
          "join",
          cliHub.url,
          "--owner",
          initialized.owner,
          "--name",
          "Alice",
          "--alias",
          "work",
        ],
        aliceState,
        aliceEnv,
      );
      expect(joinRes.code, joinRes.err).toBe(0);
      const joined = JSON.parse(joinRes.out) as { requestId: string };
      await cliHub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joined.requestId,
        decision: "approve",
      });

      const mdContent = "# Hello Hub\n\nZero-Kubo fs cat works!\n";
      const mdFile = join(cliRoot, "note.md");
      await writeFile(mdFile, mdContent, "utf8");

      const pubRes = await invoke(
        ["--json", "--swarm", "work", "publish", "docs/note", mdFile],
        aliceState,
        aliceEnv,
      );
      expect(pubRes.code, pubRes.err).toBe(0);
      const pubJson = JSON.parse(pubRes.out) as { cid: string };

      // 1. Read single-file Bundle entry directly via --swarm <alias> fs cat <path>
      const catBundleRes = await invoke(
        ["--swarm", "work", "fs", "cat", "docs/note"],
        aliceState,
        aliceEnv,
      );
      expect(catBundleRes.code, catBundleRes.err).toBe(0);
      expect(catBundleRes.bytes.toString("utf8")).toBe(mdContent);

      // 1b. CLI rejects --json for fs cat (stdout is reserved for raw file content)
      const catJsonCliRes = await invoke(
        ["--json", "--swarm", "work", "fs", "cat", "docs/note"],
        aliceState,
        aliceEnv,
      );
      expect(catJsonCliRes.code).toBe(2);
      expect(catJsonCliRes.err).toContain("--json is not supported");

      // 1c. Read binary file: TTY binary refusal, TTY --raw bypass, and direct Hub JSON metadata (UTF-8 & base64)
      const binBytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
      const binFile = join(cliRoot, "payload.txt");
      await writeFile(binFile, binBytes);
      const pubBinRes = await invoke(
        ["--json", "--swarm", "work", "publish", "docs/bin", binFile],
        aliceState,
        aliceEnv,
      );
      expect(pubBinRes.code, pubBinRes.err).toBe(0);

      const { runHubSwarmOperation } = await import("../src/hub-cli.js");
      const { resolveHubSwarm } = await import("../src/hub-store.js");
      const workEntry = await resolveHubSwarm(aliceState, "work");
      expect(workEntry).toBeDefined();

      const jsonOutUtf8: string[] = [];
      const jsonCodeUtf8 = await runHubSwarmOperation(
        {
          path: "fs cat",
          positional: ["docs/note"],
          options: { offset: "2", limit: "9" },
          flags: { json: true, swarm: "work" },
        },
        workEntry!,
        aliceState,
        {
          out: (t) => {
            jsonOutUtf8.push(t);
          },
          err: () => {},
        },
        aliceEnv,
      );
      expect(jsonCodeUtf8).toBe(0);
      expect(JSON.parse(jsonOutUtf8.join("\n"))).toMatchObject({
        encoding: "utf8",
        content: "Hello Hub",
        truncated: true,
        entryPath: "note.md",
      });

      const jsonOutBin: string[] = [];
      const jsonCodeBin = await runHubSwarmOperation(
        {
          path: "fs cat",
          positional: ["docs/bin/payload.txt"],
          options: {},
          flags: { json: true, swarm: "work" },
        },
        workEntry!,
        aliceState,
        {
          out: (t) => {
            jsonOutBin.push(t);
          },
          err: () => {},
        },
        aliceEnv,
      );
      expect(jsonCodeBin).toBe(0);
      expect(JSON.parse(jsonOutBin.join("\n"))).toMatchObject({
        encoding: "base64",
        content: binBytes.toString("base64"),
        truncated: false,
      });

      const catBinTty = await invoke(
        ["--swarm", "work", "fs", "cat", "docs/bin/payload.txt"],
        aliceState,
        aliceEnv,
        { tty: true },
      );
      expect(catBinTty.code).toBe(1);
      expect(catBinTty.err).toContain("binary content");

      const catBinRawTty = await invoke(
        ["--swarm", "work", "fs", "cat", "docs/bin/payload.txt", "--raw"],
        aliceState,
        aliceEnv,
        { tty: true },
      );
      expect(catBinRawTty.code, catBinRawTty.err).toBe(0);
      expect(catBinRawTty.bytes.equals(binBytes)).toBe(true);

      // 1d. Offset past EOF returns empty content; CID + subpath, missing path, directory, and conflicting --swarm fail explicitly
      const catPastEof = await invoke(
        ["--swarm", "work", "fs", "cat", "docs/note", "--offset", "9999"],
        aliceState,
        aliceEnv,
      );
      expect(catPastEof.code, catPastEof.err).toBe(0);
      expect(catPastEof.bytes.byteLength).toBe(0);

      const catByCid = await invoke(
        ["--swarm", "work", "fs", "cat", `ipfs://${pubJson.cid}/note.md`],
        aliceState,
        aliceEnv,
      );
      expect(catByCid.code, catByCid.err).toBe(0);
      expect(catByCid.bytes.toString("utf8")).toBe(mdContent);

      const catByCidRoot = await invoke(
        ["--swarm", "work", "fs", "cat", `ipfs://${pubJson.cid}`],
        aliceState,
        aliceEnv,
      );
      expect(catByCidRoot.code, catByCidRoot.err).toBe(0);
      expect(catByCidRoot.bytes.toString("utf8")).toBe(mdContent);

      const catMissingSub = await invoke(
        ["--swarm", "work", "fs", "cat", `ipfs://${pubJson.cid}/missing.txt`],
        aliceState,
        aliceEnv,
      );
      expect(catMissingSub.code).not.toBe(0);

      const catMissingPath = await invoke(
        ["--swarm", "work", "fs", "cat", "docs/missing"],
        aliceState,
        aliceEnv,
      );
      expect(catMissingPath.code).not.toBe(0);

      const catDir = await invoke(
        ["--swarm", "work", "fs", "cat", "docs"],
        aliceState,
        aliceEnv,
      );
      expect(catDir.code).toBe(1);
      expect(catDir.err).toContain("directory");

      const catRoot = await invoke(
        ["--swarm", "work", "fs", "cat", "/"],
        aliceState,
        aliceEnv,
      );
      expect(catRoot.code).toBe(1);
      expect(catRoot.err).toContain("directory");

      const catConflict = await invoke(
        ["--swarm", "other-swarm", "fs", "cat", "ipab://work/docs/note"],
        aliceState,
        aliceEnv,
      );
      expect(catConflict.code).toBe(2);

      // 2. Read nested file directly inside the Bundle directory
      const catFileRes = await invoke(
        ["--swarm", "work", "fs", "cat", "docs/note/note.md"],
        aliceState,
        aliceEnv,
      );
      expect(catFileRes.code, catFileRes.err).toBe(0);
      expect(catFileRes.bytes.toString("utf8")).toBe(mdContent);

      // 3. Read via ipab://<hub-alias>/<path> URI with --offset and --limit
      const catUriRes = await invoke(
        ["fs", "cat", "ipab://work/docs/note", "--offset", "2", "--limit", "9"],
        aliceState,
        aliceEnv,
      );
      expect(catUriRes.code, catUriRes.err).toBe(0);
      expect(catUriRes.bytes.toString("utf8")).toBe("Hello Hub");

      // 4. Read with --raw
      const catRawRes = await invoke(
        ["--swarm", "work", "fs", "cat", "docs/note", "--raw"],
        aliceState,
        aliceEnv,
        { tty: true },
      );
      expect(catRawRes.code, catRawRes.err).toBe(0);
      expect(catRawRes.bytes.toString("utf8")).toBe(mdContent);

      // 5. Assert zero Kubo artifacts were ever created (unified Daemon handles Hub without Kubo)
      expect(existsSync(join(aliceState, "kubo"))).toBe(false);
    });

    it("Security & Durability regressions: traversal rejection, cross-Swarm replay, nonce DoS, rightmost XFF, limits guard, CAR errors, staging GC, and CLI alias/list fixes", async () => {
      const owner = await newIdentity();
      const member = await newIdentity();
      const stranger = await newIdentity();
      let clockMs = Date.now();

      const hub1 = await startTestHub({
        name: "hub-1",
        owner,
        server: {
          trustProxy: true,
          rateLimitMax: 2,
          stagingTtlMs: 60_000,
          now: () => clockMs,
        },
      });
      const hub2 = await startTestHub({
        name: "hub-2",
        owner,
        server: { now: () => clockMs },
      });
      await approveMember(
        hub1.server,
        owner,
        member,
        join(hub1.root, "owner-cache"),
      );
      await approveMember(
        hub2.server,
        owner,
        member,
        join(hub2.root, "owner-cache"),
      );

      // 1. Cross-Swarm replay: signature bound to hub1.swarmId is REJECTED on hub2 (same Owner).
      const replayBody = new TextEncoder().encode(JSON.stringify({ cids: [] }));
      const hub1Auth = await signHubHttpRequest({
        method: "POST",
        pathAndQuery: "/v1/blocks/has",
        swarmId: hub1.init.swarmId,
        bodyBytes: replayBody,
        identity: member,
        ts: clockMs,
      });
      const crossRes = await fetch(`${hub2.server.url}/v1/blocks/has`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: hub1Auth,
        },
        body: replayBody,
      });
      expect(crossRes.status).toBe(401);

      // Bootstrap scope (${owner}@${host}) is REJECTED on non-bootstrap write/block endpoints.
      const bootstrapOnBlocks = await signHubHttpRequest({
        method: "POST",
        pathAndQuery: "/v1/blocks/has",
        owner: owner.publicKey,
        host: new URL(hub1.server.url).host,
        bodyBytes: replayBody,
        identity: member,
        ts: clockMs,
      });
      const bootstrapBlocksRes = await fetch(
        `${hub1.server.url}/v1/blocks/has`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: bootstrapOnBlocks,
          },
          body: replayBody,
        },
      );
      expect(bootstrapBlocksRes.status).toBe(401);

      // 2. NonceReplayCache DoS defense + exact boundary rejection.
      const beforeCacheSize = hub1.server.engine.nonceCacheSize;
      // Non-member rejected BEFORE recording nonce.
      const strangerAuth = await signHubHttpRequest({
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: hub1.init.swarmId,
        bodyBytes: new Uint8Array(0),
        identity: stranger,
        ts: clockMs,
      });
      expect(
        (
          await fetch(`${hub1.server.url}/v1/info`, {
            headers: { authorization: strangerAuth },
          })
        ).status,
      ).toBe(403);
      expect(hub1.server.engine.nonceCacheSize).toBe(beforeCacheSize);

      // Exact boundary replay test on NonceReplayCache.
      const unitCache = new NonceReplayCache(10, 1000);
      expect(unitCache.checkAndRecord("k", "n1", 1000, 500)).toBe(true);
      expect(unitCache.checkAndRecord("k", "n1", 1500, 500)).toBe(false); // exact boundary rejected
      expect(unitCache.checkAndRecord("k", "n1", 1501, 500)).toBe(true);

      // 3. --trust-proxy uses RIGHTMOST X-Forwarded-For hop (client cannot bypass by prepending spoofed IPs).
      const postJoinXff = async (xff: string, caller: Identity) => {
        const body = new TextEncoder().encode(JSON.stringify({ name: "X" }));
        const auth = await signHubHttpRequest({
          method: "POST",
          pathAndQuery: "/v1/membership/requests/create",
          owner: owner.publicKey,
          host: new URL(hub1.server.url).host,
          bodyBytes: body,
          identity: caller,
          ts: clockMs,
        });
        return fetch(`${hub1.server.url}/v1/membership/requests/create`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: auth,
            "x-forwarded-for": xff,
          },
          body,
        });
      };
      expect(
        (await postJoinXff("1.1.1.1, 198.51.100.77", stranger)).status,
      ).toBe(202);
      expect(
        (await postJoinXff("2.2.2.2, 198.51.100.77", stranger)).status,
      ).toBe(202);
      const cacheBeforeRateLimit = hub1.server.engine.nonceCacheSize;
      const rateLimited = await postJoinXff("3.3.3.3, 198.51.100.77", stranger);
      expect(rateLimited.status).toBe(429);
      // Rate-limited request must NOT grow nonceCache.
      expect(hub1.server.engine.nonceCacheSize).toBe(cacheBeforeRateLimit);

      // 4. Truncated/malformed CAR returns 400 INVALID_REQUEST (not 500).
      const mClient1 = clientFor(
        hub1.server,
        owner,
        member,
        join(hub1.root, "m-cache"),
        { swarmId: hub1.init.swarmId },
      );
      const validBlk = await makeRawBlock("staged-before-commit");
      const validCar = encodeBlocksToCar([validBlk]);
      const truncatedCar = validCar.subarray(0, validCar.byteLength - 5);
      await expect(mClient1.putBlocksCar(truncatedCar)).rejects.toMatchObject({
        status: 400,
        code: "INVALID_REQUEST",
      });

      // 5. Uncommitted staged blocks survive gc() within stagingTtlMs and are reclaimed after TTL.
      await mClient1.putBlocksCar(validCar);
      await hub1.server.engine.gc();
      expect(
        (await mClient1.hasBlocks([validBlk.cid.toString()])).present,
      ).toEqual([validBlk.cid.toString()]);

      clockMs += 61_000;
      await hub1.server.engine.gc();
      expect(
        (await mClient1.hasBlocks([validBlk.cid.toString()])).missing,
      ).toEqual([validBlk.cid.toString()]);

      // 6. Long-lived HubEngine.store never permanently retains read blocks in RAM.
      expect(hub1.server.engine.store.retainedBytes).toBe(0);

      // 7. Path traversal in UnixFS exportTarget is rejected and writes nothing outside outputDir.
      const evilLeaf = await makeRawBlock("pwned");
      const evilDir = await encodeUnixfsDirectory([
        {
          Name: "../escape.txt",
          Hash: evilLeaf.cid,
          Tsize: evilLeaf.bytes.byteLength,
        },
      ]);
      await mClient1.putBlocksCar(encodeBlocksToCar([evilLeaf, evilDir]));
      await mClient1.mutateFs([
        {
          op: "set",
          path: "evil/dir",
          expectedCid: null,
          targetCid: evilDir.cid.toString(),
        },
      ]);
      const exportOut = join(hub1.root, "safe-out", "nested");
      await expect(
        mClient1.exportTarget({ path: "evil/dir" }, exportOut),
      ).rejects.toThrow(/Unsafe export path segment|traversal/i);
      expect(existsSync(join(hub1.root, "safe-out", "escape.txt"))).toBe(false);

      // 8. fetchVerifiedInfo rejects poisoned/out-of-range limits without mutating client.limits.
      const badLimitsClient = clientFor(
        hub1.server,
        owner,
        member,
        join(hub1.root, "bad-limits-cache"),
        {
          fetchImpl: async (input, init) => {
            const res = await fetch(input, init);
            const urlStr =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            if (urlStr.endsWith("/v1/info")) {
              const json = (await res.json()) as Record<string, unknown>;
              json.limits = {
                maxBlockBytes: -1,
                maxBatchCids: 999_999_999,
                maxBatchBytes: 0,
                maxMutationOps: 0,
              };
              return new Response(JSON.stringify(json), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return res;
          },
        },
      );
      await expect(badLimitsClient.fetchVerifiedInfo()).rejects.toMatchObject({
        status: 400,
        code: "INVALID_REQUEST",
      });
      expect(badLimitsClient.limits).toEqual(DEFAULT_HUB_LIMITS);

      // 9. Alias reuse across different Owners is rejected with ALIAS_CONFLICT,
      // and --swarm <hub-alias> swarm list works even when state.sqlite exists.
      const regStateDir = join(hub1.root, "reg-state");
      const sqliteState = new State(regStateDir);
      sqliteState.close();
      const otherOwner = await newIdentity();
      await saveHubSwarm(regStateDir, {
        alias: "shared-alias",
        url: hub1.server.url,
        owner: owner.publicKey,
        swarmId: hub1.init.swarmId,
        knownAuthorityEpoch: 2,
      });
      await expect(
        saveHubSwarm(regStateDir, {
          alias: "shared-alias",
          url: hub2.server.url,
          owner: otherOwner.publicKey,
          knownAuthorityEpoch: 1,
        }),
      ).rejects.toMatchObject({ code: "ALIAS_CONFLICT" });

      // 10. --swarm <hub-alias> swarm list works with existing state.sqlite, and failed swarm use preserves Hub default.
      const outBuf: string[] = [];
      const errBuf: string[] = [];
      const io: IO = {
        out: (t) => outBuf.push(t),
        err: (t) => errBuf.push(t),
        tty: false,
        confirm: () => Promise.resolve(false),
      };
      expect(
        await runCli(
          ["--state-dir", regStateDir, "swarm", "use", "shared-alias"],
          io,
          {},
        ),
      ).toBe(0);
      outBuf.length = 0;
      expect(
        await runCli(
          ["--state-dir", regStateDir, "--json", "swarm", "list"],
          io,
          {},
        ),
      ).toBe(0);
      expect(
        (JSON.parse(outBuf.join("\n")) as { savedCurrent: string | null })
          .savedCurrent,
      ).toBe(hub1.server.url);

      // Failed swarm use for nonexistent alias must NOT clear Hub default.
      expect(
        await runCli(
          ["--state-dir", regStateDir, "swarm", "use", "does-not-exist"],
          io,
          {},
        ),
      ).not.toBe(0);
      outBuf.length = 0;
      expect(
        await runCli(
          ["--state-dir", regStateDir, "--json", "swarm", "list"],
          io,
          {},
        ),
      ).toBe(0);
      expect(
        (JSON.parse(outBuf.join("\n")) as { savedCurrent: string | null })
          .savedCurrent,
      ).toBe(hub1.server.url);

      // --swarm <hub-alias> swarm list with existing state.sqlite must succeed.
      outBuf.length = 0;
      errBuf.length = 0;
      expect(
        await runCli(
          [
            "--state-dir",
            regStateDir,
            "--json",
            "--swarm",
            "shared-alias",
            "swarm",
            "list",
          ],
          io,
          {},
        ),
      ).toBe(0);
      const listJson = JSON.parse(outBuf.join("\n")) as {
        effectiveCurrent: string;
        source: string;
      };
      expect(listJson.effectiveCurrent).toBe(hub1.server.url);
      expect(listJson.source).toBe("flag");
    });

    it("covers hub-protocol and hub-store validation, replay, codec, and registry edge cases", async () => {
      const owner = await newIdentity();
      const other = await newIdentity();

      // normalizeHubUrl
      expect(normalizeHubUrl("https://hub.example.com/sub///")).toBe(
        "https://hub.example.com/sub",
      );
      expect(normalizeHubUrl("http://localhost:8787/")).toBe(
        "http://localhost:8787",
      );
      expect(normalizeHubUrl("http://[::1]:8787/")).toBe("http://[::1]:8787");
      expect(() => normalizeHubUrl("not-a-url")).toThrow(HubError);
      expect(() => normalizeHubUrl("http://remote.example.com")).toThrow(
        HubError,
      );
      expect(() =>
        normalizeHubUrl("https://user:pass@hub.example.com"),
      ).toThrow(HubError);
      expect(() => normalizeHubUrl("https://hub.example.com?q=1")).toThrow(
        HubError,
      );
      expect(() => normalizeHubUrl("https://hub.example.com#frag")).toThrow(
        HubError,
      );

      // bootstrapAuthScope & signHubHttpRequest
      expect(bootstrapAuthScope(owner.publicKey, " LocalHost:8787 ")).toBe(
        `${owner.publicKey}@localhost:8787`,
      );
      expect(() => bootstrapAuthScope("", "localhost")).toThrow(HubError);
      expect(() => bootstrapAuthScope(owner.publicKey, "   ")).toThrow(
        HubError,
      );
      await expect(
        signHubHttpRequest({
          method: "GET",
          pathAndQuery: "/v1/info",
          bodyBytes: new Uint8Array(0),
          identity: owner,
        }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      await expect(
        signHubHttpRequest({
          method: "GET",
          pathAndQuery: "/v1/info",
          swarmId: "0123456789abcdef",
          bodyBytes: new Uint8Array(0),
          identity: owner,
          nonce: "bad nonce!",
        }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

      // NonceReplayCache pruning & maxEntries eviction + verifyHubHttpRequest
      const cache = new NonceReplayCache(2, 100);
      expect(cache.checkAndRecord("k1", "aaaaaaaa11111111", 1000, 50)).toBe(
        true,
      );
      expect(cache.checkAndRecord("k1", "aaaaaaaa11111111", 1010, 50)).toBe(
        false,
      );
      expect(cache.checkAndRecord("k1", "bbbbbbbb22222222", 1020, 500)).toBe(
        true,
      );
      expect(cache.checkAndRecord("k1", "cccccccc33333333", 1030, 500)).toBe(
        true,
      );
      expect(cache.size).toBe(2);
      // After TTL expiry, pruneExpired clears old entries
      expect(cache.checkAndRecord("k1", "dddddddd44444444", 2000, 500)).toBe(
        true,
      );
      expect(cache.size).toBe(1);

      const goodHeader = await signHubHttpRequest({
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: "0123456789abcdef",
        bodyBytes: new Uint8Array(0),
        identity: owner,
        ts: 5000,
        nonce: "abcdef0123456789",
      });
      const reqCache = new NonceReplayCache();
      const verifiedReq = await verifyHubHttpRequest({
        authorizationHeader: goodHeader,
        method: "GET",
        pathAndQuery: "/v1/info",
        swarmId: "0123456789abcdef",
        bodyBytes: new Uint8Array(0),
        nowMs: 5000,
        nonceCache: reqCache,
      });
      expect(verifiedReq.publicKey).toBe(owner.publicKey);
      await expect(
        verifyHubHttpRequest({
          authorizationHeader: goodHeader,
          method: "GET",
          pathAndQuery: "/v1/info",
          swarmId: "0123456789abcdef",
          bodyBytes: new Uint8Array(0),
          nowMs: 5000,
          nonceCache: reqCache,
        }),
      ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });

      // verifyHubHttpRequestSignature malformed headers
      await expect(
        verifyHubHttpRequestSignature({
          authorizationHeader: "IPAB-Ed25519 broken-param",
          method: "GET",
          pathAndQuery: "/v1/info",
          swarmId: "0123456789abcdef",
          bodyBytes: new Uint8Array(0),
        }),
      ).rejects.toMatchObject({ status: 401 });
      await expect(
        verifyHubHttpRequestSignature({
          authorizationHeader: 'IPAB-Ed25519 key="abc", ts="notnum"',
          method: "GET",
          pathAndQuery: "/v1/info",
          swarmId: "0123456789abcdef",
          bodyBytes: new Uint8Array(0),
        }),
      ).rejects.toMatchObject({ status: 401 });
      await expect(
        verifyHubHttpRequestSignature({
          authorizationHeader:
            'IPAB-Ed25519 key="not-valid-base64", ts="5000", nonce="abcdef0123456789", sig="bad"',
          method: "GET",
          pathAndQuery: "/v1/info",
          swarmId: "0123456789abcdef",
          bodyBytes: new Uint8Array(0),
          nowMs: 5000,
        }),
      ).rejects.toMatchObject({ status: 401 });

      // verifyHubAuthority, verifyHubMemberProfile, verifyHubHeadAttestation
      await expect(
        verifyHubAuthority(
          {
            v: 1,
            swarmId: "0123456789abcdef",
            owner: owner.publicKey,
            authorityEpoch: 0,
            authorizedHubKeys: [],
            updatedAt: new Date().toISOString(),
            signature: "bad",
          },
          "0123456789abcdef",
          owner.publicKey,
        ),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        verifyHubMemberProfile(
          {
            v: 1,
            swarmId: "0123456789abcdef",
            publicKey: owner.publicKey,
            seq: 0,
            name: "   ",
            updatedAt: new Date().toISOString(),
            signature: "bad",
          },
          "0123456789abcdef",
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(
        await verifyHubHeadAttestation(
          {
            swarmId: "0123456789abcdef",
            seq: 1,
            headCid: "bafy",
            signedAt: new Date().toISOString(),
          },
          "not-a-pubkey",
          "bad-sig",
        ),
      ).toBe(false);
      const validHeadSig = await signHubHeadAttestation(
        {
          swarmId: "0123456789abcdef",
          seq: 1,
          headCid: "bafy",
          signedAt: "2026-12-06T00:00:00.000Z",
        },
        owner.privateKey,
      );
      expect(
        await verifyHubHeadAttestation(
          {
            swarmId: "0123456789abcdef",
            seq: 1,
            headCid: "bafy",
            signedAt: "2026-12-06T00:00:00.000Z",
          },
          owner.publicKey,
          validHeadSig,
        ),
      ).toBe(true);

      // verifyCidBytes (unsupported multihash codec), decodeDagCborBlock (wrong codec), decodeBlocksFromCar (invalid)
      const identityCid = CID.createV1(0x55, {
        code: 0x00,
        size: 3,
        bytes: Uint8Array.from([0x00, 0x03, 1, 2, 3]),
        digest: Uint8Array.from([1, 2, 3]),
      });
      await expect(
        verifyCidBytes(identityCid, Uint8Array.from([1, 2, 3])),
      ).rejects.toMatchObject({ code: "BLOCK_HASH_MISMATCH" });

      const rawBlk = await makeRawBlock("plain");
      expect(() => decodeDagCborBlock(rawBlk.cid, rawBlk.bytes)).toThrow(
        HubError,
      );
      const emptyCar = encodeBlocksToCar([rawBlk], 1);
      expect(await decodeBlocksFromCar(emptyCar, DEFAULT_HUB_LIMITS)).toEqual(
        [],
      );
      await expect(
        decodeBlocksFromCar(Uint8Array.from([1, 2, 3]), DEFAULT_HUB_LIMITS),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

      // parseHubPermissions
      expect(parseHubPermissions(["write"])).toEqual(["read", "write"]);
      expect(() => parseHubPermissions([])).toThrow(HubError);
      expect(() => parseHubPermissions(["admin"])).toThrow(HubError);

      // hub-store edge cases
      const storeRoot = await createTempRoot("hub-store-edges");
      cleanups.push(() => rm(storeRoot, { recursive: true, force: true }));
      expect(await listHubSwarms(storeRoot)).toEqual([]);
      expect(await getDefaultHubSwarmAlias(storeRoot)).toBeNull();
      await expect(
        setDefaultHubSwarmAlias(storeRoot, "missing"),
      ).rejects.toThrow(/Unknown Hub Swarm alias/);

      await expect(
        saveHubSwarm(storeRoot, {
          alias: "bad alias",
          url: "http://127.0.0.1:8787",
          owner: owner.publicKey,
          knownAuthorityEpoch: 1,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(
        saveHubSwarm(storeRoot, {
          alias: "bad-url",
          url: "http://example.com",
          owner: owner.publicKey,
          knownAuthorityEpoch: 1,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(
        saveHubSwarm(storeRoot, {
          alias: "bad-url-syntax",
          url: "not a url",
          owner: owner.publicKey,
          knownAuthorityEpoch: 1,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(
        saveHubSwarm(storeRoot, {
          alias: "no-owner",
          url: "http://127.0.0.1:8787",
          owner: "   ",
          knownAuthorityEpoch: 1,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      const saved1 = await saveHubSwarm(storeRoot, {
        alias: "alpha",
        url: "http://127.0.0.1:8787/",
        owner: owner.publicKey,
        swarmId: "1111111111111111",
        knownAuthorityEpoch: 0,
      });
      expect(saved1.knownAuthorityEpoch).toBe(1);
      await expect(
        saveHubSwarm(storeRoot, {
          alias: "alpha",
          url: "http://127.0.0.1:8787",
          owner: owner.publicKey,
          swarmId: "2222222222222222",
          knownAuthorityEpoch: 2,
        }),
      ).rejects.toMatchObject({ code: "ALIAS_CONFLICT" });

      expect((await getHubSwarm(storeRoot, "alpha"))?.alias).toBe("alpha");
      expect(
        (await resolveHubSwarm(storeRoot, "http://127.0.0.1:8787/"))?.alias,
      ).toBe("alpha");
      expect(
        (await resolveHubSwarm(storeRoot, "1111111111111111"))?.alias,
      ).toBe("alpha");
      expect(await resolveHubSwarm(storeRoot, "unknown")).toBeUndefined();

      await setDefaultHubSwarmAlias(storeRoot, "alpha");
      expect(await getDefaultHubSwarmAlias(storeRoot)).toBe("alpha");
      expect(await removeHubSwarm(storeRoot, "not-found")).toBeUndefined();
      // Remove by URL clears defaultAlias
      expect(
        (await removeHubSwarm(storeRoot, "http://127.0.0.1:8787"))?.alias,
      ).toBe("alpha");
      expect(await getDefaultHubSwarmAlias(storeRoot)).toBeNull();

      // Re-save with different owner after removal, then test setDefaultHubSwarmAlias(null) and corrupted file
      await saveHubSwarm(storeRoot, {
        alias: "beta",
        url: "https://hub.example.com",
        owner: other.publicKey,
        knownAuthorityEpoch: 2,
      });
      await setDefaultHubSwarmAlias(storeRoot, "beta");
      await setDefaultHubSwarmAlias(storeRoot, null);
      expect(await getDefaultHubSwarmAlias(storeRoot)).toBeNull();

      await writeFile(hubSwarmsPath(storeRoot), '{"bad":true}', "utf8");
      await expect(listHubSwarms(storeRoot)).rejects.toThrow(/Corrupted/);
    });

    it("covers hub-server HTTP, mutateFs, exportTarget, setPathCid, uploadDag, and client error branches", async () => {
      const owner = await newIdentity();
      const member = await newIdentity();
      const otherOwner = await newIdentity();
      const { root, server } = await startTestHub({
        owner,
        server: {
          limits: {
            maxBlockBytes: 4096,
            maxBatchBytes: 8192,
            maxBatchCids: 8,
            maxMutationOps: 2,
          },
        },
      });
      await approveMember(server, owner, member, join(root, "owner-cache"));
      const mClient = clientFor(server, owner, member, join(root, "m-cache"));
      await mClient.fetchVerifiedInfo();
      expect(mClient.swarmId).toBe(server.engine.swarmId);

      // Server initHub validation
      await expect(
        initHub({
          hubDir: join(root, "bad-init-1"),
          name: "   ",
          ownerIdentity: owner,
        }),
      ).rejects.toThrow();
      await expect(
        initHub({
          hubDir: join(root, "bad-init-2"),
          name: "ok",
          ownerIdentity: owner,
          maxHistory: 0,
        }),
      ).rejects.toThrow();

      // listFsRootNames helper
      expect((await server.engine.listFsRootNames()).size).toBeGreaterThan(0);

      // Server raw HTTP validation: 404, 405, invalid JSON, malformed mutateFs / parseCidBatch bodies
      const signedPost = async (path: string, bodyObj: unknown) => {
        const bodyBytes = new TextEncoder().encode(JSON.stringify(bodyObj));
        return fetch(`${server.url}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: await signHubHttpRequest({
              method: "POST",
              pathAndQuery: path,
              swarmId: server.engine.swarmId,
              bodyBytes,
              identity: member,
            }),
          },
          body: bodyBytes,
        });
      };

      expect((await signedPost("/v1/unknown", {})).status).toBe(404);
      const delAuth = await signHubHttpRequest({
        method: "DELETE",
        pathAndQuery: "/v1/info",
        swarmId: server.engine.swarmId,
        bodyBytes: new Uint8Array(0),
        identity: member,
      });
      expect(
        (
          await fetch(`${server.url}/v1/info`, {
            method: "DELETE",
            headers: { authorization: delAuth },
          })
        ).status,
      ).toBe(404);

      // parseCidBatch error branches
      expect((await signedPost("/v1/blocks/has", [])).status).toBe(400);
      expect(
        (await signedPost("/v1/blocks/has", { cids: "not-array" })).status,
      ).toBe(400);
      expect((await signedPost("/v1/blocks/has", { cids: [123] })).status).toBe(
        400,
      );
      expect(
        (await signedPost("/v1/blocks/has", { cids: ["bad-cid"] })).status,
      ).toBe(400);

      // mutateFs validation branches
      const b1 = await makeRawBlock("file-content-1");
      expect((await signedPost("/v1/fs/mutate", [])).status).toBe(400);
      expect(
        (await signedPost("/v1/fs/mutate", { idempotencyKey: "", ops: [] }))
          .status,
      ).toBe(400);
      expect(
        (await signedPost("/v1/fs/mutate", { idempotencyKey: "k1", ops: [] }))
          .status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k2",
            ops: [{}, {}, {}],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k3",
            ops: ["bad"],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k4",
            ops: [{ op: "move", path: "a", expectedCid: null }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k5",
            ops: [{ op: "set", path: 123, expectedCid: null }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k6",
            ops: [{ op: "set", path: "../bad", expectedCid: null }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k7",
            ops: [
              {
                op: "set",
                path: ".bundle.yaml",
                expectedCid: null,
                targetCid: b1.cid.toString(),
              },
            ],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k8",
            ops: [{ op: "set", path: "a", expectedCid: "bad-cid" }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k9",
            ops: [{ op: "set", path: "a", expectedCid: 123 }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k10",
            ops: [{ op: "set", path: "a", expectedCid: null }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k11",
            ops: [
              {
                op: "set",
                path: "a",
                expectedCid: null,
                targetCid: "bad-cid",
              },
            ],
          })
        ).status,
      ).toBe(400);
      // Delete non-existent path -> 404
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k12",
            ops: [{ op: "delete", path: "missing.txt", expectedCid: null }],
          })
        ).status,
      ).toBe(404);
      // Missing blocks -> 422
      expect(
        (
          await signedPost("/v1/fs/mutate", {
            idempotencyKey: "k13",
            ops: [
              {
                op: "set",
                path: "a.txt",
                expectedCid: null,
                targetCid: b1.cid.toString(),
              },
            ],
          })
        ).status,
      ).toBe(422);

      // Upload DAG-CBOR with nested CIDs + uploadDag limits + HubClient setPathCid / stat / ls / readFileBytes / exportTarget / removePath
      const leafA = await makeRawBlock("leaf-a");
      const cborNode = await encodeDagCborBlock({
        arr: [leafA.cid],
        obj: { ref: leafA.cid, bytes: Uint8Array.from([1, 2]) },
      });
      const localStore = new IpfsStore({ dataDir: join(root, "dag-store") });
      cleanups.push(() => localStore.close());
      await localStore.put(leafA.cid, leafA.bytes);
      await localStore.put(cborNode.cid, cborNode.bytes);
      const uploaded = await mClient.uploadDag(localStore, cborNode.cid);
      expect(uploaded.totalBlocks).toBe(2);
      expect(uploaded.uploadedBlocks).toBe(2);

      // uploadDag BLOCK_TOO_LARGE
      const hugeBlk = await makeRawBlock(randomBytes(5000));
      await localStore.put(hugeBlk.cid, hugeBlk.bytes);
      await expect(
        mClient.uploadDag(localStore, hugeBlk.cid),
      ).rejects.toMatchObject({ status: 413, code: "BLOCK_TOO_LARGE" });

      // Client setPathCid via --source (Bundle), via raw file CID (plain file, unchanged & replace), stat (root, dir, file, missing), ls (recursive & missing), readFileBytes (file, dir, missing), exportTarget (bundle, plain file, plain dir, temp dir, missing), removePath (missing & expect)
      const plainFile = join(root, "note.txt");
      await writeFile(plainFile, "hello plain file", "utf8");
      const rawFileBlk = await makeRawBlock("hello raw file");
      await mClient.putBlocksCar(encodeBlocksToCar([rawFileBlk]));

      const setBundle = await mClient.setPathCid("notes/bundle", {
        source: plainFile,
      });
      expect(setBundle.changed).toBe(true);
      const set1 = await mClient.setPathCid("notes/a.txt", {
        cid: rawFileBlk.cid.toString(),
      });
      expect(set1.changed).toBe(true);
      const setUnchanged = await mClient.setPathCid(
        "notes/a.txt",
        { cid: set1.cid },
        { replace: true },
      );
      expect(setUnchanged.changed).toBe(false);
      const set2 = await mClient.setPathCid(
        "notes/b.txt",
        { cid: set1.cid },
        { expect: null },
      );
      expect(set2.changed).toBe(true);

      const statRoot = await mClient.stat("");
      expect(statRoot.kind).toBe("directory");
      const statDir = await mClient.stat("notes");
      expect(statDir.kind).toBe("directory");
      expect(statDir.entryCount).toBe(3);
      const statFile = await mClient.stat("notes/a.txt");
      expect(statFile.kind).toBe("file");
      await expect(mClient.stat("notes/nope")).rejects.toMatchObject({
        status: 404,
      });

      const lsRec = await mClient.ls("", { recursive: true, all: true });
      expect(lsRec.entries.some((e) => e.path === "notes/a.txt")).toBe(true);
      await expect(mClient.ls("missing-dir")).rejects.toMatchObject({
        status: 404,
      });

      expect(
        new TextDecoder().decode(await mClient.readFileBytes("notes/a.txt")),
      ).toBe("hello raw file");
      await expect(mClient.readFileBytes("notes")).rejects.toMatchObject({
        status: 400,
      });
      await expect(
        mClient.readFileBytes("notes/missing"),
      ).rejects.toMatchObject({ status: 404 });

      // Export plain file to auto temp dir and plain dir (non-bundle) to explicit outputDir
      const exportedFile = await mClient.exportTarget({ path: "notes/a.txt" });
      cleanups.push(() =>
        rm(exportedFile.directory, { recursive: true, force: true }),
      );
      expect(
        await readFile(join(exportedFile.directory, "a.txt"), "utf8"),
      ).toBe("hello raw file");

      const dirOut = join(root, "export-notes-dir");
      const exportedDir = await mClient.exportTarget({ path: "notes" }, dirOut);
      expect(await readFile(join(exportedDir.directory, "b.txt"), "utf8")).toBe(
        "hello raw file",
      );

      // Export by CID and missing path
      const byCidOut = join(root, "export-by-cid");
      const exportedByCid = await mClient.exportTarget(
        { cid: set1.cid },
        byCidOut,
      );
      expect(exportedByCid.cid).toBe(set1.cid);
      await expect(
        mClient.exportTarget({ path: "notes/does-not-exist" }),
      ).rejects.toMatchObject({ status: 404 });

      // Destination crossing a file is rejected
      await expect(
        mClient.exportTarget({ path: "notes/a.txt" }, join(plainFile, "sub")),
      ).rejects.toThrow(/symlink or file/i);

      // removePath missing & with expect
      await expect(mClient.removePath("notes/nope")).rejects.toMatchObject({
        status: 404,
      });
      const removedB = await mClient.removePath("notes/b.txt", {
        expect: set2.cid,
      });
      expect(removedB.removedCid).toBe(set2.cid);

      // createHubBlockClient missing block & already-cached prefetch
      const bc = mClient.createBlockClient();
      const missingBlk = await makeRawBlock("not-on-hub");
      await expect(
        bc.block.get(missingBlk.cid.toString()),
      ).rejects.toMatchObject({ status: 404 });
      const pre1 = await bc.prefetchBlocks([set1.cid]);
      expect(pre1.fetched + pre1.cached).toBe(1);
      const pre2 = await bc.prefetchBlocks([set1.cid]);
      expect(pre2).toEqual({ fetched: 0, cached: 1, missing: [] });

      // Client fetch failure, non-JSON error, retry-after, owner mismatch, swarmId mismatch, epoch rollback
      const unreachableClient = new HubClient({
        url: server.url,
        owner: owner.publicKey,
        identity: member,
        cacheDir: join(root, "err-cache"),
        fetchImpl: () => Promise.reject(new Error("boom-net")),
      });
      await expect(unreachableClient.getInfo()).rejects.toMatchObject({
        status: 503,
        code: "HUB_UNAVAILABLE",
      });

      const rateLimitedClient = new HubClient({
        url: server.url,
        owner: owner.publicKey,
        identity: member,
        cacheDir: join(root, "err-cache-2"),
        fetchImpl: () =>
          Promise.resolve(
            new Response("plain rate limit", {
              status: 429,
              headers: { "retry-after": "15" },
            }),
          ),
      });
      await expect(rateLimitedClient.getInfo()).rejects.toMatchObject({
        status: 429,
        retryAfterSeconds: 15,
      });

      const wrongOwnerClient = clientFor(
        server,
        otherOwner,
        member,
        join(root, "wrong-owner-cache"),
        { swarmId: server.engine.swarmId },
      );
      await expect(wrongOwnerClient.fetchVerifiedInfo()).rejects.toMatchObject({
        status: 403,
        code: "UNAUTHORIZED",
      });

      const wrongSwarmClient = clientFor(
        server,
        owner,
        member,
        join(root, "wrong-swarm-cache"),
        {
          swarmId: "0000000000000000",
          fetchImpl: () =>
            Promise.resolve(
              new Response(
                JSON.stringify({
                  owner: owner.publicKey,
                  swarmId: "1111111111111111",
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              ),
            ),
        },
      );
      await expect(wrongSwarmClient.getInfo()).rejects.toMatchObject({
        status: 403,
        code: "UNAUTHORIZED",
      });

      const rollbackClient = clientFor(
        server,
        owner,
        member,
        join(root, "rollback-cache"),
        { knownAuthorityEpoch: 99 },
      );
      await expect(rollbackClient.fetchVerifiedInfo()).rejects.toMatchObject({
        status: 409,
        code: "INVALID_AUTHORITY_EPOCH",
      });
    });

    it("covers HubEngine validation branches and HubClient fetchVerifiedInfo integrity checks", async () => {
      const owner = await newIdentity();
      const member = await newIdentity();
      const otherOwner = await newIdentity();
      const { root, server } = await startTestHub({
        owner,
        server: {
          limits: {
            maxBlockBytes: 4096,
            maxBatchBytes: 8192,
            maxBatchCids: 8,
            maxMutationOps: 2,
          },
        },
      });
      await approveMember(server, owner, member, join(root, "owner-cache"));
      const mClient = clientFor(server, owner, member, join(root, "m-cache"));
      await mClient.fetchVerifiedInfo();
      const localStore = new IpfsStore({ dataDir: join(root, "local-store") });
      cleanups.push(() => localStore.close());
      const plainFile = join(root, "note.txt");
      await writeFile(plainFile, "hello plain file", "utf8");
      const rawFileBlk = await makeRawBlock("hello raw file");
      await mClient.putBlocksCar(encodeBlocksToCar([rawFileBlk]));
      const set1 = { cid: rawFileBlk.cid.toString() };

      // Server engine validation branches: updateAuthority, createJoinRequest, reviewJoinRequest, mutateMember, updateProfile, expired request pruning
      await expect(
        server.engine.updateAuthority(owner.publicKey, []),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        server.engine.createJoinRequest(otherOwner.publicKey, "127.0.0.1", []),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        server.engine.createJoinRequest(otherOwner.publicKey, "127.0.0.1", {
          name: "   ",
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        server.engine.createJoinRequest(otherOwner.publicKey, "127.0.0.1", {
          name: "Valid",
          note: 123,
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        server.engine.createJoinRequest(member.publicKey, "127.0.0.1", {
          name: "AlreadyMember",
        }),
      ).rejects.toMatchObject({ status: 409, code: "ALREADY_MEMBER" });
      await expect(
        server.engine.reviewJoinRequest(owner.publicKey, []),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        server.engine.reviewJoinRequest(owner.publicKey, {
          requestId: "",
          decision: "bad",
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        server.engine.reviewJoinRequest(owner.publicKey, {
          requestId: "missing-id",
          decision: "approve",
        }),
      ).rejects.toMatchObject({ status: 404, code: "REQUEST_NOT_FOUND" });
      await expect(
        server.engine.mutateMember(owner.publicKey, []),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        server.engine.mutateMember(owner.publicKey, {
          op: "bad",
          publicKey: "",
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        server.engine.mutateMember(owner.publicKey, {
          op: "remove",
          publicKey: owner.publicKey,
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        server.engine.updateProfile(member.publicKey, []),
      ).rejects.toMatchObject({ status: 400 });

      // Client fetchVerifiedInfo malformed HubHead / mismatched HubSnapshot / unauthorized hubKey / bad headSignature / non-object limits
      const badHeadBlk = await encodeDagCborBlock({ v: 2, current: "bad" });
      const badHeadClient = clientFor(
        server,
        owner,
        member,
        join(root, "bad-head-cache"),
        {
          fetchImpl: async (input, init) => {
            const u =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            const p = new URL(u).pathname;
            if (p === "/v1/info") {
              const res = await fetch(input, init);
              const info = (await res.json()) as Record<string, unknown>;
              info.headCid = badHeadBlk.cid.toString();
              return new Response(JSON.stringify(info), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (p === "/v1/blocks/get") {
              return new Response(
                Buffer.from(encodeBlocksToCar([badHeadBlk])),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/vnd.ipld.car; version=1",
                  },
                },
              );
            }
            return fetch(input, init);
          },
        },
      );
      await expect(badHeadClient.fetchVerifiedInfo()).rejects.toMatchObject({
        status: 400,
      });

      const badSnapBlk = await encodeDagCborBlock({ v: 1, seq: 999 });
      const headBadSnap = await encodeDagCborBlock({
        v: 1,
        current: badSnapBlk.cid,
        history: [],
      });
      const badSnapClient = clientFor(
        server,
        owner,
        member,
        join(root, "bad-snap-cache"),
        {
          fetchImpl: async (input, init) => {
            const u =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            const p = new URL(u).pathname;
            if (p === "/v1/info") {
              const res = await fetch(input, init);
              const info = (await res.json()) as Record<string, unknown>;
              info.headCid = headBadSnap.cid.toString();
              return new Response(JSON.stringify(info), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (p === "/v1/blocks/get") {
              return new Response(
                Buffer.from(encodeBlocksToCar([headBadSnap, badSnapBlk])),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/vnd.ipld.car; version=1",
                  },
                },
              );
            }
            return fetch(input, init);
          },
        },
      );
      await expect(badSnapClient.fetchVerifiedInfo()).rejects.toMatchObject({
        status: 400,
      });

      const unauthHubClient = clientFor(
        server,
        owner,
        member,
        join(root, "unauth-hub-cache"),
        {
          fetchImpl: async (input, init) => {
            const res = await fetch(input, init);
            const u =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            if (new URL(u).pathname === "/v1/info" && res.ok) {
              const info = (await res.json()) as Record<string, unknown>;
              info.hubPublicKey = otherOwner.publicKey;
              return new Response(JSON.stringify(info), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return res;
          },
        },
      );
      await expect(unauthHubClient.fetchVerifiedInfo()).rejects.toMatchObject({
        status: 403,
        code: "FORBIDDEN",
      });

      const badSigClient = clientFor(
        server,
        owner,
        member,
        join(root, "bad-sig-cache"),
        {
          fetchImpl: async (input, init) => {
            const res = await fetch(input, init);
            const u =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            if (new URL(u).pathname === "/v1/info" && res.ok) {
              const info = (await res.json()) as Record<string, unknown>;
              info.headSignature = "AAAA".repeat(22);
              return new Response(JSON.stringify(info), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return res;
          },
        },
      );
      await expect(badSigClient.fetchVerifiedInfo()).rejects.toMatchObject({
        status: 401,
        code: "UNAUTHORIZED",
      });

      // Client AbortSignal & publishSource with expect: null and expect: cid
      const ac = new AbortController();
      const pubExpectNull = await mClient.publishSource("pub/v1", plainFile, {
        expect: null,
        signal: ac.signal,
      });
      const pubExpectCid = await mClient.publishSource("pub/v1", plainFile, {
        expect: pubExpectNull.cid,
        signal: ac.signal,
      });
      expect(pubExpectCid.cid).toBe(pubExpectNull.cid);
      await mClient.ls("pub", { signal: ac.signal });
      await mClient.stat("pub/v1", { signal: ac.signal });
      await mClient.setPathCid(
        "pub/v2",
        { cid: set1.cid },
        { expect: null, signal: ac.signal },
      );
      await mClient.setPathCid(
        "pub/v2",
        { cid: set1.cid },
        { expect: set1.cid, signal: ac.signal },
      );
      await mClient.readFileBytes("pub/v2", { signal: ac.signal });
      await mClient.removePath("pub/v2", { signal: ac.signal });

      // uploadDag single block exceeding maxBatchBytes (PAYLOAD_TOO_LARGE)
      const tightClient = clientFor(
        server,
        owner,
        member,
        join(root, "tight-cache"),
      );
      tightClient.limits = {
        maxBlockBytes: 4096,
        maxBatchBytes: 200,
        maxBatchCids: 4,
        maxMutationOps: 2,
      };
      const mediumBlk = await makeRawBlock(randomBytes(300));
      await localStore.put(mediumBlk.cid, mediumBlk.bytes);
      await expect(
        tightClient.uploadDag(localStore, mediumBlk.cid),
      ).rejects.toMatchObject({ status: 413, code: "PAYLOAD_TOO_LARGE" });
    });

    it("covers multi-chunk UnixFS uploadDag, readFileBytes, exportTarget, and publishSource overwrite", async () => {
      const owner = await newIdentity();
      const member = await newIdentity();
      const { root, server } = await startTestHub({
        owner,
        server: {
          limits: {
            maxBlockBytes: 4096,
            maxBatchBytes: 8192,
            maxBatchCids: 8,
            maxMutationOps: 2,
          },
        },
      });
      await approveMember(server, owner, member, join(root, "owner-cache"));
      const plainFile = join(root, "note.txt");
      await writeFile(plainFile, "hello plain file", "utf8");
      const ac = new AbortController();

      // Multi-chunk UnixFS file (>256 KiB) readFileBytes with signal + multi-batch uploadDag + exportTarget root with signal + publishSource overwrite without expect
      const bigStore = new IpfsStore({ dataDir: join(root, "big-file-store") });
      cleanups.push(() => bigStore.close());
      const bigFileBytes = randomBytes(300 * 1024);
      const bigFileCid = await importUnixfsFile(bigStore, bigFileBytes);
      const bigUploadClient = clientFor(
        server,
        owner,
        member,
        join(root, "big-upload-cache"),
      );
      expect(bigUploadClient.swarmId).toBeUndefined();
      // Use a fresh hub with larger maxBlockBytes to test multi-chunk UnixFS + multi-batch uploadDag
      const bigHub = await startTestHub({
        owner,
        server: {
          limits: {
            maxBlockBytes: 512 * 1024,
            maxBatchBytes: 2 * 1024 * 1024,
            maxBatchCids: 2,
          },
        },
      });
      await approveMember(
        bigHub.server,
        owner,
        member,
        join(bigHub.root, "owner-cache"),
      );
      const bigClient = clientFor(
        bigHub.server,
        owner,
        member,
        join(bigHub.root, "m-cache"),
      );
      await bigClient.fetchVerifiedInfo();
      const multiBatch = await bigClient.uploadDag(bigStore, bigFileCid, {
        signal: ac.signal,
      });
      expect(multiBatch.batches).toBeGreaterThanOrEqual(2);
      await bigClient.setPathCid("files/z.bin", { cid: bigFileCid.toString() });
      await bigClient.setPathCid("files/a.bin", { cid: bigFileCid.toString() });
      const lsSorted = await bigClient.ls("files");
      expect(lsSorted.entries.map((e) => e.name)).toEqual(["a.bin", "z.bin"]);
      const readBig = await bigClient.readFileBytes("files/a.bin", {
        signal: ac.signal,
      });
      expect(readBig.byteLength).toBe(bigFileBytes.byteLength);
      const rootExportOut = join(bigHub.root, "root-export");
      const rootExported = await bigClient.exportTarget(
        { path: "" },
        rootExportOut,
        { signal: ac.signal },
      );
      expect(rootExported.directory).toBe(rootExportOut);

      // publishSource overwrite without explicit expect (auto-reads current CID)
      await bigClient.publishSource("docs/over", plainFile);
      const overwriteRes = await bigClient.publishSource(
        "docs/over",
        plainFile,
      );
      expect(overwriteRes.expectedCid).toBeTruthy();

      // fetchVerifiedInfo with non-object limits ("bad")
      const nonObjLimitsClient = clientFor(
        bigHub.server,
        owner,
        member,
        join(bigHub.root, "nonobj-limits"),
        {
          fetchImpl: async (input, init) => {
            const res = await fetch(input, init);
            const u =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            if (new URL(u).pathname === "/v1/info" && res.ok) {
              const info = (await res.json()) as Record<string, unknown>;
              info.limits = "bad";
              return new Response(JSON.stringify(info), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return res;
          },
        },
      );
      await expect(
        nonObjLimitsClient.fetchVerifiedInfo(),
      ).rejects.toMatchObject({ status: 400, code: "INVALID_REQUEST" });
    });

    it("covers hub-cli.ts hub init, hub serve, hub ui, connect, and membership admin human outputs", async () => {
      const cliRoot = await createTempRoot("hub-cli-cov");
      cleanups.push(() => rm(cliRoot, { recursive: true, force: true }));
      const ownerHome = join(cliRoot, "owner-home");
      const ownerState = join(cliRoot, "owner-state");
      const bobHome = join(cliRoot, "bob-home");
      const bobState = join(cliRoot, "bob-state");
      const hubDir = join(cliRoot, "hub-data");
      const ownerEnv: NodeJS.ProcessEnv = {
        HOME: ownerHome,
        USERPROFILE: ownerHome,
      };
      const bobEnv: NodeJS.ProcessEnv = {
        HOME: bobHome,
        USERPROFILE: bobHome,
      };

      const makeIo = (onOut?: (text: string) => void) => {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (t) => {
            out.push(t);
            onOut?.(t);
          },
          err: (t) => err.push(t),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        return { io, out, err };
      };

      const invoke = async (
        args: string[],
        stateDir: string,
        env: NodeJS.ProcessEnv,
      ) => {
        const { io, out, err } = makeIo();
        const code = await runCli(["--state-dir", stateDir, ...args], io, env);
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      // Initialize standalone Hub via @ipab/hub
      const initialized = await initHub({
        hubDir,
        name: "Human Hub",
        ownerIdentity: await identities.accountIdentity(ownerEnv, true),
        maxHistory: 12,
      });

      // Start persistent Hub for remaining CLI checks
      const hub = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        joinCode: "join-2026",
      });
      cleanups.push(() => hub.close());

      // hub ui validation errors
      expect(
        (await invoke(["hub", "ui", "--port", "abc"], ownerState, ownerEnv))
          .code,
      ).toBe(2);
      expect(
        (await invoke(["hub", "ui", "--port", "99999"], ownerState, ownerEnv))
          .code,
      ).toBe(2);
      expect(
        (
          await invoke(
            ["hub", "ui", hub.url, "--hub-url", "http://127.0.0.1:1234"],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).toBe(2);
      expect(
        (
          await invoke(
            ["--swarm", "a", "hub", "ui", "--swarm", "b"],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).toBe(2);
      expect(
        (await invoke(["hub", "ui", "--hub-dir", hubDir], ownerState, ownerEnv))
          .code,
      ).toBe(2);
      expect(
        (
          await invoke(
            ["hub", "ui", "--swarm", "nonexistent"],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).not.toBe(0);
      expect((await invoke(["hub", "ui"], ownerState, ownerEnv)).code).toBe(2);

      // hub ui real launch + graceful SIGINT stop (explicit URL + --hub-dir + --read-only)
      {
        const { io, out } = makeIo((t) => {
          if (t.includes("IPAB Hub Owner UI listening on")) {
            setImmediate(() => {
              process.emit("SIGINT");
            });
          }
        });
        const uiCode = await runCli(
          [
            "--state-dir",
            ownerState,
            "hub",
            "ui",
            hub.url,
            "--owner",
            hub.engine.owner,
            "--hub-dir",
            hubDir,
            "--port",
            "0",
            "--read-only",
          ],
          io,
          ownerEnv,
        );
        expect(uiCode).toBe(0);
        expect(out.join("\n")).toContain("IPAB Hub Owner UI listening on");
      }

      // resolveAdminTarget error branches
      expect(
        (await invoke(["hub", "request", "list"], ownerState, ownerEnv)).code,
      ).toBe(2);
      expect(
        (
          await invoke(
            ["--swarm", "missing", "hub", "request", "list"],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).toBe(1);
      expect(
        (
          await invoke(
            ["hub", "request", "list", "--url", hub.url],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).toBe(2);

      // Direct --url + --owner admin list (empty human output)
      const emptyReqs = await invoke(
        [
          "hub",
          "request",
          "list",
          "--url",
          hub.url,
          "--owner",
          hub.engine.owner,
        ],
        ownerState,
        ownerEnv,
      );
      expect(emptyReqs.code, emptyReqs.err).toBe(0);
      expect(emptyReqs.out).toContain("No pending join requests.");

      // swarm connect (human output, derived default alias, invalid --swarm-id)
      expect(
        (
          await invoke(
            [
              "swarm",
              "connect",
              hub.url,
              "--owner",
              hub.engine.owner,
              "--swarm-id",
              "not-hex",
            ],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).toBe(2);

      const connHuman = await invoke(
        ["swarm", "connect", hub.url, "--owner", hub.engine.owner],
        ownerState,
        ownerEnv,
      );
      expect(connHuman.code, connHuman.err).toBe(0);
      expect(connHuman.out).toContain('Connected to Hub Swarm "Human Hub"');

      // Alias conflict on swarm connect with different owner
      const otherOwner = await newIdentity();
      expect(
        (
          await invoke(
            ["swarm", "connect", hub.url, "--owner", otherOwner.publicKey],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).toBe(1);

      // Set default swarm (human) and launch hub ui via default swarm & --swarm
      const useHuman = await invoke(
        ["swarm", "use", "127-0-0-1"],
        ownerState,
        ownerEnv,
      );
      expect(useHuman.code, useHuman.err).toBe(0);
      expect(useHuman.out).toContain("Saved current Hub swarm:");

      {
        const { io, out } = makeIo((t) => {
          if (t.includes('"url"')) {
            setImmediate(() => {
              process.emit("SIGINT");
            });
          }
        });
        const uiDefaultCode = await runCli(
          ["--state-dir", ownerState, "--json", "hub", "ui", "--port", "0"],
          io,
          ownerEnv,
        );
        expect(uiDefaultCode).toBe(0);
        expect(JSON.parse(out.join("\n"))).toMatchObject({
          writable: true,
          mode: "remote-proxy",
        });
      }

      {
        const { io } = makeIo((t) => {
          if (t.includes("IPAB Hub Owner UI listening on")) {
            setImmediate(() => {
              process.emit("SIGINT");
            });
          }
        });
        const uiSwarmCode = await runCli(
          [
            "--state-dir",
            ownerState,
            "hub",
            "ui",
            "--swarm",
            "127-0-0-1",
            "--port",
            "0",
          ],
          io,
          ownerEnv,
        );
        expect(uiSwarmCode).toBe(0);
      }

      // Bob joins with --code, --note, derived default alias, human output
      expect(
        (
          await invoke(
            [
              "swarm",
              "join",
              hub.url,
              "--owner",
              hub.engine.owner,
              "--swarm-id",
              "INVALID",
            ],
            bobState,
            bobEnv,
          )
        ).code,
      ).toBe(2);

      const joinHuman = await invoke(
        [
          "swarm",
          "join",
          hub.url,
          "--owner",
          hub.engine.owner,
          "--name",
          "Bob",
          "--note",
          "Laptop",
          "--code",
          "join-2026",
        ],
        bobState,
        bobEnv,
      );
      expect(joinHuman.code, joinHuman.err).toBe(0);
      expect(joinHuman.out).toContain("Submitted join request");

      // Alias conflict on swarm join with different owner
      expect(
        (
          await invoke(
            ["swarm", "join", hub.url, "--owner", otherOwner.publicKey],
            bobState,
            bobEnv,
          )
        ).code,
      ).toBe(1);

      // Owner lists requests (human), rejects Bob (human), Bob re-joins, Owner approves with invalid perm -> syntax, then valid --permissions read,write
      const reqHuman = await invoke(
        ["hub", "request", "list"],
        ownerState,
        ownerEnv,
      );
      expect(reqHuman.code, reqHuman.err).toBe(0);
      const firstReqId = reqHuman.out.split("\t")[0]!.trim();

      const rejectHuman = await invoke(
        ["hub", "request", "review", firstReqId, "--reject"],
        ownerState,
        ownerEnv,
      );
      expect(rejectHuman.code, rejectHuman.err).toBe(0);
      expect(rejectHuman.out).toContain(`Rejected request ${firstReqId}`);

      await invoke(
        [
          "swarm",
          "join",
          hub.url,
          "--owner",
          hub.engine.owner,
          "--name",
          "Bob",
          "--code",
          "join-2026",
        ],
        bobState,
        bobEnv,
      );
      const reqHuman2 = await invoke(
        ["hub", "request", "list"],
        ownerState,
        ownerEnv,
      );
      const secondReqId = reqHuman2.out.split("\t")[0]!.trim();

      expect(
        (
          await invoke(
            [
              "hub",
              "request",
              "review",
              secondReqId,
              "--approve",
              "--permissions",
              "bogus",
            ],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).toBe(2);

      const approveHuman = await invoke(
        [
          "hub",
          "request",
          "review",
          secondReqId,
          "--approve",
          "--permissions",
          "read,write",
        ],
        ownerState,
        ownerEnv,
      );
      expect(approveHuman.code, approveHuman.err).toBe(0);
      expect(approveHuman.out).toContain(`Approved request ${secondReqId}`);

      // hub member list / add / remove & hub authority update (human output)
      const memListHuman = await invoke(
        ["hub", "member", "list"],
        ownerState,
        ownerEnv,
      );
      expect(memListHuman.code, memListHuman.err).toBe(0);

      const extraId = await newIdentity();
      const memAddHuman = await invoke(
        ["hub", "member", "add", extraId.publicKey, "--permissions", "read"],
        ownerState,
        ownerEnv,
      );
      expect(memAddHuman.code, memAddHuman.err).toBe(0);
      expect(memAddHuman.out).toContain("Added/updated member");

      const memRmHuman = await invoke(
        ["hub", "member", "remove", extraId.publicKey],
        ownerState,
        ownerEnv,
      );
      expect(memRmHuman.code, memRmHuman.err).toBe(0);
      expect(memRmHuman.out).toContain("Removed member");

      const initHubPubKey = initialized.hubPublicKey;
      const authHuman = await invoke(
        [
          "hub",
          "authority",
          "update",
          "--hub-key",
          initHubPubKey,
          "--hub-key",
          extraId.publicKey,
        ],
        ownerState,
        ownerEnv,
      );
      expect(authHuman.code, authHuman.err).toBe(0);
      expect(authHuman.out).toContain("Updated HubAuthority to epoch");
    });

    it("covers hub-cli.ts swarm fs/publish/get human outputs, error wrapping, and remaining edge cases", async () => {
      const cliRoot = await createTempRoot("hub-cli-fs-cov");
      cleanups.push(() => rm(cliRoot, { recursive: true, force: true }));
      const ownerHome = join(cliRoot, "owner-home");
      const ownerState = join(cliRoot, "owner-state");
      const hubDir = join(cliRoot, "hub-data");
      const ownerEnv: NodeJS.ProcessEnv = {
        HOME: ownerHome,
        USERPROFILE: ownerHome,
      };
      const makeIo = (onOut?: (text: string) => void) => {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (t) => {
            out.push(t);
            onOut?.(t);
          },
          err: (t) => err.push(t),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        return { io, out, err };
      };
      const invoke = async (
        args: string[],
        stateDir: string,
        env: NodeJS.ProcessEnv,
      ) => {
        const { io, out, err } = makeIo();
        const code = await runCli(["--state-dir", stateDir, ...args], io, env);
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      await initHub({
        hubDir,
        name: "Human Hub",
        ownerIdentity: await identities.accountIdentity(ownerEnv, true),
      });
      const hub = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        joinCode: "join-2026",
      });
      cleanups.push(() => hub.close());
      expect(
        (
          await invoke(
            ["swarm", "connect", hub.url, "--owner", hub.engine.owner],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).toBe(0);
      expect(
        (await invoke(["swarm", "use", "127-0-0-1"], ownerState, ownerEnv))
          .code,
      ).toBe(0);

      // Human outputs for swarm operations: status, members, profile (missing --name & valid with --description), fs ls/stat/set/rm, publish (CID & path), get (CID & path), PATH_CONFLICT wrapHubError
      expect(
        (await invoke(["swarm", "status"], ownerState, ownerEnv)).out,
      ).toContain("Mode: hub");
      expect(
        (await invoke(["swarm", "members"], ownerState, ownerEnv)).code,
      ).toBe(0);
      expect(
        (await invoke(["swarm", "profile"], ownerState, ownerEnv)).code,
      ).toBe(2);
      const profHuman = await invoke(
        [
          "--swarm",
          "127-0-0-1",
          "swarm",
          "profile",
          "--name",
          "Owner Name",
          "--description",
          "Lead",
        ],
        ownerState,
        ownerEnv,
      );
      expect(profHuman.code, profHuman.err).toBe(0);
      expect(profHuman.out).toContain('Updated Hub profile "Owner Name"');

      expect((await invoke(["fs", "ls"], ownerState, ownerEnv)).out).toContain(
        "No entries.",
      );

      const cliFile = join(cliRoot, "doc.txt");
      await writeFile(cliFile, "CLI Hub Doc", "utf8");
      const setHuman = await invoke(
        ["fs", "set", "docs/doc.txt", "--source", cliFile],
        ownerState,
        ownerEnv,
      );
      expect(setHuman.code, setHuman.err).toBe(0);
      expect(setHuman.out).toContain("Set docs/doc.txt ->");

      const cidMatch = /->\s+(\S+)/.exec(setHuman.out);
      const docCid = cidMatch![1]!;

      // Unchanged fs set (human) + PATH_CONFLICT (exit code 3 via wrapHubError)
      const setUnchangedHuman = await invoke(
        ["fs", "set", "docs/doc.txt", docCid, "--replace"],
        ownerState,
        ownerEnv,
      );
      expect(setUnchangedHuman.code, setUnchangedHuman.err).toBe(0);
      expect(setUnchangedHuman.out).toContain("Unchanged docs/doc.txt ->");

      const conflictRes = await invoke(
        ["fs", "set", "docs/doc.txt", docCid],
        ownerState,
        ownerEnv,
      );
      expect(conflictRes.code).toBe(3);
      expect(conflictRes.err).toContain("PATH_CONFLICT");

      expect(
        (await invoke(["fs", "ls", "--recursive"], ownerState, ownerEnv)).out,
      ).toContain("docs/doc.txt");
      expect(
        (await invoke(["fs", "stat", "docs"], ownerState, ownerEnv)).out,
      ).toContain("Bundle: no");
      expect(
        (await invoke(["fs", "stat", "docs/doc.txt"], ownerState, ownerEnv))
          .out,
      ).toContain("Bundle: yes");

      const pubByCid = await invoke(
        ["publish", "docs/copy.txt", docCid],
        ownerState,
        ownerEnv,
      );
      expect(pubByCid.code, pubByCid.err).toBe(0);
      expect(pubByCid.out.trim()).toBe(docCid);

      const getByCidOut = join(cliRoot, "get-by-cid");
      const getByCid = await invoke(
        ["get", docCid, "-o", getByCidOut],
        ownerState,
        ownerEnv,
      );
      expect(getByCid.code, getByCid.err).toBe(0);

      const getByPathOut = join(cliRoot, "get-by-path");
      const getByPath = await invoke(
        ["get", "docs/doc.txt", "-o", getByPathOut],
        ownerState,
        ownerEnv,
      );
      expect(getByPath.code, getByPath.err).toBe(0);

      const rmHuman = await invoke(
        ["fs", "rm", "docs/copy.txt", "--expect", docCid],
        ownerState,
        ownerEnv,
      );
      expect(rmHuman.code, rmHuman.err).toBe(0);
      expect(rmHuman.out).toContain("Removed docs/copy.txt");
    });

    it("covers hub-cli.ts pinned alias, authority update without entry, carol join, and hub ui/serve edge cases", async () => {
      const cliRoot = await createTempRoot("hub-cli-edge-cov");
      cleanups.push(() => rm(cliRoot, { recursive: true, force: true }));
      const ownerHome = join(cliRoot, "owner-home");
      const ownerState = join(cliRoot, "owner-state");
      const hubDir = join(cliRoot, "hub-data");
      const ownerEnv: NodeJS.ProcessEnv = {
        HOME: ownerHome,
        USERPROFILE: ownerHome,
      };
      const makeIo = (onOut?: (text: string) => void) => {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (t) => {
            out.push(t);
            onOut?.(t);
          },
          err: (t) => err.push(t),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        return { io, out, err };
      };
      const invoke = async (
        args: string[],
        stateDir: string,
        env: NodeJS.ProcessEnv,
      ) => {
        const { io, out, err } = makeIo();
        const code = await runCli(["--state-dir", stateDir, ...args], io, env);
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      const initialized = await initHub({
        hubDir,
        name: "Human Hub",
        ownerIdentity: await identities.accountIdentity(ownerEnv, true),
      });
      const initHubPubKey = initialized.hubPublicKey;
      const hub = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
        joinCode: "join-2026",
      });
      cleanups.push(() => hub.close());
      expect(
        (
          await invoke(
            ["swarm", "connect", hub.url, "--owner", hub.engine.owner],
            ownerState,
            ownerEnv,
          )
        ).code,
      ).toBe(0);
      expect(
        (await invoke(["swarm", "use", "127-0-0-1"], ownerState, ownerEnv))
          .code,
      ).toBe(0);

      const cliFile = join(cliRoot, "doc.txt");
      await writeFile(cliFile, "CLI Hub Doc", "utf8");
      const setHuman = await invoke(
        ["fs", "set", "docs/doc.txt", "--source", cliFile],
        ownerState,
        ownerEnv,
      );
      expect(setHuman.code, setHuman.err).toBe(0);
      const docCid = /->\s+(\S+)/.exec(setHuman.out)![1]!;

      const connPinned = await invoke(
        [
          "swarm",
          "connect",
          hub.url,
          "--owner",
          hub.engine.owner,
          "--swarm-id",
          hub.engine.swarmId,
          "--alias",
          "pinned-alias",
        ],
        ownerState,
        ownerEnv,
      );
      expect(connPinned.code, connPinned.err).toBe(0);

      // Additional hub-cli branches: root stat, publish with ipab:// name + --expect, get without -o, hub request review 404 wrapHubError, hub authority update without entry (--url + --owner) & empty keys, swarm join with valid --swarm-id
      expect(
        (await invoke(["fs", "stat", "/"], ownerState, ownerEnv)).out,
      ).toContain("Path: /");
      const pinnedEntry = (await getHubSwarm(ownerState, "pinned-alias"))!;
      const pubNamedCode = await runHubSwarmOperation(
        {
          flags: { json: false },
          path: "publish",
          positional: ["ipab://pinned-alias/docs/named", docCid],
          options: {},
        },
        pinnedEntry,
        ownerState,
        makeIo().io,
        ownerEnv,
      );
      expect(pubNamedCode).toBe(0);

      const pubExpect = await invoke(
        ["publish", "docs/named", docCid, "--expect", docCid],
        ownerState,
        ownerEnv,
      );
      expect(pubExpect.code, pubExpect.err).toBe(0);

      const getAutoTemp = await invoke(
        ["get", "ipab://pinned-alias/docs/named"],
        ownerState,
        ownerEnv,
      );
      expect(getAutoTemp.code, getAutoTemp.err).toBe(0);
      cleanups.push(() =>
        rm(getAutoTemp.out.trim(), { recursive: true, force: true }),
      );

      // Non-409 HubError wrapped as exit code 1
      const reqNotFound = await invoke(
        ["hub", "request", "review", "nonexistent-req-id", "--reject"],
        ownerState,
        ownerEnv,
      );
      expect(reqNotFound.code).toBe(1);
      expect(reqNotFound.err).toContain("REQUEST_NOT_FOUND");

      // hub authority update with --url + --owner (no target.entry) and empty keys via runHubCommand
      const authNoEntry = await invoke(
        [
          "hub",
          "authority",
          "update",
          "--url",
          hub.url,
          "--owner",
          hub.engine.owner,
          initHubPubKey,
        ],
        ownerState,
        ownerEnv,
      );
      expect(authNoEntry.code, authNoEntry.err).toBe(0);

      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "hub authority update",
            positional: [],
            options: { url: hub.url, owner: hub.engine.owner },
            hubKeys: [],
          },
          ownerState,
          makeIo().io,
          ownerEnv,
        ),
      ).rejects.toThrow(/requires at least one Hub public key/);

      // swarm join with valid --swarm-id
      const carolHome = join(cliRoot, "carol-home");
      const carolState = join(cliRoot, "carol-state");
      const carolEnv: NodeJS.ProcessEnv = {
        HOME: carolHome,
        USERPROFILE: carolHome,
      };
      const carolJoin = await invoke(
        [
          "swarm",
          "join",
          hub.url,
          "--owner",
          hub.engine.owner,
          "--swarm-id",
          hub.engine.swarmId,
          "--code",
          "join-2026",
          "--alias",
          "carol-hub",
        ],
        carolState,
        carolEnv,
      );
      expect(carolJoin.code, carolJoin.err).toBe(0);

      // hub ui with explicit URL without --owner (falls back to hubDirMeta.owner, then identity.publicKey)
      for (const extraArgs of [["--hub-dir", hubDir], []]) {
        const { io } = makeIo((t) => {
          if (t.includes("IPAB Hub Owner UI listening on")) {
            setImmediate(() => {
              process.emit("SIGINT");
            });
          }
        });
        const code = await runCli(
          [
            "--state-dir",
            ownerState,
            "hub",
            "ui",
            hub.url,
            ...extraArgs,
            "--port",
            "0",
          ],
          io,
          ownerEnv,
        );
        expect(code).toBe(0);
      }

      // Unknown runHubCommand & unsupported runHubSwarmOperation
      const ownerEntry = (await getHubSwarm(ownerState, "127-0-0-1"))!;
      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "hub bogus",
            positional: [],
            options: {},
          },
          ownerState,
          makeIo().io,
          ownerEnv,
        ),
      ).rejects.toThrow(/Unknown Hub command/);

      await expect(
        runHubSwarmOperation(
          {
            flags: { json: false },
            path: "swarm unsupported",
            positional: [],
            options: {},
          },
          ownerEntry,
          ownerState,
          makeIo().io,
          ownerEnv,
        ),
      ).rejects.toThrow(/not supported on Hub Swarms/);

      const rmSwarmHuman = await invoke(
        ["swarm", "remove", "127-0-0-1"],
        ownerState,
        ownerEnv,
      );
      expect(rmSwarmHuman.code, rmSwarmHuman.err).toBe(0);
      expect(rmSwarmHuman.out).toContain("Removed Hub Swarm registration");

      // hub ui against unreachable loopback port (startup snapshot fails gracefully, emits without swarmId)
      {
        const { io, out } = makeIo((t) => {
          if (t.includes("IPAB Hub Owner UI listening on")) {
            setImmediate(() => {
              process.emit("SIGINT");
            });
          }
        });
        const unreachUiCode = await runCli(
          [
            "--state-dir",
            ownerState,
            "hub",
            "ui",
            "--hub-url",
            "http://127.0.0.1:1",
            "--owner",
            hub.engine.owner,
            "--port",
            "0",
          ],
          io,
          ownerEnv,
        );
        expect(unreachUiCode).toBe(0);
        expect(out.join("\n")).toContain("IPAB Hub Owner UI listening on");
      }
    });
  },
);
