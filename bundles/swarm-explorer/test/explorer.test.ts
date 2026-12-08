import { describe, expect, it, vi } from "vitest";
import {
  legacySwarmStateSchema,
  previousSwarmStateSchema,
  swarmRootSchema,
  swarmStateSchema,
} from "@ipab/bundle/swarm-state";
import { valueCid } from "@ipab/bundle/pointer/scope";
import { artifactType } from "@ipab/bundle/swarm-state/contract";
import { encodeSchema } from "@ipab/bundle/data";
import { localExplorerContext } from "../src/server/host.js";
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
import { LOCAL_SWARM_URL, record, text } from "../src/shared/model.js";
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
  it("keeps Artifact bindings and one-step history distinct, bounded and generation-safe", async () => {
    const ctx = context();
    const artifactSchema = (await encodeSchema(artifactType)).cid.toString();
    ctx.inspectBundle.mockImplementation((reference) =>
      Promise.resolve({
        cid: reference,
        targetCid: reference,
        title: "Binding",
        description: "",
        entry: "entry.json",
        contentType: "application/json",
        schemaCid:
          reference === other
            ? swarmStateSchema.cid.toString()
            : artifactSchema,
        files: ["entry.json"],
      }),
    );
    ctx.readFile.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            value: publicationCid,
            previous: other,
            timestamp: "2026-12-08T00:00:00.000Z",
          }),
        ).body!,
      ),
    );
    const explorerRead = vi
      .fn()
      .mockResolvedValue({ availability: "missing", pins: [], holds: [] });
    const methods = explorerMethods(ctx, snapshot, { ...ctx, explorerRead });
    const hub = async (input: unknown) =>
      text(await methods.hub.invoke(JSON.stringify(input), call));
    await expect(hub({ operation: "previous", binding: cid })).rejects.toThrow(
      "Inspect",
    );
    await expect(
      hub({ operation: "status", cid: publicationCid }),
    ).rejects.toThrow("known binding");
    expect(await methods.inspect.invoke("notes/field", call)).toMatchObject({
      cid,
      artifact: { previous: other, value: publicationCid },
    });
    expect(
      JSON.parse(await hub({ operation: "status", cid: publicationCid })),
    ).toHaveProperty("availability", "missing");
    expect(
      JSON.parse(await hub({ operation: "previous", binding: cid })),
    ).toMatchObject({ cid: other });
    await expect(hub({ operation: "previous", binding: cid })).rejects.toThrow(
      "History ends",
    );
    // Two concurrent reads must not append the same previous binding twice.
    await methods.inspect.invoke("notes/field", call);
    const results = await Promise.allSettled([
      hub({ operation: "previous", binding: cid }),
      hub({ operation: "previous", binding: cid }),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    ctx.readFile.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            value: publicationCid,
            previous: cid,
            timestamp: "2026-12-08T00:00:00.000Z",
          }),
        ).body!,
      ),
    );
    await methods.inspect.invoke("notes/field", call);
    await expect(hub({ operation: "previous", binding: cid })).rejects.toThrow(
      "cycle",
    );
    let release!: () => void;
    ctx.inspectBundle.mockImplementationOnce(async (reference) => {
      await new Promise<void>((done) => {
        release = done;
      });
      return {
        cid: reference,
        targetCid: reference,
        title: "",
        description: "",
        entry: "entry.json",
        contentType: "application/json",
        schemaCid: swarmStateSchema.cid.toString(),
        files: [],
      };
    });
    const pending = methods.inspect.invoke("ipab", call);
    await vi.waitFor(() => {
      expect(release).toBeTypeOf("function");
    });
    await hub({
      operation: "select",
      source: { url: "https://hub.example.org", owner },
    });
    release();
    await expect(pending).rejects.toThrow("State changed");
  });
  it("separates local discovery, source selection, verification, fetch and exact navigation", async () => {
    const ctx = context();
    const source = { url: "https://hub.example.org", owner };
    const observation = {
      ...source,
      swarmId: "0123456789abcdef",
      headCid: publicationCid,
      snapshotCid: other,
      fsRootCid: cid,
      seq: 1,
      authorityEpoch: 1,
      checkedAt: "2026-12-08T00:00:00.000Z",
    };
    const explorerRead = vi.fn(async (request: unknown) => {
      const data = record(request);
      if (data.operation === "sources") return [source];
      if (data.operation === "check") return observation;
      if (data.operation === "inspect")
        return ctx.inspectBundle(String(data.cid));
      if (data.operation === "file")
        return new TextEncoder().encode(JSON.stringify(snapshot.state));
      throw new Error("Unsupported host request");
    });
    const methods = explorerMethods(ctx, snapshot, { ...ctx, explorerRead });
    const hub = async (input: unknown) =>
      text(await methods.hub.invoke(JSON.stringify(input), call));
    expect(JSON.parse(await hub({ operation: "state" }))).toEqual({
      source: null,
      observation: null,
    });
    expect(JSON.parse(await hub({ operation: "sources" }))).toEqual([source]);
    await expect(
      hub({ operation: "check", allowNetwork: true }),
    ).rejects.toThrow("Select");
    await hub({ operation: "select", source });
    expect(explorerRead).toHaveBeenCalledTimes(1);
    await expect(hub({ operation: "check" })).rejects.toThrow("Authorize");
    await expect(
      hub({ operation: "fetch", allowNetwork: true }),
    ).rejects.toThrow("Verify");
    expect(
      JSON.parse(await hub({ operation: "check", allowNetwork: true })),
    ).toEqual(observation);
    expect(
      record(JSON.parse(text(await methods.state.invoke(null, call)))).cid,
    ).toBe(cid);
    await expect(hub({ operation: "view", cid: other })).rejects.toThrow(
      "exact filesystem",
    );
    await expect(
      hub({ operation: "fetch", cid: publicationCid, allowNetwork: true }),
    ).rejects.toThrow("explicitly inspected");
    expect(
      JSON.parse(
        await hub({ operation: "fetch", cid: other, allowNetwork: true }),
      ),
    ).toMatchObject({
      cid: other,
      cached: true,
      switched: false,
      retention: "not-pinned",
    });
    expect(explorerRead).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "file",
        allowNetwork: true,
        source,
      }),
      expect.anything(),
    );
    await expect(hub({ operation: "unknown" })).rejects.toThrow("Unsupported");
    let release!: () => void;
    explorerRead.mockImplementationOnce(async () => {
      await new Promise<void>((done) => {
        release = done;
      });
      return observation;
    });
    const pending = hub({ operation: "check", allowNetwork: true });
    await vi.waitFor(() => {
      expect(release).toBeTypeOf("function");
    });
    await expect(
      hub({ operation: "check", allowNetwork: true }),
    ).rejects.toThrow("already in progress");
    await hub({
      operation: "select",
      source: { ...source, url: "https://different.example.org" },
    });
    release();
    await expect(pending).rejects.toThrow("source changed");
    expect(
      record(JSON.parse(await hub({ operation: "state" }))).observation,
    ).toBeNull();
  });
  it("never falls back to general host reads when the local bridge is missing or malformed", async () => {
    const ctx = context();
    await expect(
      localExplorerContext(ctx).readFile(cid, "entry.json"),
    ).rejects.toThrow("upgrade the CLI");
    expect(ctx.readFile).not.toHaveBeenCalled();
    const explorerRead = vi.fn().mockResolvedValue("not binary");
    const local = localExplorerContext({ ...ctx, explorerRead });
    await expect(local.readBlock!(cid)).rejects.toThrow("byte response");
    explorerRead.mockResolvedValue(new Uint8Array(100));
    await expect(local.readBlock!(cid, { maxBytes: 2 })).rejects.toThrow(
      "read limit",
    );
    expect((await local.readBlock!(cid)).byteLength).toBe(100);
    expect(
      (
        await new Response(
          await local.readFile(cid, "entry.json"),
        ).arrayBuffer()
      ).byteLength,
    ).toBe(100);
    explorerRead.mockResolvedValue(await ctx.inspectBundle(cid));
    expect((await local.inspectBundle(cid)).cid).toBe(cid);
    explorerRead.mockResolvedValue({
      ...(await ctx.inspectBundle(cid)),
      files: [42],
    });
    await expect(local.inspectBundle(cid)).rejects.toThrow("file list");
  });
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
      await expect(methods.inspect.invoke("notes/field", call)).rejects.toThrow(
        "preserve",
      );
      await expect(methods.view.invoke(cid, call)).rejects.toThrow("Check");
      await expect(methods.check.invoke("bad", call)).rejects.toThrow(
        "Authorize",
      );
    });
    it("retains a fixed snapshot on failed checks and only views the most recent checked State", async () => {
      const ctx = context();
      const fetcher = service();
      vi.stubGlobal("fetch", fetcher);
      try {
        const methods = explorerMethods(ctx, snapshot);
        expect(await methods.check.invoke(true, call)).toMatchObject({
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
        await expect(methods.check.invoke(true, call)).rejects.toThrow();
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
        await methods.check.invoke(true, call);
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
      const source = { url: "https://hub.example.org", owner };
      const observation = {
        ...source,
        swarmId: "0123456789abcdef",
        headCid: publicationCid,
        snapshotCid: other,
        fsRootCid: v7Cid,
        seq: 1,
        authorityEpoch: 1,
        checkedAt: "2026-12-08T00:00:00.000Z",
      };
      const explorerRead = vi.fn(async (request: unknown) => {
        const data = record(request);
        if (data.operation === "check") return observation;
        if (data.operation === "inspect")
          return ctx.inspectBundle(text(data.cid));
        if (data.operation === "block") return ctx.readBlock!(text(data.cid));
        if (data.operation === "file")
          return new TextEncoder().encode(JSON.stringify(v7Entry));
        throw new Error("Unexpected Hub bridge operation");
      });
      const methods = explorerMethods(ctx, loaded, { ...ctx, explorerRead });
      const hub = async (input: unknown) =>
        text(await methods.hub.invoke(JSON.stringify(input), call));
      await hub({ operation: "select", source });
      await hub({ operation: "check", allowNetwork: true });
      expect(
        JSON.parse(await hub({ operation: "fetch", allowNetwork: true })),
      ).toMatchObject({ cached: true, switched: false });
      expect(
        JSON.parse(await hub({ operation: "view", cid: v7Cid })),
      ).toMatchObject({ cid: v7Cid });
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

      const localEntry = { ...v7Entry, configUrl: LOCAL_SWARM_URL };
      const localCtx = {
        ...ctx,
        readFile: vi.fn(() =>
          Promise.resolve(new Response(JSON.stringify(localEntry)).body!),
        ),
      };
      const localLoaded = await loadSnapshot(localCtx, v7Cid, signal);
      expect(localLoaded.canCheck).toBe(false);
      const fetcher = service();
      await expect(
        checkCurrent(localCtx, localLoaded, signal, fetcher),
      ).rejects.toThrow("built-in local Swarm");
      expect(fetcher).not.toHaveBeenCalled();
    });
  },
);
