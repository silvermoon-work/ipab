import { describe, expect, it, vi } from "vitest";
import {
  legacySwarmStateSchema,
  previousSwarmStateSchema,
  swarmRootSchema,
  swarmStateSchema,
} from "@ipab/bundle/swarm-state";
import { valueCid } from "@ipab/bundle/pointer/scope";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { identity } from "multiformats/hashes/identity";
import { sha256 } from "multiformats/hashes/sha2";
import {
  checkCurrent,
  explorerMethods,
  loadSnapshot,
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
      expect(loaded).toEqual({
        cid: v7Cid,
        state: {
          ...v7Entry,
          names: { "docs/note": leafBundle.cid.toString() },
        },
        canInspect: true,
        canCheck: true,
      });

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

      // v7 without readBlock returns empty names and canCheck: false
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

      // v7 dag-pb HEAD with mismatched configUrl is rejected
      const otherConfigCtx: ExplorerContext = {
        ...ctx,
        readFile: vi.fn(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                ...v7Entry,
                configUrl:
                  "https://other.invalid/v1/0123456789abcdef/fedcba9876543210",
              }),
            ).body!,
          ),
        ),
      };
      await expect(
        checkCurrent(
          otherConfigCtx,
          loaded,
          signal,
          service({ head: { root: v7Cid } }),
        ),
      ).rejects.toThrow("same Config");
    });
    it("handles v7 UnixFS edge cases, malformed blocks, depth limits, and concurrent check guards", async () => {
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
      const makePbBlock = async (bytes: Uint8Array) => ({
        cid: CID.createV1(0x70, await sha256.digest(bytes)),
        bytes,
      });
      const dirBlock = async (
        entries: Array<[string, CID]>,
        opts: {
          extraTopVarint?: boolean;
          withTsize?: boolean;
          extraDataField?: boolean;
        } = {},
      ) => {
        const parts: Uint8Array[] = [];
        if (opts.extraTopVarint) parts.push(Uint8Array.of(0x18, 0x05));
        for (const [name, hash] of entries) {
          const linkParts = [
            fieldBytes(1, hash.bytes),
            fieldBytes(2, new TextEncoder().encode(name)),
          ];
          if (opts.withTsize) linkParts.push(Uint8Array.of(0x18, 0x2a));
          parts.push(fieldBytes(2, Uint8Array.from(Buffer.concat(linkParts))));
        }
        const unixfsData = opts.extraDataField
          ? Uint8Array.from([0x08, 0x01, 0x12, 0x01, 0x00])
          : Uint8Array.of(0x08, 0x01);
        parts.push(fieldBytes(1, unixfsData));
        return makePbBlock(Uint8Array.from(Buffer.concat(parts)));
      };

      const rawCid = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("raw-leaf")),
      );
      // UnixFS File (Type = 2, not a directory)
      const unixfsFile = await makePbBlock(
        fieldBytes(1, Uint8Array.of(0x08, 0x02)),
      );
      // Bundle directory containing .bundle.yaml, .bundle-type.yaml, raw file, and unixfs file
      const bundleDir = await dirBlock(
        [
          [".bundle.yaml", rawCid],
          [".bundle-type.yaml", rawCid],
          ["inner-raw", rawCid],
          ["inner-file", unixfsFile.cid],
        ],
        { extraTopVarint: true, withTsize: true, extraDataField: true },
      );
      // Malformed / non-dir dag-pb blocks
      const missingBlockCid = CID.createV1(
        0x70,
        await sha256.digest(new TextEncoder().encode("missing-pb")),
      );
      const corruptBlockCid = CID.createV1(
        0x70,
        await sha256.digest(new TextEncoder().encode("corrupt-pb")),
      );
      const oversizedBytes = new Uint8Array(65537);
      const oversizedBlockCid = CID.createV1(
        0x70,
        await sha256.digest(oversizedBytes),
      );
      const badWireTop = await makePbBlock(Uint8Array.of(0x0d, 1, 2, 3, 4));
      const truncField = await makePbBlock(Uint8Array.of(0x0a, 0x05, 0x01));
      const truncLink = await makePbBlock(
        fieldBytes(2, Uint8Array.of(0x0a, 0x05, 0x01)),
      );
      const badWireLink = await makePbBlock(
        fieldBytes(2, Uint8Array.of(0x0d, 1, 2, 3, 4)),
      );
      const noDataDir = await makePbBlock(
        fieldBytes(2, fieldBytes(2, new TextEncoder().encode("x"))),
      );
      const badWireData = await makePbBlock(
        fieldBytes(1, Uint8Array.of(0x0d, 1, 2, 3, 4)),
      );
      const truncVarint = await makePbBlock(Uint8Array.of(0x80));
      const overflowVarint = await makePbBlock(
        Uint8Array.of(0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x01),
      );

      // Build a chain 14 levels deep to exercise maxDepth (> 12)
      const blocks = new Map<string, Uint8Array>([
        [unixfsFile.cid.toString(), unixfsFile.bytes],
        [bundleDir.cid.toString(), bundleDir.bytes],
        [corruptBlockCid.toString(), Uint8Array.of(0x00)],
        [oversizedBlockCid.toString(), oversizedBytes],
        [badWireTop.cid.toString(), badWireTop.bytes],
        [truncField.cid.toString(), truncField.bytes],
        [truncLink.cid.toString(), truncLink.bytes],
        [badWireLink.cid.toString(), badWireLink.bytes],
        [noDataDir.cid.toString(), noDataDir.bytes],
        [badWireData.cid.toString(), badWireData.bytes],
        [truncVarint.cid.toString(), truncVarint.bytes],
        [overflowVarint.cid.toString(), overflowVarint.bytes],
      ]);
      let deepCid: CID = rawCid;
      for (let i = 0; i < 14; i++) {
        const d = await dirBlock([[`d${i}`, deepCid]]);
        blocks.set(d.cid.toString(), d.bytes);
        deepCid = d.cid;
      }

      const rootDir = await dirBlock([
        [".bundle.yaml", rawCid],
        ["state.json", rawCid],
        ["raw-top", rawCid],
        ["file-top", unixfsFile.cid],
        ["app-bundle", bundleDir.cid],
        ["deep", deepCid],
        ["missing", missingBlockCid],
        ["corrupt", corruptBlockCid],
        ["oversized", oversizedBlockCid],
        ["bad-wire-top", badWireTop.cid],
        ["trunc-field", truncField.cid],
        ["trunc-link", truncLink.cid],
        ["bad-wire-link", badWireLink.cid],
        ["no-data", noDataDir.cid],
        ["bad-wire-data", badWireData.cid],
      ]);
      blocks.set(rootDir.cid.toString(), rootDir.bytes);

      const makeCtx = (): ExplorerContext => ({
        inspectBundle: vi.fn((reference: string) =>
          Promise.resolve({
            cid: reference,
            targetCid: reference,
            title: "Swarm v7",
            description: "",
            entry: "state.json",
            contentType: "application/json",
            schemaCid: swarmRootSchema.cid.toString(),
            files: [".bundle.yaml", "state.json"],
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
      });

      const loaded = await loadSnapshot(
        makeCtx(),
        rootDir.cid.toString(),
        signal,
      );
      expect(loaded.state.names["raw-top"]).toBe(rawCid.toString());
      expect(loaded.state.names["file-top"]).toBe(unixfsFile.cid.toString());
      expect(loaded.state.names["app-bundle"]).toBe(bundleDir.cid.toString());
      expect(loaded.state.names["app-bundle/inner-raw"]).toBeUndefined();
      expect(loaded.state.names["app-bundle/inner-file"]).toBeUndefined();
      expect(
        loaded.state.names["app-bundle/.bundle-type.yaml"],
      ).toBeUndefined();

      // Root with malformed / non-dir blocks
      await expect(
        loadSnapshot(makeCtx(), truncVarint.cid.toString(), signal),
      ).rejects.toThrow("Truncated varint");
      await expect(
        loadSnapshot(makeCtx(), overflowVarint.cid.toString(), signal),
      ).rejects.toThrow("Varint overflow");
      const noDataRes = await loadSnapshot(
        makeCtx(),
        noDataDir.cid.toString(),
        signal,
      );
      expect(noDataRes.state.names).toEqual({});

      // Non-SHA-256 HEAD CID rejected by checkCurrent
      const identityHead = CID.createV1(
        dagCbor.code,
        identity.digest(new Uint8Array([1])),
      ).toString();
      await expect(
        checkCurrent(
          context(),
          snapshot,
          signal,
          service({ head: { root: identityHead } }),
        ),
      ).rejects.toThrow("canonical SHA-256 CID");

      // Publication with valid previous CID succeeds
      const pubWithPrevBytes = new Uint8Array(
        dagCbor.encode({
          v: 1,
          state: CID.parse(cid),
          previous: CID.parse(publicationCid),
        }),
      );
      const pubWithPrevCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(pubWithPrevBytes),
      ).toString();
      const prevCtx = context();
      prevCtx.readBlock.mockResolvedValue(pubWithPrevBytes);
      expect(
        await checkCurrent(
          prevCtx,
          snapshot,
          signal,
          service({ head: { root: pubWithPrevCid } }),
        ),
      ).toEqual({
        stateCid: cid,
        publicationCid: pubWithPrevCid,
        owner,
      });

      // Concurrent check guard rejects a second in-flight check
      const releases: Array<() => void> = [];
      const slowFetch = vi.fn<typeof fetch>(
        () =>
          new Promise<Response>((_resolve, reject) => {
            releases.push(() => {
              reject(new Error("aborted"));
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
        await expect(first).rejects.toThrow();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  },
);
