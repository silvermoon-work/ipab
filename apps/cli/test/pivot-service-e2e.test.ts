import { expect, test } from "vitest";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  generateKeyPair,
  importPrivateKeyPkcs8,
} from "@ipab/bundle/pointer/crypto";
import {
  issueScopeCertificate,
  signScopeWriteReceipt,
  uniqueId,
  valueCid,
  verifyScopeCertificate,
} from "@ipab/bundle/pointer/scope";
import { pinPublication } from "../src/pivot-service.js";
import {
  PIVOT_PROTOCOL,
  ensurePivotListener,
  mountPivotReceiptServer,
  requestPivotReceiptOverP2p,
  signPivotReceiptRequest,
  verifyPivotReceiptRequest,
} from "../src/pivot-rpc.js";
import {
  frozenPublicationClosure,
  jsonBundle,
  readSnapshot,
  typedJson,
} from "../src/swarm.js";
import { swarmStateType } from "../src/swarm-meta.js";
import {
  p2pClose,
  p2pList,
  prepareNode,
  startNode,
  stopNode,
  kuboSource,
  type KuboNode,
} from "../src/kubo.js";
import { secureNew } from "../src/identity.js";
import { kuboBinary } from "../src/kubo-install.js";

test(
  "Pivot backbone replicates published payloads after publisher shutdown and serves a fresh reader after restart and GC",
  {
    tags: ["release-e2e"],
    timeout: 240_000,
  },
  async () => {
    const base = await realpath(tmpdir());
    const root = await mkdtemp(join(base, "ipab-pivot-pin-"));
    await secureNew(root, true);
    const nodes: KuboNode[] = [];
    const stores: IpfsStore[] = [];
    const scopes = ["a", "b", "c", "d"].map((letter) => letter.repeat(64));
    const key = randomBytes(32).toString("hex");
    const url = "https://scope.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
    const controller = new AbortController();
    try {
      if (process.env.IPAB_TEST_KUBO_ARCHIVE)
        await kuboBinary(root, { archive: process.env.IPAB_TEST_KUBO_ARCHIVE });
      for (const [index, scope] of scopes.entries()) {
        const prepared = await prepareNode(root, scope, "loopback");
        const peers =
          index === 2
            ? [
                {
                  ID: nodes[1]!.peerId,
                  Addrs: nodes[1]!.addresses.map(
                    (address) => address.split("/p2p/")[0]!,
                  ),
                },
              ]
            : [];
        nodes.push(
          await startNode(root, scope, key, 1, "loopback", {
            self: prepared.peerId,
            peers,
            pivot: index === 1 || index === 2,
          }),
        );
      }
      const [writer, primary, secondary, reader] = nodes as [
        KuboNode,
        KuboNode,
        KuboNode,
        KuboNode,
      ];
      const local = new IpfsStore({ dataDir: join(root, "writer-data") });
      stores.push(local);
      const type = { contentType: "application/json" };
      const payload = await jsonBundle(local, type, {
        message: "available without publisher",
      });
      const state = await jsonBundle(local, swarmStateType, {
        v: 6,
        configUrl: url,
        templatePath: "templates",
        registryPath: "registry",
        skillPath: "skills",
        names: { payload },
      });
      const publication = dagCbor.encode({ v: 1, state: CID.parse(state) });
      const cid = CID.createV1(dagCbor.code, await sha256.digest(publication));
      await local.put(cid, publication);
      const roots = await frozenPublicationClosure(local, cid.toString());
      await pinPublication(local, roots, writer, controller.signal);
      const primaryStore = new IpfsStore({
        dataDir: join(root, "primary-data"),
      }).withLocalSource(kuboSource(primary, writer.addresses));
      stores.push(primaryStore);
      const primaryRoots = await frozenPublicationClosure(
        primaryStore,
        cid.toString(),
      );
      await pinPublication(
        primaryStore,
        primaryRoots,
        primary,
        controller.signal,
      );
      await stopNode(writer);
      const secondaryStore = new IpfsStore({
        dataDir: join(root, "secondary-data"),
      }).withLocalSource(kuboSource(secondary, primary.addresses));
      stores.push(secondaryStore);
      const secondaryRoots = await frozenPublicationClosure(
        secondaryStore,
        cid.toString(),
      );
      await pinPublication(
        secondaryStore,
        secondaryRoots,
        secondary,
        controller.signal,
      );
      await pinPublication(
        secondaryStore,
        secondaryRoots,
        secondary,
        controller.signal,
      );
      await stopNode(primary);
      await stopNode(secondary);
      const restarted = await startNode(root, scopes[2]!, key, 1, "loopback", {
        self: secondary.peerId,
        peers: [],
        pivot: true,
      });
      nodes[2] = restarted;
      const gc = await fetch(`${restarted.api}/api/v0/repo/gc`, {
        method: "POST",
        headers: { authorization: `Bearer ${restarted.auth}` },
        signal: AbortSignal.timeout(15_000),
      });
      expect(gc.ok, await gc.text()).toBe(true);
      const fresh = IpfsStore.fromClient(
        kuboSource(reader, restarted.addresses),
      );
      stores.push(fresh);
      expect(
        (
          await readSnapshot(fresh, cid.toString(), url)
        ).names.payload!.toString(),
      ).toBe(payload);
      expect(await typedJson(fresh, payload, type)).toEqual({
        message: "available without publisher",
      });
    } finally {
      controller.abort();
      for (const store of stores) await store.close();
      for (const node of nodes) await stopNode(node);
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  },
);

test(
  "Pivot issues a ScopeWriteReceipt over private Kubo libp2p stream mounting without exposing a public HTTP port",
  {
    tags: ["release-e2e"],
    timeout: 180_000,
  },
  async () => {
    const base = await realpath(tmpdir());
    const root = await mkdtemp(join(base, "ipab-pivot-p2p-"));
    await secureNew(root, true);
    const nodes: KuboNode[] = [];
    const scopes = ["e".repeat(64), "f".repeat(64)];
    const key = randomBytes(32).toString("hex");
    const controller = new AbortController();
    let mounted: { address: string; close: () => Promise<void> } | undefined;
    try {
      if (process.env.IPAB_TEST_KUBO_ARCHIVE)
        await kuboBinary(root, { archive: process.env.IPAB_TEST_KUBO_ARCHIVE });
      const pivotPrep = await prepareNode(root, scopes[0]!, "loopback");
      const pivotNode = await startNode(root, scopes[0]!, key, 1, "loopback", {
        self: pivotPrep.peerId,
        peers: [],
        pivot: true,
      });
      nodes.push(pivotNode);
      const memberPrep = await prepareNode(root, scopes[1]!, "loopback");
      const memberNode = await startNode(root, scopes[1]!, key, 1, "loopback", {
        self: memberPrep.peerId,
        peers: [
          {
            ID: pivotNode.peerId,
            Addrs: pivotNode.addresses.map((a) => a.split("/p2p/")[0]!),
          },
        ],
        pivot: false,
      });
      nodes.push(memberNode);

      const ownerKey = await generateKeyPair();
      const pivotKey = await generateKeyPair();
      const memberKey = await generateKeyPair();
      const service = "https://scope.example";
      const scopeId = "0123456789abcdef";
      const headId = "fedcba9876543210";
      const pivotCert = await issueScopeCertificate(
        {
          v: 1,
          service,
          scopeId,
          subject: pivotKey.publicRaw,
          write: [headId, "1111111111111111"],
        },
        await importPrivateKeyPkcs8(ownerKey.privatePkcs8),
      );
      mounted = await mountPivotReceiptServer(pivotNode, async (request) => {
        expect(request.member).toBe(memberKey.publicRaw);
        await verifyPivotReceiptRequest(request, memberNode.peerId);
        return signScopeWriteReceipt({
          service: request.service,
          scopeId: request.scopeId,
          variableId: request.headId,
          value: { root: request.root },
          ifCid: request.ifCid,
          idempotencyKey: request.idempotencyKey,
          signer: {
            publicKey: pivotKey.publicRaw,
            privateKey: pivotKey.privatePkcs8,
            certificate: pivotCert,
          },
        });
      });

      const candidateBytes = dagCbor.encode({
        v: 1,
        writer: memberKey.publicRaw,
      });
      const candidateRoot = CID.createV1(
        dagCbor.code,
        await sha256.digest(candidateBytes),
      ).toString();
      const ifCid = await valueCid({ root: candidateRoot });
      const idempotencyKey = uniqueId();
      const request = await signPivotReceiptRequest(
        {
          service,
          scopeId,
          headId,
          epoch: 1,
          root: candidateRoot,
          ifCid,
          idempotencyKey,
          member: memberKey.publicRaw,
          addresses: memberNode.addresses,
        },
        memberKey.privatePkcs8,
      );
      const receipt = await requestPivotReceiptOverP2p(
        memberNode,
        pivotNode.peerId,
        pivotNode.addresses,
        request,
        controller.signal,
      );
      expect(receipt.subject).toBe(pivotKey.publicRaw);
      expect(receipt.value).toEqual({ root: candidateRoot });
      expect(receipt.ifCid).toBe(ifCid);
      expect(receipt.idempotencyKey).toBe(idempotencyKey);
      expect(receipt.certificate).toBeDefined();
      await verifyScopeCertificate(
        receipt.certificate!,
        ownerKey.publicRaw,
        service,
        scopeId,
        headId,
        pivotKey.publicRaw,
      );

      // TC-E1a: close the inbound P2P listener externally and verify ensurePivotListener self-heals
      await p2pClose(pivotNode, {
        protocol: PIVOT_PROTOCOL,
        listenAddress: `/p2p/${pivotNode.peerId}`,
      });
      expect(
        (await p2pList(pivotNode)).filter(
          (entry) =>
            entry.protocol === PIVOT_PROTOCOL &&
            entry.listenAddress === `/p2p/${pivotNode.peerId}`,
        ),
      ).toEqual([]);
      expect(await ensurePivotListener(pivotNode, mounted.address)).toBe(true);
      expect(await ensurePivotListener(pivotNode, mounted.address)).toBe(false);
      const afterCloseKey = uniqueId();
      const afterCloseRequest = await signPivotReceiptRequest(
        {
          service,
          scopeId,
          headId,
          epoch: 1,
          root: candidateRoot,
          ifCid,
          idempotencyKey: afterCloseKey,
          member: memberKey.publicRaw,
          addresses: memberNode.addresses,
        },
        memberKey.privatePkcs8,
      );
      const afterCloseReceipt = await requestPivotReceiptOverP2p(
        memberNode,
        pivotNode.peerId,
        pivotNode.addresses,
        afterCloseRequest,
        controller.signal,
      );
      expect(afterCloseReceipt.idempotencyKey).toBe(afterCloseKey);

      // TC-E1b: restart Kubo reusing the same node.api and verify ensurePivotListener restores RPC
      await stopNode(pivotNode);
      const restartedPivot = await startNode(
        root,
        scopes[0]!,
        key,
        1,
        "loopback",
        {
          self: pivotPrep.peerId,
          peers: [],
          pivot: true,
        },
      );
      nodes[0] = restartedPivot;
      expect(restartedPivot.api).toBe(pivotNode.api);
      expect(await p2pList(restartedPivot)).toEqual([]);
      expect(await ensurePivotListener(restartedPivot, mounted.address)).toBe(
        true,
      );
      const restartedListeners = (await p2pList(restartedPivot)).filter(
        (entry) =>
          entry.protocol === PIVOT_PROTOCOL &&
          entry.listenAddress === `/p2p/${restartedPivot.peerId}`,
      );
      expect(restartedListeners).toEqual([
        {
          protocol: PIVOT_PROTOCOL,
          listenAddress: `/p2p/${restartedPivot.peerId}`,
          targetAddress: mounted.address,
        },
      ]);
      const afterRestartKey = uniqueId();
      const afterRestartRequest = await signPivotReceiptRequest(
        {
          service,
          scopeId,
          headId,
          epoch: 1,
          root: candidateRoot,
          ifCid,
          idempotencyKey: afterRestartKey,
          member: memberKey.publicRaw,
          addresses: memberNode.addresses,
        },
        memberKey.privatePkcs8,
      );
      const afterRestartReceipt = await requestPivotReceiptOverP2p(
        memberNode,
        restartedPivot.peerId,
        restartedPivot.addresses,
        afterRestartRequest,
        controller.signal,
      );
      expect(afterRestartReceipt.idempotencyKey).toBe(afterRestartKey);
    } finally {
      controller.abort();
      await mounted?.close();
      for (const node of nodes) await stopNode(node);
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  },
);
