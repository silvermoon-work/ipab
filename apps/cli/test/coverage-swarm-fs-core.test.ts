import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import type { Snapshot, SwarmContext } from "../src/swarm.js";
import { listDirectCidPath } from "../src/swarm-fs.js";
import {
  inspectBlockMetadata,
  parseFsReadTarget,
  readCatStream,
  resolveSnapshotName,
  swarmRootSkipFiles,
} from "../src/swarm-fs-core.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

describe(
  "swarm-fs-core snapshot helpers, block metadata, cat stream limit, and direct CID listing branches",
  { tags: ["unit"] },
  () => {
    let root: string;
    let store: IpfsStore;

    beforeEach(async () => {
      mkdirSync(resolve(".test-work"), { recursive: true });
      root = await mkdtemp(join(resolve(".test-work"), "cov-swarm-fs-core-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      store = new IpfsStore({ dataDir: join(root, "store") });
      cleanups.push(() => store.close());
    });

    it("handles swarmRootSkipFiles without unixfsRoot and resolveSnapshotName on legacy names map", async () => {
      const cidA = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("a")),
      );
      const snapshot = {
        names: { "docs/a": cidA },
        stateBundle: undefined,
      } as unknown as Snapshot;

      expect(swarmRootSkipFiles(snapshot).size).toBe(0);
      expect(await resolveSnapshotName(store, snapshot, "docs/a")).toEqual(
        cidA,
      );
      expect(
        await resolveSnapshotName(store, snapshot, "docs/missing"),
      ).toBeUndefined();
      // Prototype property not treated as own name
      expect(
        await resolveSnapshotName(store, snapshot, "toString"),
      ).toBeUndefined();
    });

    it("parses bare CID with/without subpath and inspects dag-pb file blocks missing Tsize", async () => {
      const rawA = new TextEncoder().encode("chunk-1");
      const cidA = CID.createV1(0x55, await sha256.digest(rawA));
      await store.put(cidA, rawA);

      expect(parseFsReadTarget(`ipfs://${cidA.toString()}`)).toMatchObject({
        mode: "cid",
        rootCid: cidA.toString(),
        subpath: "",
      });
      expect(
        parseFsReadTarget(`ipfs://${cidA.toString()}/sub/file.txt`),
      ).toMatchObject({
        mode: "cid",
        rootCid: cidA.toString(),
        subpath: "sub/file.txt",
      });

      // dag-pb UnixFS file node with a link that has no Tsize (hits link.Tsize ?? 0)
      const pbBytes = dagPb.encode({
        Data: new Uint8Array([0x08, 0x02]), // UnixFS File type=2, no Filesize
        Links: [{ Name: "", Hash: cidA }],
      });
      const pbCid = CID.createV1(dagPb.code, await sha256.digest(pbBytes));
      const meta = inspectBlockMetadata(pbCid, pbBytes);
      expect(meta.kind).toBe("file");
      expect(meta.fileSize).toBe(0);
    });

    it("stops readCatStream early when limit is reached and lists direct CID directories with sorting and maxDepth/maxNodes", async () => {
      // Multi-chunk UnixFS file via mock store.read so limit breaks on 2nd chunk
      const fakeFileStore = {
        read: () =>
          Promise.resolve({
            type: "file",
            content: async function* () {
              await Promise.resolve();
              yield new Uint8Array(10).fill(65);
              yield new Uint8Array(10).fill(66);
            },
          }),
      } as unknown as IpfsStore;
      const collected: Uint8Array[] = [];
      for await (const chunk of readCatStream(
        fakeFileStore,
        "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "file",
        { limit: 10 },
      )) {
        collected.push(chunk);
      }
      expect(Buffer.concat(collected).byteLength).toBe(10);

      // Directory with multiple entries (tests sorting both < and >)
      const bBytes = new TextEncoder().encode("b-data");
      const aBytes = new TextEncoder().encode("a-data");
      const cBytes = new TextEncoder().encode("c-data");
      const cidB = CID.createV1(0x55, await sha256.digest(bBytes));
      const cidA = CID.createV1(0x55, await sha256.digest(aBytes));
      const cidC = CID.createV1(0x55, await sha256.digest(cBytes));
      await store.put(cidB, bBytes);
      await store.put(cidA, aBytes);
      await store.put(cidC, cBytes);

      const dirBytes = dagPb.encode({
        Data: new Uint8Array([0x08, 0x01]),
        Links: [
          { Name: "alpha.txt", Hash: cidA, Tsize: aBytes.byteLength },
          { Name: "mid.txt", Hash: cidC, Tsize: cBytes.byteLength },
          { Name: "zeta.txt", Hash: cidB, Tsize: bBytes.byteLength },
        ],
      });
      const dirCid = CID.createV1(dagPb.code, await sha256.digest(dirBytes));
      await store.put(dirCid, dirBytes);

      const fakeCtx = { store } as unknown as SwarmContext;
      const flat = await listDirectCidPath(fakeCtx, dirCid.toString(), "", {
        recursive: false,
      });
      expect(flat.entries.map((e) => e.name)).toEqual([
        "alpha.txt",
        "mid.txt",
        "zeta.txt",
      ]);

      const rec = await listDirectCidPath(fakeCtx, dirCid.toString(), "", {
        recursive: true,
        maxDepth: 2,
        maxNodes: 10,
      });
      expect(rec.entries).toHaveLength(3);
    });
  },
);
