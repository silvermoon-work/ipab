import { createHash } from "node:crypto";
import { CarReader } from "@ipld/car";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { balanced } from "ipfs-unixfs-importer/layout";
import type { CID } from "multiformats/cid";
import { describe, expect, it } from "vitest";
import { encodeBundleCar, encodeSchemaCar, memoryTree } from "../src/index.js";

/**
 * Golden test vectors from `ipab-kernel/spec/golden-vectors/unixfs-v1.json`
 * (schemaVersion: 1, specVersion: "1.0.0", SHA-256: 67c4b4b875d94c6bdb4b2e7cf508cdb025d80d5759e46c2b9c2bc9c4bbb8b60a).
 */
interface FileVector {
  readonly id: string;
  readonly byteLength: number;
  readonly rootCid: string;
  readonly blockCount: number;
  readonly tsize: number;
  readonly rootBlockBytes: number;
  readonly rootSha256Hex: string;
  readonly rootLinks: number;
  readonly rootBlockHex?: string;
  readonly tailGroup?: {
    readonly cid: string;
    readonly tsize: number;
    readonly blockHex: string;
  };
}

interface DirectoryVector {
  readonly id: string;
  readonly entries:
    | { readonly names: readonly string[] }
    | {
        readonly count: number;
        readonly decimalWidth: number;
        readonly lastSuffix: string;
      };
  readonly rootCid: string;
  readonly blockCount: number;
  readonly tsize: number;
  readonly rootBlockBytes: number;
  readonly rootSha256Hex: string;
  readonly rootLinks: number;
  readonly layout: "Directory" | "HAMTShard";
  readonly rootBlockHex?: string;
  readonly sortedNames?: readonly string[];
  readonly rootDataHex?: string;
}

const FILE_VECTORS: readonly FileVector[] = [
  {
    id: "file-0",
    byteLength: 0,
    rootCid: "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y",
    blockCount: 1,
    tsize: 6,
    rootBlockBytes: 6,
    rootSha256Hex:
      "bfccda787baba32b59c78450ac3d20b633360b43992c77289f9ed46d843561e6",
    rootLinks: 0,
    rootBlockHex: "0a0408021800",
  },
  {
    id: "file-1",
    byteLength: 1,
    rootCid: "bafybeiatqrf5qpcdvxj4bh574zy2fjx6u373pnxb3jhnus4mtodpg4w4f4",
    blockCount: 2,
    tsize: 53,
    rootBlockBytes: 52,
    rootSha256Hex:
      "13844bd83c43add3c09fbfe671a2a6fea6ffb7b6e1da4eda4b8c9b86f372dc2f",
    rootLinks: 1,
    rootBlockHex:
      "122a0a24015512206e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d120018010a06080218012001",
  },
  {
    id: "file-11",
    byteLength: 11,
    rootCid: "bafybeifrviu4e2q6bib56h4d7klyvnvdleabzxcsbqb3ef2n4u5hm7i2dy",
    blockCount: 2,
    tsize: 63,
    rootBlockBytes: 52,
    rootSha256Hex:
      "b1aa29c26a1e0a03df1f83fa978ab6a359001cdc520c03b2174de53a767d1a1e",
    rootLinks: 1,
    rootBlockHex:
      "122a0a240155122078a6273103d17c39a0b6126e226cec70e33337f4bc6a38067401b54a33e78ead1200180b0a060802180b200b",
  },
  {
    id: "file-262144",
    byteLength: 262_144,
    rootCid: "bafybeiflwxkubu2bkxufxwdc3sjquhi6krcctd456qo45f6aars5eyzffi",
    blockCount: 2,
    tsize: 262_202,
    rootBlockBytes: 58,
    rootSha256Hex:
      "abb5d540d34155e85bd862dc930a1d1e5444298f9df41dce97c00465d263252a",
    rootLinks: 1,
    rootBlockHex:
      "122c0a240155122031a1f9dea0169551092d05e8bf4a446228c8c3eb4c9b713c66adcb7fd53c89be1200188080100a0a08021880801020808010",
  },
  {
    id: "file-262145",
    byteLength: 262_145,
    rootCid: "bafybeiexg2oqkfnj56l7fcmawswqbijt5shq4b5rg6a546uwpkqqzwjioi",
    blockCount: 3,
    tsize: 262_249,
    rootBlockBytes: 104,
    rootSha256Hex:
      "97369d0515a9ef97f28980b4ad00a133ec8f0e07b13781de7a967aa10cd92872",
    rootLinks: 2,
    rootBlockHex:
      "122c0a240155122031a1f9dea0169551092d05e8bf4a446228c8c3eb4c9b713c66adcb7fd53c89be120018808010122a0a240155122018ac3e7343f016890c510e93f935261169d9e3f565436429830faf0934f4f8e4120018010a0c080218818010208080102001",
  },
  {
    id: "file-45613056",
    byteLength: 45_613_056,
    rootCid: "bafybeihpe5snhzneq7xs53nivmsopto5lrogo3wjynauqylqeym5a3irbm",
    blockCount: 175,
    tsize: 45_621_766,
    rootBlockBytes: 8_710,
    rootSha256Hex:
      "ef2764d3e5a487ef2eeda8ab24e7cddd5c5c676ec9c3414861702619d06d110b",
    rootLinks: 174,
  },
  {
    id: "file-45875200",
    byteLength: 45_875_200,
    rootCid: "bafybeie73j3heycdgkdsehpoe6cxh2y3iywtf6djpi3dzqrywevvjmazny",
    blockCount: 178,
    tsize: 45_884_079,
    rootBlockBytes: 111,
    rootSha256Hex:
      "9fda767260433287221dee278573eb1b462d32f8697a363cc238b12b54b0196e",
    rootLinks: 2,
    rootBlockHex:
      "122d0a2401701220ef2764d3e5a487ef2eeda8ab24e7cddd5c5c676ec9c3414861702619d06d110b12001886c4e015122c0a2401701220134b28ae40eb5dde26edcbee9f44ec1f43490a06284f3bde2d206f65e9a5668b120018ba80100a100802188080f015208080e01520808010",
    tailGroup: {
      cid: "bafybeiatjmuk4qhllxpcn3ol52puj3a7inequbrij4554ljan5s6tjlgrm",
      tsize: 262_202,
      blockHex:
        "122c0a24015512204ae02eee07b454a4882aa994237a5df8b688ad8bf5249db756c705122229bdfc1200188080100a0a08021880801020808010",
    },
  },
];

const DIRECTORY_VECTORS: readonly DirectoryVector[] = [
  {
    id: "directory-utf8",
    entries: { names: ["😀", "é", "z", "\ue000", "a"] },
    rootCid: "bafybeid24s36f4da6pfcadpyzmnqgg5fscrbygy7x46hjenre73uttiykm",
    blockCount: 3,
    tsize: 500,
    rootBlockBytes: 235,
    rootSha256Hex:
      "7ae4b7e2f060f3ca200df8cb1b031ba590a21c1b1fbf3c7491b127f749cd1853",
    rootLinks: 5,
    layout: "Directory",
    rootBlockHex:
      "122b0a240170122013844bd83c43add3c09fbfe671a2a6fea6ffb7b6e1da4eda4b8c9b86f372dc2f1201611835122b0a240170122013844bd83c43add3c09fbfe671a2a6fea6ffb7b6e1da4eda4b8c9b86f372dc2f12017a1835122c0a240170122013844bd83c43add3c09fbfe671a2a6fea6ffb7b6e1da4eda4b8c9b86f372dc2f1202c3a91835122d0a240170122013844bd83c43add3c09fbfe671a2a6fea6ffb7b6e1da4eda4b8c9b86f372dc2f1203ee80801835122e0a240170122013844bd83c43add3c09fbfe671a2a6fea6ffb7b6e1da4eda4b8c9b86f372dc2f1204f09f988018350a020801",
    sortedNames: ["a", "z", "é", "\ue000", "😀"],
  },
  {
    id: "directory-262143",
    entries: { count: 5_461, decimalWidth: 4, lastSuffix: "xxxxxxxxxxx" },
    rootCid: "bafybeifzaltzxakv3vlx5lnyk6uemamuxb7mof6zzsnisyguj3lksc7b6i",
    blockCount: 3,
    tsize: 551_576,
    rootBlockBytes: 262_143,
    rootSha256Hex:
      "b902e79b8155dd577eadb857a8460194b87ec717d9cc9a8960d44ed6a90be1f2",
    rootLinks: 5_461,
    layout: "Directory",
  },
  {
    id: "directory-262144",
    entries: { count: 5_461, decimalWidth: 4, lastSuffix: "xxxxxxxxxxxx" },
    rootCid: "bafybeibupoubigv3zirxfjh73elrti5oxvqimb7wh2ipq7f7lu76oppxpq",
    blockCount: 3,
    tsize: 551_577,
    rootBlockBytes: 262_144,
    rootSha256Hex:
      "347ba8141abbca2372a4ffd91719a3aebd608607f63e90f87cbf5d3fe73df77c",
    rootLinks: 5_461,
    layout: "Directory",
  },
  {
    id: "directory-262145",
    entries: { count: 5_461, decimalWidth: 4, lastSuffix: "xxxxxxxxxxxxx" },
    rootCid: "bafybeia7dq442pmotw7tq4fpw3yhyhkpu6keydrcsnhlsduwmcgzvuhkx4",
    blockCount: 497,
    tsize: 604_406,
    rootBlockBytes: 12_075,
    rootSha256Hex:
      "1f1c39cd3d8e9dbf3870afb6f07c1d4fa7944c0e22934eb90e96608d9ad0eabf",
    rootLinks: 256,
    layout: "HAMTShard",
    rootDataHex:
      "08051220ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff2822308002",
  },
];

function generatePatternBytes(byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) {
    bytes[i] = i % 251;
  }
  return bytes;
}

function createMemoryBlockstore(): {
  blocks: Map<string, Uint8Array>;
  put: (
    cid: CID,
    value: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ) => Promise<CID>;
} {
  const blocks = new Map<string, Uint8Array>();
  return {
    blocks,
    async put(cid, value) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of value instanceof Uint8Array ? [value] : value) {
        chunks.push(chunk);
        total += chunk.length;
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      blocks.set(cid.toV1().toString(), merged);
      return cid;
    },
  };
}

function measureReachableDag(
  rootCid: CID,
  blocks: ReadonlyMap<string, Uint8Array>,
): { blockCount: number; tsize: number } {
  const visited = new Set<string>();
  const tsizeCache = new Map<string, number>();

  const walk = (cid: CID): number => {
    const key = cid.toV1().toString();
    visited.add(key);
    const cached = tsizeCache.get(key);
    if (cached !== undefined) return cached;
    const bytes = blocks.get(key);
    expect(bytes).toBeDefined();
    let size = bytes!.length;
    if (cid.code === dagPb.code) {
      const node = dagPb.decode(bytes!);
      for (const link of node.Links) {
        size += walk(link.Hash);
      }
    }
    tsizeCache.set(key, size);
    return size;
  };

  const tsize = walk(rootCid);
  return { blockCount: visited.size, tsize };
}

function directoryEntryNames(entries: DirectoryVector["entries"]): string[] {
  if ("names" in entries) return [...entries.names];
  const names: string[] = [];
  for (let i = 0; i < entries.count; i++) {
    const base = String(i).padStart(entries.decimalWidth, "0");
    names.push(i === entries.count - 1 ? `${base}${entries.lastSuffix}` : base);
  }
  return names;
}

describe(
  "ipab-kernel golden vectors: unixfs-v1.json (11 vectors)",
  { tags: ["unit"] },
  () => {
    it.each(FILE_VECTORS)(
      "matches ABI §4.1 UnixFS file CID, block structure, and tsize for $id",
      { timeout: 30_000 },
      async (vector) => {
        const store = createMemoryBlockstore();
        const bytes = generatePatternBytes(vector.byteLength);
        let rootCid: CID | undefined;

        for await (const entry of importer([{ content: bytes }], store, {
          cidVersion: 1,
          rawLeaves: true,
          reduceSingleLeafToSelf: false,
          chunker: fixedSize({ chunkSize: 262_144 }),
          layout: balanced({ maxChildrenPerNode: 174 }),
          wrapWithDirectory: false,
          shardSplitThresholdBytes: 262_144,
          shardSplitStrategy: "block-bytes",
          shardFanoutBits: 8,
        })) {
          rootCid = entry.cid;
        }

        expect(rootCid).toBeDefined();
        expect(rootCid!.toString()).toBe(vector.rootCid);

        const rootBlock = store.blocks.get(vector.rootCid);
        expect(rootBlock).toBeDefined();
        expect(rootBlock!.length).toBe(vector.rootBlockBytes);
        expect(createHash("sha256").update(rootBlock!).digest("hex")).toBe(
          vector.rootSha256Hex,
        );
        if (vector.rootBlockHex !== undefined) {
          expect(Buffer.from(rootBlock!).toString("hex")).toBe(
            vector.rootBlockHex,
          );
        }

        const rootNode = dagPb.decode(rootBlock!);
        expect(rootNode.Links).toHaveLength(vector.rootLinks);

        const stats = measureReachableDag(rootCid!, store.blocks);
        expect(stats.blockCount).toBe(vector.blockCount);
        expect(stats.tsize).toBe(vector.tsize);

        if (vector.tailGroup !== undefined) {
          const tailLink = rootNode.Links[1];
          expect(tailLink).toBeDefined();
          expect(tailLink!.Hash.toString()).toBe(vector.tailGroup.cid);
          expect(tailLink!.Tsize).toBe(vector.tailGroup.tsize);
          const tailBlock = store.blocks.get(vector.tailGroup.cid);
          expect(tailBlock).toBeDefined();
          expect(Buffer.from(tailBlock!).toString("hex")).toBe(
            vector.tailGroup.blockHex,
          );
        }
      },
    );

    it.each(DIRECTORY_VECTORS)(
      "matches ABI §4.1 UnixFS directory & HAMTShard CID for $id",
      { timeout: 30_000 },
      async (vector) => {
        const store = createMemoryBlockstore();
        const fileBytes = generatePatternBytes(1);
        const candidates = directoryEntryNames(vector.entries).map((name) => ({
          path: name,
          content: fileBytes,
        }));

        let rootCid: CID | undefined;
        for await (const entry of importer(candidates, store, {
          cidVersion: 1,
          rawLeaves: true,
          reduceSingleLeafToSelf: false,
          chunker: fixedSize({ chunkSize: 262_144 }),
          layout: balanced({ maxChildrenPerNode: 174 }),
          wrapWithDirectory: true,
          shardSplitThresholdBytes: 262_144,
          shardSplitStrategy: "block-bytes",
          shardFanoutBits: 8,
        })) {
          rootCid = entry.cid;
        }

        expect(rootCid).toBeDefined();
        expect(rootCid!.toString()).toBe(vector.rootCid);

        const rootBlock = store.blocks.get(vector.rootCid);
        expect(rootBlock).toBeDefined();
        expect(rootBlock!.length).toBe(vector.rootBlockBytes);
        expect(createHash("sha256").update(rootBlock!).digest("hex")).toBe(
          vector.rootSha256Hex,
        );
        if (vector.rootBlockHex !== undefined) {
          expect(Buffer.from(rootBlock!).toString("hex")).toBe(
            vector.rootBlockHex,
          );
        }

        const rootNode = dagPb.decode(rootBlock!);
        expect(rootNode.Links).toHaveLength(vector.rootLinks);

        const unixfs = UnixFS.unmarshal(rootNode.Data!);
        const actualLayout =
          unixfs.type === "hamt-sharded-directory" ? "HAMTShard" : "Directory";
        expect(actualLayout).toBe(vector.layout);

        if (vector.sortedNames !== undefined) {
          expect(rootNode.Links.map((link) => link.Name)).toEqual(
            vector.sortedNames,
          );
        }
        if (vector.rootDataHex !== undefined) {
          expect(Buffer.from(rootNode.Data!).toString("hex")).toBe(
            vector.rootDataHex,
          );
        }

        const stats = measureReachableDag(rootCid!, store.blocks);
        expect(stats.blockCount).toBe(vector.blockCount);
        expect(stats.tsize).toBe(vector.tsize);
      },
    );

    it("aligns encodeSchemaCar CID with bundle-tid.json canonical DAG-CBOR TID", async () => {
      const jsonCar = await encodeSchemaCar({
        contentType: "application/json",
      });
      expect(jsonCar.cid.toString()).toBe(
        "bafyreih6dqouekbhhaxm6vzlueav7k3dw37mxjmhsybbn5qzgv37mq57am",
      );
      expect(Buffer.from(jsonCar.schema.bytes).toString("hex")).toBe(
        "a16b636f6e74656e7454797065706170706c69636174696f6e2f6a736f6e",
      );

      const nestedCar = await encodeSchemaCar({
        contentType: "application/json",
        schema: {
          type: "object",
          properties: {
            aa: { type: "string" },
            z: { type: "boolean" },
          },
        },
      });
      expect(nestedCar.cid.toString()).toBe(
        "bafyreidnpsencphxchdlfvl6ujq5fd5x2ykw4r6a5atmwpdzk3m6f72f3m",
      );
    });

    it("aligns encodeBundleCar file CIDs with ABI §4.1 including <= 256 KiB single-leaf files", async () => {
      const emptyBytes = generatePatternBytes(0);
      const singleByte = generatePatternBytes(1);
      const elevenBytes = generatePatternBytes(11);
      const exactChunkBytes = generatePatternBytes(262_144);
      const multiChunkBytes = generatePatternBytes(262_145);
      const tree = memoryTree(
        new Map<string, Uint8Array>([
          [
            ".bundle.yaml",
            Buffer.from(
              "title: Golden\nentry: multi.bin\ntype: type.yaml\n",
              "utf8",
            ),
          ],
          [
            "type.yaml",
            Buffer.from("contentType: application/octet-stream\n", "utf8"),
          ],
          ["zero.bin", emptyBytes],
          ["one.bin", singleByte],
          ["eleven.bin", elevenBytes],
          ["exact.bin", exactChunkBytes],
          ["multi.bin", multiChunkBytes],
        ]),
      );

      const car = await encodeBundleCar(tree);
      try {
        const chunks: Uint8Array[] = [];
        const reader = car.stream.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          chunks.push(next.value);
        }
        const carReader = await CarReader.fromBytes(Buffer.concat(chunks));
        const rootBlock = await carReader.get(car.cid);
        expect(rootBlock).toBeDefined();
        const rootNode = dagPb.decode(rootBlock!.bytes);

        const expectedFiles: readonly [string, string][] = [
          [
            "zero.bin",
            "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y",
          ],
          [
            "one.bin",
            "bafybeiatqrf5qpcdvxj4bh574zy2fjx6u373pnxb3jhnus4mtodpg4w4f4",
          ],
          [
            "eleven.bin",
            "bafybeifrviu4e2q6bib56h4d7klyvnvdleabzxcsbqb3ef2n4u5hm7i2dy",
          ],
          [
            "exact.bin",
            "bafybeiflwxkubu2bkxufxwdc3sjquhi6krcctd456qo45f6aars5eyzffi",
          ],
          [
            "multi.bin",
            "bafybeiexg2oqkfnj56l7fcmawswqbijt5shq4b5rg6a546uwpkqqzwjioi",
          ],
        ];

        for (const [name, expectedCid] of expectedFiles) {
          const link = rootNode.Links.find((item) => item.Name === name);
          expect(link?.Hash.toString()).toBe(expectedCid);
          const block = await carReader.get(link!.Hash);
          expect(block).toBeDefined();
          const vector = FILE_VECTORS.find((v) => v.rootCid === expectedCid);
          expect(vector).toBeDefined();
          expect(Buffer.from(block!.bytes).toString("hex")).toBe(
            vector!.rootBlockHex,
          );
        }
      } finally {
        await car.close();
      }
    });

    it(
      "aligns encodeBundleCar HAMTShard subdirectory CID with ABI §4.1 importer",
      { timeout: 60_000 },
      async () => {
        // 1,200 entries with 200-byte names exceed the 262,144-byte flat directory threshold
        // and trigger HAMTShard conversion while keeping disk block writes fast on Windows.
        const fileBytes = generatePatternBytes(1);
        const subNames = Array.from(
          { length: 1_200 },
          (_, i) => `${"n".repeat(190)}-${String(i).padStart(4, "0")}.bin`,
        );

        const refStore = createMemoryBlockstore();
        let expectedSubCid: CID | undefined;
        for await (const entry of importer(
          subNames.map((name) => ({ path: name, content: fileBytes })),
          refStore,
          {
            cidVersion: 1,
            rawLeaves: true,
            reduceSingleLeafToSelf: false,
            chunker: fixedSize({ chunkSize: 262_144 }),
            layout: balanced({ maxChildrenPerNode: 174 }),
            wrapWithDirectory: true,
            shardSplitThresholdBytes: 262_144,
            shardSplitStrategy: "block-bytes",
            shardFanoutBits: 8,
          },
        )) {
          expectedSubCid = entry.cid;
        }
        expect(expectedSubCid).toBeDefined();
        const expectedSubNode = dagPb.decode(
          refStore.blocks.get(expectedSubCid!.toString())!,
        );
        expect(UnixFS.unmarshal(expectedSubNode.Data!).type).toBe(
          "hamt-sharded-directory",
        );

        const entries = new Map<string, Uint8Array>([
          [
            ".bundle.yaml",
            Buffer.from(
              "title: Hamt\nentry: data.json\ntype: type.yaml\n",
              "utf8",
            ),
          ],
          ["type.yaml", Buffer.from("contentType: application/json\n", "utf8")],
          ["data.json", Buffer.from("{}", "utf8")],
        ]);
        for (const name of subNames) {
          entries.set(`sub/${name}`, fileBytes);
        }

        const car = await encodeBundleCar(memoryTree(entries), {
          limits: { files: 10_000, blocks: 10_000 },
        });
        try {
          const chunks: Uint8Array[] = [];
          const reader = car.stream.getReader();
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            chunks.push(next.value);
          }
          const carReader = await CarReader.fromBytes(Buffer.concat(chunks));
          const rootBlock = await carReader.get(car.cid);
          expect(rootBlock).toBeDefined();
          const rootNode = dagPb.decode(rootBlock!.bytes);
          const subLink = rootNode.Links.find((link) => link.Name === "sub");
          expect(subLink?.Hash.toString()).toBe(expectedSubCid!.toString());
        } finally {
          await car.close();
        }
      },
    );
  },
);
