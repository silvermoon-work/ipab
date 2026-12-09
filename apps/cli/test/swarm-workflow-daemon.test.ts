import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { mkdir, readFile, writeFile, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type * as TimersModule from "node:timers/promises";
import * as dagCbor from "@ipld/dag-cbor";
import { basename, join } from "node:path";
import type * as Sqlite from "node:sqlite";
import { IpfsStore } from "@ipab/ipfs-store";
import { encodeSchema } from "@ipab/bundle";
import type { DaemonStatusSnapshot } from "../src/daemon-ui.js";
import { appSchema } from "../src/app-definition.js";
import {
  generateKeyPair,
  signEd25519,
  importPrivateKeyPkcs8,
  type KeyPair,
} from "@ipab/bundle/pointer/crypto";
import {
  uniqueId,
  uniqueResourceId,
  valueCid,
  ScopeClient,
  issueScopeCertificate,
  type Variable,
} from "@ipab/bundle/pointer/scope";
import type * as IdentityModule from "../src/identity.js";
import type * as KuboModule from "../src/kubo.js";
import type * as ProviderModule from "../src/content-provider.js";
import type * as StateModule from "../src/state.js";
import type { Identity } from "../src/identity.js";
import { type KuboNode } from "../src/kubo.js";
import { State } from "../src/state.js";
import {
  encryptionIdentity,
  sealApproval,
  sealApprovalV2,
} from "../src/swarm-envelope.js";
import {
  approveMembership,
  grantPivotAuthority,
  handlePivotReceiptRequest,
  createSwarm,
  swarmDaemon,
  jsonBundle,
  publish,
  removeMember,
  requestMembership,
  resolveReference,
  formatNameReference,
  swarmHeader,
  sharedSwarmStatus,
  setSwarmAssociation,
  removeSwarmAssociation,
  swarmSkills,
  setSwarmSkill,
  removeSwarmSkill,
  syncSwarmTypeSkills,
  syncSwarmTemplates,
  syncSwarmRegistry,
  updateProfile,
  swarmMembers,
  inspectSwarmStatus,
  type SwarmContext,
  type Organization,
} from "../src/swarm.js";
import { type NetworkingSnapshot } from "../src/swarm-observations.js";

import { object } from "../src/errors.js";
import * as pivotService from "../src/pivot-service.js";

import { CID } from "multiformats/cid";
import { CarBlockIterator } from "@ipld/car/iterator";
import { contentCar } from "../src/content-provider.js";
import * as pivotRpc from "../src/pivot-rpc.js";
import * as kubo from "../src/kubo.js";
import {
  handlePivotReplicateRequest,
  pivotStatus,
  replicateSwarm,
} from "../src/swarm.js";
import { sha256 } from "multiformats/hashes/sha2";
import type * as pinModule from "../src/pins.js";

import type { WorkflowPorts } from "./swarm-workflow-mocks.js";
import {
  createWorkflowHarness,
  localName,
  type FailHandler,
  type Resource,
} from "./swarm-workflow-harness.js";

const ports: WorkflowPorts = vi.hoisted(() => ({
  resetStates: () => {},
  identities: new Map<string, Identity>(),
  nodes: new Map<string, { node: KuboNode; key: KeyPair }>(),
  provide: vi.fn<typeof ProviderModule.provideContent>(),
  prepare: vi.fn<(state: string) => Promise<KuboNode>>(),
  start: vi.fn<typeof KuboModule.startNode>(),
  probe: vi.fn<typeof KuboModule.probePeer>(),
  connections: vi.fn<typeof KuboModule.nodeConnections>(),
}));
const daemonKuboMocks = vi.hoisted(() => ({
  nodeReady: vi.fn<typeof KuboModule.nodeReady>(() => Promise.resolve(true)),
  p2pListen: vi.fn<typeof KuboModule.p2pListen>(() => Promise.resolve(false)),
  p2pClose: vi.fn<typeof KuboModule.p2pClose>(() => Promise.resolve()),
}));
vi.mock("../src/identity.js", async () => ({
  ...(await vi.importActual<typeof IdentityModule>("../src/identity.js")),
  accountIdentity: (env: NodeJS.ProcessEnv) => {
    const identity = ports.identities.get(env.HOME ?? "");
    return identity
      ? Promise.resolve(identity)
      : Promise.reject(new Error("missing identity"));
  },
  protectedPath: async (path: string) => {
    await lstat(path);
  },
  secureNew: () => Promise.resolve(),
}));
vi.mock("../src/kubo.js", async () => ({
  ...(await vi.importActual<typeof KuboModule>("../src/kubo.js")),
  prepareNode: (state: string) => {
    void ports.prepare(state);
    return Promise.resolve(ports.nodes.get(state)!.node);
  },
  startNode: ports.start,
  probePeer: ports.probe,
  nodeConnections: ports.connections,
  nodeReady: daemonKuboMocks.nodeReady,
  p2pListen: daemonKuboMocks.p2pListen,
  p2pClose: daemonKuboMocks.p2pClose,
  pinAdd: vi.fn(() => Promise.resolve()),
  pinRm: vi.fn(() => Promise.resolve()),
  peerProof: (node: KuboNode, message: string) => {
    const record = [...ports.nodes.values()].find(
      (record) => record.node === node,
    )!;
    return signEd25519(record.key.privateKey, message).then((signature) => ({
      publicKey: record.key.publicRaw,
      signature,
    }));
  },
}));
vi.mock("../src/content-provider.js", async () => ({
  ...(await vi.importActual<typeof ProviderModule>(
    "../src/content-provider.js",
  )),
  provideContent: ports.provide,
  provideShallowContent: (
    store: IpfsStore,
    options: Parameters<typeof ProviderModule.provideShallowContent>[1],
  ) =>
    ports.provide(
      store,
      [...new Set([...options.directBlocks, ...options.recursiveRoots])],
      options.endpoint,
      options.fetcher,
      options.authorizationToken,
      [
        ...new Set([
          ...(options.retainedDirect ?? options.directBlocks),
          ...(options.retainedRecursive ?? options.recursiveRoots),
        ]),
      ],
    ),
}));
vi.mock("../src/pins.js", async (importOriginal) => ({
  ...(await importOriginal<typeof pinModule>()),
  pinCid: vi.fn(() => Promise.resolve()),
}));
vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof TimersModule>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});
vi.mock("node:sqlite", async (importOriginal) => {
  const { DatabaseSync } = await importOriginal<typeof Sqlite>();
  return {
    DatabaseSync: class extends DatabaseSync {
      constructor(path: string) {
        super(basename(path) === "operation.sqlite" ? ":memory:" : path);
      }
    },
  };
});
vi.mock("../src/state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof StateModule>()),
  State: (await import("./swarm-workflow-mocks.js")).createMockStateClass(
    ports,
  ),
}));

describe(
  "swarm workflow: pivot, daemon, and config scaling",
  { tags: ["mock"] },
  () => {
    const harness = createWorkflowHarness(ports);
    const { snapshotNames, saved, request, joined, config, changeConfig } =
      harness;
    let root: string,
      store: IpfsStore,
      owner: SwarmContext,
      member: SwarmContext,
      url: string,
      configId: string;
    let variables: Map<string, Resource>;
    let fail: FailHandler | undefined;
    let scopeOwner: string;

    beforeAll(async () => {
      await harness.init();
    });

    beforeEach(async () => {
      fail = undefined;
      daemonKuboMocks.nodeReady.mockReset();
      daemonKuboMocks.nodeReady.mockResolvedValue(true);
      daemonKuboMocks.p2pListen.mockReset();
      daemonKuboMocks.p2pListen.mockResolvedValue(false);
      daemonKuboMocks.p2pClose.mockReset();
      daemonKuboMocks.p2pClose.mockResolvedValue(undefined);
      ({ root, store, owner, member, url, configId, variables } =
        await harness.reset({
          getFail: () => fail,
          getScopeOwner: () => scopeOwner,
          setScopeOwner: (value) => {
            scopeOwner = value;
          },
        }));
    });

    afterEach(async () => {
      await harness.cleanup();
    });

    it("authenticates ordinary holders, rejects stale HEADs, and replicates idempotently without writing HEAD", async () => {
      await joined();
      await updateProfile(owner, url, { pivot: true });
      const organization = config().value as unknown as Organization;
      const head = variables.get(organization.headId)!;
      const original = head.cid;
      const headCid = (head.value as { root: string }).root;
      const identity = ports.identities.get("member")!;
      const c = new URL(url);
      const input = {
        service: c.origin,
        scopeId: organization.scopeId,
        headId: organization.headId,
        epoch: organization.epoch,
        headCid,
        member: identity.publicKey,
      };
      const request = await pivotRpc.signPivotReplicateRequest(
        input,
        identity.privateKey,
      );
      const signal = AbortSignal.timeout(10_000);
      let pinned = false;
      vi.spyOn(kubo, "isRecursivelyPinned").mockImplementation(() =>
        Promise.resolve(pinned),
      );
      const pin = vi
        .spyOn(pivotService, "pinPublication")
        .mockImplementation(() => {
          pinned = true;
          return Promise.resolve();
        });
      expect(await pivotStatus(owner, url, signal)).toMatchObject({
        ready: false,
        headCid: null,
      });
      await expect(
        handlePivotReplicateRequest(
          owner,
          url,
          {
            ...request,
            signature: "A".repeat(86),
          },
          signal,
        ),
      ).rejects.toThrow("signature");
      const otherCid = await jsonBundle(
        store,
        { contentType: "application/json" },
        {},
      );
      const stale = await pivotRpc.signPivotReplicateRequest(
        { ...input, headCid: otherCid },
        identity.privateKey,
      );
      await expect(
        handlePivotReplicateRequest(owner, url, stale, signal),
      ).rejects.toThrow("current verified HEAD");
      const outsider = await generateKeyPair();
      const unauthorized = await pivotRpc.signPivotReplicateRequest(
        { ...input, member: outsider.publicRaw },
        outsider.privatePkcs8,
      );
      await expect(
        handlePivotReplicateRequest(owner, url, unauthorized, signal),
      ).rejects.toThrow("approved Swarm member");
      expect(pin).not.toHaveBeenCalled();
      await expect(
        handlePivotReplicateRequest(owner, url, request, signal),
      ).resolves.toEqual({ ready: true, headCid });
      expect(await pivotStatus(owner, url, signal)).toMatchObject({
        ready: true,
        headCid,
        indexedHeadCid: headCid,
      });
      await handlePivotReplicateRequest(owner, url, request, signal);
      expect(pin).toHaveBeenCalledOnce();
      expect(head.cid).toBe(original);
      expect(owner.state!.searchIndexState(url)?.headCid).toBe(headCid);
    });

    it("keeps a failed replication unready and unindexed, and allows a complete retry", async () => {
      await joined();
      const organization = config().value as unknown as Organization;
      const headCid = (
        variables.get(organization.headId)!.value as { root: string }
      ).root;
      const identity = ports.identities.get("member")!;
      const request = await pivotRpc.signPivotReplicateRequest(
        {
          service: new URL(url).origin,
          scopeId: organization.scopeId,
          headId: organization.headId,
          epoch: organization.epoch,
          headCid,
          member: identity.publicKey,
        },
        identity.privateKey,
      );
      const signal = AbortSignal.timeout(10_000);
      vi.spyOn(kubo, "isRecursivelyPinned").mockResolvedValue(false);
      const pin = vi
        .spyOn(pivotService, "pinPublication")
        .mockRejectedValueOnce(new Error("Source disconnected"))
        .mockResolvedValue();
      await expect(
        handlePivotReplicateRequest(owner, url, request, signal),
      ).rejects.toThrow("Source disconnected");
      expect(owner.state!.searchIndexState(url)).toBeNull();
      expect(await pivotStatus(owner, url, signal)).toMatchObject({
        ready: false,
        headCid: null,
        indexedHeadCid: null,
        syncError: "Source disconnected",
      });
      await expect(
        handlePivotReplicateRequest(owner, url, request, signal),
      ).resolves.toEqual({ ready: true, headCid });
      expect(pin).toHaveBeenCalledTimes(2);
      expect(owner.state!.searchIndexState(url)?.headCid).toBe(headCid);
    });

    it("automatically lights a Pivot from a non-Pivot owner with no published source address", async () => {
      await joined("pivot");
      const organization = config().value as unknown as Organization;
      const target = organization.members[1]!;
      const headCid = (
        variables.get(organization.headId)!.value as { root: string }
      ).root;
      await updateProfile(member, url, {
        pivot: true,
        addresses: [`/ip4/8.8.8.8/tcp/4001/p2p/${target.peerId}`],
      });
      const local = new IpfsStore({
        dataDir: join(root, "auto-replication-store"),
      });
      const car = await contentCar(store, [headCid]);
      const blocks = await CarBlockIterator.fromIterable(
        (async function* () {
          yield await Promise.resolve(car);
        })(),
      );
      for await (const block of blocks) await local.put(block.cid, block.bytes);
      owner.store = local;
      const read = await daemonObservation();
      ports.probe.mockResolvedValue(true);
      const rpc = vi
        .spyOn(pivotRpc, "pivotReadinessOverP2p")
        .mockResolvedValueOnce({
          v: 1,
          ready: false,
          headCid: null,
          indexedHeadCid: null,
          syncError: "Missing blocks",
        })
        .mockResolvedValueOnce({ ready: true, headCid });
      const controller = new AbortController();
      vi.mocked(delay).mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(controller.signal.reason as Error);
      });
      try {
        await expect(
          swarmDaemon(owner, controller.signal),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(rpc).toHaveBeenCalledTimes(2);
        const request = rpc.mock.calls[1]![1]!;
        expect(request).toMatchObject({ headCid, member: organization.owner });
        await pivotRpc.verifyPivotReplicateRequest(request);
        expect(ports.provide).toHaveBeenCalled();
        expect((await read()).readiness?.[target.peerId]?.status).toMatchObject(
          { ready: true, headCid },
        );
        rpc.mockReset().mockResolvedValue({
          v: 1,
          ready: true,
          headCid,
          indexedHeadCid: headCid,
          syncError: null,
        });
        await expect(
          replicateSwarm(owner, url, undefined, { pivot: "missing" }),
        ).rejects.toThrow("not a declared remote Pivot");
        const selected = await replicateSwarm(owner, url, undefined, {
          pivot: target.publicKey,
        });
        expect(selected.results).toEqual([
          { peerId: target.peerId, status: "ready" },
        ]);
        expect(rpc).toHaveBeenCalledOnce();
        const diagnostic = vi.fn<(text: string) => void>();
        rpc.mockReset().mockRejectedValue(new Error("Pivot unreachable"));
        await replicateSwarm({ ...owner, diagnostic }, url, undefined, {
          automatic: true,
        });
        expect(diagnostic).not.toHaveBeenCalled();
        const empty = new IpfsStore({
          dataDir: join(root, "incomplete-holder"),
        });
        try {
          rpc.mockReset().mockResolvedValue({
            v: 1,
            ready: false,
            headCid: null,
            indexedHeadCid: null,
            syncError: null,
          });
          await replicateSwarm({ ...owner, store: empty }, url, undefined, {
            automatic: true,
          });
          expect(rpc).toHaveBeenCalledOnce();
          expect(rpc.mock.calls[0]![1]).toBeUndefined();
        } finally {
          await empty.close();
        }
      } finally {
        await local.close();
      }
    });

    it("retains the bound Pivot node for status and replicate handlers after lazy reads clear scoped.node", async () => {
      await updateProfile(owner, url, { pivot: true });
      await daemonObservation();
      const organization = config().value as unknown as Organization;
      const identity = ports.identities.get("owner")!;
      const headCid = (
        variables.get(organization.headId)!.value as { root: string }
      ).root;
      const request = await pivotRpc.signPivotReplicateRequest(
        {
          service: new URL(url).origin,
          scopeId: organization.scopeId,
          headId: organization.headId,
          epoch: organization.epoch,
          headCid,
          member: identity.publicKey,
        },
        identity.privateKey,
      );
      const mount = vi
        .spyOn(pivotRpc, "mountPivotServer")
        .mockImplementation(() =>
          Promise.resolve({
            port: 12345,
            address: "/ip4/127.0.0.1/tcp/12345",
            listening: true,
            close: () => Promise.resolve(),
          }),
        );
      vi.spyOn(pivotRpc, "ensurePivotListener").mockResolvedValue(false);
      vi.spyOn(pivotService, "pinPublication").mockRejectedValue(
        new Error("Missing content"),
      );
      vi.spyOn(kubo, "isRecursivelyPinned").mockResolvedValue(false);
      const controller = new AbortController();
      vi.mocked(delay).mockImplementationOnce(() => {
        controller.abort();
        return Promise.reject(controller.signal.reason as Error);
      });
      await expect(
        swarmDaemon(owner, controller.signal, async (scoped) => {
          delete scoped.node;
          const handlers = mount.mock.calls.at(-1)![1];
          expect(await handlers.status!(controller.signal)).toMatchObject({
            ready: false,
            headCid: null,
          });
          await expect(
            handlers.replicate!(request, controller.signal),
          ).rejects.toThrow("Missing content");
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(mount).toHaveBeenCalledOnce();
    });

    it("persists connections even when Pivot synchronization times out", async () => {
      await updateProfile(owner, url, { pivot: true });
      const read = await daemonObservation();
      const controller = new AbortController();
      const peers = [
        {
          peerId: owner.node!.peerId,
          address: "/ip4/8.8.8.8/tcp/4001",
          transport: "direct" as const,
        },
      ];
      ports.connections.mockResolvedValue(peers);
      vi.spyOn(pivotService, "pinPublication").mockRejectedValue(
        new Error("Content acquisition timed out"),
      );
      vi.spyOn(kubo, "isRecursivelyPinned").mockResolvedValue(false);
      vi.spyOn(pivotRpc, "mountPivotServer").mockResolvedValue({
        port: 12345,
        address: "/ip4/127.0.0.1/tcp/12345",
        listening: true,
        close: () => Promise.resolve(),
      });
      let observed: NetworkingSnapshot | undefined;
      vi.mocked(delay).mockImplementationOnce(async () => {
        observed = await read();
        controller.abort();
        controller.signal.throwIfAborted();
      });
      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        { name: "AbortError" },
      );
      expect(observed!.connections).toMatchObject({
        error: null,
        peers,
      });
      expect(typeof observed!.connections!.observedAt).toBe("number");
      expect(observed!.error).toContain("Content acquisition timed out");
    });

    it("refuses publication without any Pivot instead of silently degrading to a local-only pin", async () => {
      delete owner.confirmPublication;
      const organization = config().value as unknown as Organization;
      const head = variables.get(organization.headId)!;
      const original = head.cid;
      const payload = await jsonBundle(
        store,
        { contentType: "application/json" },
        { message: "no replica" },
      );
      const attempt = publish(owner, payload, {
        swarm: url,
        name: "unreplicated",
      });
      await expect(attempt).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED" });
      await expect(attempt).rejects.toThrow("No Pivot nodes");
      expect(head.cid).toBe(original);
    });

    it.each([false, true])(
      "uses a locally validated receipt for an Owner/Pivot with ordinary member=%s",
      async (withMember) => {
        delete owner.confirmPublication;
        if (withMember) await joined();
        await updateProfile(owner, url, { pivot: true });
        const pin = vi
          .spyOn(pivotService, "pinPublication")
          .mockResolvedValue();
        const organization = config().value as unknown as Organization;
        const head = variables.get(organization.headId)!;
        const original = head.cid;
        let putSubject: string | null = null;
        fail = (request) => {
          if (
            request.method === "PUT" &&
            new URL(request.url).pathname.endsWith(`/${organization.headId}`)
          ) {
            expect(pin).toHaveBeenCalled();
            putSubject = request.headers.get("x-ipab-subject");
          }
          return undefined;
        };
        const payload = await jsonBundle(
          store,
          { contentType: "application/json" },
          { message: "solo-self-pivot" },
        );
        await publish(owner, payload, { swarm: url, name: "solo" });
        expect(pin).toHaveBeenCalledOnce();
        expect(putSubject).toBe(organization.owner);
        expect(head.cid).not.toBe(original);
        expect(
          (
            await resolveReference(
              owner,
              formatNameReference(url, "solo"),
              url,
              (value) => value,
            )
          ).cid,
        ).toBe(payload);
        if (withMember) {
          const ordinary = await saved(member);
          expect(
            (ordinary.secret as { certificate: { body: { write: string[] } } })
              .certificate.body.write,
          ).toEqual([organization.members[1]!.profileId]);
        }
      },
    );

    it("does not wait for an offline authorized Pivot when the publisher is an Owner/Pivot", async () => {
      delete owner.confirmPublication;
      await joined("pivot");
      await updateProfile(owner, url, { pivot: true });
      await updateProfile(member, url, { pivot: true });
      const rpc = vi.fn<NonNullable<SwarmContext["requestPivotReceipt"]>>(() =>
        Promise.reject(new Error("fetch failed")),
      );
      owner.requestPivotReceipt = rpc;
      vi.spyOn(pivotService, "pinPublication").mockResolvedValue();
      const organization = config().value as unknown as Organization;
      const head = variables.get(organization.headId)!;
      const original = head.cid;
      const payload = await jsonBundle(
        store,
        { contentType: "application/json" },
        { message: "offline-peer" },
      );
      await publish(owner, payload, { swarm: url, name: "available" });
      expect(head.cid).not.toBe(original);
      expect(rpc).not.toHaveBeenCalled();
    });

    it("refuses self-Pivot receipts with an invalid member signature or a non-Swarm root", async () => {
      delete owner.confirmPublication;
      await joined();
      await updateProfile(owner, url, { pivot: true });
      const pin = vi.spyOn(pivotService, "pinPublication").mockResolvedValue();
      const organization = config().value as unknown as Organization;
      const head = variables.get(organization.headId)!;
      const original = head.cid;
      const payload = await jsonBundle(
        store,
        { contentType: "application/json" },
        { message: "not-a-swarm-root" },
      );
      const identity = ports.identities.get("owner")!;
      const request = await pivotRpc.signPivotReceiptRequest(
        {
          service: "https://scope.example",
          scopeId: organization.scopeId,
          headId: organization.headId,
          epoch: organization.epoch,
          root: payload,
          ifCid: head.cid,
          idempotencyKey: uniqueId(),
          member: identity.publicKey,
          addresses: [],
        },
        identity.privateKey,
      );
      await expect(
        handlePivotReceiptRequest(
          owner,
          url,
          { ...request, signature: "A".repeat(86) },
          new AbortController().signal,
        ),
      ).rejects.toThrow("Invalid member signature");
      await expect(
        handlePivotReceiptRequest(
          owner,
          url,
          request,
          new AbortController().signal,
        ),
      ).rejects.toThrow();
      expect(pin).not.toHaveBeenCalled();
      expect(head.cid).toBe(original);
    });

    it("keeps HEAD unchanged when local Pivot pinning fails and recomputes after HEAD CAS contention", async () => {
      delete owner.confirmPublication;
      await joined();
      await updateProfile(owner, url, { pivot: true });
      const pin = vi.spyOn(pivotService, "pinPublication");
      pin.mockRejectedValueOnce(new Error("disk full"));
      const organization = config().value as unknown as Organization;
      const head = variables.get(organization.headId)!;
      const original = head.cid;
      const payload = await jsonBundle(
        store,
        { contentType: "application/json" },
        { message: "self-pivot-cas" },
      );
      await expect(
        publish(owner, payload, { swarm: url, name: "contended" }),
      ).rejects.toThrow("disk full");
      expect(head.cid).toBe(original);
      pin.mockResolvedValue();
      let writes = 0;
      const signatures: string[] = [];
      fail = (request) => {
        if (
          request.method === "PUT" &&
          new URL(request.url).pathname.endsWith(`/${organization.headId}`)
        ) {
          signatures.push(request.headers.get("authorization")!);
          if (++writes === 1)
            return Response.json(
              { error: { code: "cas_conflict", message: "changed" } },
              { status: 412 },
            );
        }
        return undefined;
      };
      await publish(owner, payload, { swarm: url, name: "contended" });
      expect(writes).toBe(2);
      expect(new Set(signatures).size).toBe(2);
      expect(pin).toHaveBeenCalledTimes(3);
      expect(head.cid).not.toBe(original);
    });

    it("scopes ordinary member certificates to profile-only, grants Pivot HEAD authority, and submits HEAD via Pivot-signed receipt", async () => {
      delete owner.confirmPublication;
      await joined();
      const organization = config().value as unknown as Organization;
      const ownerMember = organization.members[0]!;
      const pivotMember = organization.members[1]!;
      // Ordinary approval must not grant HEAD write access.
      const savedMember = await saved(member);
      const initialCert = (
        savedMember.secret as { certificate: { body: { write: string[] } } }
      ).certificate;
      expect(initialCert.body.write).toEqual([pivotMember.profileId]);
      await updateProfile(member, url, { pivot: true });
      const pin = vi.spyOn(pivotService, "pinPublication").mockResolvedValue();
      const payload = await jsonBundle(
        store,
        { contentType: "application/json" },
        { message: "receipt-verified" },
      );
      // Before Owner grants Pivot authority, Pivot refuses to sign HEAD receipts.
      owner.requestPivotReceipt = (_pivot, request, signal) =>
        handlePivotReceiptRequest(member, url, request, signal);
      await expect(
        publish(owner, payload, { swarm: url, name: "before-grant" }),
      ).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED" });
      delete member.confirmPublication;
      await expect(
        publish(member, payload, { swarm: url, name: "unauthorized-self" }),
      ).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED" });
      expect(pin).not.toHaveBeenCalled();

      // Owner explicitly grants Pivot HEAD receipt authority without rotating epoch.
      const granted = await grantPivotAuthority(
        owner,
        url,
        pivotMember.publicKey,
      );
      expect(granted).toEqual({
        configUrl: url,
        member: pivotMember.publicKey,
        headId: organization.headId,
      });
      expect((config().value as unknown as Organization).epoch).toBe(
        organization.epoch,
      );

      const previous = variables.get(organization.headId)!.cid;
      let putSubject: string | null = null;
      let putHasCert = false;
      fail = (request) => {
        const id = new URL(request.url).pathname.split("/").at(-1);
        if (id === organization.headId && request.method === "PUT") {
          putSubject = request.headers.get("x-ipab-subject");
          putHasCert = request.headers.has("x-ipab-certificate");
        }
        return undefined;
      };
      await publish(owner, payload, { swarm: url, name: "stored" });
      expect(pin).toHaveBeenCalledOnce();
      expect(variables.get(organization.headId)!.cid).not.toBe(previous);
      expect(putSubject).toBe(pivotMember.publicKey);
      expect(putHasCert).toBe(true);
      const latest = await swarmHeader(owner, url, true);
      expect(latest.snapshot.stateBundle?.unixfsRoot?.version).toBe(7);
      expect(
        (
          await resolveReference(
            owner,
            formatNameReference(url, "stored"),
            url,
            (value) => value,
          )
        ).cid,
      ).toBe(payload);
      expect(ownerMember.publicKey).toBeTruthy();
    });

    it("rejects failed pins and spoofed writers, but allows an authorized member Pivot to sign its own write", async () => {
      delete member.confirmPublication;
      delete owner.confirmPublication;
      await joined();
      const organization = config().value as unknown as Organization;
      const pivotMember = organization.members[1]!;
      await updateProfile(member, url, { pivot: true });
      await grantPivotAuthority(owner, url, pivotMember.publicKey);
      const head = variables.get(organization.headId)!;
      const original = head.cid;

      // 1. Pivot fails to pin -> refuses to sign receipt, HEAD stays unchanged.
      vi.spyOn(pivotService, "pinPublication").mockRejectedValueOnce(
        new Error("disk full"),
      );
      owner.requestPivotReceipt = (_pivot, request, signal) =>
        handlePivotReceiptRequest(member, url, request, signal);
      const payload = await jsonBundle(
        store,
        { contentType: "application/json" },
        { message: "unconfirmed" },
      );
      await expect(
        publish(owner, payload, { swarm: url, name: "unconfirmed" }),
      ).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED" });
      expect(head.cid).toBe(original);

      // 2. Spoofed writer in publication DAG-CBOR is rejected by Pivot.
      const stateCid = (await swarmHeader(owner, url, true)).stateCid;
      const spoofedBytes = dagCbor.encode({
        v: 1,
        state: CID.parse(stateCid),
        writer: pivotMember.publicKey,
      });
      const spoofedCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(spoofedBytes),
      );
      await store.put(spoofedCid, spoofedBytes);
      const ownerIdentity = ports.identities.get("owner")!;
      const { signPivotReceiptRequest } = await import("../src/pivot-rpc.js");
      const spoofedRequest = await signPivotReceiptRequest(
        {
          service: "https://scope.example",
          scopeId: organization.scopeId,
          headId: organization.headId,
          epoch: organization.epoch,
          root: spoofedCid.toString(),
          ifCid: head.cid,
          idempotencyKey: uniqueId(),
          member: ownerIdentity.publicKey,
          addresses: [],
        },
        ownerIdentity.privateKey,
      );
      await expect(
        handlePivotReceiptRequest(
          member,
          url,
          spoofedRequest,
          new AbortController().signal,
        ),
      ).rejects.toThrow("writer does not match");

      vi.mocked(pivotService.pinPublication).mockResolvedValue();
      await publish(member, payload, { swarm: url, name: "self-only" });
      expect(head.cid).not.toBe(original);
    });

    it("rejects mismatched Pivot receipts before HEAD PUT without mutating HEAD", async () => {
      delete owner.confirmPublication;
      await joined();
      const organization = config().value as unknown as Organization;
      const pivotMember = organization.members[1]!;
      await updateProfile(member, url, { pivot: true });
      await grantPivotAuthority(owner, url, pivotMember.publicKey);
      const head = variables.get(organization.headId)!;
      const original = head.cid;
      const { signScopeWriteReceipt } =
        await import("@ipab/bundle/pointer/scope");
      const memberIdentity = ports.identities.get("member")!;
      owner.requestPivotReceipt = (_pivot, request) =>
        signScopeWriteReceipt({
          service: request.service,
          scopeId: request.scopeId,
          variableId: request.headId,
          value: { root: String(object(head.value, "head").root) }, // wrong root!
          ifCid: request.ifCid,
          idempotencyKey: request.idempotencyKey,
          signer: memberIdentity,
        });
      const payload = await jsonBundle(
        store,
        { contentType: "application/json" },
        { message: "mismatched" },
      );
      const attempt = publish(owner, payload, { swarm: url, name: "pending" });
      await expect(attempt).rejects.toMatchObject({ code: "PIVOT_PIN_FAILED" });
      await expect(attempt).rejects.toThrow("does not match this publication");
      expect(head.cid).toBe(original);
    });
    it("publishes only pivot snapshots on changes and preserves explicit manual hints", async () => {
      const self = (config().value as { members: { profileId: string }[] })
        .members[0]!;
      const profile = () =>
        variables.get(self.profileId)!.value as {
          pivot?: boolean;
          addresses: string[];
          updatedAt: string;
        };
      const snapshot = `/ip4/8.8.8.8/tcp/4001/p2p/${owner.node!.peerId}`;
      owner.node!.addresses = [snapshot];
      const activate = async () => {
        const fresh = { ...owner };
        delete fresh.node;
        await swarmHeader(fresh, url, true);
      };
      await activate();
      expect(profile().addresses).toEqual([]);
      expect(profile().pivot).toBe(false);
      owner.pivot = true;
      await activate();
      expect(profile()).toMatchObject({ pivot: true, addresses: [snapshot] });
      const unchanged = structuredClone(profile());
      await activate();
      expect(profile()).toEqual(unchanged);
      const manual = `/ip4/9.9.9.9/tcp/4001/p2p/${owner.node!.peerId}`;
      await updateProfile(owner, url, { addresses: [manual] });
      await activate();
      expect(profile().addresses).toEqual([snapshot, manual].sort());
      const replacement = snapshot.replace("8.8.8.8", "1.1.1.1");
      owner.node!.addresses = [replacement];
      await activate();
      expect(profile().addresses).toEqual([replacement, manual].sort());
    });

    it("discovers only approved explicit pivots, never legacy address records", async () => {
      await joined();
      const members = (
        config().value as { members: { profileId: string; peerId: string }[] }
      ).members;
      const pivot = members[0]!;
      const resource = variables.get(pivot.profileId)!;
      const address = `/ip4/8.8.8.8/tcp/4001/p2p/${pivot.peerId}`;
      resource.value = {
        ...(resource.value as Record<string, Variable["value"]>),
        addresses: [address],
      };
      resource.cid = await valueCid(resource.value);
      const activate = async () => {
        const fresh = { ...member };
        delete fresh.node;
        await swarmHeader(fresh, url, true);
      };
      await activate();
      expect(ports.start.mock.lastCall?.[5]?.peers).toEqual([]);
      await updateProfile(owner, url, { pivot: true });
      await activate();
      expect(ports.start.mock.lastCall?.[5]?.peers).toEqual([
        {
          ID: pivot.peerId,
          Addrs: ["/ip4/8.8.8.8/tcp/4001"],
        },
      ]);
    });

    it("starts a manager only after actual network activation, not public inspections", async () => {
      await joined();
      const ensureDaemon = vi.fn<() => Promise<void>>().mockResolvedValue();
      const fresh = { ...member, ensureDaemon };
      delete fresh.node;
      await swarmMembers(fresh, url);
      await inspectSwarmStatus(fresh, url);
      expect(ensureDaemon).not.toHaveBeenCalled();
      await swarmHeader(fresh, url, true);
      expect(ensureDaemon).toHaveBeenCalled();
      ensureDaemon.mockRejectedValue(new Error("daemon startup failed"));
      delete fresh.node;
      await expect(swarmHeader(fresh, url, true)).rejects.toThrow(
        "daemon startup failed",
      );
    });

    it("foreground daemon probes an existing node and drains cancellation without editing the pivot profile", async () => {
      await joined("pivot");
      const pivot = (
        config().value as { members: { profileId: string; peerId: string }[] }
      ).members[1]!;
      const resource = variables.get(pivot.profileId)!;
      resource.value = {
        ...(resource.value as Record<string, Variable["value"]>),
        pivot: true,
        addresses: [`/ip4/8.8.8.8/tcp/4001/p2p/${pivot.peerId}`],
      };
      resource.cid = await valueCid(resource.value);
      const original = structuredClone(resource);
      const parsed = new URL(url);
      const scope = createHash("sha256")
        .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
        .digest("hex");
      const managed = join(owner.stateDir, "swarm-nodes", scope);
      await mkdir(managed, { recursive: true });
      await writeFile(join(managed, "node.json"), "{}");
      const controller = new AbortController();
      const closeReadiness = vi.fn<() => Promise<void>>().mockResolvedValue();
      let readStatus: (() => DaemonStatusSnapshot) | undefined;
      owner.daemonReady = vi.fn<NonNullable<SwarmContext["daemonReady"]>>(
        (status, onListen) => {
          readStatus = status;
          onListen?.({ port: 43210, url: "http://127.0.0.1:43210/" });
          return Promise.resolve(closeReadiness);
        },
      );
      let liveStatus: DaemonStatusSnapshot | undefined;
      ports.probe.mockResolvedValue(true);
      ports.connections.mockImplementation(() => {
        liveStatus = readStatus?.();
        controller.abort();
        return Promise.resolve([
          {
            peerId: pivot.peerId,
            address: "/ip4/8.8.8.8/tcp/4001",
            transport: "direct",
          },
          {
            peerId: pivot.peerId,
            address: `/ip4/9.9.9.9/tcp/4001/p2p/${owner.node!.peerId}/p2p-circuit`,
            transport: "relay",
          },
        ]);
      });
      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        {
          name: "AbortError",
        },
      );
      expect(ports.probe).toHaveBeenCalledOnce();
      expect(owner.daemonReady).toHaveBeenCalledOnce();
      expect(liveStatus).toMatchObject({
        v: 1,
        pid: process.pid,
        uiUrl: "http://127.0.0.1:43210/",
        swarms: [
          {
            url,
            role: "member",
            pivots: [{ peerId: pivot.peerId, probe: "success", failures: 0 }],
          },
        ],
      });
      expect(liveStatus?.logs.length).toBeGreaterThan(0);
      expect(closeReadiness).toHaveBeenCalledOnce();
      expect(resource).toEqual(original);
      const snapshot = JSON.parse(
        await readFile(
          join(owner.stateDir, "swarm-observations", localName(url)),
          "utf8",
        ),
      ) as NetworkingSnapshot;
      expect(snapshot).toMatchObject({
        running: false,
        pivots: [{ peerId: pivot.peerId, probe: "success", failures: 0 }],
        account: ports.identities.get("owner")!.publicKey,
        connections: {
          error: null,
          peers: [
            { peerId: pivot.peerId, transport: "direct" },
            { peerId: pivot.peerId, transport: "relay" },
          ],
        },
      });
      expect(snapshot.connections!.observedAt).toBeGreaterThanOrEqual(
        snapshot.verifiedAt!,
      );
      expect(snapshot.connections!.observedAt).toBeLessThanOrEqual(
        snapshot.updatedAt,
      );
      expect(ports.connections).toHaveBeenCalledWith(
        owner.node,
        expect.any(AbortSignal),
      );
      expect(ports.connections.mock.calls[0]?.[1]?.aborted).toBe(true);
      const secret = (await saved(owner)).secret as { swarmKey: string };
      expect(JSON.stringify(snapshot)).not.toContain(secret.swarmKey);
    });

    it("persists failed daemon connection sampling as unavailable, without probing ordinary members", async () => {
      const parsed = new URL(url);
      const scope = createHash("sha256")
        .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
        .digest("hex");
      const managed = join(owner.stateDir, "swarm-nodes", scope);
      await mkdir(managed, { recursive: true });
      await writeFile(join(managed, "node.json"), "{}");
      ports.connections.mockRejectedValue(
        new Error("connection sampling failed"),
      );
      const controller = new AbortController();
      const read = async () =>
        JSON.parse(
          await readFile(
            join(owner.stateDir, "swarm-observations", localName(url)),
            "utf8",
          ),
        ) as NetworkingSnapshot;
      vi.mocked(delay).mockImplementationOnce(() => {
        const stopped = new DOMException("Test stopped", "AbortError");
        controller.abort();
        return Promise.reject(stopped);
      });
      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        {
          name: "AbortError",
        },
      );
      expect((await read()).connections).toEqual({
        observedAt: null,
        error: "connection sampling failed",
        peers: [],
      });
      expect((await read()).running).toBe(false);
      expect(ports.connections).toHaveBeenCalledOnce();
      expect(ports.probe).not.toHaveBeenCalled();
    });

    it("retains the last successful connection sample and its timestamp when a later sample fails", async () => {
      const parsed = new URL(url);
      const scope = createHash("sha256")
        .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
        .digest("hex");
      const managed = join(owner.stateDir, "swarm-nodes", scope);
      await mkdir(managed, { recursive: true });
      await writeFile(join(managed, "node.json"), "{}");
      const peers: Awaited<ReturnType<typeof KuboModule.nodeConnections>> = [
        {
          peerId: owner.node!.peerId,
          address: "/ip4/8.8.8.8/tcp/4001",
          transport: "direct",
        },
      ];
      ports.connections
        .mockResolvedValueOnce(peers)
        .mockRejectedValueOnce(new Error("later sampling failed"));
      const controller = new AbortController();
      let observedAt: number | null | undefined;
      const read = async () =>
        JSON.parse(
          await readFile(
            join(owner.stateDir, "swarm-observations", localName(url)),
            "utf8",
          ),
        ) as NetworkingSnapshot;
      vi.mocked(delay)
        .mockImplementationOnce(async () => {
          observedAt = (await read()).connections!.observedAt;
        })
        .mockImplementationOnce(async () => {
          expect((await read()).connections).toEqual({
            observedAt,
            error: "later sampling failed",
            peers,
          });
          controller.abort();
          controller.signal.throwIfAborted();
        });
      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        {
          name: "AbortError",
        },
      );
      expect(observedAt).toEqual(expect.any(Number));
      expect(ports.connections).toHaveBeenCalledTimes(2);
      expect((await read()).connections).toEqual({
        observedAt,
        error: "later sampling failed",
        peers,
      });
    });

    async function daemonObservation() {
      const parsed = new URL(url);
      const scope = createHash("sha256")
        .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
        .digest("hex");
      const managed = join(owner.stateDir, "swarm-nodes", scope);
      await mkdir(managed, { recursive: true });
      await writeFile(join(managed, "node.json"), "{}");
      const path = join(owner.stateDir, "swarm-observations", localName(url));
      return async () =>
        JSON.parse(await readFile(path, "utf8")) as NetworkingSnapshot;
    }

    it.each([undefined, 7])(
      "schedules daemon sync after completion with interval %s, retries failures and closes its isolated Store",
      async (interval) => {
        await daemonObservation();
        const controller = new AbortController();
        if (interval !== undefined) owner.syncInterval = interval;
        const diagnostic = vi.fn();
        owner.diagnostic = diagnostic;
        const start = Date.now();
        let now = start;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const calls: number[] = [];
        let close: MockInstance<SwarmContext["store"]["close"]> | undefined;
        const synchronize = vi.fn((scoped: SwarmContext, target: string) => {
          expect(target).toBe(url);
          expect(scoped.store).not.toBe(owner.store);
          expect(scoped.forceRefresh).toBe(true);
          close ??= vi.spyOn(scoped.store, "close");
          calls.push(now - start);
          now += 5000;
          if (calls.length === 1)
            return Promise.reject(new Error("temporary Skills failure"));
          if (calls.length === 3) controller.abort();
          return Promise.resolve();
        });
        vi.mocked(delay).mockImplementation((milliseconds) => {
          controller.signal.throwIfAborted();
          now += Math.ceil(Number(milliseconds));
          return Promise.resolve();
        });
        try {
          await expect(
            swarmDaemon(owner, controller.signal, synchronize),
          ).rejects.toMatchObject({ name: "AbortError" });
          const period = (interval ?? 60) * 1000 + 5000;
          expect(calls).toEqual([0, period, period * 2]);
          expect(diagnostic).toHaveBeenCalledWith(
            expect.stringContaining("temporary Skills failure"),
          );
          expect(close).toHaveBeenCalledOnce();
          expect(ports.connections.mock.calls.length).toBeGreaterThanOrEqual(3);
        } finally {
          vi.restoreAllMocks();
        }
      },
    );

    it("does not synchronize a registered Swarm without an activated managed node", async () => {
      const controller = new AbortController();
      const synchronize =
        vi.fn<NonNullable<Parameters<typeof swarmDaemon>[2]>>();
      owner.diagnostic = vi.fn();
      vi.mocked(delay).mockImplementationOnce(() => {
        controller.abort();
        controller.signal.throwIfAborted();
        return Promise.resolve();
      });
      await expect(
        swarmDaemon(owner, controller.signal, synchronize),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(synchronize).not.toHaveBeenCalled();
      expect(owner.diagnostic).toHaveBeenCalledWith(
        expect.stringContaining("No existing managed node"),
      );
    });

    it("isolates synchronization failures and Store lifetimes across registered Swarms", async () => {
      const second = await createSwarm(owner, {
        properties: { name: "Second Organization", description: "" },
        alias: "second",
      });
      for (const target of [url, second]) {
        const parsed = new URL(target);
        const scope = createHash("sha256")
          .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
          .digest("hex");
        const managed = join(owner.stateDir, "swarm-nodes", scope);
        await mkdir(managed, { recursive: true });
        await writeFile(join(managed, "node.json"), "{}");
      }
      const controller = new AbortController();
      const stores = new Map<string, SwarmContext["store"]>();
      const closes: MockInstance<SwarmContext["store"]["close"]>[] = [];
      owner.diagnostic = vi.fn();
      const synchronize = vi.fn((scoped: SwarmContext, target: string) => {
        stores.set(target, scoped.store);
        closes.push(vi.spyOn(scoped.store, "close"));
        if (target === url)
          return Promise.reject(new Error("first Swarm sync failed"));
        return Promise.resolve();
      });
      vi.mocked(delay).mockImplementationOnce(() => {
        controller.abort();
        controller.signal.throwIfAborted();
        return Promise.resolve();
      });
      await expect(
        swarmDaemon(owner, controller.signal, synchronize),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect([...stores.keys()].sort()).toEqual([url, second].sort());
      expect(stores.get(url)).not.toBe(stores.get(second));
      for (const close of closes) expect(close).toHaveBeenCalledOnce();
      expect(owner.diagnostic).toHaveBeenCalledWith(
        expect.stringContaining("first Swarm sync failed"),
      );
    });

    it("syncs templates and registry App Bundles from a verified header and reconciles retention", async () => {
      const schemaCid = (
        await encodeSchema({ contentType: "text/plain" })
      ).cid.toString();
      const appCid = await jsonBundle(store, appSchema, {
        name: "Daemon Registry App",
        version: "1.0.0",
        entry: "resources/app.cjs",
      });
      await setSwarmAssociation(owner, url, {
        schemaCid,
        appCid,
        argv: ["%"],
      });
      const header = await swarmHeader(owner, url, true);
      const headerNames = await snapshotNames(header);
      const retained = new Map<string, string[]>();
      const directRetained = new Map<string, string[]>();
      const retain = vi.fn(() => Promise.resolve());
      const confirmRetained = vi.fn(() => Promise.resolve());
      const reconcile = vi.fn((ownerId: string, roots: readonly string[]) => {
        retained.set(ownerId, [...roots]);
        return Promise.resolve(0);
      });
      const retainedStore = {
        supportsRetention: true,
        block: store.block,
        recoverOwner: vi.fn(() => Promise.resolve()),
        retain,
        retainDirect: vi.fn((ownerId: string, roots: readonly string[]) => {
          directRetained.set(ownerId, [...roots]);
          return Promise.resolve();
        }),
        confirmRetained,
        confirmDirectRetained: vi.fn(() => Promise.resolve()),
        reconcile,
      } as unknown as IpfsStore;
      const syncedContext: SwarmContext = { ...owner, store: retainedStore };

      await syncSwarmTemplates(syncedContext, url, header);
      const templateOwner = `daemon-templates:${createHash("sha256").update(url).digest("hex")}`;
      const templateRoots = retained.get(templateOwner) ?? [];
      expect(directRetained.get(templateOwner)).toContain(header.stateCid);
      for (const selector of ["node", "web-app", "bundle-viewer"]) {
        expect(templateRoots).toContain(
          headerNames[`ipab/templates/${selector}`]!.toString(),
        );
      }
      expect(retain).toHaveBeenCalledWith(templateOwner, templateRoots);
      expect(confirmRetained).toHaveBeenCalledWith(
        templateOwner,
        templateRoots,
      );

      await syncSwarmRegistry(syncedContext, url, header);
      const registryOwner = `daemon-registry:${createHash("sha256").update(url).digest("hex")}`;
      expect(retained.get(registryOwner)).toEqual([appCid]);
      expect(directRetained.get(registryOwner)).toContain(header.stateCid);
      expect(retain).toHaveBeenCalledWith(registryOwner, [appCid]);

      await removeSwarmAssociation(owner, url, schemaCid);
      const emptyHeader = await swarmHeader(owner, url, true);
      await syncSwarmRegistry(syncedContext, url, emptyHeader);
      expect(retained.get(registryOwner)).toEqual([]);
      expect(reconcile).toHaveBeenLastCalledWith(registryOwner, []);

      const prepare = vi.spyOn(store, "prepare").mockResolvedValue();
      await syncSwarmTemplates(owner, url, header);
      await syncSwarmRegistry(owner, url, header);
      expect(prepare).toHaveBeenCalledWith(appCid);
      prepare.mockRestore();

      const noMetaHeader = {
        ...header,
        snapshot: { v: 2 as const, names: {} },
      };
      await syncSwarmTemplates(syncedContext, url, noMetaHeader);
      await syncSwarmRegistry(syncedContext, url, noMetaHeader);
      expect(await syncSwarmTypeSkills(syncedContext, url, noMetaHeader)).toBe(
        0,
      );

      // TC-D1 & TC-D2: syncSwarmTypeSkills retains under independent owner, survives GC, and reconciles on removal
      const seedSkillCid = headerNames["ipab/skills/global/ipab"]!.toString();
      expect(await syncSwarmTypeSkills(syncedContext, url, header)).toBe(0);
      await setSwarmSkill(owner, url, {
        skillCid: seedSkillCid,
        global: false,
        types: [schemaCid],
        replace: false,
      });
      const typeSkillHeader = await swarmHeader(owner, url, true);
      expect(
        await syncSwarmTypeSkills(syncedContext, url, typeSkillHeader),
      ).toBe(1);
      const typeSkillOwner = `daemon-type-skills:${createHash("sha256").update(url).digest("hex")}`;
      expect(retained.get(typeSkillOwner)).toEqual([seedSkillCid]);
      expect(directRetained.get(typeSkillOwner)).toContain(
        typeSkillHeader.stateCid,
      );
      expect(retain).toHaveBeenCalledWith(typeSkillOwner, [seedSkillCid]);

      await removeSwarmSkill(owner, url, { types: [schemaCid] });
      const removedTypeHeader = await swarmHeader(owner, url, true);
      expect(
        await syncSwarmTypeSkills(syncedContext, url, removedTypeHeader),
      ).toBe(0);
      expect(retained.get(typeSkillOwner)).toEqual([]);
      expect(reconcile).toHaveBeenLastCalledWith(typeSkillOwner, []);
    });

    it("serializes concurrent multi-Swarm daemon template, registry, and skill retention on one local store", async () => {
      const dataDir = join(root, "daemon-shared-store");
      const header = await swarmHeader(owner, url, true);
      const baseStore = new IpfsStore({ dataDir });
      const sessionContexts: SwarmContext[] = [0, 1, 2, 3].map(() => ({
        ...owner,
        store: baseStore.withLocalSource(store),
      }));
      try {
        await sessionContexts[0]!.store.prepare(header.stateCid);
        await Promise.all(
          sessionContexts.map(async (sessionContext, index) => {
            const swarmUrl = `${url}?swarm=${index}`;
            await syncSwarmTemplates(sessionContext, swarmUrl, header);
            await syncSwarmRegistry(sessionContext, swarmUrl, header);
            await swarmSkills(
              sessionContext,
              url,
              [],
              `daemon-skills-${index}`,
            );
          }),
        );
        expect(baseStore.pins().length).toBeGreaterThan(0);
        expect(baseStore.directPins()).toContain(header.stateCid);
      } finally {
        await Promise.allSettled([
          ...sessionContexts.map((sessionContext) =>
            sessionContext.store.close(),
          ),
          baseStore.close(),
        ]);
      }
    });

    it("persists jittered Pivot cooldown and continues managing after three failed probes", async () => {
      await joined("pivot");
      const organization = config().value as unknown as Organization;
      const pivot = organization.members[1]!;
      const profile = variables.get(pivot.profileId)!;
      profile.value = {
        ...(profile.value as Record<string, Variable["value"]>),
        pivot: true,
        addresses: [`/ip4/8.8.8.8/tcp/4001/p2p/${pivot.peerId}`],
      };
      profile.cid = await valueCid(profile.value);
      const read = await daemonObservation();
      const controller = new AbortController();
      ports.probe.mockRejectedValue(
        new DOMException("Dial timed out", "TimeoutError"),
      );
      const random = vi.spyOn(Math, "random").mockReturnValue(0.123456789);
      let ticks = 0;
      vi.mocked(delay).mockImplementation(async () => {
        ticks++;
        if (ticks < 3) return;
        const snapshot = await read();
        expect(snapshot.running).toBe(true);
        expect(snapshot.error).toBeNull();
        expect(snapshot.pivots[0]).toMatchObject({
          peerId: pivot.peerId,
          failures: 3,
          probe: "failure",
          selected: false,
          error: "Dial timed out",
        });
        expect(Number.isSafeInteger(snapshot.pivots[0]!.retryAt)).toBe(true);
        expect(snapshot.pivots[0]!.retryAt).toBeGreaterThan(snapshot.updatedAt);
        if (ticks === 4) {
          controller.abort();
          controller.signal.throwIfAborted();
        }
      });
      try {
        await expect(
          swarmDaemon(owner, controller.signal),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(ticks).toBe(4);
        expect(ports.probe).toHaveBeenCalledTimes(3);
        expect((await read()).running).toBe(false);
      } finally {
        random.mockRestore();
      }
    });

    it("retains the successful connection sample and verification time across a control-plane outage", async () => {
      const read = await daemonObservation();
      const controller = new AbortController();
      const peers: Awaited<ReturnType<typeof KuboModule.nodeConnections>> = [
        {
          peerId: owner.node!.peerId,
          address: "/ip4/8.8.8.8/tcp/4001",
          transport: "direct",
        },
      ];
      ports.connections.mockResolvedValue(peers);
      let before: NetworkingSnapshot | undefined;
      let stale: NetworkingSnapshot | undefined;
      vi.mocked(delay)
        .mockImplementationOnce(async () => {
          before = await read();
          fail = (request) =>
            request.url.endsWith(configId)
              ? Response.json(
                  {
                    error: {
                      code: "unavailable",
                      message: "Control plane offline",
                    },
                  },
                  { status: 503 },
                )
              : undefined;
        })
        .mockImplementationOnce(async () => {
          stale = await read();
          controller.abort();
          controller.signal.throwIfAborted();
        });
      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        {
          name: "AbortError",
        },
      );
      expect(stale!.running).toBe(true);
      expect(stale!.error).toContain("HTTP 503");
      expect(stale!.connections).toEqual(before!.connections);
      expect(stale!.verifiedAt).toBe(before!.verifiedAt);
      const stopped = await read();
      expect(stopped.running).toBe(false);
      expect(stopped.connections!.peers).toEqual(peers);
      expect(stopped.error).toContain("HTTP 503");
      expect(ports.connections).toHaveBeenCalledOnce();
    });

    it("discards another membership binding's connections before sampling and recovers after a failed first sample", async () => {
      const read = await daemonObservation();
      const controller = new AbortController();
      const previous: Awaited<ReturnType<typeof KuboModule.nodeConnections>> = [
        {
          peerId: owner.node!.peerId,
          address: "/ip4/8.8.8.8/tcp/4001",
          transport: "direct",
        },
      ];
      const recovered: Awaited<ReturnType<typeof KuboModule.nodeConnections>> =
        [{ ...previous[0]!, address: "/ip4/1.1.1.1/tcp/4001" }];
      ports.connections
        .mockResolvedValueOnce(previous)
        .mockRejectedValueOnce(new Error("New binding sampling unavailable"))
        .mockResolvedValueOnce(recovered);
      let initialBinding: string | undefined;
      let changed: NetworkingSnapshot | undefined;
      let current: NetworkingSnapshot | undefined;
      vi.mocked(delay)
        .mockImplementationOnce(async () => {
          initialBinding = (await read()).binding;
          await joined();
        })
        .mockImplementationOnce(async () => {
          changed = await read();
        })
        .mockImplementationOnce(async () => {
          current = await read();
          controller.abort();
          controller.signal.throwIfAborted();
        });
      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        {
          name: "AbortError",
        },
      );
      expect(changed!.binding).not.toBe(initialBinding);
      expect(changed!.error).toBeNull();
      expect(changed!.connections).toEqual({
        observedAt: null,
        error: "New binding sampling unavailable",
        peers: [],
      });
      expect(current!.connections!.observedAt).toEqual(expect.any(Number));
      expect(current!.connections!.error).toBeNull();
      expect(current!.connections!.peers).toEqual(recovered);
      expect(ports.connections).toHaveBeenCalledTimes(3);
      expect((await read()).connections!.peers).toEqual(recovered);
    });

    it("redacts failed probes, retains approved pivots through profile failure and drains cancelled connection sampling", async () => {
      await joined("pivot");
      const organization = config().value as unknown as Organization;
      const pivot = organization.members[1]!;
      const profile = variables.get(pivot.profileId)!;
      const address = `/ip4/8.8.8.8/tcp/4001/p2p/${pivot.peerId}`;
      profile.value = {
        ...(profile.value as Record<string, Variable["value"]>),
        pivot: true,
        addresses: [address],
      };
      profile.cid = await valueCid(profile.value);
      const read = await daemonObservation();
      const controller = new AbortController();
      const secret = (await saved(owner)).secret as { swarmKey: string };
      const secrets = [
        secret.swarmKey,
        owner.node!.auth,
        ports.identities.get("owner")!.privateKey,
      ];
      ports.probe
        .mockRejectedValueOnce(new Error(`Dial failed: ${secrets.join(" ")}`))
        .mockResolvedValueOnce(true);
      const peers: Awaited<ReturnType<typeof KuboModule.nodeConnections>> = [
        { peerId: pivot.peerId, address, transport: "direct" },
      ];
      ports.connections
        .mockResolvedValueOnce(peers)
        .mockImplementationOnce(() => {
          controller.abort();
          return Promise.reject(controller.signal.reason as Error);
        });
      let failed: NetworkingSnapshot | undefined;
      vi.mocked(delay).mockImplementationOnce(async () => {
        failed = await read();
        fail = (request) =>
          request.url.endsWith(pivot.profileId)
            ? Response.json(
                { error: { code: "unavailable", message: "Profile offline" } },
                { status: 503 },
              )
            : undefined;
      });
      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        {
          name: "AbortError",
        },
      );
      expect(failed!.pivots[0]).toMatchObject({
        peerId: pivot.peerId,
        probe: "failure",
        failures: 1,
        error: "Dial failed: [redacted] [redacted] [redacted]",
      });
      for (const value of secrets)
        expect(JSON.stringify(failed)).not.toContain(value);
      const stopped = await read();
      expect(stopped.running).toBe(false);
      expect(stopped.error).toContain(`Profile ${pivot.peerId}:`);
      expect(stopped.error).toContain("HTTP 503");
      expect(stopped.pivots[0]).toMatchObject({
        peerId: pivot.peerId,
        addresses: [address],
        selected: true,
        probe: "success",
        failures: 0,
        error: null,
      });
      expect(stopped.connections).toEqual({
        observedAt: failed!.connections!.observedAt,
        error: null,
        peers,
      });
      expect(ports.probe).toHaveBeenCalledTimes(2);
      expect(ports.connections).toHaveBeenCalledTimes(2);
    });

    it("fits 256 members with maximum organization text and bootstrap into 64 KiB, skips approval reads, and bounds profile reads", async () => {
      const path = await request();
      const original = config().value as Record<string, unknown>;
      const identity = ports.identities.get("owner")!;
      const scopeId = original.scopeId as string,
        headId = original.headId as string;
      const api = new ScopeClient({
        service: "https://scope.example",
        fetch: owner.fetch!,
        signer: identity,
      });
      const entries = structuredClone(
        (variables.get(configId)!.value as Record<string, unknown>).members,
      ) as {
        publicKey: string;
        role: "ordinary" | "pivot";
        profileId: string;
        approvalId: string | null;
      }[];
      const approvalIds = new Set<string>();
      const ownerPeer = ports.nodes.get(owner.stateDir)!.node.peerId;
      const { peerId } =
        await vi.importActual<typeof KuboModule>("../src/kubo.js");
      for (let index = 0; index < 254; index++) {
        const keys = await generateKeyPair();
        const profile = await api.create(
          scopeId,
          {
            name: "Member",
            addresses: [],
            updatedAt: new Date().toISOString(),
          },
          uniqueId(),
        );
        const certificate = await issueScopeCertificate(
          {
            v: 1,
            service: "https://scope.example",
            scopeId,
            subject: keys.publicRaw,
            write: [profile.id],
          },
          await importPrivateKeyPkcs8(identity.privateKey),
        );
        const approval = sealApprovalV2(
          {
            configUrl: url,
            owner: identity.publicKey,
            member: keys.publicRaw,
            role: "ordinary",
            profileId: profile.id,
            headId,
            epoch: 1,
          },
          { certificate, swarmKey: "1".repeat(64) },
          identity,
        );
        const record = await api.create(scopeId, approval, uniqueId());
        approvalIds.add(record.id);
        entries.push({
          publicKey: keys.publicRaw,
          role: "ordinary",
          profileId: profile.id,
          approvalId: record.id,
        });
      }
      const directory = {
        ...original,
        v: 3,
        name: "名".repeat(256),
        description: "述".repeat(2048),
        bootstrap: Array.from(
          { length: 64 },
          () => `/ip4/192.168.1.254/tcp/65535/p2p/${ownerPeer}`,
        ),
        members: entries,
      };
      await api.write(
        scopeId,
        configId,
        directory,
        variables.get(configId)!.cid,
        uniqueId(),
      );
      await approveMembership(owner, path);
      const value = variables.get(configId)!.value as Record<string, unknown>;
      const rawMembers = value.members as {
        publicKey: string;
        role: "ordinary" | "pivot";
        profileId: string;
        approvalId: string | null;
      }[];
      expect(value.v).toBe(3);
      expect(rawMembers.length).toBe(256);
      expect(Object.keys(rawMembers[0]!).sort().join()).toBe(
        "approvalId,profileId,publicKey,role",
      );
      expect(rawMembers[0]!.approvalId).toBeNull();
      const joinedApprovalId = rawMembers.at(-1)!.approvalId!;
      expect(typeof joinedApprovalId).toBe("string");
      approvalIds.add(joinedApprovalId);
      expect(
        Object.keys(
          variables.get(joinedApprovalId)!.value as Record<string, unknown>,
        )
          .sort()
          .join(),
      ).toBe("ciphertext,v");
      expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(
        65536,
      );
      expect(dagCbor.encode(value).length).toBeLessThanOrEqual(65536);
      await expect(valueCid(value)).resolves.toBe(variables.get(configId)!.cid);
      let active = 0,
        maximum = 0;
      const approvalReads: string[] = [];
      const fetcher = owner.fetch!;
      owner.fetch = async (input, init) => {
        const target =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const resourceId = target.split("/").at(-1) ?? "";
        if (approvalIds.has(resourceId)) approvalReads.push(resourceId);
        active++;
        maximum = Math.max(maximum, active);
        try {
          return await fetcher(input, init);
        } finally {
          active--;
        }
      };
      expect((await swarmHeader(owner, url, true)).config.members.length).toBe(
        256,
      );
      expect((await swarmMembers(owner, url, true)).members.length).toBe(256);
      expect(approvalReads).toEqual([]);
      expect(maximum).toBeLessThanOrEqual(16);
      const extraKeys = await generateKeyPair();
      const extraState = join(root, "extra");
      await mkdir(extraState);
      ports.identities.set(extraState, {
        publicKey: extraKeys.publicRaw,
        privateKey: extraKeys.privatePkcs8,
      });
      ports.nodes.set(extraState, {
        node: {
          ...ports.nodes.get(member.stateDir)!.node,
          repo: join(extraState, "repo"),
          peerId: peerId(extraKeys.publicRaw),
        },
        key: extraKeys,
      });
      const extra: SwarmContext = {
        ...member,
        stateDir: extraState,
        env: { HOME: extraState },
        state: new State(extraState),
      };
      delete extra.identity;
      delete extra.node;
      const extraPath = join(root, "extra-request.json");
      await requestMembership(extra, url, {
        output: extraPath,
      });
      await expect(approveMembership(owner, extraPath)).rejects.toThrow(
        "member limit is 256",
      );
      expect(
        (
          (variables.get(configId)!.value as Record<string, unknown>)
            .members as unknown[]
        ).length,
      ).toBe(256);
      const overflow = {
        ...value,
        members: [
          ...(value.members as unknown[]),
          {
            publicKey: (await generateKeyPair()).publicRaw,
            role: "ordinary",
            profileId: uniqueResourceId(),
            approvalId: uniqueResourceId(),
          },
        ],
      };
      await api.write(
        scopeId,
        configId,
        overflow,
        variables.get(configId)!.cid,
        uniqueId(),
      );
      await expect(sharedSwarmStatus(owner, url)).rejects.toThrow(
        "Invalid Scope organization configuration",
      );
    }, 20000);
    it("upgrades existing Config v1 and v2 to Config v3 + pure Approval Variables without replacing configUrl or HEAD", async () => {
      const previous = config().value as Record<string, unknown>;
      const { peerId } =
        await vi.importActual<typeof KuboModule>("../src/kubo.js");
      const ownerEntry = (
        previous.members as {
          publicKey: string;
          profileId: string;
        }[]
      )[0]!;
      const ownerInline = {
        publicKey: ownerEntry.publicKey,
        encryptionKey: encryptionIdentity().publicKey,
        peerId: peerId(ownerEntry.publicKey),
        profileId: ownerEntry.profileId,
        requestId: uniqueId(),
        approval: null,
      };
      await changeConfig({ ...previous, v: 1, members: [ownerInline] });
      const path = await request();
      await approveMembership(owner, path);
      const upgradedFromV1 = variables.get(configId)!.value as {
        v: number;
        headId: string;
        scopeId: string;
        members: {
          publicKey: string;
          profileId: string;
          approvalId: string | null;
        }[];
      };
      expect(upgradedFromV1.v).toBe(3);
      expect(upgradedFromV1.headId).toBe(previous.headId);
      expect(upgradedFromV1.members.length).toBe(2);
      expect(upgradedFromV1.members[0]!.approvalId).toBeNull();
      expect(typeof upgradedFromV1.members[1]!.approvalId).toBe("string");
      expect((await swarmHeader(member, url, true)).config.members.length).toBe(
        2,
      );

      // Now simulate a Config v2 Swarm (with Member Variables) and verify read-only compatibility + migration to v3.
      const ownerIdentity = ports.identities.get("owner")!;
      const memberEncryption = encryptionIdentity();
      const memberRequestId = uniqueId();
      const memberPeer = peerId(upgradedFromV1.members[1]!.publicKey);
      const legacyCert = await issueScopeCertificate(
        {
          v: 1,
          service: "https://scope.example",
          scopeId: upgradedFromV1.scopeId,
          subject: upgradedFromV1.members[1]!.publicKey,
          write: [upgradedFromV1.headId, upgradedFromV1.members[1]!.profileId],
        },
        await importPrivateKeyPkcs8(ownerIdentity.privateKey),
      );
      const legacyApproval = await sealApproval(
        {
          configUrl: url,
          scopeId: upgradedFromV1.scopeId,
          owner: ownerIdentity.publicKey,
          member: upgradedFromV1.members[1]!.publicKey,
          requestId: memberRequestId,
          peerId: memberPeer,
          profileId: upgradedFromV1.members[1]!.profileId,
          headId: upgradedFromV1.headId,
          epoch: 1,
          encryptionKey: memberEncryption.publicKey,
        },
        { certificate: legacyCert, swarmKey: "2".repeat(64) },
        ownerIdentity,
      );
      const ownerMemberId = uniqueResourceId();
      const memberMemberId = uniqueResourceId();
      const ownerMemberVal = ownerInline;
      const memberMemberVal = {
        publicKey: upgradedFromV1.members[1]!.publicKey,
        encryptionKey: memberEncryption.publicKey,
        peerId: memberPeer,
        profileId: upgradedFromV1.members[1]!.profileId,
        requestId: memberRequestId,
        approval: legacyApproval,
      };
      variables.set(ownerMemberId, {
        id: ownerMemberId,
        value: ownerMemberVal,
        cid: await valueCid(ownerMemberVal),
        status: "writable",
      });
      variables.set(memberMemberId, {
        id: memberMemberId,
        value: memberMemberVal as unknown as Variable["value"],
        cid: await valueCid(memberMemberVal),
        status: "writable",
      });
      const v2Config = {
        ...upgradedFromV1,
        v: 2,
        members: [
          { publicKey: ownerEntry.publicKey, memberId: ownerMemberId },
          {
            publicKey: upgradedFromV1.members[1]!.publicKey,
            memberId: memberMemberId,
          },
        ],
      };
      const configResource = variables.get(configId)!;
      configResource.value = v2Config;
      configResource.cid = await valueCid(v2Config);
      expect((await swarmMembers(member, url, true)).members.length).toBe(2);
      await approveMembership(owner, path, { again: true });
      const upgradedFromV2 = variables.get(configId)!.value as {
        v: number;
        headId: string;
        members: { approvalId: string | null }[];
      };
      expect(upgradedFromV2.v).toBe(3);
      expect(upgradedFromV2.headId).toBe(previous.headId);
      expect(upgradedFromV2.members[0]!.approvalId).toBeNull();
      expect(typeof upgradedFromV2.members[1]!.approvalId).toBe("string");
      expect(variables.get(ownerMemberId)!.status).toBe("deleted");
      expect(variables.get(memberMemberId)!.status).toBe("deleted");
      expect((await swarmHeader(member, url, true)).config.members.length).toBe(
        2,
      );
    });
    it("uses 2N+1 live Variables, never reads other members' Approval Variables during inspection/daemon, and re-unseals only on epoch change", async () => {
      const liveCount = () =>
        [...variables.values()].filter((item) => item.status !== "deleted")
          .length;
      // Newly created 1-member (Owner-only) Swarm: 1 Config + 1 HEAD + 1 Profile + 0 Approval = 3
      expect(liveCount()).toBe(3);
      const rawInitial = variables.get(configId)!.value as {
        v: number;
        members: { approvalId: string | null }[];
      };
      expect(rawInitial.v).toBe(3);
      expect(rawInitial.members[0]!.approvalId).toBeNull();

      // Add member (N = 2 -> 2*2 + 1 = 5 live Variables)
      await joined();
      expect(liveCount()).toBe(5);

      // Add a third member (N = 3 -> 2*3 + 1 = 7 live Variables)
      const { peerId } =
        await vi.importActual<typeof KuboModule>("../src/kubo.js");
      const thirdKeys = await generateKeyPair();
      const thirdState = join(root, "third");
      await mkdir(thirdState);
      ports.identities.set(thirdState, {
        publicKey: thirdKeys.publicRaw,
        privateKey: thirdKeys.privatePkcs8,
      });
      ports.nodes.set(thirdState, {
        node: {
          ...ports.nodes.get(member.stateDir)!.node,
          repo: join(thirdState, "repo"),
          peerId: peerId(thirdKeys.publicRaw),
        },
        key: thirdKeys,
      });
      const third: SwarmContext = {
        ...member,
        stateDir: thirdState,
        env: { HOME: thirdState },
        state: new State(thirdState),
      };
      delete third.identity;
      delete third.node;
      third.state!.registerSwarm(url, "work");
      const thirdReqPath = join(root, "third-request.json");
      await requestMembership(third, url, { output: thirdReqPath });
      await approveMembership(owner, thirdReqPath);
      await swarmHeader(third, url, true);
      expect(liveCount()).toBe(7);

      const rawConfig = variables.get(configId)!.value as {
        members: { publicKey: string; approvalId: string | null }[];
      };
      const memberApprovalId = rawConfig.members.find(
        (item) => item.publicKey === ports.identities.get("member")!.publicKey,
      )!.approvalId!;
      const thirdApprovalId = rawConfig.members.find(
        (item) => item.publicKey === thirdKeys.publicRaw,
      )!.approvalId!;

      // Track Approval Variable reads for member: steady-state inspection, status, and header must make 0 approval reads.
      const memberApprovalReads: string[] = [];
      const baseMemberFetch = member.fetch!;
      member.fetch = async (input, init) => {
        const target =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const resourceId = target.split("/").at(-1) ?? "";
        if (resourceId === memberApprovalId || resourceId === thirdApprovalId)
          memberApprovalReads.push(resourceId);
        return baseMemberFetch(input, init);
      };
      await swarmMembers(member, url, true);
      await inspectSwarmStatus(member, url, true);
      await swarmHeader(member, url, true);
      const memberScope = createHash("sha256")
        .update(`https://scope.example/v1/${url.split("/").at(-2)!}`)
        .digest("hex");
      await mkdir(join(member.stateDir, "swarm-nodes", memberScope), {
        recursive: true,
      });
      await writeFile(
        join(member.stateDir, "swarm-nodes", memberScope, "node.json"),
        JSON.stringify({
          v: 1,
          scope: memberScope,
          peerId: member.node!.peerId,
          epoch: 1,
        }),
      );
      const daemonStop = new AbortController();
      await expect(
        swarmDaemon(member, daemonStop.signal, () => {
          daemonStop.abort();
          return Promise.resolve();
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(memberApprovalReads).toEqual([]);

      // Remove third member -> epoch rotates from 1 to 2; live Variables drop back to 2*2 + 1 = 5.
      await removeMember(owner, url, thirdKeys.publicRaw);
      expect(liveCount()).toBe(5);
      expect(variables.get(thirdApprovalId)!.status).toBe("deleted");
      expect(variables.get(memberApprovalId)!.status).toBe("deleted");

      const rotatedConfig = variables.get(configId)!.value as {
        v: number;
        epoch: number;
        members: { publicKey: string; approvalId: string | null }[];
      };
      expect(rotatedConfig.v).toBe(3);
      expect(rotatedConfig.epoch).toBe(2);
      const newMemberApprovalId = rotatedConfig.members.find(
        (item) => item.publicKey === ports.identities.get("member")!.publicKey,
      )!.approvalId!;
      expect(newMemberApprovalId).not.toBe(memberApprovalId);

      // On epoch change, member reads ONLY its own new Approval Variable once, then 0 times on subsequent steady-state refresh.
      const rotatedReads: string[] = [];
      member.fetch = async (input, init) => {
        const target =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const resourceId = target.split("/").at(-1) ?? "";
        if (
          resourceId === newMemberApprovalId ||
          resourceId === memberApprovalId ||
          resourceId === thirdApprovalId
        )
          rotatedReads.push(resourceId);
        return baseMemberFetch(input, init);
      };
      expect((await swarmHeader(member, url, true)).config.epoch).toBe(2);
      expect(rotatedReads).toEqual([newMemberApprovalId]);
      rotatedReads.length = 0;
      expect((await swarmHeader(member, url, true)).config.epoch).toBe(2);
      expect(rotatedReads).toEqual([]);
      third.state!.close();
    });

    it("defers isolated Pivot publication sync and daemon synchronize when 0 peers are known and HEAD is absent locally", async () => {
      await joined();
      await grantPivotAuthority(
        owner,
        url,
        ports.identities.get("member")!.publicKey,
      );
      const isolatedStore = new IpfsStore({
        backend: "local",
        dataDir: join(root, "isolated-pivot-store"),
      });
      try {
        const isolatedPivot: SwarmContext = {
          ...member,
          store: isolatedStore,
          pivot: true,
        };
        const parsed = new URL(url);
        const memberScope = createHash("sha256")
          .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
          .digest("hex");
        await mkdir(join(isolatedPivot.stateDir, "swarm-nodes", memberScope), {
          recursive: true,
        });
        await writeFile(
          join(isolatedPivot.stateDir, "swarm-nodes", memberScope, "node.json"),
          JSON.stringify({
            v: 1,
            scope: memberScope,
            peerId: isolatedPivot.node!.peerId,
            epoch: 1,
          }),
        );
        // Owner is not a Pivot and has no remote addresses; Pivot has 0 connected peers.
        ports.connections.mockResolvedValue([]);
        const synchronize = vi.fn(() => Promise.resolve());
        const controller = new AbortController();
        vi.mocked(delay).mockImplementationOnce(() => {
          controller.abort();
          controller.signal.throwIfAborted();
          return Promise.resolve();
        });
        await expect(
          swarmDaemon(isolatedPivot, controller.signal, synchronize),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(synchronize).not.toHaveBeenCalled();
      } finally {
        await isolatedStore.close();
      }
    });

    it("self-heals lost Pivot P2P listener in place across Kubo restart, restarts offline Kubo before probing, and clears receiptRpc.active on failure", async () => {
      await joined();
      const parsed = new URL(url);
      const ownerScope = createHash("sha256")
        .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
        .digest("hex");
      await mkdir(join(owner.stateDir, "swarm-nodes", ownerScope), {
        recursive: true,
      });
      await writeFile(
        join(owner.stateDir, "swarm-nodes", ownerScope, "node.json"),
        JSON.stringify({
          v: 1,
          scope: ownerScope,
          peerId: owner.node!.peerId,
          epoch: 1,
        }),
      );
      ports.connections.mockResolvedValue([]);

      const diagnostics: string[] = [];
      let latestSnapshot: (() => DaemonStatusSnapshot) | undefined;
      const snapshots: DaemonStatusSnapshot[] = [];
      const mountedTargets: string[] = [];
      const events: string[] = [];

      const actualKubo =
        await vi.importActual<typeof KuboModule>("../src/kubo.js");
      let activeListenerTarget: string | null = null;
      let failP2pLs = false;
      const p2pRpcCalls: string[] = [];

      const baseFetch = owner.fetch ?? fetch;
      const daemonFetch: typeof fetch = (input, init) => {
        const targetUrl =
          input instanceof Request ? input.url : input.toString();
        if (targetUrl.startsWith(`${owner.node!.api}/api/v0/p2p/`)) {
          p2pRpcCalls.push(targetUrl);
          if (targetUrl.includes("/p2p/ls")) {
            if (failP2pLs) {
              return Promise.resolve(
                new Response("kubo p2p/ls failed", { status: 500 }),
              );
            }
            return Promise.resolve(
              Response.json({
                Listeners: activeListenerTarget
                  ? [
                      {
                        Protocol: "/x/ipab-pivot/1.0.0",
                        ListenAddress: `/p2p/${owner.node!.peerId}`,
                        TargetAddress: activeListenerTarget,
                      },
                    ]
                  : [],
              }),
            );
          }
          if (targetUrl.includes("/p2p/close")) {
            activeListenerTarget = null;
            return Promise.resolve(Response.json({}));
          }
          if (targetUrl.includes("/p2p/listen")) {
            const args = new URL(targetUrl).searchParams.getAll("arg");
            activeListenerTarget = args[1] ?? null;
            if (activeListenerTarget) mountedTargets.push(activeListenerTarget);
            return Promise.resolve(Response.json({}));
          }
        }
        return baseFetch(input, init);
      };

      daemonKuboMocks.p2pListen.mockImplementation((...args) =>
        actualKubo.p2pListen(...args),
      );
      daemonKuboMocks.p2pClose.mockImplementation((...args) =>
        actualKubo.p2pClose(...args),
      );

      const originalStart = ports.start.getMockImplementation()!;
      ports.start.mockImplementation((...args) => {
        events.push("startNode");
        return originalStart(...args);
      });
      const originalProbe = ports.probe.getMockImplementation()!;
      ports.probe.mockImplementation((...args) => {
        events.push("probePeer");
        return originalProbe(...args);
      });

      const controller = new AbortController();
      let cycle = 0;
      vi.mocked(delay).mockImplementation(() => {
        cycle++;
        if (latestSnapshot) snapshots.push(latestSnapshot());
        if (cycle === 1) {
          // Cycle 2: simulate Kubo restart clearing in-memory p2p/ls with same nodeApi/epoch/headId
          activeListenerTarget = null;
        } else if (cycle === 2) {
          // Cycle 3: steady-state idempotent check (listener already matches)
        } else if (cycle === 3) {
          // Cycle 4: simulate Kubo offline before probing + listener wiped
          events.length = 0;
          daemonKuboMocks.nodeReady.mockResolvedValueOnce(false);
          activeListenerTarget = null;
        } else if (cycle === 4) {
          // Cycle 5: simulate p2p/ls failure -> receiptRpc.active must drop to false
          failP2pLs = true;
        } else if (cycle === 5) {
          // Cycle 6: p2p/ls recovers with stale mismatched target -> self-heals back to true
          failP2pLs = false;
          activeListenerTarget = "/ip4/127.0.0.1/tcp/19999";
        } else {
          controller.abort();
          controller.signal.throwIfAborted();
        }
        return Promise.resolve();
      });

      const pivotContext: SwarmContext = {
        ...owner,
        pivot: true,
        fetch: daemonFetch,
        diagnostic: (line) => {
          diagnostics.push(line);
        },
        daemonReady: (snapshot) => {
          latestSnapshot = snapshot;
          return Promise.resolve(() => Promise.resolve());
        },
      };

      await expect(
        swarmDaemon(pivotContext, controller.signal),
      ).rejects.toMatchObject({ name: "AbortError" });

      // All remounts reused the exact same local Pivot HTTP server loopback target (zero port churn)
      expect(mountedTargets.length).toBe(4);
      expect(new Set(mountedTargets).size).toBe(1);

      // Cycle 1: initial mount active
      expect(snapshots[0]?.swarms[0]?.receiptRpc.active).toBe(true);
      // Cycle 2: Kubo restart wiped p2p/ls -> re-mounted in place
      expect(snapshots[1]?.swarms[0]?.receiptRpc.active).toBe(true);
      expect(
        diagnostics.some((line) =>
          line.includes("Re-mounted Pivot P2P listener /x/ipab-pivot/1.0.0"),
        ),
      ).toBe(true);
      // Cycle 3: steady-state idempotent -> active remains true
      expect(snapshots[2]?.swarms[0]?.receiptRpc.active).toBe(true);
      // Cycle 4: offline Kubo restarted before probePeer
      expect(snapshots[3]?.swarms[0]?.receiptRpc.active).toBe(true);
      expect(
        diagnostics.some((line) =>
          line.includes("Managed Kubo was offline; restarted before probing"),
        ),
      ).toBe(true);
      expect(events[0]).toBe("startNode");
      // Cycle 5: p2p/ls failure -> receiptRpc.active accurately drops to false
      expect(snapshots[4]?.swarms[0]?.receiptRpc.active).toBe(false);
      // Cycle 6: stale target cleaned & re-mounted -> receiptRpc.active recovers to true
      expect(snapshots[5]?.swarms[0]?.receiptRpc.active).toBe(true);
      expect(
        p2pRpcCalls.some(
          (call) =>
            call.includes("/p2p/close") &&
            call.includes(
              `listen-address=${encodeURIComponent(`/p2p/${owner.node!.peerId}`)}`,
            ),
        ),
      ).toBe(true);
    });

    it("samples Pivot readiness immediately on direct connect even when the first daemon cycle had no online peers", async () => {
      await joined("pivot");
      await updateProfile(member, url, { pivot: true });
      const organization = config().value as unknown as Organization;
      const target = organization.members[1]!;
      const headCid = (
        variables.get(organization.headId)!.value as { root: string }
      ).root;
      const read = await daemonObservation();

      let now = 1_700_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      ports.probe.mockResolvedValue(false);
      ports.connections.mockResolvedValue([]);
      const rpc = vi
        .spyOn(pivotRpc, "pivotReadinessOverP2p")
        .mockResolvedValue({
          v: 1,
          ready: true,
          headCid,
          indexedHeadCid: headCid,
          syncError: null,
        });

      const controller = new AbortController();
      let cycle = 0;
      let cycle1Snapshot: NetworkingSnapshot | undefined;
      let cycle2Snapshot: NetworkingSnapshot | undefined;
      vi.mocked(delay).mockImplementation(async () => {
        cycle++;
        if (cycle === 1) {
          cycle1Snapshot = await read();
          // Advance only 10s (< 60s syncInterval) and bring the Pivot online via direct connection.
          now += 10_000;
          ports.connections.mockResolvedValue([
            {
              peerId: target.peerId,
              address: "/ip4/10.0.0.2/tcp/4001",
              transport: "direct",
            },
          ]);
          return;
        }
        cycle2Snapshot = await read();
        controller.abort();
        controller.signal.throwIfAborted();
      });

      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        { name: "AbortError" },
      );

      expect(cycle1Snapshot?.readiness?.[target.peerId]).toBeUndefined();
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(cycle2Snapshot?.connections?.peers).toEqual([
        {
          peerId: target.peerId,
          address: "/ip4/10.0.0.2/tcp/4001",
          transport: "direct",
        },
      ]);
      expect(cycle2Snapshot?.readiness?.[target.peerId]).toMatchObject({
        observedAt: 1_700_000_010_000,
        status: { ready: true, headCid },
        error: null,
      });
    });

    it("refreshes Pivot readiness within the 90s freshness window across 30-45s daemon cycles and keeps local Pivot sync throttled by syncInterval", async () => {
      await joined("pivot");
      await updateProfile(member, url, { pivot: true });
      const organization = config().value as unknown as Organization;
      const target = organization.members[1]!;
      const headCid = (
        variables.get(organization.headId)!.value as { root: string }
      ).root;
      const read = await daemonObservation();

      let now = 1_700_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      ports.probe.mockResolvedValue(true);
      ports.connections.mockResolvedValue([
        {
          peerId: target.peerId,
          address: "/ip4/10.0.0.2/tcp/4001",
          transport: "direct",
        },
      ]);
      const rpc = vi
        .spyOn(pivotRpc, "pivotReadinessOverP2p")
        .mockResolvedValue({
          v: 1,
          ready: true,
          headCid,
          indexedHeadCid: headCid,
          syncError: null,
        });

      const controller = new AbortController();
      let cycle = 0;
      const observedAtByCycle: Array<number | undefined> = [];
      let ageBeforeCycle3: number | undefined;
      vi.mocked(delay).mockImplementation(async () => {
        cycle++;
        const snapshot = await read();
        const observedAt = snapshot.readiness?.[target.peerId]?.observedAt;
        observedAtByCycle.push(observedAt);
        if (cycle === 1) {
          // 45s later: before the 60s syncInterval, readiness must still refresh so it never ages past 90s.
          now += 45_000;
          return;
        }
        if (cycle === 2) {
          // Advance past 90s from cycle 1 (90.5s total, 45.5s since cycle 2) before cycle 3 runs.
          now += 45_500;
          ageBeforeCycle3 =
            observedAt === undefined ? undefined : now - observedAt;
          return;
        }
        controller.abort();
        controller.signal.throwIfAborted();
      });

      await expect(swarmDaemon(owner, controller.signal)).rejects.toMatchObject(
        { name: "AbortError" },
      );

      expect(rpc).toHaveBeenCalledTimes(3);
      expect(observedAtByCycle).toEqual([
        1_700_000_000_000, 1_700_000_045_000, 1_700_000_090_500,
      ]);
      expect(ageBeforeCycle3).toBe(45_500);
      expect(ageBeforeCycle3!).toBeLessThanOrEqual(90_000);

      // Local Pivot with 0 online peers still throttles syncPivotPublications by syncInterval
      // while refreshing its own readiness after 45s.
      await updateProfile(member, url, {
        pivot: true,
        addresses: [`/ip4/8.8.8.8/tcp/4001/p2p/${target.peerId}`],
      });
      await updateProfile(owner, url, { pivot: true });
      ports.probe.mockResolvedValue(false);
      ports.connections.mockResolvedValue([]);
      vi.spyOn(pivotRpc, "mountPivotServer").mockResolvedValue({
        port: 12346,
        address: "/ip4/127.0.0.1/tcp/12346",
        listening: true,
        close: () => Promise.resolve(),
      });
      vi.spyOn(pivotRpc, "ensurePivotListener").mockResolvedValue(false);
      const pin = vi
        .spyOn(pivotService, "pinPublication")
        .mockRejectedValue(new Error("Remote Pivot offline"));
      vi.spyOn(kubo, "isRecursivelyPinned").mockResolvedValue(false);

      now = 1_700_001_000_000;
      const pivotController = new AbortController();
      let pivotCycle = 0;
      const selfObservedAt: Array<number | undefined> = [];
      const pinCounts: number[] = [];
      vi.mocked(delay).mockImplementation(async () => {
        pivotCycle++;
        selfObservedAt.push(
          (await read()).readiness?.[owner.node!.peerId]?.observedAt,
        );
        pinCounts.push(pin.mock.calls.length);
        if (pivotCycle === 1) {
          // 45s later (< 60s syncInterval): refresh self readiness without re-running syncPivotPublications.
          now += 45_000;
          return;
        }
        if (pivotCycle === 2) {
          // 20s later (65s total >= 60s syncInterval): syncPivotPublications runs again.
          now += 20_000;
          return;
        }
        pivotController.abort();
        pivotController.signal.throwIfAborted();
      });

      await expect(
        swarmDaemon({ ...owner, syncInterval: 60 }, pivotController.signal),
      ).rejects.toMatchObject({ name: "AbortError" });

      expect(selfObservedAt).toEqual([
        1_700_001_000_000, 1_700_001_045_000, 1_700_001_065_000,
      ]);
      expect(pinCounts).toEqual([1, 1, 2]);
    });

    it("wakes the sleeping daemon loop immediately when DaemonService mutates swarm topology or profile", async () => {
      await joined();
      const parsed = new URL(url);
      const ownerScope = createHash("sha256")
        .update(`${parsed.origin}/v1/${parsed.pathname.split("/")[2]!}`)
        .digest("hex");
      await mkdir(join(owner.stateDir, "swarm-nodes", ownerScope), {
        recursive: true,
      });
      await writeFile(
        join(owner.stateDir, "swarm-nodes", ownerScope, "node.json"),
        JSON.stringify({
          v: 1,
          scope: ownerScope,
          peerId: owner.node!.peerId,
          epoch: 1,
        }),
      );
      ports.connections.mockResolvedValue([]);
      vi.spyOn(pivotRpc, "mountPivotServer").mockResolvedValue({
        port: 12349,
        address: "/ip4/127.0.0.1/tcp/12349",
        listening: true,
        close: () => Promise.resolve(),
      });
      vi.spyOn(pivotRpc, "ensurePivotListener").mockResolvedValue(false);

      const controller = new AbortController();
      let latestSnapshot: (() => DaemonStatusSnapshot) | undefined;
      let apiPort = 0;
      let apiServer: ReturnType<typeof createServer> | undefined;
      let sleepCount = 0;
      let phase: "initial" | "waiting-pivot" | "waiting-remove" | "done" =
        "initial";
      let sawPivotActive = false;
      let sawSwarmRemoved = false;

      const pendingPosts: Promise<void>[] = [];
      const postApi = async (path: string, body: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${apiPort}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.ok, await res.text()).toBe(true);
      };

      vi.mocked(delay).mockImplementation((_ms, _value, options) => {
        sleepCount++;
        const snapshot = latestSnapshot?.();
        const swarm = snapshot?.swarms.find((s) => s.url === url);
        const sleepSignal = options?.signal;
        if (phase === "initial") {
          expect(swarm?.receiptRpc.active).toBe(false);
          phase = "waiting-pivot";
          // While daemon is asleep, mutate profile to pivot=true via DaemonService.
          // Without waking the sleep loop, this promise would never resolve.
          return new Promise((_resolve, reject) => {
            sleepSignal?.addEventListener(
              "abort",
              () => {
                reject(
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
                );
              },
              { once: true },
            );
            pendingPosts.push(
              postApi("/v1/swarms/governance/profile", {
                swarm: url,
                pivot: true,
                addresses: [`/ip4/8.8.8.8/tcp/4001/p2p/${owner.node!.peerId}`],
              }),
            );
          });
        }
        if (phase === "waiting-pivot") {
          if (swarm?.receiptRpc.active) {
            sawPivotActive = true;
            phase = "waiting-remove";
            // Trigger dirtyAllDiscovery + wake via swarm remove.
            return new Promise((_resolve, reject) => {
              sleepSignal?.addEventListener(
                "abort",
                () => {
                  reject(
                    Object.assign(new Error("aborted"), { name: "AbortError" }),
                  );
                },
                { once: true },
              );
              pendingPosts.push(postApi("/v1/swarms/remove", { swarm: url }));
            });
          }
          // Wait for the wake triggered after updateProfile finishes writing.
          return new Promise((_resolve, reject) => {
            sleepSignal?.addEventListener(
              "abort",
              () => {
                reject(
                  Object.assign(new Error("aborted"), { name: "AbortError" }),
                );
              },
              { once: true },
            );
          });
        }
        if (phase === "waiting-remove") {
          sawSwarmRemoved = swarm === undefined;
          phase = "done";
        }
        controller.abort();
        return Promise.reject(
          Object.assign(new Error("aborted"), { name: "AbortError" }),
        );
      });

      const ownerContext: SwarmContext = {
        ...owner,
        daemonReady: async (snapshot, _onListen, extra) => {
          latestSnapshot = snapshot;
          apiServer = createServer((req, res) => {
            if (!extra?.apiHandler?.(req, res)) {
              res.writeHead(404).end();
            }
          });
          await new Promise<void>((resolve) => {
            apiServer!.listen(0, "127.0.0.1", resolve);
          });
          const addr = apiServer.address();
          apiPort = typeof addr === "object" && addr ? addr.port : 0;
          return () =>
            new Promise<void>((resolve) => {
              apiServer?.close(() => {
                resolve();
              });
            });
        },
      };

      await expect(
        swarmDaemon(ownerContext, controller.signal),
      ).rejects.toMatchObject({ name: "AbortError" });
      await Promise.all(pendingPosts);

      expect(sleepCount).toBeGreaterThanOrEqual(3);
      expect(sawPivotActive).toBe(true);
      expect(sawSwarmRemoved).toBe(true);
    });
  },
);
