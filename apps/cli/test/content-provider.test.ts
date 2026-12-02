import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { CarBlockIterator } from "@ipld/car/iterator";
import { bundleLimits } from "@ipab/bundle";
import {
  bundleJson,
  contentCar,
  provideContent,
  provideShallowContent,
  shallowContentCar,
} from "../src/content-provider.js";
import { pinPublication, parsePublicationPins } from "../src/pivot-service.js";
import { frozenPublicationClosure, jsonBundle } from "../src/swarm.js";
import { swarmStateType } from "../src/swarm-meta.js";

describe("selected-node CAR publication", { tags: ["mock"] }, () => {
  let store: IpfsStore, root: string;
  let retainCalls: number;
  beforeEach(async () => {
    store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing")) },
    });
    vi.spyOn(store, "registerOwner").mockImplementation(() => {});
    retainCalls = 0;
    vi.spyOn(store, "retain").mockImplementation(() => {
      retainCalls++;
      return Promise.resolve();
    });
    vi.spyOn(store, "confirmRetained").mockResolvedValue();
    vi.spyOn(store, "retainDirect").mockResolvedValue();
    vi.spyOn(store, "confirmDirectRetained").mockResolvedValue();
    const bytes = new TextEncoder().encode("private network payload");
    const cid = CID.createV1(0x55, await sha256.digest(bytes));
    await store.put(cid, bytes);
    root = cid.toString();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
  });
  it("publishes all distinct roots with or without a protected node token and requires every pin acknowledgment", async () => {
    const requests: Request[] = [];
    const fetcher: typeof fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(
        new Response(
          JSON.stringify({ Root: { Cid: { "/": root }, PinErrorMsg: "" } }),
        ),
      );
    };
    await provideContent(store, [root], "https://node.example", fetcher);
    expect(requests[0]!.headers.has("authorization")).toBe(false);
    await provideContent(
      store,
      [root],
      "http://127.0.0.1:55001",
      fetcher,
      "account-local-secret",
    );
    expect(requests[1]!.headers.get("authorization")).toBe(
      "Bearer account-local-secret",
    );
    expect(retainCalls).toBe(2);
    await expect(
      provideContent(store, [root], "http://10.0.0.1:5001", fetcher),
    ).rejects.toThrow("HTTPS");
  });
  it("does not confirm publication after import rejection, missing response, failed pins, malformed output or incomplete root acknowledgments", async () => {
    for (const response of [
      new Response("unavailable", { status: 503 }),
      new Response(null),
      new Response(JSON.stringify({ ErrMsg: "disk full" })),
      new Response(JSON.stringify({ Root: { PinErrorMsg: "cannot pin" } })),
      new Response("not JSON"),
      new Response(JSON.stringify({ Root: {} })),
    ])
      await expect(
        provideContent(store, [root], "http://127.0.0.1:5001", () =>
          Promise.resolve(response),
        ),
      ).rejects.toThrow();
  });
  it("walks nested linked data and deduplicates roots without treating ordinary values as dependencies", async () => {
    const bytes = dagCbor.encode({
      nested: [
        { link: CID.parse(root) },
        CID.parse(root),
        {},
        null,
        false,
        "not a CID link",
      ],
    });
    const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
    await store.put(cid, bytes);
    const car = await CarBlockIterator.fromBytes(
      await contentCar(store, [cid.toString(), cid.toString()]),
    );
    expect((await car.getRoots()).map((value) => value.toString())).toEqual([
      cid.toString(),
    ]);
    const blocks: string[] = [];
    for await (const block of car) blocks.push(block.cid.toString());
    expect(blocks).toEqual(expect.arrayContaining([root, cid.toString()]));
    expect(blocks).toHaveLength(2);
  });

  it("requires the complete published content closure, not just the State root, for a Pivot pin", async () => {
    const put = async (value: unknown) => {
      const bytes = dagCbor.encode(value);
      const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
      await store.put(cid, bytes);
      return cid;
    };
    const type = { contentType: "application/json" };
    const payload = await jsonBundle(store, type, {
      message: "published payload",
    });
    const state = await jsonBundle(store, swarmStateType, {
      v: 6,
      configUrl: "https://scope.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb",
      templatePath: "templates",
      registryPath: "registry",
      skillPath: "skills",
      names: { payload },
    });
    const publication = await put({ v: 1, state: CID.parse(state) });
    const roots = await frozenPublicationClosure(store, publication.toString());
    expect(roots).toContain(payload);
    const included: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toContain("pin-roots=true");
      const form = await request.formData();
      const file = form.get("file");
      if (!(file instanceof Blob)) throw new Error("Missing replica CAR");
      const car = await CarBlockIterator.fromBytes(
        new Uint8Array(await file.arrayBuffer()),
      );
      for await (const block of car) included.push(block.cid.toString());
      return new Response(
        roots
          .map((root) => JSON.stringify({ Root: { Cid: { "/": root } } }))
          .join("\n"),
      );
    };
    await pinPublication(
      store,
      roots,
      {
        repo: "",
        peerId: "",
        addresses: [],
        gateway: "",
        api: "http://127.0.0.1:5001",
        auth: "protected-token",
      },
      new AbortController().signal,
      fetcher,
    );
    expect(included).toEqual(
      expect.arrayContaining([publication.toString(), state, payload]),
    );
  });

  it("rejects malformed publication requests and confirmations instead of treating them as successful pins", () => {
    expect(parsePublicationPins({})).toEqual({});
    expect(() =>
      parsePublicationPins({
        publicationPin: { root, epoch: 1, addresses: [], extra: true },
      }),
    ).toThrow();
    expect(() =>
      parsePublicationPins({
        publicationPins: { ["A".repeat(43)]: { root, epoch: 0 } },
      }),
    ).toThrow();
    expect(
      parsePublicationPins({
        publicationPins: { ["A".repeat(43)]: { root, epoch: 2 } },
      }),
    ).toMatchObject({
      publicationPins: { ["A".repeat(43)]: { root, epoch: 2 } },
    });
  });

  it("walks dag-pb links and enforces depth and byte budgets in contentCar and shallowContentCar", async () => {
    const pbBytes = dagPb.encode({
      Data: new Uint8Array([1, 2, 3]),
      Links: [{ Name: "leaf", Tsize: 10, Hash: CID.parse(root) }],
    });
    const pbCid = CID.createV1(dagPb.code, await sha256.digest(pbBytes));
    await store.put(pbCid, pbBytes);

    const cborBytes = dagCbor.encode({
      arr: [CID.parse(root), "plain"],
      obj: { nested: pbCid, empty: null },
    });
    const cborCid = CID.createV1(dagCbor.code, await sha256.digest(cborBytes));
    await store.put(cborCid, cborBytes);

    const directBytes = dagPb.encode({
      Data: new Uint8Array([4, 5]),
      Links: [{ Name: "unwalked", Tsize: 5, Hash: CID.parse(root) }],
    });
    const directCid = CID.createV1(
      dagPb.code,
      await sha256.digest(directBytes),
    );
    await store.put(directCid, directBytes);

    const signal = new AbortController().signal;
    const car = await CarBlockIterator.fromBytes(
      await contentCar(store, [pbCid.toString()], signal),
    );
    const carBlocks: string[] = [];
    for await (const block of car) carBlocks.push(block.cid.toString());
    expect(carBlocks).toEqual(expect.arrayContaining([pbCid.toString(), root]));

    // shallowContentCar walks recursiveRoots (dag-cbor + dag-pb) and records directBlocks non-recursively, deduplicating overlaps
    const shallow = await CarBlockIterator.fromBytes(
      await shallowContentCar(
        store,
        [directCid.toString(), root, directCid.toString()],
        [cborCid.toString(), pbCid.toString()],
        signal,
      ),
    );
    const shallowBlocks: string[] = [];
    for await (const block of shallow) shallowBlocks.push(block.cid.toString());
    expect(shallowBlocks).toEqual(
      expect.arrayContaining([
        directCid.toString(),
        cborCid.toString(),
        pbCid.toString(),
        root,
      ]),
    );
    expect(shallowBlocks).toHaveLength(4);

    // Depth limit exceeded in both contentCar and shallowContentCar
    let deepCid = CID.parse(root);
    for (let i = 0; i <= bundleLimits.depth + 1; i++) {
      const nextBytes = dagCbor.encode({ next: deepCid });
      deepCid = CID.createV1(dagCbor.code, await sha256.digest(nextBytes));
      await store.put(deepCid, nextBytes);
    }
    await expect(contentCar(store, [deepCid.toString()])).rejects.toThrow(
      "exceeds limits",
    );
    await expect(
      shallowContentCar(store, [], [deepCid.toString()]),
    ).rejects.toThrow("exceeds limits");

    // Byte budget exceeded in contentCar and shallowContentCar (mocked block.get returning oversized buffer)
    const bigStore = {
      block: {
        get: () => Promise.resolve(new Uint8Array(bundleLimits.bytes + 1)),
      },
    } as unknown as IpfsStore;
    await expect(contentCar(bigStore, [root])).rejects.toThrow("byte budget");
    await expect(shallowContentCar(bigStore, [root], [])).rejects.toThrow(
      "byte budget",
    );
  });

  it("uploads shallow CARs and pins direct and recursive roots with provideShallowContent", async () => {
    const dirBytes = dagPb.encode({ Data: new Uint8Array([9]), Links: [] });
    const dirCid = CID.createV1(dagPb.code, await sha256.digest(dirBytes));
    await store.put(dirCid, dirBytes);

    const calls: { url: string; auth: string | null }[] = [];
    const okFetcher: typeof fetch = (input, init) => {
      const req = new Request(input, init);
      calls.push({ url: req.url, auth: req.headers.get("authorization") });
      if (req.url.includes("/api/v0/dag/import")) {
        return Promise.resolve(new Response("\n{}\n"));
      }
      return Promise.resolve(new Response(JSON.stringify({ Pins: [] })));
    };

    await provideShallowContent(store, {
      directBlocks: [dirCid.toString()],
      recursiveRoots: [root],
      endpoint: "http://127.0.0.1:5001",
      fetcher: okFetcher,
      authorizationToken: "secret-token",
      owner: "custom-owner",
      signal: new AbortController().signal,
    });
    expect(calls[0]!.url).toContain("/api/v0/dag/import?pin-roots=false");
    expect(calls[0]!.auth).toBe("Bearer secret-token");
    expect(calls[1]!.url).toContain(
      `/api/v0/pin/add?arg=${encodeURIComponent(dirCid.toString())}&recursive=false`,
    );
    expect(calls[2]!.url).toContain(
      `/api/v0/pin/add?arg=${encodeURIComponent(root)}&recursive=true`,
    );

    // Empty directBlocks and empty retained sets, HTTPS without token or signal
    calls.length = 0;
    await provideShallowContent(store, {
      directBlocks: [],
      recursiveRoots: [root],
      retainedDirect: [],
      retainedRecursive: [],
      endpoint: "https://node.example/",
      fetcher: okFetcher,
    });
    expect(calls[0]!.auth).toBeNull();
    expect(calls).toHaveLength(2);

    // Non-loopback HTTP is rejected
    await expect(
      provideShallowContent(store, {
        directBlocks: [dirCid.toString()],
        recursiveRoots: [],
        endpoint: "http://10.0.0.1:5001",
        fetcher: okFetcher,
      }),
    ).rejects.toThrow("HTTPS");

    // Import HTTP failure, null body, and ErrMsg rejection
    for (const res of [
      new Response("err", { status: 500 }),
      new Response(null),
      new Response(JSON.stringify({ ErrMsg: "import failed" })),
    ]) {
      await expect(
        provideShallowContent(store, {
          directBlocks: [dirCid.toString()],
          recursiveRoots: [],
          endpoint: "http://127.0.0.1:5001",
          fetcher: () => Promise.resolve(res),
        }),
      ).rejects.toThrow();
    }

    // Pin HTTP failure and null body
    for (const pinRes of [
      new Response("pin failed", { status: 500 }),
      new Response(null),
    ]) {
      let step = 0;
      await expect(
        provideShallowContent(store, {
          directBlocks: [dirCid.toString()],
          recursiveRoots: [],
          endpoint: "http://127.0.0.1:5001",
          fetcher: () => {
            step++;
            return Promise.resolve(step === 1 ? new Response("{}\n") : pinRes);
          },
        }),
      ).rejects.toThrow("pin failed");
    }
  });

  it("reads JSON payload through bundleJson", async () => {
    const cid = await jsonBundle(
      store,
      { contentType: "application/json" },
      { ok: true, count: 3 },
    );
    const result = await bundleJson(store, cid);
    expect(result.value).toEqual({ ok: true, count: 3 });
  });
});
