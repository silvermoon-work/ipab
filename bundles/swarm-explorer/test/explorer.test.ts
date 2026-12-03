import { describe, expect, it, vi } from "vitest";
import {
  legacySwarmStateSchema,
  previousSwarmStateSchema,
  swarmRootSchema,
  swarmStateSchema,
} from "@ipab/bundle/swarm-state";
import { valueCid } from "@ipab/bundle/pointer/scope";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  checkCurrent,
  explorerMethods,
  loadSnapshot,
  listDirectory,
  readText,
  type ExplorerContext,
} from "../src/server/explorer.js";
import { cid, other, publication, publicationCid, snapshot } from "./data.js";

const signal = new AbortController().signal;
const call = { signal, emit: vi.fn() };
const owner = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
function context() {
  return {
    inspectBundle: vi
      .fn<ExplorerContext["inspectBundle"]>()
      .mockImplementation((reference) =>
        Promise.resolve({
          cid: reference,
          targetCid: reference,
          title: "State",
          description: "",
          entry: "state.json",
          contentType: "application/json",
          schemaCid: swarmStateSchema.cid.toString(),
          files: ["state.json"],
        }),
      ),
    readFile: vi
      .fn<ExplorerContext["readFile"]>()
      .mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify(snapshot.state)).body!),
      ),
    readBlock: vi
      .fn<NonNullable<ExplorerContext["readBlock"]>>()
      .mockResolvedValue(publication),
  };
}
function service(
  overrides: {
    config?: unknown;
    head?: unknown;
    scope?: unknown;
    fail?: boolean;
  } = {},
) {
  return vi.fn<typeof fetch>().mockImplementation(async (input) => {
    if (overrides.fail) throw new Error("Offline");
    const url = input instanceof Request ? input.url : input.toString();
    if (url.endsWith("/0123456789abcdef"))
      return Response.json(overrides.scope ?? { owner });
    const value = url.endsWith("/fedcba9876543210")
      ? (overrides.config ?? {
          v: 3,
          scopeId: "0123456789abcdef",
          owner,
          epoch: 1,
          headId: "aaaaaaaaaaaaaaaa",
        })
      : (overrides.head ?? { root: publicationCid });
    return Response.json(value, {
      headers: { etag: `"${await valueCid(value)}"` },
    });
  });
}
describe("bounded State reads and exact types", { tags: ["unit"] }, () => {
  it("enforces directory budgets and reports unsupported or corrupt UnixFS content", async () => {
    const blocks = new Map<string, Uint8Array>();
    async function block(
      data: Uint8Array | undefined,
      names: Array<[string, string]> = [],
    ) {
      const bytes = dagPb.encode(
        dagPb.prepare({
          ...(data ? { Data: data } : {}),
          Links: names.map(([Name, hash]) => ({ Name, Hash: CID.parse(hash) })),
        }),
      );
      const key = CID.createV1(
        dagPb.code,
        await sha256.digest(bytes),
      ).toString();
      blocks.set(key, bytes);
      return key;
    }
    const directoryData = new UnixFS({ type: "directory" }).marshal();
    const ctx = {
      ...context(),
      readBlock: vi
        .fn<NonNullable<ExplorerContext["readBlock"]>>()
        .mockImplementation((key) => Promise.resolve(blocks.get(key)!)),
    };
    await expect(
      listDirectory(
        { inspectBundle: ctx.inspectBundle, readFile: ctx.readFile },
        cid,
        "",
        signal,
      ),
    ).rejects.toThrow("readBlock");
    const empty = await block(directoryData);
    expect((await listDirectory(ctx, empty, "", signal)).entries).toEqual([]);
    await expect(
      listDirectory(ctx, await block(undefined), "", signal),
    ).rejects.toThrow("Missing UnixFS");
    await expect(
      listDirectory(
        ctx,
        await block(new UnixFS({ type: "hamt-sharded-directory" }).marshal()),
        "",
        signal,
      ),
    ).rejects.toThrow("HAMT");
    const file = await block(
      new UnixFS({ type: "file", data: new Uint8Array(1000) }).marshal(),
    );
    const root = await block(directoryData, [["large.txt", file]]);
    expect((await listDirectory(ctx, root, "", signal)).entries[0]!.kind).toBe(
      "file",
    );
    await expect(
      listDirectory(
        ctx,
        await block(
          directoryData,
          Array.from({ length: 1001 }, (_, index) => [`file-${index}`, cid]),
        ),
        "",
        signal,
      ),
    ).rejects.toThrow("1000-entry");
    await expect(
      listDirectory(
        ctx,
        await block(
          directoryData,
          Array.from({ length: 400 }, (_, index) => [
            `file-${index}-${"x".repeat(90)}`,
            cid,
          ]),
        ),
        "",
        signal,
      ),
    ).rejects.toThrow("48 KiB");
    const bigChildren: Array<[string, string]> = [];
    for (let index = 0; index < 71; index++) {
      const data = new Uint8Array(60000);
      data[0] = index;
      bigChildren.push([
        `file-${index}`,
        await block(new UnixFS({ type: "file", data }).marshal()),
      ]);
    }
    await expect(
      listDirectory(ctx, await block(directoryData, bigChildren), "", signal),
    ).rejects.toThrow("block-read limit");
    ctx.readBlock.mockResolvedValue(new Uint8Array(65537));
    await expect(listDirectory(ctx, empty, "", signal)).rejects.toThrow(
      "block-read limit",
    );
    await expect(
      explorerMethods(context(), snapshot).list.invoke("", call),
    ).rejects.toThrow("requires a v7");
  });
  it("loads immutable content without contacting its embedded locator or targets", async () => {
    const ctx = context();
    const network = vi.spyOn(globalThis, "fetch");
    expect(await loadSnapshot(ctx, cid, signal)).toEqual(snapshot);
    expect(ctx.inspectBundle).toHaveBeenCalledExactlyOnceWith(cid, { signal });
    expect(ctx.readBlock).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    network.mockRestore();
  });
  it.each([
    {
      type: previousSwarmStateSchema,
      state: {
        v: 5,
        templatePath: "templates",
        registryPath: "apps",
        skillPath: "skills",
        names: {},
      },
    },
    {
      type: legacySwarmStateSchema,
      state: {
        v: 5,
        templatePath: "templates",
        registryPath: "apps",
        names: {},
      },
    },
  ])(
    "reads exact v5 compatibility types without inventing an origin",
    async ({ type, state }) => {
      const ctx = context();
      const bundle = await ctx.inspectBundle(cid);
      ctx.inspectBundle.mockResolvedValue({
        ...bundle,
        schemaCid: type.cid.toString(),
      });
      ctx.readFile.mockResolvedValue(new Response(JSON.stringify(state)).body!);
      const result = await loadSnapshot(ctx, cid, signal);
      expect(result.state).toEqual(state);
      expect(result.canCheck).toBe(false);
      await expect(checkCurrent(ctx, result, signal)).rejects.toThrow(
        "Origin unavailable",
      );
    },
  );
  it("requires a canonical direct State CID rather than a mutable reference or Artifact", async () => {
    const ctx = context();
    await expect(loadSnapshot(ctx, "ipab:///state", signal)).rejects.toThrow();
    await expect(
      loadSnapshot(
        ctx,
        CID.createV0(await sha256.digest(new Uint8Array())).toString(),
        signal,
      ),
    ).rejects.toThrow("canonical");
    expect(ctx.inspectBundle).not.toHaveBeenCalled();
    const bundle = await ctx.inspectBundle(cid);
    ctx.inspectBundle.mockResolvedValue({ ...bundle, cid: other });
    await expect(loadSnapshot(ctx, cid, signal)).rejects.toThrow(
      "direct Bundle",
    );
    expect(ctx.readFile).not.toHaveBeenCalled();
  });
  it("rejects unsupported types, mismatched exact types, oversized and invalid UTF-8 data", async () => {
    const ctx = context();
    const bundle = await ctx.inspectBundle(cid);
    ctx.inspectBundle.mockResolvedValue({ ...bundle, schemaCid: "unknown" });
    await expect(loadSnapshot(ctx, cid, signal)).rejects.toThrow(
      "supported exact",
    );
    ctx.inspectBundle.mockResolvedValue({
      ...bundle,
      schemaCid: previousSwarmStateSchema.cid.toString(),
    });
    await expect(loadSnapshot(ctx, cid, signal)).rejects.toThrow(
      "does not match",
    );
    await expect(
      readText(new Response("1234").body!, signal, 3),
    ).rejects.toThrow("read limit");
    await expect(
      readText(new Response(new Uint8Array([0xff])).body!, signal),
    ).rejects.toThrow();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xe2, 0x82]));
        controller.enqueue(new Uint8Array([0xac]));
        controller.close();
      },
    });
    expect(await readText(stream, signal)).toBe("€");
  });
});
describe(
  "explicit public current-State verification",
  { tags: ["mock"] },
  () => {
    it("checks Scope owner, Config, HEAD, hashed Publication and exact State without executing targets", async () => {
      const ctx = context();
      const fetcher = service();
      expect(await checkCurrent(ctx, snapshot, signal, fetcher)).toEqual({
        stateCid: cid,
        publicationCid,
        owner,
      });
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(ctx.readBlock).toHaveBeenCalledExactlyOnceWith(publicationCid, {
        signal,
        maxBytes: 65536,
      });
      expect(ctx.inspectBundle).toHaveBeenCalledExactlyOnceWith(cid, {
        signal,
      });
    });
    it("reports unavailable hosts and network failures, never claiming current", async () => {
      const ctx = context();
      const noBlocks: ExplorerContext = {
        inspectBundle: ctx.inspectBundle,
        readFile: ctx.readFile,
      };
      await expect(checkCurrent(noBlocks, snapshot, signal)).rejects.toThrow(
        "readBlock",
      );
      await expect(
        checkCurrent(ctx, snapshot, signal, service({ fail: true })),
      ).rejects.toThrow();
    });
    it.each([
      { scope: { owner: "different" } },
      { config: { v: 4 } },
      { head: { root: publicationCid, extra: true } },
      { head: { root: cid } },
    ])("rejects an invalid public trust chain %j", async (overrides) => {
      const ctx = context();
      await expect(
        checkCurrent(ctx, snapshot, signal, service(overrides)),
      ).rejects.toThrow();
      expect(ctx.readBlock).not.toHaveBeenCalled();
    });
    it("rejects oversized, corrupt, malformed and origin-mismatched current records", async () => {
      const ctx = context();
      ctx.readBlock.mockResolvedValue(new Uint8Array(65537));
      await expect(
        checkCurrent(ctx, snapshot, signal, service()),
      ).rejects.toThrow("64 KiB");
      ctx.readBlock.mockResolvedValue(new Uint8Array([1]));
      await expect(
        checkCurrent(ctx, snapshot, signal, service()),
      ).rejects.toThrow("does not match");
      for (const value of [
        { v: 2, state: CID.parse(cid) },
        { v: 1, state: "not-link" },
        { v: 1, state: CID.parse(cid), previous: "not-link" },
        { v: 1, state: CID.parse(cid), unknown: true },
      ]) {
        const bytes = dagCbor.encode(value);
        const root = CID.createV1(
          dagCbor.code,
          await sha256.digest(bytes),
        ).toString();
        ctx.readBlock.mockResolvedValue(bytes);
        await expect(
          checkCurrent(ctx, snapshot, signal, service({ head: { root } })),
        ).rejects.toThrow("Publication record");
      }
      ctx.readBlock.mockResolvedValue(publication);
      ctx.readFile.mockResolvedValue(
        new Response(
          JSON.stringify({
            ...snapshot.state,
            configUrl:
              "https://other.invalid/v1/0123456789abcdef/fedcba9876543210",
          }),
        ).body!,
      );
      await expect(
        checkCurrent(ctx, snapshot, signal, service()),
      ).rejects.toThrow("same Config");
    });
    it("restricts selected inspection to exact current Names and navigation to a checked CID", async () => {
      const ctx = context();
      const methods = explorerMethods(ctx, snapshot);
      await expect(methods.inspect.invoke("missing", call)).rejects.toThrow(
        "does not exist",
      );
      const bundle = await ctx.inspectBundle(cid);
      ctx.inspectBundle.mockResolvedValue({ ...bundle, targetCid: other });
      await expect(methods.inspect.invoke("notes/field", call)).rejects.toThrow(
        "preserve",
      );
      ctx.inspectBundle.mockResolvedValue({
        ...bundle,
        cid: other,
        targetCid: cid,
      });
      expect(await methods.inspect.invoke("notes/field", call)).toMatchObject({
        targetCid: cid,
        cid: other,
      });
      await expect(methods.view.invoke(cid, call)).rejects.toThrow("Check");
      await expect(methods.check.invoke("bad", call)).rejects.toThrow(
        "Expected null",
      );
    });
    it("retains a fixed snapshot on failed checks and only views the most recent checked State", async () => {
      const ctx = context();
      const fetcher = service();
      vi.stubGlobal("fetch", fetcher);
      try {
        const methods = explorerMethods(ctx, snapshot);
        expect(await methods.check.invoke(null, call)).toMatchObject({
          stateCid: cid,
        });
        await expect(methods.view.invoke(other, call)).rejects.toThrow("Check");
        const viewed = await methods.view.invoke(cid, call);
        if (typeof viewed !== "string")
          throw new Error("Expected serialized State");
        expect(JSON.parse(viewed)).toEqual(snapshot);
        ctx.readFile.mockResolvedValue(
          new Response(
            JSON.stringify({
              ...snapshot.state,
              configUrl:
                "https://other.invalid/v1/0123456789abcdef/fedcba9876543210",
            }),
          ).body!,
        );
        await expect(methods.view.invoke(cid, call)).rejects.toThrow(
          "origin changed",
        );
        fetcher.mockRejectedValue(new Error("Offline"));
        await expect(methods.check.invoke(null, call)).rejects.toThrow();
        await expect(methods.view.invoke(cid, call)).rejects.toThrow("Check");
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it("does not commit an aborted navigation and rejects oversized navigation without changing Names", async () => {
      const ctx = context();
      vi.stubGlobal("fetch", service());
      try {
        const methods = explorerMethods(ctx, snapshot);
        await methods.check.invoke(null, call);
        const names = Object.fromEntries(
          Array.from({ length: 700 }, (_, index) => [`notes/${index}`, other]),
        );
        ctx.readFile.mockImplementation(() =>
          Promise.resolve(
            new Response(JSON.stringify({ ...snapshot.state, names })).body!,
          ),
        );
        await expect(methods.view.invoke(cid, call)).rejects.toThrow(
          "too large for navigation",
        );
        await expect(methods.inspect.invoke("notes/0", call)).rejects.toThrow(
          "does not exist",
        );

        const controller = new AbortController();
        ctx.readFile.mockImplementation(() => {
          controller.abort();
          return Promise.resolve(
            new Response(
              JSON.stringify({ ...snapshot.state, names: { changed: other } }),
            ).body!,
          );
        });
        await expect(
          methods.view.invoke(cid, { ...call, signal: controller.signal }),
        ).rejects.toThrow();
        await expect(methods.inspect.invoke("changed", call)).rejects.toThrow(
          "does not exist",
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it("loads v7 UnixFS root snapshots and verifies v7 dag-pb HEADs directly without a DAG-CBOR publication", async () => {
      const v7Entry = {
        v: 7 as const,
        configUrl: snapshot.state.configUrl!,
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
      };
      // Build a minimal valid DAG-PB UnixFS directory with a child bundle at docs/note
      const encodeVarint = (n: number): number[] => {
        const out: number[] = [];
        let v = n;
        while (v >= 0x80) {
          out.push((v & 0x7f) | 0x80);
          v = Math.floor(v / 128);
        }
        out.push(v);
        return out;
      };
      const fieldBytes = (field: number, data: Uint8Array) =>
        Uint8Array.from([
          ...encodeVarint((field << 3) | 2),
          ...encodeVarint(data.length),
          ...data,
        ]);
      const dirBlock = async (entries: Array<[string, CID]>) => {
        const parts: Uint8Array[] = [];
        for (const [name, hash] of entries) {
          const link = Uint8Array.from([
            ...fieldBytes(1, hash.bytes),
            ...fieldBytes(2, new TextEncoder().encode(name)),
          ]);
          parts.push(fieldBytes(2, link));
        }
        // UnixFS directory Data = [0x08, 0x01]
        parts.push(fieldBytes(1, Uint8Array.of(0x08, 0x01)));
        const bytes = Buffer.concat(parts);
        const blockCid = CID.createV1(0x70, await sha256.digest(bytes));
        return { cid: blockCid, bytes: Uint8Array.from(bytes) };
      };
      const manifestCid = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("manifest")),
      );
      const leafBundle = await dirBlock([[".bundle.yaml", manifestCid]]);
      const docsDir = await dirBlock([["note", leafBundle.cid]]);
      const rootDir = await dirBlock([
        [".bundle.yaml", manifestCid],
        ["state.json", manifestCid],
        ["docs", docsDir.cid],
      ]);
      const blocks = new Map<string, Uint8Array>([
        [rootDir.cid.toString(), rootDir.bytes],
        [docsDir.cid.toString(), docsDir.bytes],
        [leafBundle.cid.toString(), leafBundle.bytes],
      ]);
      const v7Cid = rootDir.cid.toString();
      const readBlocks = vi.fn((blockCid: string) => {
        const bytes = blocks.get(blockCid);
        if (!bytes) return Promise.reject(new Error("missing"));
        return Promise.resolve(bytes);
      });
      const ctx: ExplorerContext = {
        inspectBundle: vi.fn((reference: string) =>
          Promise.resolve({
            cid: reference,
            targetCid: reference,
            title: "Swarm v7",
            description: "",
            entry: "state.json",
            contentType: "application/json",
            schemaCid: swarmRootSchema.cid.toString(),
            files: [".bundle.yaml", ".bundle-type.yaml", "state.json"],
          }),
        ),
        readFile: vi.fn(() =>
          Promise.resolve(new Response(JSON.stringify(v7Entry)).body!),
        ),
        readBlock: readBlocks,
      };

      const loaded = await loadSnapshot(ctx, v7Cid, signal);
      expect(loaded).toEqual({
        cid: v7Cid,
        state: {
          ...v7Entry,
          names: {},
        },
        directory: {
          path: "",
          cid: v7Cid,
          entries: [
            { name: ".bundle.yaml", cid: manifestCid.toString(), kind: "file" },
            { name: "state.json", cid: manifestCid.toString(), kind: "file" },
            { name: "docs", cid: docsDir.cid.toString(), kind: "directory" },
          ],
        },
        canInspect: true,
        canCheck: true,
      });
      expect(readBlocks).not.toHaveBeenCalledWith(
        leafBundle.cid.toString(),
        expect.anything(),
      );
      const methods = explorerMethods(ctx, loaded);
      await expect(methods.inspect.invoke("docs/note", call)).rejects.toThrow(
        "does not exist",
      );
      const docs = await methods.list.invoke("docs", call);
      expect(docs).toMatchObject({
        entries: [
          { name: "note", cid: leafBundle.cid.toString(), kind: "bundle" },
        ],
      });
      expect(await methods.inspect.invoke("docs/note", call)).toMatchObject({
        cid: leafBundle.cid.toString(),
      });
      const nested = await listDirectory(ctx, v7Cid, "docs/note", signal);
      expect(nested.entries[0]!.name).toBe(".bundle.yaml");
      await expect(
        listDirectory(ctx, v7Cid, "../docs", signal),
      ).rejects.toThrow("safe relative");
      await expect(
        listDirectory(ctx, v7Cid, "missing", signal),
      ).rejects.toThrow("does not exist");
      await expect(
        listDirectory(ctx, v7Cid, "state.json", signal),
      ).rejects.toThrow("not a supported");
      const readBlock = ctx.readBlock!.bind(ctx);
      await expect(
        listDirectory(
          { ...ctx, readBlock: () => Promise.resolve(Uint8Array.of(1)) },
          v7Cid,
          "",
          signal,
        ),
      ).rejects.toThrow("does not match");
      await expect(
        listDirectory(
          {
            ...ctx,
            readBlock: () => Promise.reject(new Error("Missing block")),
          },
          v7Cid,
          "",
          signal,
        ),
      ).rejects.toThrow("Missing block");
      const aborted = AbortSignal.abort();
      await expect(
        listDirectory({ ...ctx, readBlock }, v7Cid, "", aborted),
      ).rejects.toThrow();

      const current = await checkCurrent(
        ctx,
        loaded,
        signal,
        service({ head: { root: v7Cid } }),
      );
      expect(current).toEqual({
        stateCid: v7Cid,
        owner,
      });

      // Origin mismatch on v7 dag-pb HEAD is rejected
      await expect(
        checkCurrent(
          ctx,
          {
            ...loaded,
            state: {
              ...loaded.state,
              configUrl:
                "https://other.invalid/v1/0123456789abcdef/fedcba9876543210",
            },
          },
          signal,
          service({ head: { root: v7Cid } }),
        ),
      ).rejects.toThrow("same Config URL");

      // Without readBlock, v7 snapshot discovers empty names and disables check
      const noBlockLoaded = await loadSnapshot(
        {
          inspectBundle: (ref, opts) => ctx.inspectBundle(ref, opts),
          readFile: (c, p, opts) => ctx.readFile(c, p, opts),
        },
        v7Cid,
        signal,
      );
      expect(noBlockLoaded.state.names).toEqual({});
      expect(noBlockLoaded.canCheck).toBe(false);
    });
    it("handles v7 UnixFS directory edge cases, non-directory blocks, and concurrent check guard", async () => {
      const v7Entry = {
        v: 7 as const,
        configUrl: snapshot.state.configUrl!,
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
      };
      const encodeVarint = (n: number): number[] => {
        const out: number[] = [];
        let v = n;
        while (v >= 0x80) {
          out.push((v & 0x7f) | 0x80);
          v = Math.floor(v / 128);
        }
        out.push(v);
        return out;
      };
      const fieldBytes = (field: number, data: Uint8Array) =>
        Uint8Array.from([
          ...encodeVarint((field << 3) | 2),
          ...encodeVarint(data.length),
          ...data,
        ]);
      const dirBlock = async (
        entries: Array<[string, CID, number?]>,
        extraData?: Uint8Array,
      ) => {
        const parts: Uint8Array[] = [];
        for (const [name, hash, tsize] of entries) {
          const linkParts = [
            ...fieldBytes(1, hash.bytes),
            ...fieldBytes(2, new TextEncoder().encode(name)),
            ...(tsize !== undefined
              ? [...encodeVarint((3 << 3) | 0), ...encodeVarint(tsize)]
              : []),
          ];
          parts.push(fieldBytes(2, Uint8Array.from(linkParts)));
        }
        const unixfsData =
          extraData ?? Uint8Array.of(0x08, 0x01, 0x12, 0x00, 0x18, 0x00);
        parts.push(fieldBytes(1, unixfsData));
        const bytes = Buffer.concat(parts);
        const blockCid = CID.createV1(0x70, await sha256.digest(bytes));
        return { cid: blockCid, bytes: Uint8Array.from(bytes) };
      };
      // UnixFS file block (Type = 2, not Directory)
      const fileBytes = Uint8Array.from([
        ...fieldBytes(1, Uint8Array.of(0x08, 0x02)),
      ]);
      const fileCid = CID.createV1(0x70, await sha256.digest(fileBytes));
      const rawCid = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("raw-leaf")),
      );
      const manifestCid = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("manifest")),
      );
      // Bundle with .bundle.yaml, .bundle-type.yaml, and nested file (nested file skipped inside bundle)
      const bundleDir = await dirBlock([
        [".bundle.yaml", manifestCid, 8],
        [".bundle-type.yaml", manifestCid, 8],
        ["inner.txt", rawCid, 8],
      ]);
      const missingDagPbCid = CID.createV1(
        0x70,
        await sha256.digest(new TextEncoder().encode("missing-dir")),
      );
      const rootDir = await dirBlock([
        [".bundle.yaml", manifestCid],
        ["state.json", manifestCid],
        ["a-raw", rawCid, 8],
        ["b-file", fileCid, 4],
        ["c-bundle", bundleDir.cid, 16],
        ["d-missing", missingDagPbCid, 1],
      ]);
      const blocks = new Map<string, Uint8Array>([
        [rootDir.cid.toString(), rootDir.bytes],
        [bundleDir.cid.toString(), bundleDir.bytes],
        [fileCid.toString(), fileBytes],
      ]);
      const v7Cid = rootDir.cid.toString();
      const ctx: ExplorerContext = {
        inspectBundle: vi.fn((reference: string) =>
          Promise.resolve({
            cid: reference,
            targetCid: reference,
            title: "Swarm v7",
            description: "",
            entry: "state.json",
            contentType: "application/json",
            schemaCid: swarmRootSchema.cid.toString(),
            files: [".bundle.yaml", ".bundle-type.yaml", "state.json"],
          }),
        ),
        readFile: vi.fn(() =>
          Promise.resolve(new Response(JSON.stringify(v7Entry)).body!),
        ),
        readBlock: vi.fn((blockCid: string) => {
          const b = blocks.get(blockCid);
          if (!b) return Promise.reject(new Error("missing"));
          return Promise.resolve(b);
        }),
      };

      const loaded = await loadSnapshot(ctx, v7Cid, signal);
      expect(loaded.state.names).toEqual({
        "a-raw": rawCid.toString(),
        "b-file": fileCid.toString(),
        "c-bundle": bundleDir.cid.toString(),
      });

      // Corrupt/oversized block returns empty names cleanly
      const badCtx: ExplorerContext = {
        ...ctx,
        readBlock: vi.fn().mockResolvedValue(new Uint8Array(65537)),
      };
      expect((await loadSnapshot(badCtx, v7Cid, signal)).state.names).toEqual(
        {},
      );
      const mismatchCtx: ExplorerContext = {
        ...ctx,
        readBlock: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
      };
      expect(
        (await loadSnapshot(mismatchCtx, v7Cid, signal)).state.names,
      ).toEqual({});

      // Concurrent check guard in explorerMethods
      const releases: Array<() => void> = [];
      const slowFetch = vi.fn<typeof fetch>().mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            releases.push(() => {
              resolve(Response.json({ owner }));
            });
          }),
      );
      vi.stubGlobal("fetch", slowFetch);
      try {
        const methods = explorerMethods(context(), snapshot);
        const first = methods.check.invoke(null, call);
        await expect(methods.check.invoke(null, call)).rejects.toThrow(
          "already in progress",
        );
        for (const release of releases) release();
        await first.catch(() => {});
      } finally {
        vi.unstubAllGlobals();
      }
    });
  },
);
