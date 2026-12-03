import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as dagCbor from "@ipld/dag-cbor";
import { CarBlockIterator } from "@ipld/car/iterator";
import {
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

  it("handles shallowContentCar DAG-CBOR recursion and provideShallowContent error branches", async () => {
    const cborBytes = dagCbor.encode({
      items: [{ ref: CID.parse(root) }, "plain"],
      obj: { nested: CID.parse(root) },
    });
    const cborCid = CID.createV1(dagCbor.code, await sha256.digest(cborBytes));
    await store.put(cborCid, cborBytes);

    const car = await shallowContentCar(
      store,
      [root, cborCid.toString()],
      [cborCid.toString()],
      AbortSignal.timeout(5_000),
    );
    const reader = await CarBlockIterator.fromBytes(car);
    const cids: string[] = [];
    for await (const block of reader) cids.push(block.cid.toV1().toString());
    expect(cids).toContain(root);
    expect(cids).toContain(cborCid.toString());

    vi.spyOn(store, "retainDirect").mockResolvedValue();
    vi.spyOn(store, "confirmDirectRetained").mockResolvedValue();

    // Rejects non-HTTPS non-loopback endpoint
    await expect(
      provideShallowContent(store, {
        directBlocks: [root],
        recursiveRoots: [cborCid.toString()],
        endpoint: "http://10.0.0.1:5001",
      }),
    ).rejects.toThrow("HTTPS");

    // Rejects HTTP failure on dag/import
    await expect(
      provideShallowContent(store, {
        directBlocks: [root],
        recursiveRoots: [],
        endpoint: "http://127.0.0.1:5001",
        authorizationToken: "secret-tok",
        signal: AbortSignal.timeout(5_000),
        fetcher: () => Promise.resolve(new Response("fail", { status: 500 })),
      }),
    ).rejects.toThrow("import failed");

    // Rejects ErrMsg in dag/import response
    await expect(
      provideShallowContent(store, {
        directBlocks: [root],
        recursiveRoots: [],
        endpoint: "http://127.0.0.1:5001",
        fetcher: () =>
          Promise.resolve(
            new Response(JSON.stringify({ ErrMsg: "corrupt car" }) + "\n", {
              status: 200,
            }),
          ),
      }),
    ).rejects.toThrow("failed to import shallow blocks");

    // Rejects pin failure
    await expect(
      provideShallowContent(store, {
        directBlocks: [root],
        recursiveRoots: [cborCid.toString()],
        endpoint: "http://127.0.0.1:5001",
        authorizationToken: "secret-tok",
        fetcher: (input) => {
          const u = input instanceof Request ? input.url : input.toString();
          if (u.includes("dag/import"))
            return Promise.resolve(
              new Response(JSON.stringify({ Root: {} }) + "\n", {
                status: 200,
              }),
            );
          return Promise.resolve(new Response("pin denied", { status: 503 }));
        },
      }),
    ).rejects.toThrow("pin failed");
  });
});
