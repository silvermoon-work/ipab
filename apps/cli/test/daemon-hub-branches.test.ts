import { EventEmitter } from "node:events";
import {
  access,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeSchema } from "@ipab/bundle";
import { initHub, startHubServer } from "@ipab/hub";
import { HubError } from "@ipab/hub-protocol";
import { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_ALIAS, LOCAL_SWARM_URL } from "../src/config.js";
import {
  copyReachableBlocks,
  DaemonHubManager,
  wrapHubError,
} from "../src/daemon-hub.js";
import {
  DaemonHttpRouter,
  type DaemonHttpRouterHost,
} from "../src/daemon-service/http-router.js";
import {
  DaemonMcpBackendFactory,
  type DaemonMcpBackendHost,
} from "../src/daemon-service/mcp-backend.js";
import { HostError } from "../src/host-error.js";
import {
  getHubSwarm,
  hubSwarmsPath,
  saveHubSwarm,
  setDefaultHubSwarmAlias,
} from "../src/hub-store.js";
import { accountIdentity } from "../src/identity.js";
import type { InProcessKeyedMutex } from "../src/swarm.js";
import { app, content } from "./helpers.js";

const passthroughMutex: InProcessKeyedMutex = {
  run: (_key, fn) => fn(),
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function setupHubManager(options?: {
  readonly withDiagnostic?: boolean;
}) {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-dh-branches-"),
  );
  cleanups.push(() => rm(root, { recursive: true, force: true }));

  const ownerHome = join(root, "owner-home");
  const memberHome = join(root, "member-home");
  const memberState = join(root, "member-state");
  const hubDir = join(root, "hub-data");
  const ownerEnv: NodeJS.ProcessEnv = {
    HOME: ownerHome,
    USERPROFILE: ownerHome,
  };
  const memberEnv: NodeJS.ProcessEnv = {
    HOME: memberHome,
    USERPROFILE: memberHome,
  };

  const ownerIdentity = await accountIdentity(ownerEnv, true);
  const initialized = await initHub({
    hubDir,
    name: "Branch Hub",
    ownerIdentity,
  });
  const hub = await startHubServer({
    hubDir,
    host: "127.0.0.1",
    port: 0,
  });
  cleanups.push(() => hub.close());

  const diagnostics: string[] = [];
  const manager = new DaemonHubManager({
    stateDir: memberState,
    env: memberEnv,
    mutex: passthroughMutex,
    ...(options?.withDiagnostic
      ? { onDiagnostic: (text) => diagnostics.push(text) }
      : {}),
  });

  const joinAndConnect = async (alias = "work") => {
    const joined = await manager.join({
      url: hub.url,
      owner: initialized.owner,
      name: "Bob",
      note: "hello",
      alias,
    });
    await hub.engine.reviewJoinRequest(initialized.owner, {
      requestId: joined.requestId,
      decision: "approve",
    });
    const connected = await manager.connect({
      url: hub.url,
      owner: initialized.owner,
      alias,
      swarmId: initialized.swarmId,
    });
    return { joined, connected };
  };

  const makeOfflineManager = () =>
    new DaemonHubManager({
      stateDir: memberState,
      env: memberEnv,
      mutex: passthroughMutex,
      fetchImpl: () => Promise.reject(new TypeError("network offline")),
      onDiagnostic: (text) => diagnostics.push(text),
    });

  return {
    root,
    ownerEnv,
    memberEnv,
    memberState,
    ownerIdentity,
    initialized,
    hub,
    manager,
    diagnostics,
    joinAndConnect,
    makeOfflineManager,
  };
}

describe(
  "DaemonHubManager branch coverage (unit & offline/error paths)",
  { tags: ["unit"], timeout: 90_000 },
  () => {
    it("wrapHubError formats single, multi, and malformed PATH_CONFLICT details, non-409 HubError, and non-HubError", () => {
      // Single conflict with explicit baseCid, oursCid, theirsCid, string seq, and headCid
      try {
        wrapHubError(
          new HubError(409, "PATH_CONFLICT", "conflict", {
            seq: "7",
            headCid: "bafy-head",
            conflicts: [
              {
                path: "docs/a",
                expectedCid: "bafy-exp",
                actualCid: "bafy-act",
                baseCid: "bafy-base",
                oursCid: "bafy-ours",
                theirsCid: "bafy-theirs",
              },
            ],
          }),
        );
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(HostError);
        const hostErr = err as HostError;
        expect(hostErr.exitCode).toBe(3);
        expect(hostErr.code).toBe("PATH_CONFLICT");
        expect(hostErr.message).toContain("ours=bafy-ours");
        expect(hostErr.message).toContain("seq=7");
        expect(hostErr.details?.path).toBe("docs/a");
        expect(hostErr.details?.baseCid).toBe("bafy-base");
      }

      // Multiple conflicts with missing/non-string fields, no headCid, missing seq
      try {
        wrapHubError(
          new HubError(409, "PATH_CONFLICT", "multi", {
            conflicts: [
              {
                path: 123,
                expectedCid: 456,
                actualCid: 789,
                baseCid: 111,
                oursCid: 222,
                theirsCid: 333,
              },
              { path: "docs/b" },
            ],
          }),
        );
        expect.unreachable();
      } catch (err) {
        const hostErr = err as HostError;
        expect(hostErr.exitCode).toBe(3);
        expect(hostErr.details?.path).toBeUndefined();
        expect(hostErr.message).not.toContain("headCid=");
      }

      // PATH_CONFLICT without details or array conflicts
      try {
        wrapHubError(new HubError(409, "PATH_CONFLICT", "bare"));
        expect.unreachable();
      } catch (err) {
        const hostErr = err as HostError;
        expect(hostErr.exitCode).toBe(3);
        expect(hostErr.details?.conflicts).toEqual([]);
      }

      // Non-409 HubError
      expect(() =>
        wrapHubError(new HubError(403, "FORBIDDEN", "no write")),
      ).toThrowError(HostError);

      // Non-HubError passthrough
      const plain = new TypeError("plain error");
      expect(() => wrapHubError(plain)).toThrow(plain);
    });

    it("copyReachableBlocks traverses dag-cbor (nested CIDs, arrays, objects, Uint8Array), dag-pb, deduplicates, and honors AbortSignal", async () => {
      const root = await mkdtemp(join(await realpath(tmpdir()), "ipab-copy-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));

      const src = new IpfsStore({ dataDir: join(root, "src") });
      const dst = new IpfsStore({ dataDir: join(root, "dst") });
      cleanups.push(() => src.close());
      cleanups.push(() => dst.close());

      const rawBytes = new TextEncoder().encode("leaf-data");
      const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
      await src.put(rawCid, rawBytes);

      const pbBytes = dagPb.encode({
        Links: [
          { Name: "a", Hash: rawCid, Tsize: rawBytes.byteLength },
          { Name: "dup", Hash: rawCid, Tsize: rawBytes.byteLength },
        ],
      });
      const pbCid = CID.createV1(dagPb.code, await sha256.digest(pbBytes));
      await src.put(pbCid, pbBytes);

      const cborBytes = dagCbor.encode({
        direct: pbCid,
        list: [rawCid, "text", 42],
        nested: { again: pbCid },
        bin: new Uint8Array([1, 2, 3]),
      });
      const cborCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(cborBytes),
      );
      await src.put(cborCid, cborBytes);

      const copied = await copyReachableBlocks(src, dst, cborCid);
      expect(copied).toBe(3);

      const controller = new AbortController();
      controller.abort(new Error("cancelled"));
      await expect(
        copyReachableBlocks(src, dst, cborCid, controller.signal),
      ).rejects.toThrow("cancelled");
    });

    it("validates join, connect, remove, updateProfile, clearLegacyDefaultAlias, members, sync, and probe", async () => {
      const { memberState, initialized, hub, manager } = await setupHubManager({
        withDiagnostic: true,
      });

      // Unknown entry
      await expect(manager.requireEntry("missing-alias")).rejects.toMatchObject(
        { code: "SWARM_NOT_FOUND" },
      );

      // join validation errors
      await expect(
        manager.join({ url: hub.url, owner: "   " }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        manager.join({
          url: hub.url,
          owner: initialized.owner,
          swarmId: "NOT-HEX",
        }),
      ).rejects.toMatchObject({ exitCode: 2 });

      // connect validation errors
      await expect(
        manager.connect({ url: hub.url, owner: "" }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        manager.connect({
          url: hub.url,
          owner: initialized.owner,
          swarmId: "short",
        }),
      ).rejects.toMatchObject({ exitCode: 2 });

      // Join & connect with default derived alias (omitting alias)
      const joinedDefault = await manager.join({
        url: hub.url,
        owner: initialized.owner,
        swarmId: initialized.swarmId,
      });
      expect(joinedDefault.alias).toBe("127-0-0-1");
      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joinedDefault.requestId,
        decision: "approve",
      });
      const controller = new AbortController();
      const connectedDefault = await manager.connect({
        url: hub.url,
        owner: initialized.owner,
        signal: controller.signal,
      });
      expect(connectedDefault.alias).toBe("127-0-0-1");

      // ALIAS_CONFLICT on both join and connect when bound to a different owner
      await expect(
        manager.join({
          url: hub.url,
          owner: "other-owner-key",
          alias: "127-0-0-1",
        }),
      ).rejects.toMatchObject({ code: "ALIAS_CONFLICT" });
      await expect(
        manager.connect({
          url: hub.url,
          owner: "other-owner-key",
          alias: "127-0-0-1",
        }),
      ).rejects.toMatchObject({ code: "ALIAS_CONFLICT" });

      // clearLegacyDefaultAlias (both when set and when already null)
      await setDefaultHubSwarmAlias(memberState, "127-0-0-1");
      await manager.clearLegacyDefaultAlias();
      await manager.clearLegacyDefaultAlias();

      // remove built-in local rejected; nonexistent returns undefined; valid removes
      await expect(manager.remove(LOCAL_SWARM_ALIAS)).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
      await expect(manager.remove(LOCAL_SWARM_URL)).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
      expect(await manager.remove("does-not-exist")).toBeUndefined();
      const removed = await manager.remove("127-0-0-1");
      expect(removed).toMatchObject({ removed: "127-0-0-1", hub: true });

      // Re-connect as "work" (caller is already an approved member)
      await manager.connect({
        url: hub.url,
        owner: initialized.owner,
        alias: "work",
        swarmId: initialized.swarmId,
      });

      // updateProfile: empty name rejected, without description, with description
      await expect(
        manager.updateProfile("work", { name: "   " }),
      ).rejects.toMatchObject({ exitCode: 2 });
      const prof1 = await manager.updateProfile("work", { name: "Bob Only" });
      expect(prof1.description).toBeUndefined();
      const prof2 = await manager.updateProfile("work", {
        name: "Bob Full",
        description: "Desc",
      });
      expect(prof2.description).toBe("Desc");

      // members, sync (unchanged then changed), probe
      const mems = await manager.members("work", { signal: controller.signal });
      expect(mems.members.length).toBeGreaterThan(0);

      const sync1 = await manager.sync("work", { signal: controller.signal });
      expect(sync1.updated).toBe(false);

      const entry = await manager.requireEntry("work");
      const probed = await manager.probe(entry, controller.signal);
      expect(probed.swarmId).toBe(initialized.swarmId);
    });

    it("covers online/offline meta parsing (.ipab/meta fallback), offline fsLs/fsStat/fsCat/get/bridge/withVerifiedFsStore, and corrupt offline cache rejection", async () => {
      const {
        root,
        memberState,
        hub,
        manager,
        joinAndConnect,
        makeOfflineManager,
      } = await setupHubManager({ withDiagnostic: true });
      await joinAndConnect("work");

      const localStore = new IpfsStore({ dataDir: join(root, "local-ipfs") });
      cleanups.push(() => localStore.close());

      // Prepare files: a published bundle, a raw file, a single-entry bundle, a raw dag-cbor block, and a legacy .ipab/meta
      const noteFile = join(root, "hello.txt");
      await writeFile(noteFile, "hello offline world!");
      const pubRes = await manager.fsSet("work", {
        path: "docs/published-hello",
        source: noteFile,
        expect: null,
        sourceStore: localStore,
      });
      expect(pubRes.cid).toBeTruthy();

      // Raw file block at docs/hello.txt
      const rawFileBytes = new TextEncoder().encode("hello offline world!");
      const rawFileCid = CID.createV1(0x55, await sha256.digest(rawFileBytes));
      await localStore.put(rawFileCid, rawFileBytes);
      await manager.fsSet("work", {
        path: "docs/hello.txt",
        cid: rawFileCid.toString(),
        sourceStore: localStore,
      });

      // Single-entry bundle at docs/single-bundle
      const bundleCid = (
        await content(localStore, { body: "single-body-content" })
      ).root;
      await manager.fsSet("work", {
        path: "docs/single-bundle",
        cid: bundleCid,
        sourceStore: localStore,
      });

      // Raw dag-cbor block at docs/cbor-block
      const cborBytes = dagCbor.encode({ hello: "cbor" });
      const cborCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(cborBytes),
      );
      await localStore.put(cborCid, cborBytes);
      await manager.fsSet("work", {
        path: "docs/cbor-block",
        cid: cborCid.toString(),
        sourceStore: localStore,
      });

      // Legacy .ipab/meta with registryPath (to test fallback when entry.json is absent/unreadable)
      const legacyMetaFile = join(root, "legacy-meta.json");
      await writeFile(
        legacyMetaFile,
        JSON.stringify({
          appPath: "custom/apps",
          registryPath: "custom/bindings",
          templatePath: "custom/templates",
          skillPath: "custom/skills",
        }),
      );
      await manager.fsSet("work", {
        path: ".ipab/meta",
        source: legacyMetaFile,
        sourceStore: localStore,
      });

      // Online reads populate the verified offline cache
      const controller = new AbortController();
      await manager.status("work", { signal: controller.signal });
      await manager.fsLs("work", {
        path: "/",
        all: true,
        recursive: true,
        signal: controller.signal,
      });
      await manager.fsCat("work", {
        path: "docs/hello.txt",
        signal: controller.signal,
      });
      await manager.fsCat("work", {
        path: "docs/single-bundle",
        signal: controller.signal,
      });
      await manager.fsCat("work", {
        cid: cborCid.toString(),
        raw: true,
        signal: controller.signal,
      });
      await manager.fsCat("work", {
        path: ".ipab/meta",
        signal: controller.signal,
      });

      // Bridge online with string ref and with HubSwarmEntry + CID
      const bridgeDst = new IpfsStore({ dataDir: join(root, "bridge-dst") });
      cleanups.push(() => bridgeDst.close());
      const entry = await manager.requireEntry("work");
      const bridged1 = await manager.bridgeCidToStore(
        "work",
        bundleCid,
        bridgeDst,
        { signal: controller.signal },
      );
      expect(bridged1.copiedBlocks).toBeGreaterThan(0);

      // Online withVerifiedFsStore (network) + HostError passthrough
      const netSource = await manager.withVerifiedFsStore(
        entry,
        controller.signal,
        ({ source }) => Promise.resolve(source),
      );
      expect(netSource).toBe("network");
      await expect(
        manager.withVerifiedFsStore(entry, undefined, () =>
          Promise.reject(new HostError("boom", 2, "VALIDATION_ERROR")),
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // --- Switch to OFFLINE manager (all fetch calls fail with network error -> HUB_UNAVAILABLE) ---
      const offlineMgr = makeOfflineManager();

      // Offline status & meta
      const offStatus = await offlineMgr.status("work", {
        signal: controller.signal,
      });
      expect(offStatus.offline).toBe(true);
      const offMeta = await offlineMgr.meta("work");
      expect(offMeta.offline).toBe(true);
      // refresh: true while offline must reject with HUB_UNAVAILABLE
      await expect(
        offlineMgr.status("work", { refresh: true }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });

      // Offline fsLs: root (all: false and all: true), subpath, recursive, NOT_FOUND, refresh: true
      const offLsRoot = await offlineMgr.fsLs("work", {
        path: "/",
        all: false,
        recursive: true,
        signal: controller.signal,
      });
      expect(offLsRoot.offline).toBe(true);
      expect(offLsRoot.entries.some((e) => e.path === "docs/hello.txt")).toBe(
        true,
      );
      const offLsSub = await offlineMgr.fsLs("work", {
        path: "docs",
        all: true,
      });
      expect(offLsSub.entries.length).toBeGreaterThanOrEqual(3);
      await expect(
        offlineMgr.fsLs("work", { path: "no/such/path" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        offlineMgr.fsLs("work", { path: "/", refresh: true }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });

      // Offline fsStat: root dir, bundle dir (isBundle: true), file, NOT_FOUND, refresh: true
      const offStatRoot = await offlineMgr.fsStat("work", {
        path: "/",
        signal: controller.signal,
      });
      expect(offStatRoot).toMatchObject({ kind: "directory", offline: true });
      const offStatBundle = await offlineMgr.fsStat("work", {
        path: "docs/single-bundle",
      });
      expect(offStatBundle).toMatchObject({
        kind: "directory",
        isBundle: true,
        offline: true,
      });
      const offStatFile = await offlineMgr.fsStat("work", {
        path: "docs/hello.txt",
      });
      expect(offStatFile).toMatchObject({ kind: "file", offline: true });
      await expect(
        offlineMgr.fsStat("work", { path: "missing/file" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        offlineMgr.fsStat("work", { path: "/", refresh: true }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });

      // Offline fsCat: file with offset/limit (truncated), offset >= size, single-entry bundle, root/dir -> IS_DIRECTORY, NOT_FOUND
      const offCatSlice = await offlineMgr.fsCat("work", {
        path: "docs/hello.txt",
        offset: 6,
        limit: 7,
        signal: controller.signal,
      });
      expect(new TextDecoder().decode(offCatSlice.bytes)).toBe("offline");
      expect(offCatSlice.truncated).toBe(true);
      expect(offCatSlice.offline).toBe(true);

      const offCatPastEnd = await offlineMgr.fsCat("work", {
        path: "docs/hello.txt",
        offset: 999,
      });
      expect(offCatPastEnd.bytes.byteLength).toBe(0);

      const offCatBundle = await offlineMgr.fsCat("work", {
        path: "docs/single-bundle",
      });
      expect(new TextDecoder().decode(offCatBundle.bytes)).toContain(
        "single-body-content",
      );
      expect(offCatBundle.entryPath).toBeTruthy();

      await expect(
        offlineMgr.fsCat("work", { path: "/" }),
      ).rejects.toMatchObject({ code: "IS_DIRECTORY" });
      await expect(
        offlineMgr.fsCat("work", { path: "docs" }),
      ).rejects.toMatchObject({ code: "IS_DIRECTORY" });
      await expect(
        offlineMgr.fsCat("work", { path: "docs/missing" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Offline fsCat by CID: with subpath (found & missing), dag-cbor raw:false -> NOT_A_FILE, raw:true -> bytes
      const offCatCidSub = await offlineMgr.fsCat("work", {
        cid: bundleCid,
        subpath: ".bundle.yaml",
      });
      expect(offCatCidSub.bytes.byteLength).toBeGreaterThan(0);
      await expect(
        offlineMgr.fsCat("work", { cid: bundleCid, subpath: "nope.txt" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        offlineMgr.fsCat("work", { cid: cborCid.toString(), raw: false }),
      ).rejects.toMatchObject({ code: "NOT_A_FILE" });
      const offCatCborRaw = await offlineMgr.fsCat("work", {
        cid: cborCid.toString(),
        raw: true,
      });
      expect(offCatCborRaw.kind).toBe("cbor");

      // Offline get: by path, by cid, NOT_FOUND, refresh: true
      const exportFile = join(root, "exported-hello.txt");
      const offGetPath = await offlineMgr.get("work", {
        path: "docs/hello.txt",
        destination: exportFile,
        signal: controller.signal,
      });
      expect(offGetPath.offline).toBe(true);
      expect(await readFile(exportFile, "utf-8")).toBe("hello offline world!");

      const exportCidDir = join(root, "exported-cid");
      const offGetCid = await offlineMgr.get("work", {
        cid: bundleCid,
        destination: exportCidDir,
        raw: true,
      });
      expect(offGetCid.offline).toBe(true);
      await expect(
        offlineMgr.get("work", { path: "no/such/file" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        offlineMgr.get("work", { path: "docs/hello.txt", refresh: true }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });

      // Offline bridgeCidToStore (cached succeeds, missing block rejects HUB_UNAVAILABLE)
      const offBridgeDst = new IpfsStore({
        dataDir: join(root, "off-bridge-dst"),
      });
      cleanups.push(() => offBridgeDst.close());
      const offBridged = await offlineMgr.bridgeCidToStore(
        entry,
        CID.parse(bundleCid),
        offBridgeDst,
      );
      expect(offBridged.copiedBlocks).toBeGreaterThan(0);
      const missingCid = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("not-in-cache")),
      );
      await expect(
        offlineMgr.bridgeCidToStore(entry, missingCid, offBridgeDst),
      ).rejects.toThrow();

      // Offline withVerifiedFsStore
      const offSource = await offlineMgr.withVerifiedFsStore(
        entry,
        controller.signal,
        ({ source }) => Promise.resolve(source),
      );
      expect(offSource).toBe("offline-cache");

      // Corrupt/invalid offline state checks:
      // 1. authorityEpoch rollback (knownAuthorityEpoch > cached epoch)
      const savedEntry = (await getHubSwarm(memberState, "work"))!;
      await saveHubSwarm(memberState, {
        ...savedEntry,
        knownAuthorityEpoch: 999,
      });
      await expect(offlineMgr.status("work")).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });

      // 2. Corrupt head block (v !== 1)
      const cacheStore = new IpfsStore({ dataDir: offlineMgr.cacheDir });
      cleanups.push(() => cacheStore.close());
      const badHeadBytes = dagCbor.encode({ v: 2 });
      const badHeadCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(badHeadBytes),
      );
      await cacheStore.put(badHeadCid, badHeadBytes);
      await saveHubSwarm(memberState, {
        ...savedEntry,
        lastHeadCid: badHeadCid.toString(),
      });
      await expect(offlineMgr.status("work")).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });

      // 3. Corrupt snapshot block (v !== 1)
      const badSnapBytes = dagCbor.encode({ v: 2 });
      const badSnapCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(badSnapBytes),
      );
      await cacheStore.put(badSnapCid, badSnapBytes);
      const headToBadSnap = dagCbor.encode({ v: 1, current: badSnapCid });
      const headToBadSnapCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(headToBadSnap),
      );
      await cacheStore.put(headToBadSnapCid, headToBadSnap);
      await saveHubSwarm(memberState, {
        ...savedEntry,
        lastHeadCid: headToBadSnapCid.toString(),
      });
      await expect(offlineMgr.status("work")).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });

      // 4. Missing lastHeadCid -> openOfflineVerifiedState returns null
      await saveHubSwarm(memberState, {
        alias: "no-head",
        url: hub.url,
        owner: savedEntry.owner,
        knownAuthorityEpoch: 1,
      });
      await expect(offlineMgr.status("no-head")).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });
    });

    it("covers fsSet CAS, setBinding/removeBinding/listBindings/resolveBinding, setApp/removeApp/listApps/resolveAppByName, and listTypeSkills error & edge paths", async () => {
      const { root, manager, joinAndConnect } = await setupHubManager({
        withDiagnostic: true,
      });
      await joinAndConnect("work");

      const localStore = new IpfsStore({ dataDir: join(root, "local-ipfs") });
      cleanups.push(() => localStore.close());

      // Empty listings when ipab/bindings, ipab/apps, ipab/skills/types do not exist yet
      expect((await manager.listBindings("work")).items).toEqual([]);
      expect((await manager.listApps("work")).items).toEqual([]);
      expect((await manager.listTypeSkills("work")).items).toEqual([]);
      expect(
        await manager.resolveAppByName("work", "missing-app"),
      ).toBeUndefined();

      const schema1 = await encodeSchema({
        contentType: "application/json",
        schema: { title: "S1", type: "object" },
      });
      const schema2 = await encodeSchema({
        contentType: "application/json",
        schema: { title: "S2", type: "object" },
      });
      const s1Cid = schema1.cid.toString();
      const s2Cid = schema2.cid.toString();

      expect(await manager.resolveBinding("work", s1Cid)).toBeUndefined();

      // Build two valid App bundles and one non-App bundle
      const app1Cid = await app(localStore, "module.exports = { v: 1 };");
      const app2Cid = await app(localStore, "module.exports = { v: 2 };");
      const nonAppCid = (await content(localStore, { kind: "not-an-app" }))
        .root;

      // fsSet: first write content, then update with matching expect, then CAS conflict
      const baseRes = await manager.fsSet("work", {
        path: "docs/art",
        cid: nonAppCid,
        sourceStore: localStore,
      });
      const art2Cid = (await content(localStore, { kind: "updated-art", v: 2 }))
        .root;
      const pubArt = await manager.fsSet("work", {
        path: "docs/art",
        cid: art2Cid,
        expect: baseRes.cid,
        sourceStore: localStore,
      });
      expect(pubArt.cid).toBe(art2Cid);
      // Stale expect -> PATH_CONFLICT (exitCode 3)
      await expect(
        manager.fsSet("work", {
          path: "docs/art",
          cid: nonAppCid,
          expect: baseRes.cid,
          sourceStore: localStore,
        }),
      ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

      // setBinding rejects non-App CID (from localStore AND from Hub store)
      await expect(
        manager.setBinding("work", {
          schemaCid: s1Cid,
          appCid: nonAppCid,
          sourceStore: localStore,
        }),
      ).rejects.toThrow(/App Bundle CID/);
      await expect(
        manager.setBinding("work", {
          schemaCid: s1Cid,
          appCid: nonAppCid,
        }),
      ).rejects.toThrow(/App Bundle CID/);

      // setBinding valid (from localStore), idempotent repeat, conflict without replace, overwrite with replace
      const bound1 = await manager.setBinding("work", {
        schemaCid: s1Cid,
        appCid: app1Cid,
        sourceStore: localStore,
      });
      expect(bound1.appCid).toBe(app1Cid);
      const bound1Again = await manager.setBinding("work", {
        schemaCid: s1Cid,
        appCid: app1Cid,
      });
      expect(bound1Again.appCid).toBe(app1Cid);
      await expect(
        manager.setBinding("work", {
          schemaCid: s1Cid,
          appCid: app2Cid,
          sourceStore: localStore,
        }),
      ).rejects.toThrow(/--replace/);
      const boundReplaced = await manager.setBinding("work", {
        schemaCid: s1Cid,
        appCid: app2Cid,
        replace: true,
        sourceStore: localStore,
      });
      expect(boundReplaced.appCid).toBe(app2Cid);

      // Non-CID entry under ipab/bindings is skipped by listBindings
      await manager.fsSet("work", {
        path: "ipab/bindings/not-a-cid",
        cid: nonAppCid,
        sourceStore: localStore,
      });
      const bindingsList = await manager.listBindings("work");
      expect(bindingsList.items.map((b) => b.schemaCid)).toEqual([s1Cid]);
      expect((await manager.resolveBinding("work", s1Cid))?.appCid).toBe(
        app2Cid,
      );

      // removeBinding: missing schema throws, existing schema removes
      await expect(
        manager.removeBinding("work", { schemaCid: s2Cid }),
      ).rejects.toThrow(/No association exists/);

      // setApp error & edge paths
      await expect(
        manager.setApp("work", {
          name: "my-app",
          cid: app1Cid,
          replace: true,
          expect: null,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // Create app with expect: null
      const set1 = await manager.setApp("work", {
        name: "my-app",
        cid: app1Cid,
        expect: null,
        sourceStore: localStore,
      });
      expect(set1.updated).toBe(true);

      // Expect mismatch -> PATH_CONFLICT
      await expect(
        manager.setApp("work", {
          name: "my-app",
          cid: app2Cid,
          expect: app2Cid,
          sourceStore: localStore,
        }),
      ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

      // Expect matches and same CID -> updated: false
      const setSameExp = await manager.setApp("work", {
        name: "my-app",
        cid: app1Cid,
        expect: app1Cid,
        sourceStore: localStore,
      });
      expect(setSameExp.updated).toBe(false);

      // No expect, same CID -> updated: false (validated from Hub store without sourceStore)
      const setSameNoExp = await manager.setApp("work", {
        name: "my-app",
        cid: app1Cid,
      });
      expect(setSameNoExp.updated).toBe(false);

      // No expect, different CID, no replace -> PATH_CONFLICT
      await expect(
        manager.setApp("work", {
          name: "my-app",
          cid: app2Cid,
          sourceStore: localStore,
        }),
      ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

      // Replace with app2Cid (which is currently bound to s1Cid)
      const setReplaced = await manager.setApp("work", {
        name: "my-app",
        cid: app2Cid,
        replace: true,
        sourceStore: localStore,
      });
      expect(setReplaced.updated).toBe(true);

      // listApps skips invalid app names, resolveAppByName finds my-app
      await manager.fsSet("work", {
        path: "ipab/apps/INVALID_NAME!",
        cid: app1Cid,
        sourceStore: localStore,
      });
      const appsListed = await manager.listApps("work");
      expect(appsListed.items.map((a) => a.name)).toEqual(["my-app"]);
      expect((await manager.resolveAppByName("work", "my-app"))?.cid).toBe(
        app2Cid,
      );

      // removeApp: missing -> NOT_FOUND, expect mismatch -> PATH_CONFLICT, referenced by binding -> warning!
      await expect(
        manager.removeApp("work", { name: "no-such-app" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        manager.removeApp("work", { name: "my-app", expect: app1Cid }),
      ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

      const removedWithWarn = await manager.removeApp("work", {
        name: "my-app",
        expect: app2Cid,
      });
      expect(removedWithWarn.referencedByBindings).toEqual([s1Cid]);
      expect(removedWithWarn.warning).toContain(s1Cid);

      // Remove binding, re-add app, and removeApp without warning
      await manager.removeBinding("work", { schemaCid: s1Cid });
      await manager.setApp("work", {
        name: "clean-app",
        cid: app1Cid,
        sourceStore: localStore,
      });
      const removedClean = await manager.removeApp("work", {
        name: "clean-app",
      });
      expect(removedClean.referencedByBindings).toEqual([]);
      expect(removedClean.warning).toBeNull();

      // listTypeSkills: valid schemaCid entries & invalid name skipped
      await manager.fsSet("work", {
        path: `ipab/skills/types/${s1Cid}`,
        cid: nonAppCid,
        sourceStore: localStore,
      });
      await manager.fsSet("work", {
        path: `ipab/skills/types/${s2Cid}`,
        cid: nonAppCid,
        sourceStore: localStore,
      });
      await manager.fsSet("work", {
        path: "ipab/skills/types/not-a-cid",
        cid: nonAppCid,
        sourceStore: localStore,
      });
      const skills = await manager.listTypeSkills("work");
      expect(skills.items.map((s) => s.schemaCid)).toEqual(
        [s1Cid, s2Cid].sort(),
      );
    });

    it("covers legacy .ipab/meta online/offline fallbacks, onObservation auth/error/unavailable branches, and no-head offline error propagation", async () => {
      const {
        root,
        memberEnv,
        memberState,
        initialized,
        hub,
        manager,
        joinAndConnect,
        makeOfflineManager,
      } = await setupHubManager({ withDiagnostic: true });
      await joinAndConnect("work");

      const localStore = new IpfsStore({ dataDir: join(root, "local-ipfs") });
      cleanups.push(() => localStore.close());
      const controller = new AbortController();

      // Get CIDs of protected root metadata files so our custom fetchImpl can simulate a legacy Hub without them
      const entryJsonCid = (
        await manager.fsStat("work", { path: "entry.json" })
      ).cid;
      const bundleYamlCid = (
        await manager.fsStat("work", { path: ".bundle.yaml" })
      ).cid;

      // Separate stateDir so entry.json & .bundle.yaml are never cached in its hub-cache
      const legacyStateDir = join(root, "legacy-state");
      const customFetchMgr = new DaemonHubManager({
        stateDir: legacyStateDir,
        env: memberEnv,
        mutex: passthroughMutex,
        fetchImpl: async (input, init) => {
          const urlStr =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const bodyStr =
            typeof init?.body === "string"
              ? init.body
              : init?.body instanceof Uint8Array
                ? new TextDecoder().decode(init.body)
                : "";
          if (
            urlStr.includes(entryJsonCid) ||
            urlStr.includes(bundleYamlCid) ||
            bodyStr.includes(entryJsonCid) ||
            bodyStr.includes(bundleYamlCid)
          ) {
            return new Response(
              JSON.stringify({ code: "NOT_FOUND", message: "legacy-missing" }),
              { status: 404, headers: { "content-type": "application/json" } },
            );
          }
          return fetch(input, init);
        },
        onDiagnostic: () => {},
      });
      const legacyOfflineMgr = new DaemonHubManager({
        stateDir: legacyStateDir,
        env: memberEnv,
        mutex: passthroughMutex,
        fetchImpl: () => Promise.reject(new TypeError("network offline")),
      });

      await customFetchMgr.connect({
        url: hub.url,
        owner: initialized.owner,
        alias: "work",
      });

      const writeLegacyMeta = async (raw: string) => {
        const rawBytes = new TextEncoder().encode(raw);
        const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
        await localStore.put(rawCid, rawBytes);
        await manager.fsSet("work", {
          path: ".ipab/meta",
          cid: rawCid.toString(),
          replace: true,
          sourceStore: localStore,
        });
      };

      // 1. .ipab/meta with bindingPath, appPath, templatePath, skillPath (online + offline)
      await writeLegacyMeta(
        JSON.stringify({
          appPath: "c/apps",
          bindingPath: "c/bind",
          templatePath: "c/tpl",
          skillPath: "c/sk",
        }),
      );
      const stFull = await customFetchMgr.status("work", {
        signal: controller.signal,
      });
      expect(stFull.meta).toMatchObject({
        appPath: "c/apps",
        bindingPath: "c/bind",
        templatePath: "c/tpl",
        skillPath: "c/sk",
      });
      const offStFull = await legacyOfflineMgr.status("work");
      expect(offStFull.meta).toMatchObject({
        appPath: "c/apps",
        bindingPath: "c/bind",
      });

      // 2. .ipab/meta with registryPath only (no appPath/bindingPath/templatePath/skillPath)
      await writeLegacyMeta(JSON.stringify({ registryPath: "c/reg" }));
      const stReg = await customFetchMgr.status("work");
      expect(stReg.meta).toMatchObject({
        appPath: "ipab/apps",
        bindingPath: "c/reg",
        registryPath: "c/reg",
      });
      const resolvedReg = await customFetchMgr.resolveSwarmPaths("work");
      expect(resolvedReg.paths.bindingPath).toBe("c/reg");

      // 3. .ipab/meta with empty object {} -> defaults in resolveSwarmPaths & omitted in meta()
      await writeLegacyMeta(JSON.stringify({}));
      const metaEmpty = await customFetchMgr.meta("work");
      expect(metaEmpty.meta.bindingPath).toBeUndefined();
      const resolvedEmpty = await customFetchMgr.resolveSwarmPaths("work");
      expect(resolvedEmpty.paths.bindingPath).toBe("ipab/bindings");

      // 4. .ipab/meta with array [], null, string, and invalid JSON -> meta: null
      for (const bad of ["[]", "null", '"str"', "{bad-json"]) {
        await writeLegacyMeta(bad);
        const stBad = await customFetchMgr.status("work");
        expect(stBad.meta).toBeNull();
      }

      // 5. Both entry.json and .ipab/meta missing -> online & offline meta: null
      await manager.fsRm("work", { path: ".ipab/meta" });
      const stNone = await customFetchMgr.status("work");
      expect(stNone.meta).toBeNull();
      const offStNone = await legacyOfflineMgr.status("work");
      expect(offStNone.meta).toBeNull();

      // 5b. .ipab/meta as a directory -> offline readOfflineUnixfsFile returns null
      await manager.fsSet("work", {
        path: ".ipab/meta/sub.txt",
        cid: (await content(localStore, { x: 1 })).root,
        sourceStore: localStore,
      });
      await customFetchMgr.status("work");
      const offStDirMeta = await legacyOfflineMgr.status("work");
      expect(offStDirMeta.meta).toBeNull();

      const offlineMgr = makeOfflineManager();

      // 6. Offline classifyUnixfsBlock (dag-pb without Data, UnixFS file dag-pb) & dag-json ("other") block
      const pbNoDataBytes = dagPb.encode({ Links: [] });
      const pbNoDataCid = CID.createV1(
        dagPb.code,
        await sha256.digest(pbNoDataBytes),
      );
      await localStore.put(pbNoDataCid, pbNoDataBytes);
      await manager.fsSet("work", {
        path: "misc/z-pb-nodata",
        cid: pbNoDataCid.toString(),
        sourceStore: localStore,
      });

      const unixfsFileData = new UnixFS({
        type: "file",
        data: new TextEncoder().encode("unixfs-file-bytes"),
      }).marshal();
      const pbFileBytes = dagPb.encode({ Data: unixfsFileData, Links: [] });
      const pbFileCid = CID.createV1(
        dagPb.code,
        await sha256.digest(pbFileBytes),
      );
      await localStore.put(pbFileCid, pbFileBytes);
      await manager.fsSet("work", {
        path: "misc/a-pb-file",
        cid: pbFileCid.toString(),
        sourceStore: localStore,
      });

      // dag-json block (codec 0x0129 -> kind "other")
      const dagJsonBytes = new TextEncoder().encode('{"k":1}');
      const dagJsonCid = CID.createV1(
        0x0129,
        await sha256.digest(dagJsonBytes),
      );
      await localStore.put(dagJsonCid, dagJsonBytes);
      await manager.fsSet("work", {
        path: "misc/m-dag-json",
        cid: dagJsonCid.toString(),
        sourceStore: localStore,
      });

      // Populate offline cache for misc/*
      await manager.fsLs("work", { path: "misc" });
      await manager.fsCat("work", { cid: dagJsonCid.toString(), raw: true });

      const offLsMisc = await offlineMgr.fsLs("work", { path: "misc" });
      expect(offLsMisc.entries.map((e) => e.name)).toEqual([
        "a-pb-file",
        "m-dag-json",
        "z-pb-nodata",
      ]);
      const offCatOther = await offlineMgr.fsCat("work", {
        cid: dagJsonCid.toString(),
        raw: true,
      });
      expect(offCatOther.kind).toBe("other");

      // Offline resolvePath propagates offline: true
      const offResolved = await offlineMgr.resolvePath(
        "work",
        "misc/a-pb-file",
      );
      expect(offResolved.offline).toBe(true);

      // Offline get on root (omitting path & destination) hits isRoot + non-UnixFS fallback to HUB_UNAVAILABLE
      await expect(offlineMgr.get("work", {})).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });

      // Offline calls on an entry without lastHeadCid (covers if (offline) false & non-NOT_FOUND catch paths)
      await saveHubSwarm(memberState, {
        alias: "no-head",
        url: hub.url,
        owner: initialized.owner,
        knownAuthorityEpoch: 1,
      });
      const noHeadEntry = await offlineMgr.requireEntry("no-head");
      const s1 = (
        await encodeSchema({
          contentType: "application/json",
          schema: { type: "object" },
        })
      ).cid.toString();
      await expect(offlineMgr.fsLs("no-head")).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });
      await expect(
        offlineMgr.fsStat("no-head", { path: "/" }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
      await expect(offlineMgr.fsCat("no-head", {})).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });
      await expect(offlineMgr.get("no-head", {})).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });
      await expect(
        offlineMgr.withVerifiedFsStore(noHeadEntry, undefined, () =>
          Promise.resolve("x"),
        ),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
      await expect(offlineMgr.listBindings("no-head")).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });
      await expect(
        offlineMgr.resolveBinding("no-head", s1),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
      await expect(
        offlineMgr.removeBinding("no-head", { schemaCid: s1 }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
      await expect(offlineMgr.listApps("no-head")).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });
      await expect(
        offlineMgr.resolveAppByName("no-head", "foo"),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
      await expect(
        offlineMgr.removeApp("no-head", { name: "foo" }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
      await expect(offlineMgr.listTypeSkills("no-head")).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });

      // Sync on entry without lastHeadCid (covers previousHeadCid = null)
      const syncNoHead = await manager.sync("no-head");
      expect(syncNoHead.previousHeadCid).toBeNull();
      expect(syncNoHead.updated).toBe(true);

      // onObservation write status branches: 403 FORBIDDEN ("denied"), 500 ("error"), and offline write ("HUB_UNAVAILABLE")
      await expect(
        offlineMgr.fsSet("work", {
          path: "docs/offline-write",
          cid: pbFileCid.toString(),
        }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });

      let forcedWriteStatus = 403;
      const writeErrMgr = new DaemonHubManager({
        stateDir: memberState,
        env: memberEnv,
        mutex: passthroughMutex,
        fetchImpl: async (input, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          const urlStr =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (method === "POST" && !urlStr.includes("block")) {
            return new Response(
              JSON.stringify({
                error: {
                  code:
                    forcedWriteStatus === 403 ? "FORBIDDEN" : "INTERNAL_ERROR",
                  message: "forced write error",
                },
              }),
              {
                status: forcedWriteStatus,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return fetch(input, init);
        },
      });
      await expect(
        writeErrMgr.fsSet("work", {
          path: "docs/denied",
          cid: pbFileCid.toString(),
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      forcedWriteStatus = 500;
      await expect(
        writeErrMgr.fsSet("work", {
          path: "docs/err500",
          cid: pbFileCid.toString(),
        }),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    });

    it("covers AbortSignal forwarding, multi-binding removeApp warning sorting, multi-app/skill sorting, and publish without sourceStore", async () => {
      const { root, manager, joinAndConnect } = await setupHubManager();
      await joinAndConnect("work");

      const localStore = new IpfsStore({ dataDir: join(root, "local-ipfs") });
      cleanups.push(() => localStore.close());
      const controller = new AbortController();

      // fsSet with source without sourceStore
      const plainFile = join(root, "plain.txt");
      await writeFile(plainFile, "plain-publish");
      const pubNoStore = await manager.fsSet("work", {
        path: "docs/plain",
        source: plainFile,
        signal: controller.signal,
      });
      expect(pubNoStore.cid).toBeTruthy();

      // fsSet with AbortSignal + expect CAS
      const artA = (await content(localStore, { v: "a" })).root;
      const artB = (await content(localStore, { v: "b" })).root;
      const base = await manager.fsSet("work", {
        path: "docs/art-sig",
        cid: artA,
        sourceStore: localStore,
        signal: controller.signal,
      });
      await manager.fsSet("work", {
        path: "docs/art-sig",
        cid: artB,
        expect: base.cid,
        sourceStore: localStore,
        signal: controller.signal,
      });

      // Multiple apps to exercise listApps sort (< and >), setApp with signal & without sourceStore, and expect: null / absent mismatch
      const app1Cid = await app(localStore, "module.exports = { id: 1 };");
      const app2Cid = await app(localStore, "module.exports = { id: 2 };");
      // Upload app1Cid to hub first so setApp without sourceStore can validate from hubStore
      await manager.fsSet("work", {
        path: "staging/app1",
        cid: app1Cid,
        sourceStore: localStore,
      });
      await manager.setApp("work", {
        name: "zeta-app",
        cid: app1Cid,
        signal: controller.signal,
      });
      await manager.setApp("work", {
        name: "alpha-app",
        cid: app2Cid,
        sourceStore: localStore,
        signal: controller.signal,
      });
      const appsSorted = await manager.listApps("work", {
        signal: controller.signal,
      });
      expect(appsSorted.items.map((a) => a.name)).toEqual([
        "alpha-app",
        "zeta-app",
      ]);

      // expect: null when app exists -> PATH_CONFLICT (covers expectedCid ?? "absent")
      await expect(
        manager.setApp("work", {
          name: "zeta-app",
          cid: app2Cid,
          expect: null,
          sourceStore: localStore,
        }),
      ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });
      // expect: app1Cid when app does not exist -> PATH_CONFLICT (covers existingCid ?? "absent")
      await expect(
        manager.setApp("work", {
          name: "absent-app",
          cid: app1Cid,
          expect: app1Cid,
          sourceStore: localStore,
        }),
      ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

      // Bind 2 schemas to app1Cid and 1 schema to app2Cid, then removeApp("zeta-app") with signal
      const sA = (
        await encodeSchema({
          contentType: "application/json",
          schema: { title: "A", type: "object" },
        })
      ).cid.toString();
      const sB = (
        await encodeSchema({
          contentType: "application/json",
          schema: { title: "B", type: "object" },
        })
      ).cid.toString();
      const sC = (
        await encodeSchema({
          contentType: "application/json",
          schema: { title: "C", type: "object" },
        })
      ).cid.toString();
      await manager.setBinding("work", {
        schemaCid: sA,
        appCid: app1Cid,
        signal: controller.signal,
      });
      await manager.setBinding("work", {
        schemaCid: sB,
        appCid: app1Cid,
        signal: controller.signal,
      });
      await manager.setBinding("work", {
        schemaCid: sC,
        appCid: app2Cid,
        sourceStore: localStore,
        signal: controller.signal,
      });

      const removed = await manager.removeApp("work", {
        name: "zeta-app",
        signal: controller.signal,
      });
      expect(removed.referencedByBindings).toEqual([sA, sB].sort());
      expect(removed.warning).toContain("2 default binding(s)");
    });
  },
);

describe(
  "BUG-021: reserved local alias rejection at Hub registration boundary",
  { tags: ["mock"] },
  () => {
    function makeMockReq(
      method: string,
      url: string,
      body: unknown,
    ): IncomingMessage {
      return Object.assign(Readable.from([JSON.stringify(body)]), {
        method,
        url,
        headers: { "content-type": "application/json" },
      }) as unknown as IncomingMessage;
    }

    function makeMockRes() {
      const emitter = new EventEmitter();
      let statusCode = 200;
      const chunks: string[] = [];
      const res = Object.assign(emitter, {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        setHeader: () => {},
        writeHead: (code: number) => {
          statusCode = code;
          res.headersSent = true;
          return res;
        },
        write: (chunk: string) => {
          chunks.push(chunk);
          return true;
        },
        end: (chunk?: string) => {
          if (chunk) chunks.push(chunk);
          res.writableEnded = true;
          return res;
        },
        destroy: () => {
          res.destroyed = true;
          return res;
        },
      });
      return {
        res: res as unknown as ServerResponse,
        getStatus: () => statusCode,
        getJson: () => JSON.parse(chunks.join("")) as Record<string, unknown>,
      };
    }

    it("rejects explicit and hostname-derived local alias on join/connect with zero side effects and propagates via HTTP and MCP", async () => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-bug021-mock-"),
      );
      cleanups.push(() => rm(root, { recursive: true, force: true }));

      const homeDir = join(root, "home");
      const stateDir = join(root, "state");
      const fetchImpl = vi.fn(() => {
        throw new Error("unexpected network fetch");
      });
      const onSwarmChange = vi.fn();

      const manager = new DaemonHubManager({
        stateDir,
        env: { HOME: homeDir, USERPROFILE: homeDir },
        mutex: passthroughMutex,
        fetchImpl,
      });

      const expectedError = {
        exitCode: 1,
        code: "RESERVED_SWARM_ALIAS",
        phase: "hub",
        message:
          'Swarm alias "local" is reserved for the built-in local Swarm. Choose another --alias.',
      };

      const owner = "ed25519-owner-pubkey-fixture";
      const vectors: Array<{ url: string; alias?: string }> = [
        { url: "https://hub.example.com", alias: "local" },
        { url: "https://hub.example.com", alias: "  local  " },
        { url: "https://local" },
      ];

      for (const vec of vectors) {
        await expect(
          manager.join({
            url: vec.url,
            owner,
            ...(vec.alias !== undefined ? { alias: vec.alias } : {}),
          }),
        ).rejects.toMatchObject(expectedError);
        await expect(
          manager.connect({
            url: vec.url,
            owner,
            ...(vec.alias !== undefined ? { alias: vec.alias } : {}),
          }),
        ).rejects.toMatchObject(expectedError);
      }

      // HTTP router propagation (400 with exitCode=1, RESERVED_SWARM_ALIAS, phase=hub)
      const router = new DaemonHttpRouter({
        activeRequests: new Map(),
        telemetry: {
          runWithContext: <T>(_ctx: unknown, fn: () => T) => fn(),
        },
        hubManager: manager,
        rememberRuntimeSecret: vi.fn(),
        onSwarmChange,
      } as unknown as DaemonHttpRouterHost);

      for (const pathname of [
        "/v1/swarms/hub/join",
        "/v1/swarms/hub/connect",
      ]) {
        for (const vec of vectors) {
          const mockRes = makeMockRes();
          await router.handleRequest(
            makeMockReq("POST", pathname, {
              url: vec.url,
              owner,
              ...(vec.alias !== undefined ? { alias: vec.alias } : {}),
            }),
            mockRes.res,
          );
          expect(mockRes.getStatus()).toBe(400);
          expect(mockRes.getJson()).toMatchObject(expectedError);
        }
      }

      // MCP backend propagation
      const mcpBackend = new DaemonMcpBackendFactory({
        hubManager: manager,
        rememberRuntimeSecret: vi.fn(),
        onSwarmChange,
      } as unknown as DaemonMcpBackendHost).createMcpBackend();

      for (const vec of vectors) {
        await expect(
          mcpBackend.swarmJoin({
            url: vec.url,
            owner,
            ...(vec.alias !== undefined ? { alias: vec.alias } : {}),
          }),
        ).rejects.toMatchObject(expectedError);
        await expect(
          mcpBackend.swarmConnect({
            url: vec.url,
            owner,
            ...(vec.alias !== undefined ? { alias: vec.alias } : {}),
          }),
        ).rejects.toMatchObject(expectedError);
      }

      // Assert zero side effects across identity, network, registry, cache, health, and notifications
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(onSwarmChange).not.toHaveBeenCalled();
      await expect(access(homeDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(hubSwarmsPath(stateDir))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(access(join(stateDir, "hub-cache"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  },
);
