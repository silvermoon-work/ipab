import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { bundleLimits, ContentBundleError } from "@ipab/bundle";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { IpfsStore } from "@ipab/ipfs-store";
import * as authoring from "../src/authoring.js";
import * as skillDefinition from "../src/skill-definition.js";
import { message } from "../src/errors.js";
import { getBundle } from "../src/get.js";
import { publicationSource } from "../src/publish-source.js";
import { bundledSkillSource, seedSkillSource } from "../src/skill-source.js";
import { captureSource } from "../src/source-bundle.js";
import { seedTemplateSource, templateSource } from "../src/template-source.js";
import {
  queryRemotePivotSearch,
  rankPivotCandidates,
} from "../src/search-service.js";
import { jsonBundle } from "../src/swarm.js";
import type { KuboNode } from "../src/kubo.js";
import type { NetworkingSnapshot } from "../src/swarm-observations.js";

describe("getBundle edge cases", { tags: ["mock"] }, () => {
  const noteType = {
    contentType: "application/json",
    schema: { type: "object" },
  } as const;
  let work: string;
  let store: IpfsStore;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "get-unit-"));
    store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("Missing mocked block")) },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
    await rm(work, { recursive: true, force: true });
  });

  it("rejects destinations that cross a regular file or symlink", async () => {
    const cid = await jsonBundle(store, noteType, { ok: true });
    const filePath = join(work, "blocker.txt");
    await writeFile(filePath, "file");
    await expect(
      getBundle(store, cid, join(filePath, "nested")),
    ).rejects.toThrow("symlink or file");

    const realDir = join(work, "real-dir");
    await mkdir(realDir);
    const linkDir = join(work, "link-dir");
    await symlink(
      realDir,
      linkDir,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      getBundle(store, cid, join(linkDir, "nested")),
    ).rejects.toThrow("symlink or file");
  });

  it("throws AggregateError when both export and temporary directory cleanup fail", async () => {
    const cid = await jsonBundle(store, noteType, { ok: true });
    let tempDir = "";
    vi.spyOn(authoring, "scaffoldFiles").mockImplementationOnce(
      async (directory) => {
        tempDir = directory;
        await writeFile(join(directory, "leftover.txt"), "busy");
        throw new Error("Simulated scaffold failure");
      },
    );
    try {
      await expect(getBundle(store, cid)).rejects.toThrow(
        "temporary directory cleanup also failed",
      );
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects trees exceeding depth limits or byte budgets", async () => {
    const cid = await jsonBundle(store, noteType, { ok: true });
    const rootCid = CID.parse(cid);
    const readSpy = vi.spyOn(store, "read");

    // Recursive directory chain exceeding bundleLimits.depth
    readSpy.mockImplementation(() =>
      Promise.resolve({
        type: "directory",
        entries: async function* () {
          yield await Promise.resolve({ name: "sub", cid: rootCid });
        },
      } as unknown as Awaited<ReturnType<IpfsStore["read"]>>),
    );
    await expect(getBundle(store, cid, join(work, "deep"))).rejects.toThrow(
      "exceeds Bundle limits",
    );

    // File stream exceeding bundleLimits.bytes
    const chunk = new Uint8Array(1024 * 1024);
    const chunksNeeded = Math.floor(bundleLimits.bytes / chunk.length) + 2;
    let firstCall = true;
    readSpy.mockImplementation(() => {
      if (firstCall) {
        firstCall = false;
        return Promise.resolve({
          type: "directory",
          entries: async function* () {
            yield await Promise.resolve({ name: "huge.bin", cid: rootCid });
          },
        } as unknown as Awaited<ReturnType<IpfsStore["read"]>>);
      }
      return Promise.resolve({
        type: "file",
        content: async function* () {
          for (let i = 0; i < chunksNeeded; i++)
            yield await Promise.resolve(chunk);
        },
      } as unknown as Awaited<ReturnType<IpfsStore["read"]>>);
    });
    await expect(getBundle(store, cid, join(work, "huge"))).rejects.toThrow(
      "exceeds byte budget",
    );
  });
});

describe("skill-source builtin loader", { tags: ["unit"] }, () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads both seedSkillSource and bundledSkillSource from the builtin CAR", async () => {
    const seed = await seedSkillSource();
    expect(seed.cid).toMatch(/^bafy/u);
    expect(seed.blocks.size).toBeGreaterThan(0);

    const bundled = await bundledSkillSource();
    expect(bundled.cid).toBe(seed.cid);
    expect(bundled.files.has("SKILL.md")).toBe(true);
  });

  it("rejects when the builtin skill identity is not ipab", async () => {
    vi.spyOn(skillDefinition, "skillIdentity").mockResolvedValueOnce("other");
    await expect(seedSkillSource()).rejects.toThrow(
      "IPAB Skill seed identity must be ipab.",
    );
  });
});

describe("publicationSource edge cases", { tags: ["mock"] }, () => {
  let work: string;
  let store: IpfsStore;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "publish-source-"));
    store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("Missing mocked block")) },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
    await rm(work, { recursive: true, force: true });
  });

  it("rejects missing paths, symlinks, dotfiles, and unsupported file extensions", async () => {
    await expect(
      publicationSource(join(work, "does-not-exist"), store),
    ).rejects.toThrow("Publication SOURCE must be an exact CID");

    const realDir = join(work, "real");
    await mkdir(realDir);
    const linkPath = join(work, "link");
    await symlink(
      realDir,
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(publicationSource(linkPath, store)).rejects.toThrow(
      "never a symlink",
    );

    const unsupported = join(work, "binary.bin");
    await writeFile(unsupported, "data");
    await expect(publicationSource(unsupported, store)).rejects.toThrow(
      "File entry/type is ambiguous",
    );

    const dotfile = join(work, ".hidden.json");
    await writeFile(dotfile, "{}");
    await expect(publicationSource(dotfile, store)).rejects.toThrow(
      "File entry/type is ambiguous",
    );
  });

  it("publishes standalone text files and detects concurrent source directory mutation", async () => {
    const mdFile = join(work, "note.md");
    await writeFile(mdFile, "# Hello\n");
    const mdCid = await publicationSource(mdFile, store);
    expect(mdCid).toMatch(/^bafy/u);
    expect(await publicationSource(mdCid, store)).toBe(mdCid);

    // Directory with explicit .bundle.yaml
    const bundleDir = join(work, "explicit-bundle");
    await mkdir(bundleDir);
    await writeFile(
      join(bundleDir, ".bundle.yaml"),
      JSON.stringify({
        title: "Explicit",
        entry: "entry.json",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(
      join(bundleDir, ".bundle-type.yaml"),
      JSON.stringify({ contentType: "application/json" }),
    );
    await writeFile(join(bundleDir, "entry.json"), '{"v":1}');
    const dirCid = await publicationSource(bundleDir, store);
    expect(dirCid).toMatch(/^bafy/u);

    // Single-root .car file
    const carPath = join(work, "bundle.car");
    const encoded = await encodeBundleCar(
      memoryTree(
        new Map<string, Uint8Array>([
          [
            ".bundle.yaml",
            new TextEncoder().encode(
              JSON.stringify({
                title: "Car",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
            ),
          ],
          [
            ".bundle-type.yaml",
            new TextEncoder().encode(
              JSON.stringify({ contentType: "application/json" }),
            ),
          ],
          ["entry.json", new TextEncoder().encode("{}")],
        ]),
      ),
    );
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of encoded.stream) chunks.push(chunk);
      await writeFile(carPath, Buffer.concat(chunks));
    } finally {
      await encoded.close();
    }
    expect(await publicationSource(carPath, store)).toBe(
      encoded.cid.toString(),
    );

    const dir = join(work, "mutating-dir");
    await mkdir(dir);
    await writeFile(join(dir, "package.json"), '{"name":"demo"}\n');
    await writeFile(join(dir, "index.txt"), "v1");

    const originalPut = store.put.bind(store);
    let mutated = false;
    vi.spyOn(store, "put").mockImplementation(async (cid, bytes) => {
      if (!mutated) {
        mutated = true;
        await writeFile(join(dir, "index.txt"), "v2-changed");
      }
      return originalPut(cid, bytes);
    });
    await expect(publicationSource(dir, store)).rejects.toThrow(
      "Publication source changed while capturing its Bundle",
    );
  });
});

describe("templateSource edge cases", { tags: ["unit"] }, () => {
  let work: string;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "template-source-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(work, { recursive: true, force: true });
  });

  it("rejects non-CAR files, CID without resolver, non-template directories, and listing a file path", async () => {
    const plain = join(work, "plain.txt");
    await writeFile(plain, "hello");
    await expect(templateSource(plain, {})).rejects.toThrow(
      "Bundle directory, single-root .car or exact CID",
    );

    const seed = await seedTemplateSource("node");
    await expect(templateSource(seed.cid, {})).rejects.toThrow(
      "requires a configured Store",
    );

    // Listing a file path inside a template CID throws "must be a directory"
    await expect(seed.tree.list(".bundle.yaml")).rejects.toThrow(
      "must be a directory",
    );
    const rootEntries = await seed.tree.list("");
    expect(rootEntries.some((entry) => entry.kind === "file")).toBe(true);

    // Non-template .car file is rejected
    const carPath = join(work, "wrong.car");
    const wrongEncoded = await encodeBundleCar(
      memoryTree(
        new Map<string, Uint8Array>([
          [
            ".bundle.yaml",
            new TextEncoder().encode(
              JSON.stringify({
                title: "Wrong",
                entry: "data.json",
                type: ".bundle-type.yaml",
              }),
            ),
          ],
          [
            ".bundle-type.yaml",
            new TextEncoder().encode(
              JSON.stringify({ contentType: "application/json" }),
            ),
          ],
          ["data.json", new TextEncoder().encode("{}")],
        ]),
      ),
    );
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of wrongEncoded.stream) chunks.push(chunk);
      await writeFile(carPath, Buffer.concat(chunks));
    } finally {
      await wrongEncoded.close();
    }
    await expect(templateSource(carPath, {})).rejects.toThrow(
      "exact builtin project-template type CID",
    );

    // Directory with a non-template schema
    const wrongDir = join(work, "wrong-schema");
    await mkdir(wrongDir);
    await writeFile(
      join(wrongDir, ".bundle.yaml"),
      JSON.stringify({
        title: "Not a template",
        entry: "data.json",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(
      join(wrongDir, ".bundle-type.yaml"),
      JSON.stringify({ contentType: "application/json" }),
    );
    await writeFile(join(wrongDir, "data.json"), "{}");
    await expect(templateSource(wrongDir, {})).rejects.toThrow(
      "exact builtin project-template type CID",
    );
  });
});

describe("search-service edge cases", { tags: ["mock"] }, () => {
  const fakeNode = {
    rpcUrl: "http://127.0.0.1:5001",
    peerId: "12D3KooWLocal",
  } as unknown as KuboNode;

  it("ranks pivot candidates across connection, selection, failure, cooling, and lexicographic ties", () => {
    expect(rankPivotCandidates(["peer-b", "peer-a", "peer-b"])).toEqual([
      "peer-a",
      "peer-b",
    ]);

    const now = 10_000;
    const pivotBase = {
      addresses: [],
      probe: "success" as const,
      probedAt: now,
      error: null,
    };
    const snapshot: NetworkingSnapshot = {
      v: 1,
      binding: "test-binding",
      pid: 1,
      running: true,
      updatedAt: now,
      verifiedAt: now,
      error: null,
      topology: "pivot",
      connections: {
        observedAt: now,
        error: null,
        peers: [
          {
            peerId: "peer-direct",
            transport: "relay",
            address: "/p2p-circuit/p2p/peer-direct",
          },
          {
            peerId: "peer-direct",
            transport: "direct",
            address: "/ip4/127.0.0.1/tcp/4001/p2p/peer-direct",
          },
          {
            peerId: "peer-direct",
            transport: "relay",
            address: "/p2p-circuit/p2p/peer-direct",
          },
          {
            peerId: "peer-relay",
            transport: "relay",
            address: "/p2p-circuit/p2p/peer-relay",
          },
        ],
      },
      pivots: [
        {
          ...pivotBase,
          peerId: "peer-sel-1",
          selected: true,
          failures: 1,
          retryAt: 0,
        },
        {
          ...pivotBase,
          peerId: "peer-sel-0",
          selected: true,
          failures: 0,
          retryAt: 0,
        },
        {
          ...pivotBase,
          peerId: "peer-cool-late",
          selected: true,
          failures: 2,
          retryAt: now + 5000,
        },
        {
          ...pivotBase,
          peerId: "peer-cool-early",
          selected: false,
          failures: 1,
          retryAt: now + 1000,
        },
      ],
    };

    expect(
      rankPivotCandidates(
        [
          "peer-cool-late",
          "peer-plain-b",
          "peer-plain-a",
          "peer-sel-1",
          "peer-relay",
          "peer-direct",
          "peer-sel-0",
          "peer-cool-early",
        ],
        snapshot,
        now,
      ),
    ).toEqual([
      "peer-direct",
      "peer-relay",
      "peer-sel-0",
      "peer-sel-1",
      "peer-plain-a",
      "peer-plain-b",
      "peer-cool-early",
      "peer-cool-late",
    ]);
  });

  it("handles remote pivot search error formats, empty body, invalid JSON, and caller signal", async () => {
    const fakeForward = vi.fn().mockResolvedValue({
      listenAddress: "/ip4/127.0.0.1/tcp/19999",
      close: vi.fn().mockResolvedValue(undefined),
    });

    const runWith = (response: Response, signal?: AbortSignal) =>
      queryRemotePivotSearch({
        node: fakeNode,
        pivotPeerId: "12D3KooWPivot",
        params: { q: "hello" },
        fetcher: vi.fn().mockResolvedValue(response),
        p2pForwardFn: fakeForward,
        ...(signal ? { signal } : {}),
      });

    // String error JSON
    await expect(
      runWith(
        new Response(JSON.stringify({ error: "index unavailable" }), {
          status: 503,
        }),
        new AbortController().signal,
      ),
    ).rejects.toThrow("HTTP 503: index unavailable");

    // Object error JSON with message
    await expect(
      runWith(
        new Response(JSON.stringify({ error: { message: "bad query" } }), {
          status: 400,
        }),
      ),
    ).rejects.toThrow("HTTP 400: bad query");

    // Non-JSON error body & null body
    await expect(
      runWith(new Response("plain failure", { status: 502 })),
    ).rejects.toThrow("HTTP 502)");
    await expect(runWith(new Response(null, { status: 500 }))).rejects.toThrow(
      "HTTP 500)",
    );

    // OK response with invalid JSON
    await expect(
      runWith(new Response("not-json", { status: 200 })),
    ).rejects.toThrow("returned invalid JSON for search");
  });
});

describe("errors and source-bundle edge cases", { tags: ["unit"] }, () => {
  let work: string;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "source-bundle-unit-"));
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it("formats ContentBundleError metadata, non-Error values, and redacts URLs", () => {
    expect(message("plain-string")).toBe("Unknown operation failure.");
    expect(
      message(
        new ContentBundleError(
          "MANIFEST_INVALID",
          "Bad field",
          ".bundle.yaml",
          "/entry",
        ),
      ),
    ).toBe("Bad field [.bundle.yaml] at /entry");
    expect(message(new ContentBundleError("MANIFEST_INVALID", "Minimal"))).toBe(
      "Minimal",
    );
    expect(
      message(
        new Error(
          "Fetch https://user:secret@example.test/v1/item?token=abc#frag and http://[::1 failed",
        ),
      ),
    ).toBe("Fetch https://example.test/v1/item and [redacted URL] failed");
  });

  it("rejects excessive directory depth and excluded synthesized .bundle.yaml", async () => {
    // Excluded .bundle.yaml when manifest is absent
    const excludedDir = join(work, "excluded-manifest");
    await mkdir(excludedDir);
    await writeFile(join(excludedDir, "package.json"), "{}");
    await writeFile(join(excludedDir, ".gitignore"), ".bundle.yaml\n");
    await expect(captureSource(excludedDir, [])).rejects.toThrow(
      "Source .bundle.yaml is excluded by .gitignore.",
    );

    // Existing .bundle-type.yaml preserved when .bundle.yaml is synthesized
    const keepTypeDir = join(work, "keep-type");
    await mkdir(keepTypeDir);
    await writeFile(join(keepTypeDir, "package.json"), "{}");
    await writeFile(
      join(keepTypeDir, ".bundle-type.yaml"),
      '{"contentType":"application/json"}\n',
    );
    const kept = await captureSource(keepTypeDir, []);
    expect(new TextDecoder().decode(kept.get(".bundle-type.yaml"))).toBe(
      '{"contentType":"application/json"}\n',
    );

    // Depth limit exceeded
    let deep = join(work, "deep");
    await mkdir(deep);
    for (let i = 0; i <= bundleLimits.depth; i++) {
      deep = join(deep, "d");
      await mkdir(deep);
    }
    await expect(captureSource(join(work, "deep"), [])).rejects.toThrow(
      "Bundle tree depth limit",
    );
  });
});
