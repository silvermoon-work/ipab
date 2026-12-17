import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  bundleLimits,
  ContentBundleError,
  encodeSchema,
  openBundle,
  readBundleCardPreview,
  readBundleThumbnail,
  type BundleCardPreview,
} from "@ipab/bundle";
import { listTree } from "@ipab/bundle-builder";
import { filesystemTree } from "@ipab/bundle-builder/node";
import { encodeUnixfsDirectory } from "@ipab/hub-protocol/unixfs";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBundle,
  deriveProtectedPreviewPaths,
  readCar,
  selectedTree,
} from "../src/authoring.js";
import {
  createContext,
  type Port,
  type Reply,
  type Request,
} from "../src/context.js";
import { serveDaemon, type DaemonClientEndpointInfo } from "../src/daemon.js";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import {
  BundleCardPreviewCache,
  buildPreviewSnapshotUrl,
  buildPreviewThumbnailUrl,
  handlePreviewSnapshotRequest,
  handlePreviewThumbnailRequest,
  PREVIEW_SNAPSHOT_ROUTE_PREFIX,
  PREVIEW_THUMBNAIL_ROUTE_PREFIX,
  PreviewThumbnailRegistry,
} from "../src/daemon-preview-assets.js";
import { SessionRegistry } from "../src/daemon-session-registry.js";
import { buildStaticAssetCsp } from "../src/daemon-static-assets.js";
import { Ownership } from "../src/history.js";
import { ContextServer } from "../src/ipc.js";
import { deriveBundle, OutputSpace } from "../src/space.js";
import { State } from "../src/state.js";
import {
  listV7ConsoleFs,
  searchV7ConsoleFs,
  statV7ConsoleFs,
} from "../src/system-console-fs.js";

const TEST_WORK_ROOT = resolve(import.meta.dirname, "..", ".test-work");
const UTF8 = new TextEncoder();

// Minimal valid static raster payloads matching magic-byte checks in @ipab/bundle.
const VALID_PNG_A = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44,
  0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
  0x60, 0x82,
]);
const VALID_PNG_B = new Uint8Array([...VALID_PNG_A, 0x00]);
const VALID_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9,
]);
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56,
  0x50, 0x38, 0x4c, 0x05, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x00, 0x00,
]);
const VALID_AVIF = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00,
  0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31,
]);

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(TEST_WORK_ROOT, { recursive: true });
  const dir = await mkdtemp(join(TEST_WORK_ROOT, prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function putRaw(
  store: IpfsStore,
  content: string | Uint8Array,
): Promise<{ cid: CID; size: number }> {
  const bytes = typeof content === "string" ? UTF8.encode(content) : content;
  const digest = await sha256.digest(bytes);
  const cid = CID.createV1(raw.code, digest);
  await store.put(cid, bytes);
  return { cid, size: bytes.byteLength };
}

interface TreeNode {
  files: Map<string, { cid: CID; size: number }>;
  dirs: Map<string, TreeNode>;
}

async function putUnixfsFiles(
  store: IpfsStore,
  files: Record<string, string | Uint8Array>,
): Promise<CID> {
  const root: TreeNode = { files: new Map(), dirs: new Map() };
  for (const [relPath, content] of Object.entries(files)) {
    const parts = relPath.split("/");
    let cur = root;
    for (const part of parts.slice(0, -1)) {
      let next = cur.dirs.get(part);
      if (!next) {
        next = { files: new Map(), dirs: new Map() };
        cur.dirs.set(part, next);
      }
      cur = next;
    }
    cur.files.set(parts.at(-1)!, await putRaw(store, content));
  }
  const encodeNode = async (
    node: TreeNode,
  ): Promise<{ cid: CID; size: number }> => {
    const links: Array<{ Name: string; Hash: CID; Tsize: number }> = [];
    for (const [name, info] of node.files) {
      links.push({ Name: name, Hash: info.cid, Tsize: info.size });
    }
    for (const [name, child] of node.dirs) {
      const encodedChild = await encodeNode(child);
      links.push({
        Name: name,
        Hash: encodedChild.cid,
        Tsize: encodedChild.size,
      });
    }
    links.sort((a, b) => (a.Name < b.Name ? -1 : a.Name > b.Name ? 1 : 0));
    const encoded = await encodeUnixfsDirectory(links);
    await store.put(encoded.cid, encoded.bytes);
    return { cid: encoded.cid, size: encoded.bytes.byteLength };
  };
  return (await encodeNode(root)).cid;
}

function sendRawHttp(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((accept, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          accept({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

class MockIpcTransport extends EventEmitter {
  connected = true;
  readonly client = new EventEmitter();
  send(frame: Reply, callback: (error: Error | null) => void): void {
    queueMicrotask(() => {
      this.client.emit("message", frame);
      callback(null);
    });
  }
  port(): Port {
    return {
      send: (frame: Request) => {
        queueMicrotask(() => {
          this.emit("message", frame);
        });
      },
      on: (event, listener) => {
        this.client.on(event, listener);
      },
      off: (event, listener) => {
        this.client.off(event, listener);
      },
    };
  }
}

function assertPreviewErrorHeaders(
  headers: Record<string, string | string[] | undefined>,
): void {
  expect(headers["content-type"]).toBe("application/json; charset=utf-8");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["content-security-policy"]).toBe("default-src 'none'");
  expect(headers["cache-control"]).toBe("no-store");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
  expect(headers.etag).toBeUndefined();
  expect(headers["access-control-allow-origin"]).toBeUndefined();
}

describe(
  "Wave 3: Artifact Bundle Card Preview (CLI & Daemon)",
  { tags: ["unit"] },
  () => {
    it.each([0, -1, 0.5, Number.POSITIVE_INFINITY])(
      "rejects unsafe preview cache and authorization capacities (%s)",
      (capacity) => {
        expect(() => new BundleCardPreviewCache(capacity)).toThrow(RangeError);
        expect(() => new PreviewThumbnailRegistry(capacity)).toThrow(
          RangeError,
        );
      },
    );

    it("keeps batch preview ordering and duplicate results stable across cache hits, misses, and transient failures", async () => {
      const dir = await makeTempDir("batch-cache-");
      const store = new IpfsStore({ dataDir: dir });
      try {
        const first = await putUnixfsFiles(store, {
          ".bundle.yaml":
            'title: "First"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\n',
          ".bundle-type.yaml": "contentType: application/json\n",
          "doc.json": "{}",
        });
        const second = await putUnixfsFiles(store, {
          ".bundle.yaml":
            'title: "Second"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\n',
          ".bundle-type.yaml": "contentType: application/json\n",
          "doc.json": "{}",
        });
        const missing = CID.createV1(
          first.code,
          await sha256.digest(UTF8.encode("unavailable-batch-card")),
        );
        const cache = new BundleCardPreviewCache(2);
        const reads: string[] = [];
        const options = {
          resolveCid: (cid: CID) => {
            reads.push(cid.toString());
            return store.block.get(cid.toString());
          },
        };
        await cache.getOrRead(first, options);
        reads.length = 0;
        const result = await cache.getOrReadBatch(
          [first, second, second, missing, first],
          options,
        );
        expect(result.map((item) => item.cid)).toEqual(
          [first, second, second, missing, first].map((cid) => cid.toString()),
        );
        expect(result[0]).toBe(result[4]);
        expect(result[1]).toBe(result[2]);
        expect(result[1]).toMatchObject({
          ok: true,
          preview: { title: "Second" },
        });
        expect(reads).not.toContain(first.toString());
        expect(reads.filter((cid) => cid === second.toString())).toHaveLength(
          1,
        );
        expect(cache.has(missing.toString())).toBe(false);
        reads.length = 0;
        await cache.getOrReadBatch([first, second], options);
        expect(reads).toEqual([]);
        await cache.getOrReadBatch([missing], options);
        expect(reads).toContain(missing.toString());

        expect(
          await cache.getOrReadBatch([], { ...options, mode: "strict" }),
        ).toEqual([]);
        reads.length = 0;
        await cache.getOrReadBatch([first], { ...options, mode: "strict" });
        expect(reads).toContain(first.toString());
        reads.length = 0;
        await cache.getOrRead(first, { ...options, mode: "strict" });
        expect(reads).toContain(first.toString());
        expect(cache.delete("invalid")).toBe(false);
        expect(cache.get("invalid")).toBeUndefined();
        expect(cache.has("invalid")).toBe(false);
        expect(cache.delete(first.toString())).toBe(true);
        reads.length = 0;
        await cache.getOrRead(first, options);
        expect(reads).toContain(first.toString());
        cache.clear();
        reads.length = 0;
        await Promise.all([
          cache.getOrRead(first, options),
          cache.getOrRead(first, options),
        ]);
        expect(cache.size).toBe(1);
        expect(cache.get(first.toString())?.title).toBe("First");
      } finally {
        await store.close();
      }
    });

    it("evicts least recently authorized thumbnails without revoking another active scope", async () => {
      const cids = await Promise.all(
        ["first", "second", "third"].map(async (label) =>
          CID.createV1(
            raw.code,
            await sha256.digest(UTF8.encode(label)),
          ).toString(),
        ),
      );
      const [first, second, third] = cids as [string, string, string];
      const registry = new PreviewThumbnailRegistry(2);
      expect(() => registry.authorize("", first)).toThrow(TypeError);
      registry.authorize("console-a", first);
      registry.authorize("console-a", second);
      registry.authorize("console-b", second);
      registry.authorize("console-a", first);
      registry.authorize("console-a", third);
      expect(registry.scopeSize("console-a")).toBe(2);
      expect(registry.isAuthorized(second)).toBe(true);
      registry.revokeScope("console-b");
      expect(registry.isAuthorized(second)).toBe(false);
      expect(registry.isAuthorized(first)).toBe(true);
      expect(registry.isAuthorized(third)).toBe(true);
      registry.revokeScope("already-gone");
      registry.clear();
      expect(cids.map((cid) => registry.isAuthorized(cid))).toEqual([
        false,
        false,
        false,
      ]);
      expect(registry.isAuthorized("invalid")).toBe(false);
      expect(registry.scopeSize("console-a")).toBe(0);
      expect(buildPreviewThumbnailUrl(undefined, first)).toBe("");
      expect(buildPreviewThumbnailUrl("http://127.0.0.1:41234/", first)).toBe(
        `http://127.0.0.1:41234${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${first}`,
      );
    });

    it("TC-C15: protects manifest.preview and thumbnail.path from .bundle-ignore and --output overwrite without hardcoding .bundle-preview.yaml", async () => {
      const dir = await makeTempDir("tc-c15-");
      const src = join(dir, "bundle");
      await mkdir(join(src, "meta"), { recursive: true });
      await mkdir(join(src, "preview"), { recursive: true });
      await mkdir(join(src, "scratch"), { recursive: true });

      await writeFile(
        join(src, ".bundle.yaml"),
        [
          'title: "Doc"',
          'description: "Desc"',
          'entry: "doc.json"',
          'type: ".bundle-type.yaml"',
          'preview: "meta/card.yaml"',
        ].join("\n") + "\n",
      );
      await writeFile(
        join(src, ".bundle-type.yaml"),
        "contentType: application/json\n",
      );
      await writeFile(join(src, "doc.json"), '{"hello":"world"}\n');
      const previewYaml =
        [
          'title: "Doc Card"',
          "thumbnail:",
          '  path: "preview/cover.png"',
          '  alt: "封面"',
        ].join("\n") + "\n";
      await writeFile(join(src, "meta", "card.yaml"), previewYaml);
      await writeFile(join(src, "preview", "cover.png"), VALID_PNG_A);
      await writeFile(join(src, "scratch", "tmp.log"), "temp log\n");

      // Broad .bundle-ignore rules that exclude manifest.preview or thumbnail.path MUST be rejected
      // with the exact same protection contract as .bundle.yaml / manifest.entry / manifest.type.
      for (const pattern of ["meta/\n", "*.yaml\n", "preview/\n", "*.png\n"]) {
        await writeFile(join(src, ".bundle-ignore"), pattern);
        await expect(
          selectedTree(src, undefined, undefined, {}),
        ).rejects.toThrow(/excluded/u);
      }

      // Valid .bundle-ignore excluding only scratch/ succeeds and preserves manifest.preview + thumbnail.path.
      await writeFile(join(src, ".bundle-ignore"), "scratch/\n");
      const tree = await selectedTree(src, undefined, undefined, {});
      const rootEntries = (await listTree(tree, "")).map((e) => e.name);
      expect(rootEntries).toContain(".bundle.yaml");
      expect(rootEntries).toContain(".bundle-type.yaml");
      expect(rootEntries).toContain("doc.json");
      expect(rootEntries).toContain("meta");
      expect(rootEntries).toContain("preview");
      expect(rootEntries).not.toContain("scratch");
      expect(rootEntries).not.toContain(".bundle-ignore");

      // Normal buildBundle produces a valid CAR with readable preview + PNG thumbnail.
      const built = await buildBundle(src);
      const car = await readCar(built.output, {});
      const card = await readBundleCardPreview(car.root, {
        resolveCid: car.resolveCid,
      });
      expect(card.source).toBe("preview-file");
      expect(card.thumbnail?.mimeType).toBe("image/png");
      expect(card.degradedReason).toBeNull();

      // --output targeting manifest.preview or thumbnail.path MUST fail even with --replace: true
      // and leave the original files untouched.
      for (const targetFile of [
        join(src, "meta", "card.yaml"),
        join(src, "preview", "cover.png"),
      ]) {
        const before = await readFile(targetFile);
        await expect(
          buildBundle(src, { output: targetFile, replace: true }),
        ).rejects.toThrow(/overwrite/u);
        expect(await readFile(targetFile)).toEqual(before);
      }

      // Explicit-Only Reference Invariant: unreferenced .bundle-preview.yaml is excluded normally by .bundle-ignore.
      const legacySrc = join(dir, "legacy");
      await mkdir(legacySrc, { recursive: true });
      await writeFile(
        join(legacySrc, ".bundle.yaml"),
        [
          'title: "Legacy"',
          'entry: "doc.json"',
          'type: ".bundle-type.yaml"',
        ].join("\n") + "\n",
      );
      await writeFile(
        join(legacySrc, ".bundle-type.yaml"),
        "contentType: application/json\n",
      );
      await writeFile(join(legacySrc, "doc.json"), '{"ok":true}\n');
      await writeFile(
        join(legacySrc, ".bundle-preview.yaml"),
        'title: "Ignored"\n',
      );
      await writeFile(
        join(legacySrc, ".bundle-ignore"),
        ".bundle-preview.yaml\n",
      );

      const legacyTree = await selectedTree(
        legacySrc,
        undefined,
        undefined,
        {},
      );
      const legacyNames = (await listTree(legacyTree, "")).map((e) => e.name);
      expect(legacyNames).not.toContain(".bundle-preview.yaml");
    }, 20_000);

    it("TC-C16: deriveBundle preserves existing manifest.preview and thumbnail when a legacy App updates only entry", async () => {
      const dir = await makeTempDir("tc-c16-");
      const store = new IpfsStore({ dataDir: join(dir, "store") });
      const state = new State(join(dir, "state"));
      const owner = await Ownership.create(
        state,
        store,
        "test:c16",
        "test-c16",
      );
      try {
        const manifestYaml =
          [
            'title: "Note"',
            'description: "Original desc"',
            'entry: "note.json"',
            'type: ".bundle-type.yaml"',
            'preview: "meta/card.yaml"',
          ].join("\n") + "\n";
        const previewYaml =
          [
            'title: "Saved Card"',
            "thumbnail:",
            '  path: "preview/cover.png"',
            '  alt: "原始封面"',
          ].join("\n") + "\n";
        const inputCid = (
          await putUnixfsFiles(store, {
            ".bundle.yaml": manifestYaml,
            ".bundle-type.yaml": "contentType: application/json\n",
            "note.json": JSON.stringify({ text: "v1" }),
            "meta/card.yaml": previewYaml,
            "preview/cover.png": VALID_PNG_A,
          })
        ).toString();
        const resolveCid = (cid: CID, opts?: { signal?: AbortSignal }) =>
          store.block.get(cid.toV1().toString(), opts);

        const original = await openBundle(CID.parse(inputCid), { resolveCid });
        const derivedCid = await deriveBundle(
          inputCid,
          { "note.json": UTF8.encode(JSON.stringify({ text: "v2" })) },
          store,
          owner,
        );
        expect(derivedCid).not.toBe(inputCid);

        const derived = await openBundle(CID.parse(derivedCid), { resolveCid });
        expect(derived.schemaKey).toBe(original.schemaKey);

        const readAll = async (stream: ReadableStream<Uint8Array>) =>
          new Uint8Array(await new Response(stream).arrayBuffer());

        expect(
          JSON.parse(
            new TextDecoder().decode(
              await readAll(await derived.readFile("note.json")),
            ),
          ),
        ).toEqual({ text: "v2" });
        expect(await readAll(await derived.readFile(".bundle.yaml"))).toEqual(
          await readAll(await original.readFile(".bundle.yaml")),
        );
        expect(await readAll(await derived.readFile("meta/card.yaml"))).toEqual(
          await readAll(await original.readFile("meta/card.yaml")),
        );
        expect(
          await readAll(await derived.readFile("preview/cover.png")),
        ).toEqual(VALID_PNG_A);

        const card = await readBundleCardPreview(CID.parse(derivedCid), {
          resolveCid,
        });
        expect(card.source).toBe("preview-file");
        expect(card.title).toBe("Saved Card");
        expect(card.thumbnail?.mimeType).toBe("image/png");
        expect(card.degradedReason).toBeNull();

        const thumb = await readBundleThumbnail(CID.parse(derivedCid), {
          resolveCid,
        });
        expect(thumb.bytes).toEqual(VALID_PNG_A);
      } finally {
        await owner.release().catch(() => {});
        state.close();
        await store.close().catch(() => {});
      }
    }, 20_000);

    it("TC-C17: deriveBundle supports updating existing preview, controlled first-time previewPath via IPC, and fail-closed security guards", async () => {
      const dir = await makeTempDir("tc-c17-");
      const store = new IpfsStore({ dataDir: join(dir, "store") });
      const state = new State(join(dir, "state"));
      const owner = await Ownership.create(
        state,
        store,
        "test:c17",
        "test-c17",
      );
      const output = new OutputSpace(store, owner, "test-c17-out");
      const resolveCid = (cid: CID, opts?: { signal?: AbortSignal }) =>
        store.block.get(cid.toV1().toString(), opts);

      try {
        // Scenario A: Bundle already has manifest.preview ("meta/card.yaml").
        const inputCidA = (
          await putUnixfsFiles(store, {
            ".bundle.yaml":
              [
                'title: "Note A"',
                'description: "Desc A"',
                'entry: "note.json"',
                'type: ".bundle-type.yaml"',
                'preview: "meta/card.yaml"',
              ].join("\n") + "\n",
            ".bundle-type.yaml": "contentType: application/json\n",
            "note.json": '{"v":1}',
            "meta/card.yaml":
              'title: "Old"\nthumbnail:\n  path: preview/cover.png\n',
            "preview/cover.png": VALID_PNG_A,
          })
        ).toString();
        const origA = await openBundle(CID.parse(inputCidA), { resolveCid });

        const derivedCidA = await deriveBundle(
          inputCidA,
          {
            "note.json": UTF8.encode('{"v":2}'),
            "meta/card.yaml": UTF8.encode(
              'title: "Updated A"\nthumbnail:\n  path: preview/cover.png\n  alt: "Updated"\n',
            ),
            "preview/cover.png": VALID_PNG_B,
          },
          store,
          owner,
        );
        const derivedA = await openBundle(CID.parse(derivedCidA), {
          resolveCid,
        });
        expect(derivedA.schemaKey).toBe(origA.schemaKey);
        expect(derivedA.manifest.preview).toBe("meta/card.yaml");
        const cardA = await readBundleCardPreview(CID.parse(derivedCidA), {
          resolveCid,
        });
        expect(cardA.title).toBe("Updated A");
        expect(
          (await readBundleThumbnail(CID.parse(derivedCidA), { resolveCid }))
            .bytes,
        ).toEqual(VALID_PNG_B);

        // Scenario B: Legacy bundle without manifest.preview, adding controlled previewPath through IPC ContextClient/ContextServer.
        const inputCidB = (
          await putUnixfsFiles(store, {
            ".bundle.yaml":
              [
                'title: "Note B"',
                'description: "Desc B"',
                'entry: "note.json"',
                'type: ".bundle-type.yaml"',
              ].join("\n") + "\n",
            ".bundle-type.yaml": "contentType: application/json\n",
            "note.json": '{"v":1}',
          })
        ).toString();
        const origB = await openBundle(CID.parse(inputCidB), { resolveCid });

        const transport = new MockIpcTransport();
        const server = new ContextServer({
          child: transport as unknown as ChildProcess,
          store,
          owner,
          output,
          fatal: (err) => {
            throw err;
          },
          appCid: origB.cid.toString(),
        });
        const client = createContext(transport.port());
        try {
          const derivedCidB = await client.context.deriveBundle(
            inputCidB,
            {
              "note.json": UTF8.encode('{"v":2}'),
              ".bundle-preview.yaml": UTF8.encode(
                'title: "First Card"\nthumbnail:\n  path: assets/cover.webp\n  alt: "WebP"\n',
              ),
              "assets/cover.webp": VALID_WEBP,
            },
            { previewPath: ".bundle-preview.yaml" },
          );
          const derivedB = await openBundle(CID.parse(derivedCidB), {
            resolveCid,
          });
          expect(derivedB.schemaKey).toBe(origB.schemaKey);
          expect(derivedB.manifest).toEqual({
            title: "Note B",
            description: "Desc B",
            entry: "note.json",
            type: ".bundle-type.yaml",
            preview: ".bundle-preview.yaml",
          });
          const cardB = await readBundleCardPreview(CID.parse(derivedCidB), {
            resolveCid,
          });
          expect(cardB.source).toBe("preview-file");
          expect(cardB.thumbnail?.mimeType).toBe("image/webp");
          expect(cardB.degradedReason).toBeNull();
        } finally {
          client.close();
          await server.close();
        }

        // Security anti-cases:
        // 1. Direct modification of .bundle.yaml or manifest.type forbidden.
        await expect(
          deriveBundle(
            inputCidB,
            { ".bundle.yaml": UTF8.encode("title: Evil\n") },
            store,
            owner,
          ),
        ).rejects.toThrow(/\.bundle\.yaml/u);
        await expect(
          deriveBundle(
            inputCidB,
            { ".bundle-type.yaml": UTF8.encode("contentType: text/plain\n") },
            store,
            owner,
          ),
        ).rejects.toThrow(/exact type CID/u);

        // 2. previewPath omitted from replacements rejected.
        await expect(
          deriveBundle(
            inputCidB,
            { "note.json": UTF8.encode('{"v":3}') },
            store,
            owner,
            { previewPath: ".bundle-preview.yaml" },
          ),
        ).rejects.toThrow(/replacements/u);

        // 3. previewPath conflicting with entry / type / .bundle.yaml / .bundle-ignore rejected.
        for (const badPreviewPath of [
          ".bundle.yaml",
          ".bundle-ignore",
          "note.json",
          ".bundle-type.yaml",
        ]) {
          await expect(
            deriveBundle(
              inputCidB,
              { [badPreviewPath]: UTF8.encode("title: X\n") },
              store,
              owner,
              { previewPath: badPreviewPath },
            ),
          ).rejects.toThrow();
        }

        // 4. Spoofed / SVG thumbnail rejected fail-closed by openBundle revalidation.
        await expect(
          deriveBundle(
            inputCidB,
            {
              ".bundle-preview.yaml": UTF8.encode(
                'title: "Bad"\nthumbnail:\n  path: assets/cover.png\n',
              ),
              "assets/cover.png": UTF8.encode(
                "<html><script>alert(1)</script></html>",
              ),
            },
            store,
            owner,
            { previewPath: ".bundle-preview.yaml" },
          ),
        ).rejects.toThrow();
      } finally {
        await owner.release().catch(() => {});
        state.close();
        await store.close().catch(() => {});
      }
    }, 20_000);

    it("TC-C18 & TC-C19: /ui/preview/thumbnail/<bundleCid> serves PNG/JPEG/WebP/AVIF with 304, security headers, scope revocation, and exact error codes", async () => {
      const dir = await makeTempDir("tc-c18-c19-");
      const store = new IpfsStore({ dataDir: join(dir, "store") });
      const registry = new PreviewThumbnailRegistry();
      let serverPort = 0;
      let maxThumbnailBytes: number | undefined;

      const resolveCid = (cid: CID, opts?: { signal?: AbortSignal }) =>
        store.block.get(cid.toV1().toString(), opts);

      const server = createServer((req, res) => {
        void handlePreviewThumbnailRequest(req, res, {
          registry,
          resolveCid,
          getPort: () => serverPort,
          ...(maxThumbnailBytes !== undefined
            ? { limits: { previewThumbnailBytes: maxThumbnailBytes } }
            : {}),
        }).then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404).end();
          }
        });
      });

      await new Promise<void>((accept) => {
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          if (addr && typeof addr === "object") serverPort = addr.port;
          accept();
        });
      });

      try {
        const makeThumbBundle = async (
          thumbPath: string,
          thumbBytes: Uint8Array,
        ) =>
          (
            await putUnixfsFiles(store, {
              ".bundle.yaml":
                [
                  'title: "Card"',
                  'entry: "doc.json"',
                  'type: ".bundle-type.yaml"',
                  'preview: ".bundle-preview.yaml"',
                ].join("\n") + "\n",
              ".bundle-type.yaml": "contentType: application/json\n",
              "doc.json": "{}",
              ".bundle-preview.yaml": `title: "Card"\nthumbnail:\n  path: ${thumbPath}\n`,
              [thumbPath]: thumbBytes,
            })
          ).toString();

        // TC-C18: 4 valid raster formats
        const formats: Array<{
          path: string;
          bytes: Uint8Array;
          mime: string;
        }> = [
          { path: "assets/c.png", bytes: VALID_PNG_A, mime: "image/png" },
          { path: "assets/c.jpg", bytes: VALID_JPEG, mime: "image/jpeg" },
          { path: "assets/c.webp", bytes: VALID_WEBP, mime: "image/webp" },
          { path: "assets/c.avif", bytes: VALID_AVIF, mime: "image/avif" },
        ];

        let pngCid = "";
        for (const fmt of formats) {
          const cid = await makeThumbBundle(fmt.path, fmt.bytes);
          if (fmt.mime === "image/png") pngCid = cid;
          registry.authorize("scope-main", cid);

          const res = await sendRawHttp({
            port: serverPort,
            method: "GET",
            path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${cid}`,
            headers: { host: `127.0.0.1:${String(serverPort)}` },
          });
          expect(res.status).toBe(200);
          expect(new Uint8Array(res.body)).toEqual(fmt.bytes);
          expect(res.headers["content-type"]).toBe(fmt.mime);
          expect(res.headers["x-content-type-options"]).toBe("nosniff");
          expect(res.headers["content-security-policy"]).toBe(
            "default-src 'none'; sandbox",
          );
          expect(res.headers["cache-control"]).toBe(
            "private, max-age=31536000, immutable",
          );
          expect(res.headers.etag).toBe(`"${cid}"`);
          expect(res.headers["referrer-policy"]).toBe("no-referrer");
          expect(res.headers["cross-origin-resource-policy"]).toBe(
            "cross-origin",
          );
          expect(res.headers["access-control-allow-origin"]).toBe("*");
        }

        // localhost alias allowed
        const localhostRes = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}`,
          headers: { host: `localhost:${String(serverPort)}` },
        });
        expect(localhostRes.status).toBe(200);

        // Conditional 304
        const notModRes = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}`,
          headers: {
            host: `127.0.0.1:${String(serverPort)}`,
            "if-none-match": `"${pngCid}"`,
          },
        });
        expect(notModRes.status).toBe(304);
        expect(notModRes.body.byteLength).toBe(0);
        expect(notModRes.headers.etag).toBe(`"${pngCid}"`);
        expect(notModRes.headers["cache-control"]).toBe(
          "private, max-age=31536000, immutable",
        );
        for (const [condition, status] of [
          ['"another-card"', 200],
          [`"another-card", W/"${pngCid}"`, 304],
          ["*", 304],
        ] as const) {
          const conditional = await sendRawHttp({
            port: serverPort,
            method: "GET",
            path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}`,
            headers: {
              host: `127.0.0.1:${String(serverPort)}`,
              "if-none-match": condition,
            },
          });
          expect(conditional.status).toBe(status);
          if (status === 304) expect(conditional.body.byteLength).toBe(0);
        }
        const controlCid = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}%01${pngCid}`,
          headers: { host: `127.0.0.1:${String(serverPort)}` },
        });
        expect(controlCid.status).toBe(400);

        // HEAD returns headers + empty body
        const headRes = await sendRawHttp({
          port: serverPort,
          method: "HEAD",
          path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}`,
          headers: { host: `127.0.0.1:${String(serverPort)}` },
        });
        expect(headRes.status).toBe(200);
        expect(headRes.body.byteLength).toBe(0);
        expect(headRes.headers["content-type"]).toBe("image/png");
        maxThumbnailBytes = 16;
        const limited = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}`,
          headers: { host: `127.0.0.1:${String(serverPort)}` },
        });
        expect(limited.status).toBe(413);
        assertPreviewErrorHeaders(limited.headers);
        maxThumbnailBytes = undefined;
        const unrelated = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: "/not-a-preview",
          headers: { host: `127.0.0.1:${String(serverPort)}` },
        });
        expect(unrelated.status).toBe(404);

        // OPTIONS returns 204
        const optRes = await sendRawHttp({
          port: serverPort,
          method: "OPTIONS",
          path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}`,
          headers: { host: `127.0.0.1:${String(serverPort)}` },
        });
        expect(optRes.status).toBe(204);
        expect(optRes.headers["access-control-allow-origin"]).toBe("*");
        expect(optRes.headers["access-control-allow-methods"]).toBe(
          "GET, HEAD, OPTIONS",
        );

        // TC-C19: Invalid Host headers -> 403
        for (const badHost of [
          `evil.example:${String(serverPort)}`,
          "127.0.0.1:9999",
        ]) {
          const res = await sendRawHttp({
            port: serverPort,
            method: "GET",
            path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}`,
            headers: { host: badHost },
          });
          expect(res.status).toBe(403);
          assertPreviewErrorHeaders(res.headers);
        }

        // Unauthorized CID -> 403; multi-scope revocation semantics
        const cidUnauth = await makeThumbBundle(
          "assets/unauth.png",
          VALID_PNG_B,
        );
        const unauthRes = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${cidUnauth}`,
          headers: { host: `127.0.0.1:${String(serverPort)}` },
        });
        expect(unauthRes.status).toBe(403);
        assertPreviewErrorHeaders(unauthRes.headers);

        registry.authorize("scopeA", cidUnauth);
        registry.authorize("scopeB", cidUnauth);
        registry.revokeScope("scopeA");
        expect(
          (
            await sendRawHttp({
              port: serverPort,
              method: "GET",
              path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${cidUnauth}`,
              headers: { host: `127.0.0.1:${String(serverPort)}` },
            })
          ).status,
        ).toBe(200);
        registry.revokeScope("scopeB");
        const afterRevoke = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${cidUnauth}`,
          headers: { host: `127.0.0.1:${String(serverPort)}` },
        });
        expect(afterRevoke.status).toBe(403);
        assertPreviewErrorHeaders(afterRevoke.headers);

        // Invalid CID and extra path segments -> 400
        for (const badPath of [
          `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}not-a-valid-cid`,
          `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}/../.bundle.yaml`,
          `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}/assets/c.png`,
        ]) {
          const res = await sendRawHttp({
            port: serverPort,
            method: "GET",
            path: badPath,
            headers: { host: `127.0.0.1:${String(serverPort)}` },
          });
          expect(res.status).toBe(400);
          assertPreviewErrorHeaders(res.headers);
        }

        // Unsupported HTTP method -> 405
        const postRes = await sendRawHttp({
          port: serverPort,
          method: "POST",
          path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${pngCid}`,
          headers: { host: `127.0.0.1:${String(serverPort)}` },
        });
        expect(postRes.status).toBe(405);
        assertPreviewErrorHeaders(postRes.headers);

        // Content-level error mappings:
        const cidNoPreview = (
          await putUnixfsFiles(store, {
            ".bundle.yaml":
              'title: "Plain"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\n',
            ".bundle-type.yaml": "contentType: application/json\n",
            "doc.json": "{}",
          })
        ).toString();
        const cidBadPath = (
          await putUnixfsFiles(store, {
            ".bundle.yaml":
              'title: "Bad"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\npreview: ".bundle-preview.yaml"\n',
            ".bundle-type.yaml": "contentType: application/json\n",
            "doc.json": "{}",
            ".bundle-preview.yaml":
              'title: "Bad"\nthumbnail:\n  path: ../escape.png\n',
          })
        ).toString();
        const cidMissingThumb = (
          await putUnixfsFiles(store, {
            ".bundle.yaml":
              'title: "Miss"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\npreview: ".bundle-preview.yaml"\n',
            ".bundle-type.yaml": "contentType: application/json\n",
            "doc.json": "{}",
            ".bundle-preview.yaml":
              'title: "Miss"\nthumbnail:\n  path: assets/missing.png\n',
          })
        ).toString();
        const cidEmptyThumb = await makeThumbBundle(
          "assets/empty.png",
          new Uint8Array(0),
        );
        const cidTooLargeThumb = await makeThumbBundle(
          "assets/big.png",
          new Uint8Array(bundleLimits.previewThumbnailBytes + 1).fill(0x89),
        );
        const cidTooLargeYaml = (
          await putUnixfsFiles(store, {
            ".bundle.yaml":
              'title: "BigYaml"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\npreview: ".bundle-preview.yaml"\n',
            ".bundle-type.yaml": "contentType: application/json\n",
            "doc.json": "{}",
            ".bundle-preview.yaml": `title: "Big"\n# ${"x".repeat(bundleLimits.previewManifestBytes + 64)}\n`,
          })
        ).toString();
        const cidSvg = await makeThumbBundle(
          "assets/evil.svg",
          UTF8.encode("<svg><script>alert(1)</script></svg>"),
        );
        const cidSpoofed = await makeThumbBundle(
          "assets/spoof.png",
          UTF8.encode("<html><script>alert(1)</script></html>"),
        );

        // Missing block -> 503
        const missingThumbDigest = await sha256.digest(
          UTF8.encode("offline-thumb-block"),
        );
        const missingThumbCid = CID.createV1(raw.code, missingThumbDigest);
        const offlineDirEntries = await encodeUnixfsDirectory([
          { Name: "offline.png", Hash: missingThumbCid, Tsize: 128 },
        ]);
        await store.put(offlineDirEntries.cid, offlineDirEntries.bytes);
        const offlineManifest = await putRaw(
          store,
          'title: "Off"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\npreview: ".bundle-preview.yaml"\n',
        );
        const offlineType = await putRaw(
          store,
          "contentType: application/json\n",
        );
        const offlineEntry = await putRaw(store, "{}");
        const offlinePreview = await putRaw(
          store,
          'title: "Off"\nthumbnail:\n  path: assets/offline.png\n',
        );
        const offlineRoot = await encodeUnixfsDirectory([
          {
            Name: ".bundle-preview.yaml",
            Hash: offlinePreview.cid,
            Tsize: offlinePreview.size,
          },
          {
            Name: ".bundle-type.yaml",
            Hash: offlineType.cid,
            Tsize: offlineType.size,
          },
          {
            Name: ".bundle.yaml",
            Hash: offlineManifest.cid,
            Tsize: offlineManifest.size,
          },
          {
            Name: "assets",
            Hash: offlineDirEntries.cid,
            Tsize: offlineDirEntries.bytes.byteLength,
          },
          {
            Name: "doc.json",
            Hash: offlineEntry.cid,
            Tsize: offlineEntry.size,
          },
        ]);
        await store.put(offlineRoot.cid, offlineRoot.bytes);
        const cidOffline = offlineRoot.cid.toString();

        const expectedErrors: Array<[string, number]> = [
          [cidNoPreview, 404],
          [cidBadPath, 404],
          [cidMissingThumb, 404],
          [cidEmptyThumb, 404],
          [cidTooLargeThumb, 413],
          [cidTooLargeYaml, 413],
          [cidSvg, 415],
          [cidSpoofed, 415],
          [cidOffline, 503],
        ];

        for (const [cid, expectedStatus] of expectedErrors) {
          registry.authorize("scope-errors", cid);
          const res = await sendRawHttp({
            port: serverPort,
            method: "GET",
            path: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${cid}`,
            headers: { host: `127.0.0.1:${String(serverPort)}` },
          });
          expect(res.status, `CID ${cid}`).toBe(expectedStatus);
          assertPreviewErrorHeaders(res.headers);
        }

        // SessionRegistry onSessionScopeReleased wiring revokes preview scope on shutdown.
        const revoked: string[] = [];
        const regStateDir = await makeTempDir("tc-c19-reg-");
        const sessionReg = new SessionRegistry({
          stateDir: regStateDir,
          onSessionScopeReleased: (sessionId) => {
            revoked.push(sessionId);
            registry.revokeScope(sessionId);
          },
        });
        await sessionReg.shutdown();
        expect(revoked).toEqual([]);
      } finally {
        await new Promise<void>((accept) => {
          server.close(() => {
            accept();
          });
        });
        await store.close().catch(() => {});
      }
    }, 20_000);

    it("TC-C20: buildStaticAssetCsp expands only img-src for /ui/preview/thumbnail/ and /ui/preview/snapshot/ with zero loosening elsewhere", async () => {
      const digest = await sha256.digest(UTF8.encode("valid-static-cid"));
      const validCid = CID.createV1(raw.code, digest).toString();

      const parseDirectives = (csp: string): Map<string, string> => {
        const map = new Map<string, string>();
        for (const part of csp.split(";")) {
          const trimmed = part.trim();
          if (!trimmed) continue;
          const space = trimmed.indexOf(" ");
          map.set(trimmed.slice(0, space), trimmed.slice(space + 1));
        }
        return map;
      };

      for (const [hostHeader, origin, expectedImgPreviewSources] of [
        [
          "127.0.0.1:43210",
          "http://127.0.0.1:43210",
          "http://127.0.0.1:43210/ui/preview/thumbnail/ http://127.0.0.1:43210/ui/preview/snapshot/",
        ],
        [
          "localhost:43210",
          "http://localhost:43210",
          "http://localhost:43210/ui/preview/thumbnail/ http://127.0.0.1:43210/ui/preview/thumbnail/ http://localhost:43210/ui/preview/snapshot/ http://127.0.0.1:43210/ui/preview/snapshot/",
        ],
      ] as const) {
        const csp = buildStaticAssetCsp(43210, hostHeader, validCid);
        const directives = parseDirectives(csp);
        const scoped = `${origin}/ui/r/${validCid}/`;
        expect(directives.get("img-src")).toBe(
          `data: blob: ${scoped} ${expectedImgPreviewSources}`,
        );
        expect(directives.get("default-src")).toBe("'none'");
        expect(directives.get("script-src")).toBe(
          `'unsafe-inline' 'wasm-unsafe-eval' ${scoped}`,
        );
        expect(directives.get("style-src")).toBe(`'unsafe-inline' ${scoped}`);
        expect(directives.get("connect-src")).toBe(scoped);
        expect(directives.get("frame-src")).toBe("'none'");
        expect(directives.get("object-src")).toBe("'none'");
        expect(directives.get("base-uri")).toBe("'none'");
        expect(directives.get("form-action")).toBe("'none'");
        for (const [name, value] of directives) {
          if (name !== "img-src") {
            expect(value, `directive ${name}`).not.toContain("/ui/preview/");
          }
        }
      }

      // Invalid ports / invalid CIDs fall back safely without emitting any /ui/preview/ prefix
      for (const [badPort, badCid] of [
        [undefined, validCid],
        [0, validCid],
        [70000, validCid],
        [43210, "invalid!!cid"],
      ] as const) {
        const csp = buildStaticAssetCsp(badPort, "127.0.0.1:43210", badCid);
        expect(csp).not.toContain("/ui/preview/");
        expect(csp).toContain("img-src data: blob: 'none';");
      }
    });

    it("TC-C21: POST /v1/bundles/card-previews, MCP fs_stat/fs_get, and BundleCardPreviewCache LRU & transient semantics", async () => {
      const dir = await makeTempDir("tc-c21-");
      const store = new IpfsStore({ dataDir: join(dir, "store") });
      const stateDir = join(dir, "state");
      const service = await DaemonService.create({ stateDir, store });
      let endpoint: DaemonClientEndpointInfo | undefined;
      let closeServer: (() => Promise<void>) | undefined;

      try {
        closeServer = await serveDaemon(stateDir, {
          port: 0,
          publishEndpoint: false,
          onEndpoint: (info) => {
            endpoint = info;
            service.setDaemonPort(info.port);
          },
          apiHandler: createDaemonApiHandler(service),
          browserHostHandler: createDaemonBrowserHostHandler(
            service.sessionRegistry,
            {
              previewRegistry: service.previewThumbnailRegistry,
              resolvePreviewCid: (cid, opts) =>
                service.resolvePreviewCid(cid, opts),
            },
          ),
        });

        const bundleACid = (
          await putUnixfsFiles(store, {
            ".bundle.yaml":
              'title: "Card A"\ndescription: "Desc A"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\npreview: ".bundle-preview.yaml"\n',
            ".bundle-type.yaml": "contentType: application/json\n",
            "doc.json": '{"a":1}',
            ".bundle-preview.yaml":
              'title: "Preview A"\nlayout: large\nthumbnail:\n  path: assets/a.png\n  alt: "A"\nsnapshots:\n  - id: cover\n    path: assets/a.png\n',
            "assets/a.png": VALID_PNG_A,
          })
        ).toString();
        const bundleBCid = (
          await putUnixfsFiles(store, {
            ".bundle.yaml":
              'title: "Card B"\ndescription: "Desc B"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\n',
            ".bundle-type.yaml": "contentType: application/json\n",
            "doc.json": '{"b":2}',
          })
        ).toString();

        const backend = service.createMcpBackend();
        await backend.fsSet({
          target: "ipab://local/cards/a",
          cid: bundleACid,
        });
        await backend.fsSet({
          target: "ipab://local/cards/b",
          cid: bundleBCid,
        });

        const port = endpoint!.port;
        const token = endpoint!.token;

        // 1. Auth & Origin & Limit guards
        const noToken = await sendRawHttp({
          port,
          method: "POST",
          path: "/v1/bundles/card-previews",
          headers: {
            host: `127.0.0.1:${String(port)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ targets: [bundleACid] }),
        });
        expect(noToken.status).toBe(403);

        const badOrigin = await sendRawHttp({
          port,
          method: "POST",
          path: "/v1/bundles/card-previews",
          headers: {
            host: `127.0.0.1:${String(port)}`,
            origin: "https://evil.example",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ targets: [bundleACid] }),
        });
        expect(badOrigin.status).toBe(403);

        const tooManyTargets = await sendRawHttp({
          port,
          method: "POST",
          path: "/v1/bundles/card-previews",
          headers: {
            host: `127.0.0.1:${String(port)}`,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            targets: Array.from({ length: 101 }, () => bundleACid),
          }),
        });
        expect(tooManyTargets.status).toBe(400);

        for (const targets of [null, [], [false], [" "], ["x".repeat(2049)]]) {
          const invalid = await sendRawHttp({
            port,
            method: "POST",
            path: "/v1/bundles/card-previews",
            headers: {
              host: `127.0.0.1:${String(port)}`,
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ targets }),
          });
          expect(invalid.status).toBe(400);
        }

        const container = await encodeUnixfsDirectory([
          { Name: "card", Hash: CID.parse(bundleACid), Tsize: 0 },
        ]);
        await store.put(container.cid, container.bytes);
        const nestedTarget = `ipfs://${container.cid.toString()}/card`;
        const mixed = await sendRawHttp({
          port,
          method: "POST",
          path: "/v1/bundles/card-previews",
          headers: {
            host: `127.0.0.1:${String(port)}`,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            targets: [
              "ipfs://not-a-cid",
              "ipab://local/cards/missing",
              nestedTarget,
              bundleBCid,
            ],
          }),
        });
        expect(mixed.status).toBe(200);
        const mixedBody = JSON.parse(mixed.body.toString("utf8")) as {
          items: Array<{
            target: string;
            ok: boolean;
            cid: string | null;
            cardPreview: { title: string } | null;
          }>;
        };
        expect(mixedBody.items.map((item) => item.ok)).toEqual([
          false,
          false,
          true,
          true,
        ]);
        expect(mixedBody.items[0]).toMatchObject({
          target: "ipfs://not-a-cid",
          cid: null,
          cardPreview: null,
        });
        expect(mixedBody.items[2]).toMatchObject({
          target: nestedTarget,
          cid: bundleACid,
          cardPreview: { title: "Preview A" },
        });

        // 2. Valid batch query + thumbnail authorization + no base64 inlining
        const batchRes = await sendRawHttp({
          port,
          method: "POST",
          path: "/v1/bundles/card-previews",
          headers: {
            host: `127.0.0.1:${String(port)}`,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            targets: ["ipab://local/cards/a", `ipfs://${bundleBCid}`],
          }),
        });
        expect(batchRes.status).toBe(200);
        const rawBatchJson = batchRes.body.toString("utf8");
        expect(rawBatchJson).not.toContain("data:image/");
        const parsedBatch = JSON.parse(rawBatchJson) as {
          items: Array<{
            target: string;
            ok: boolean;
            cid: string;
            cardPreview: {
              source: string;
              title: string;
              thumbnail: { url: string; mimeType: string } | null;
              snapshots: Array<{ id: string; url: string }>;
            };
          }>;
        };
        expect(parsedBatch.items).toHaveLength(2);
        expect(parsedBatch.items[0]!.ok).toBe(true);
        expect(parsedBatch.items[0]!.cardPreview.source).toBe("preview-file");
        expect(parsedBatch.items[0]!.cardPreview.title).toBe("Preview A");
        expect(parsedBatch.items[0]!.cardPreview.thumbnail?.url).toBe(
          `http://127.0.0.1:${String(port)}${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${bundleACid}`,
        );
        expect(parsedBatch.items[1]!.ok).toBe(true);
        expect(parsedBatch.items[1]!.cardPreview.source).toBe(
          "manifest-fallback",
        );
        expect(parsedBatch.items[1]!.cardPreview.thumbnail).toBeNull();
        expect(service.sessionRegistry.listSessions().length).toBe(0);

        // Authorized thumbnail URL is immediately fetchable
        const thumbUrl = new URL(
          parsedBatch.items[0]!.cardPreview.thumbnail!.url,
        );
        const thumbRes = await sendRawHttp({
          port,
          method: "GET",
          path: thumbUrl.pathname,
          headers: { host: `127.0.0.1:${String(port)}` },
        });
        expect(thumbRes.status).toBe(200);
        expect(new Uint8Array(thumbRes.body)).toEqual(VALID_PNG_A);

        expect(parsedBatch.items[0]!.cardPreview.snapshots).toMatchObject([
          {
            id: "cover",
            url: `http://127.0.0.1:${String(port)}${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${bundleACid}/cover`,
          },
        ]);
        const snapshotUrl = new URL(
          parsedBatch.items[0]!.cardPreview.snapshots[0]!.url,
        );
        const snapshotRes = await sendRawHttp({
          port,
          method: "GET",
          path: snapshotUrl.pathname,
          headers: { host: `127.0.0.1:${String(port)}` },
        });
        expect(snapshotRes.status).toBe(200);
        expect(new Uint8Array(snapshotRes.body)).toEqual(VALID_PNG_A);
        expect(snapshotRes.headers["content-security-policy"]).toBe(
          "default-src 'none'; sandbox",
        );

        // 3. MCP fs_stat & fs_get (manifest mode) preserve existing fields and attach cardPreview
        const statA = await backend.fsStat({ target: "ipab://local/cards/a" });
        expect(statA.exists).toBe(true);
        expect(statA.cid).toBe(bundleACid);
        expect(statA.cardPreview).toMatchObject({
          cid: bundleACid,
          source: "preview-file",
          title: "Preview A",
        });
        const statB = await backend.fsStat({ target: "ipab://local/cards/b" });
        expect(statB.cardPreview).toMatchObject({
          cid: bundleBCid,
          source: "manifest-fallback",
          thumbnail: null,
        });

        const getA = await backend.fsGet({ target: "ipab://local/cards/a" });
        expect(getA.cid).toBe(bundleACid);
        expect(getA.manifest).toBeTruthy();
        expect(getA.cardPreview).toMatchObject({
          cid: bundleACid,
          source: "preview-file",
        });

        // 4. BundleCardPreviewCache hit count, non-caching of transient unavailable, and 512-entry LRU bound
        const cache = new BundleCardPreviewCache(512);
        let reads = 0;
        const countingResolve = (cid: CID, opts?: { signal?: AbortSignal }) => {
          reads++;
          return store.block.get(cid.toV1().toString(), opts);
        };
        await cache.getOrRead(CID.parse(bundleACid), {
          resolveCid: countingResolve,
        });
        const readsAfterFirst = reads;
        expect(readsAfterFirst).toBeGreaterThan(0);
        await cache.getOrRead(CID.parse(bundleACid), {
          resolveCid: countingResolve,
        });
        expect(reads).toBe(readsAfterFirst);

        // Transient missing thumbnail block -> NOT cached; recovers immediately once block arrives
        const transientThumbDigest = await sha256.digest(VALID_PNG_B);
        const transientThumbCid = CID.createV1(raw.code, transientThumbDigest);
        const tAssetsDir = await encodeUnixfsDirectory([
          {
            Name: "t.png",
            Hash: transientThumbCid,
            Tsize: VALID_PNG_B.byteLength,
          },
        ]);
        await store.put(tAssetsDir.cid, tAssetsDir.bytes);
        const tManifest = await putRaw(
          store,
          'title: "Trans"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\npreview: ".bundle-preview.yaml"\n',
        );
        const tType = await putRaw(store, "contentType: application/json\n");
        const tEntry = await putRaw(store, "{}");
        const tPreview = await putRaw(
          store,
          'title: "Trans"\nthumbnail:\n  path: assets/t.png\n',
        );
        const tRoot = await encodeUnixfsDirectory([
          {
            Name: ".bundle-preview.yaml",
            Hash: tPreview.cid,
            Tsize: tPreview.size,
          },
          { Name: ".bundle-type.yaml", Hash: tType.cid, Tsize: tType.size },
          { Name: ".bundle.yaml", Hash: tManifest.cid, Tsize: tManifest.size },
          {
            Name: "assets",
            Hash: tAssetsDir.cid,
            Tsize: tAssetsDir.bytes.byteLength,
          },
          { Name: "doc.json", Hash: tEntry.cid, Tsize: tEntry.size },
        ]);
        await store.put(tRoot.cid, tRoot.bytes);

        const firstTrans = await cache.getOrRead(tRoot.cid, {
          resolveCid: countingResolve,
        });
        expect(firstTrans.degradedReason).toBe("THUMBNAIL_UNAVAILABLE");
        expect(cache.has(tRoot.cid.toString())).toBe(false);

        await store.put(transientThumbCid, VALID_PNG_B);
        const secondTrans = await cache.getOrRead(tRoot.cid, {
          resolveCid: countingResolve,
        });
        expect(secondTrans.degradedReason).toBeNull();
        expect(secondTrans.thumbnail?.mimeType).toBe("image/png");
        expect(cache.has(tRoot.cid.toString())).toBe(true);

        // LRU bound <= 512 entries & zero Uint8Array binary bytes stored
        const lru = new BundleCardPreviewCache(512);
        const insertedCids: string[] = [];
        for (let i = 0; i < 513; i++) {
          const d = await sha256.digest(UTF8.encode(`lru-entry-${String(i)}`));
          const cidStr = CID.createV1(raw.code, d).toString();
          insertedCids.push(cidStr);
          const item: BundleCardPreview = {
            cid: cidStr,
            schemaCid: cidStr,
            contentType: "application/json",
            title: `Card ${String(i)}`,
            description: "",
            layout: "compact",
            thumbnail: null,
            snapshots: [],
            source: "manifest-fallback",
            degradedReason: null,
          };
          lru.set(item);
        }
        expect(lru.size).toBe(512);
        expect(lru.has(insertedCids[0]!)).toBe(false);
        expect(lru.has(insertedCids[512]!)).toBe(true);
        expect(JSON.stringify(lru.get(insertedCids[512]!))).not.toContain(
          "Uint8Array",
        );
        // 5. Remote Hub Swarm hub-cache fallback: bundle stored ONLY in <stateDir>/hub-cache
        // (absent from local store) still resolves via POST /v1/bundles/card-previews,
        // resolvePreviewCid, and GET /ui/preview/thumbnail/<bundleCid>.
        const hubCacheStore = new IpfsStore({
          dataDir: service.hubManager.cacheDir,
        });
        let hubBundleCid = "";
        try {
          hubBundleCid = (
            await putUnixfsFiles(hubCacheStore, {
              ".bundle.yaml":
                'title: "Hub Card"\ndescription: "From hub cache"\nentry: "doc.json"\ntype: ".bundle-type.yaml"\npreview: ".bundle-preview.yaml"\n',
              ".bundle-type.yaml": "contentType: application/json\n",
              "doc.json": '{"hub":true}',
              ".bundle-preview.yaml":
                'title: "Hub Preview"\nthumbnail:\n  path: assets/hub.webp\n  alt: "Hub"\n',
              "assets/hub.webp": VALID_WEBP,
            })
          ).toString();
        } finally {
          await hubCacheStore.close();
        }
        await expect(store.block.get(hubBundleCid)).rejects.toThrow();

        const hubBatchRes = await sendRawHttp({
          port,
          method: "POST",
          path: "/v1/bundles/card-previews",
          headers: {
            host: `127.0.0.1:${String(port)}`,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ targets: [`ipfs://${hubBundleCid}`] }),
        });
        expect(hubBatchRes.status).toBe(200);
        const hubBatch = JSON.parse(hubBatchRes.body.toString("utf8")) as {
          items: Array<{
            ok: boolean;
            cid: string;
            cardPreview: {
              title: string;
              source: string;
              thumbnail: { url: string; mimeType: string } | null;
            };
          }>;
        };
        expect(hubBatch.items[0]!.ok).toBe(true);
        expect(hubBatch.items[0]!.cardPreview.title).toBe("Hub Preview");
        expect(hubBatch.items[0]!.cardPreview.thumbnail?.mimeType).toBe(
          "image/webp",
        );
        const hubThumbUrl = new URL(
          hubBatch.items[0]!.cardPreview.thumbnail!.url,
        );
        const hubThumbRes = await sendRawHttp({
          port,
          method: "GET",
          path: hubThumbUrl.pathname,
          headers: { host: `127.0.0.1:${String(port)}` },
        });
        expect(hubThumbRes.status).toBe(200);
        expect(hubThumbRes.headers["content-type"]).toBe("image/webp");
        expect(new Uint8Array(hubThumbRes.body)).toEqual(VALID_WEBP);
      } finally {
        await closeServer?.().catch(() => {});
        await service.close().catch(() => {});
        await store.close().catch(() => {});
      }
    }, 30_000);

    it("TC-C22: system-console-fs inlines cardPreview, authorizes/revokes session scope, and transparently exposes all Bundle internal files", async () => {
      const dir = await makeTempDir("tc-c22-");
      const store = new IpfsStore({ dataDir: join(dir, "store") });
      const state = new State(join(dir, "state"));
      const previewRegistry = new PreviewThumbnailRegistry();
      const previewCache = new BundleCardPreviewCache();
      const baseOrigin = "http://127.0.0.1:43210";
      const scopeId = "console-s1";

      try {
        const schema = await encodeSchema({ contentType: "application/json" });
        await store.put(schema.cid.toV1(), schema.bytes);

        const customPreviewCid = await putUnixfsFiles(store, {
          ".bundle.yaml":
            [
              'title: "Custom Preview"',
              'description: "Custom desc"',
              'entry: "doc.json"',
              'type: "schemas/t.yaml"',
              'preview: "meta/card.yaml"',
            ].join("\n") + "\n",
          "schemas/t.yaml": "contentType: application/json\n",
          "meta/card.yaml":
            'title: "Custom Card"\nthumbnail:\n  path: preview/cover.png\n  alt: "Cover"\n',
          "preview/cover.png": VALID_PNG_A,
          "doc.json": '{"k":1}',
        });

        const defaultPreviewCid = await putUnixfsFiles(store, {
          ".bundle.yaml":
            [
              'title: "Default Preview"',
              'description: "Default desc"',
              'entry: "doc.json"',
              'type: ".bundle-type.yaml"',
              'preview: ".bundle-preview.yaml"',
            ].join("\n") + "\n",
          ".bundle-type.yaml": "contentType: application/json\n",
          ".bundle-preview.yaml":
            'title: "Default Card"\nthumbnail:\n  path: cover.webp\n  alt: "WebP"\n',
          "cover.webp": VALID_WEBP,
          "doc.json": '{"k":2}',
        });

        const unreferencedPreviewCid = await putUnixfsFiles(store, {
          ".bundle.yaml":
            [
              'title: "Unreferenced Preview"',
              'description: "Legacy desc"',
              'entry: "doc.json"',
              'type: ".bundle-type.yaml"',
            ].join("\n") + "\n",
          ".bundle-type.yaml": "contentType: application/json\n",
          ".bundle-preview.yaml": 'title: "MUST NOT AUTO-LOAD"\n',
          "doc.json": '{"k":3}',
        });

        const plainFile = await putRaw(store, "plain content");

        const artifactsDir = await encodeUnixfsDirectory([
          { Name: "custom-preview", Hash: customPreviewCid, Tsize: 200 },
          { Name: "default-preview", Hash: defaultPreviewCid, Tsize: 200 },
          {
            Name: "plain-file.txt",
            Hash: plainFile.cid,
            Tsize: plainFile.size,
          },
          {
            Name: "unreferenced-preview",
            Hash: unreferencedPreviewCid,
            Tsize: 200,
          },
        ]);
        await store.put(artifactsDir.cid, artifactsDir.bytes);
        const rootDir = await encodeUnixfsDirectory([
          {
            Name: "artifacts",
            Hash: artifactsDir.cid,
            Tsize: artifactsDir.bytes.byteLength,
          },
        ]);
        await store.put(rootDir.cid, rootDir.bytes);

        const previewContext = {
          previewCache,
          previewRegistry,
          scopeId,
          baseOrigin,
        };

        // 1. console_fs_ls
        const lsRes = await listV7ConsoleFs({
          store,
          fsRootCid: rootDir.cid,
          path: "artifacts",
          limit: 50,
          skipRootFiles: new Set(),
          source: "cache",
          previewContext,
        });
        const byName = new Map(lsRes.entries.map((e) => [e.name, e]));
        expect(byName.get("custom-preview")?.cardPreview).toMatchObject({
          title: "Custom Card",
          source: "preview-file",
          degradedReason: null,
          thumbnail: {
            mimeType: "image/png",
            url: `${baseOrigin}${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${customPreviewCid.toString()}`,
          },
        });
        expect(byName.get("default-preview")?.cardPreview).toMatchObject({
          title: "Default Card",
          source: "preview-file",
          degradedReason: null,
          thumbnail: {
            mimeType: "image/webp",
            url: `${baseOrigin}${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${defaultPreviewCid.toString()}`,
          },
        });
        expect(byName.get("unreferenced-preview")?.cardPreview).toEqual({
          title: "Unreferenced Preview",
          description: "Legacy desc",
          layout: "compact",
          thumbnail: null,
          snapshots: [],
          source: "manifest-fallback",
          degradedReason: null,
        });
        expect(byName.get("plain-file.txt")?.cardPreview).toBeNull();
        expect(previewRegistry.isAuthorized(customPreviewCid.toString())).toBe(
          true,
        );
        expect(previewRegistry.isAuthorized(defaultPreviewCid.toString())).toBe(
          true,
        );

        // 2. console_fs_stat
        const statCustom = await statV7ConsoleFs({
          store,
          fsRootCid: rootDir.cid,
          path: "artifacts/custom-preview",
          skipRootFiles: new Set(),
          source: "cache",
          previewContext,
        });
        expect(statCustom.entry.cardPreview?.thumbnail?.url).toBe(
          `${baseOrigin}${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${customPreviewCid.toString()}`,
        );
        const statPlain = await statV7ConsoleFs({
          store,
          fsRootCid: rootDir.cid,
          path: "artifacts/plain-file.txt",
          skipRootFiles: new Set(),
          source: "cache",
          previewContext,
        });
        expect(statPlain.entry.cardPreview).toBeNull();

        // 3. console_fs_search
        const searchRes = await searchV7ConsoleFs({
          state,
          store,
          indexKey: "test:c22",
          fsRootCid: rootDir.cid,
          skipRootFiles: new Set(),
          q: "preview",
          kind: "all",
          limit: 20,
          offset: 0,
          previewContext,
        });
        const searchByPath = new Map(searchRes.matches.map((m) => [m.path, m]));
        expect(
          searchByPath.get("artifacts/custom-preview")?.cardPreview?.thumbnail
            ?.url,
        ).toBe(
          `${baseOrigin}${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${customPreviewCid.toString()}`,
        );
        expect(
          searchByPath.get("artifacts/unreferenced-preview")?.cardPreview
            ?.source,
        ).toBe("manifest-fallback");

        // Scope release clears authorizations
        previewRegistry.revokeScope(scopeId);
        const unscoped = await statV7ConsoleFs({
          store,
          fsRootCid: rootDir.cid,
          path: "artifacts/custom-preview",
          skipRootFiles: new Set(),
          source: "cache",
        });
        expect(unscoped.entry.cardPreview?.thumbnail?.url).toBe("");
        expect(previewRegistry.isAuthorized(customPreviewCid.toString())).toBe(
          false,
        );
        expect(previewRegistry.isAuthorized(customPreviewCid.toString())).toBe(
          false,
        );
        expect(previewRegistry.isAuthorized(defaultPreviewCid.toString())).toBe(
          false,
        );

        // 4. Inside Bundle: all real internal files (.bundle.yaml, manifest.type, manifest.preview, unreferenced files, entry & assets) are transparently visible
        const customRoot = await listV7ConsoleFs({
          store,
          fsRootCid: rootDir.cid,
          path: "artifacts/custom-preview",
          limit: 50,
          skipRootFiles: new Set(),
          source: "cache",
        });
        expect(customRoot.isInsideBundle).toBe(true);
        expect(customRoot.entries.map((e) => e.name)).toEqual([
          "meta",
          "preview",
          "schemas",
          ".bundle.yaml",
          "doc.json",
        ]);

        const customMeta = await listV7ConsoleFs({
          store,
          fsRootCid: rootDir.cid,
          path: "artifacts/custom-preview/meta",
          limit: 50,
          skipRootFiles: new Set(),
          source: "cache",
        });
        expect(customMeta.isInsideBundle).toBe(true);
        expect(customMeta.entries.map((e) => e.name)).toEqual(["card.yaml"]);

        const customSchemas = await listV7ConsoleFs({
          store,
          fsRootCid: rootDir.cid,
          path: "artifacts/custom-preview/schemas",
          limit: 50,
          skipRootFiles: new Set(),
          source: "cache",
        });
        expect(customSchemas.isInsideBundle).toBe(true);
        expect(customSchemas.entries.map((e) => e.name)).toEqual(["t.yaml"]);

        const defaultRoot = await listV7ConsoleFs({
          store,
          fsRootCid: rootDir.cid,
          path: "artifacts/default-preview",
          limit: 50,
          skipRootFiles: new Set(),
          source: "cache",
        });
        expect(defaultRoot.isInsideBundle).toBe(true);
        expect(defaultRoot.entries.map((e) => e.name)).toEqual([
          ".bundle-preview.yaml",
          ".bundle-type.yaml",
          ".bundle.yaml",
          "cover.webp",
          "doc.json",
        ]);

        const unrefRoot = await listV7ConsoleFs({
          store,
          fsRootCid: rootDir.cid,
          path: "artifacts/unreferenced-preview",
          limit: 50,
          skipRootFiles: new Set(),
          source: "cache",
        });
        expect(unrefRoot.isInsideBundle).toBe(true);
        expect(unrefRoot.entries.map((e) => e.name)).toEqual([
          ".bundle-preview.yaml",
          ".bundle-type.yaml",
          ".bundle.yaml",
          "doc.json",
        ]);
      } finally {
        state.close();
        await store.close().catch(() => {});
      }
    }, 20_000);

    it("enforces scope auth, loopback Host, SVG/raster security headers, ETag/304, HEAD/OPTIONS, and error status mapping on /ui/preview/snapshot/<cid>/<id> (TC-05.1, TC-05.2, TC-05.3)", async () => {
      const dir = await makeTempDir("preview-snapshot-http-");
      const store = new IpfsStore({ dataDir: dir });
      const registry = new PreviewThumbnailRegistry();

      const validSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><style>.box { fill: #2563eb; }</style><rect class="box" width="200" height="100"/></svg>`;
      const unsafeSvg = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`;
      const oversizePng = new Uint8Array(1024);
      oversizePng.set(VALID_PNG_A.slice(0, 8), 0);

      const bundleCid = await putUnixfsFiles(store, {
        ".bundle.yaml": [
          "title: Architecture Bundle",
          "entry: doc.json",
          "type: .bundle-type.yaml",
          "preview: .bundle-preview.yaml",
        ].join("\n"),
        ".bundle-type.yaml": "contentType: application/json\n",
        "doc.json": JSON.stringify({ ok: true }),
        ".bundle-preview.yaml": [
          "title: Architecture Bundle",
          "snapshots:",
          "  - id: state-order",
          "    title: Order State Machine",
          "    path: preview/state-order.svg",
          "    alt: Order state transitions",
          "    width: 1200",
          "    height: 800",
          "  - id: slide-01",
          "    title: Slide 01",
          "    path: preview/slide-01.png",
          "    width: 1920",
          "    height: 1080",
          "  - id: bad-svg",
          "    path: preview/bad.svg",
          "  - id: oversize",
          "    path: preview/oversize.png",
        ].join("\n"),
        "preview/state-order.svg": validSvg,
        "preview/slide-01.png": VALID_PNG_A,
        "preview/bad.svg": unsafeSvg,
        "preview/oversize.png": oversizePng,
      });
      const cidStr = bundleCid.toString();

      expect(buildPreviewSnapshotUrl(cidStr, "state-order")).toBe(
        `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
      );
      expect(
        buildPreviewSnapshotUrl(
          cidStr,
          "state-order",
          "http://127.0.0.1:41234/",
        ),
      ).toBe(
        `http://127.0.0.1:41234${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
      );
      expect(
        buildPreviewSnapshotUrl(
          cidStr,
          "state-order",
          "http://127.0.0.1:41234",
        ),
      ).toBe(
        `http://127.0.0.1:41234${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
      );

      const server = createServer((req, res) => {
        void handlePreviewSnapshotRequest(req, res, {
          registry,
          resolveCid: (targetCid, opts) =>
            store.block.get(targetCid.toV1().toString(), opts),
          limits: {
            previewSnapshotRasterBytes: 256,
          },
        }).then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404).end("not-handled");
          }
        });
      });

      await new Promise<void>((accept) => {
        server.listen(0, "127.0.0.1", () => {
          accept();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected numeric listening port.");
      }
      const serverPort = address.port;

      try {
        const loopbackHeaders = { host: `127.0.0.1:${String(serverPort)}` };
        const unrelated = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: "/not-a-preview",
          headers: loopbackHeaders,
        });
        expect(unrelated.status).toBe(404);
        expect(unrelated.body.toString()).toBe("not-handled");

        // TC-05.1: Unauthorized CID -> 403
        const unauth = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
          headers: loopbackHeaders,
        });
        expect(unauth.status).toBe(403);
        assertPreviewErrorHeaders(unauth.headers);

        // Authorize scope
        registry.authorize("scope-1", cidStr);

        // Non-loopback Host -> 403
        const badHost = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
          headers: { host: "evil.example" },
        });
        expect(badHost.status).toBe(403);
        assertPreviewErrorHeaders(badHost.headers);

        // TC-05.2: Authorized SVG GET -> 200 with SVG CSP & headers
        const svgGet = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
          headers: loopbackHeaders,
        });
        expect(svgGet.status).toBe(200);
        expect(svgGet.body.toString("utf8")).toBe(validSvg);
        expect(svgGet.headers["content-type"]).toBe(
          "image/svg+xml; charset=utf-8",
        );
        expect(svgGet.headers["x-content-type-options"]).toBe("nosniff");
        expect(svgGet.headers["content-security-policy"]).toBe(
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
        expect(svgGet.headers["cache-control"]).toBe(
          "private, max-age=31536000, immutable",
        );
        expect(svgGet.headers["referrer-policy"]).toBe("no-referrer");
        expect(svgGet.headers["cross-origin-resource-policy"]).toBe(
          "cross-origin",
        );
        expect(svgGet.headers["access-control-allow-origin"]).toBe("*");
        const svgEtag = svgGet.headers.etag as string;
        expect(svgEtag).toBe(`"${cidStr}:state-order"`);

        // If-None-Match -> 304 with empty body
        const svg304 = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
          headers: { ...loopbackHeaders, "if-none-match": svgEtag },
        });
        expect(svg304.status).toBe(304);
        expect(svg304.body.byteLength).toBe(0);
        expect(svg304.headers.etag).toBe(svgEtag);
        expect(svg304.headers["content-security-policy"]).toBe(
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );

        // HEAD -> 200 with headers and empty body
        const svgHead = await sendRawHttp({
          port: serverPort,
          method: "HEAD",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
          headers: loopbackHeaders,
        });
        expect(svgHead.status).toBe(200);
        expect(svgHead.body.byteLength).toBe(0);
        expect(svgHead.headers["content-type"]).toBe(
          "image/svg+xml; charset=utf-8",
        );

        // OPTIONS -> 204
        const svgOptions = await sendRawHttp({
          port: serverPort,
          method: "OPTIONS",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
          headers: loopbackHeaders,
        });
        expect(svgOptions.status).toBe(204);
        expect(svgOptions.headers["access-control-allow-methods"]).toBe(
          "GET, HEAD, OPTIONS",
        );

        // Unsupported method -> 405
        const postRes = await sendRawHttp({
          port: serverPort,
          method: "POST",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
          headers: loopbackHeaders,
        });
        expect(postRes.status).toBe(405);
        assertPreviewErrorHeaders(postRes.headers);

        // PNG snapshot -> 200 with strict sandbox CSP (no unsafe-inline)
        const pngGet = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/slide-01`,
          headers: loopbackHeaders,
        });
        expect(pngGet.status).toBe(200);
        expect(new Uint8Array(pngGet.body)).toEqual(VALID_PNG_A);
        expect(pngGet.headers["content-type"]).toBe("image/png");
        expect(pngGet.headers["content-security-policy"]).toBe(
          "default-src 'none'; sandbox",
        );

        // TC-05.3: Invalid / path-traversal snapshotId and malformed CIDs -> 400
        for (const badId of [
          "../secret",
          "%2e%2e%2fsecret",
          "Upper_Case",
          "bad%00id",
          "%E0%A4%A",
          "a".repeat(65),
          "",
        ]) {
          const invalidRes = await sendRawHttp({
            port: serverPort,
            method: "GET",
            path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/${badId}`,
            headers: loopbackHeaders,
          });
          expect(invalidRes.status).toBe(400);
          assertPreviewErrorHeaders(invalidRes.headers);
        }
        for (const badPath of [
          `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}not-a-valid-cid/state-order`,
          `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}bad%2Fcid/state-order`,
          `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}%E0%A4%A/state-order`,
          `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}%01/state-order`,
          `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}`,
        ]) {
          const invalidCidRes = await sendRawHttp({
            port: serverPort,
            method: "GET",
            path: badPath,
            headers: loopbackHeaders,
          });
          expect(invalidCidRes.status).toBe(400);
          assertPreviewErrorHeaders(invalidCidRes.headers);
        }

        // Missing snapshotId -> 404
        const missingRes = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/missing-view`,
          headers: loopbackHeaders,
        });
        expect(missingRes.status).toBe(404);
        assertPreviewErrorHeaders(missingRes.headers);

        // Oversize snapshot -> 413
        const oversizeRes = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/oversize`,
          headers: loopbackHeaders,
        });
        expect(oversizeRes.status).toBe(413);
        assertPreviewErrorHeaders(oversizeRes.headers);

        // Invalid SVG snapshot -> 422
        const badSvgRes = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/bad-svg`,
          headers: loopbackHeaders,
        });
        expect(badSvgRes.status).toBe(422);
        assertPreviewErrorHeaders(badSvgRes.headers);

        const unavailable = CID.createV1(
          bundleCid.code,
          await sha256.digest(UTF8.encode("unavailable-snapshot")),
        ).toString();
        registry.authorize("scope-1", unavailable);
        const offline = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${unavailable}/state-order`,
          headers: loopbackHeaders,
        });
        expect(offline.status).toBe(503);
        expect(JSON.parse(offline.body.toString())).toMatchObject({
          code: "CONTENT_UNAVAILABLE",
        });
        assertPreviewErrorHeaders(offline.headers);

        // Revoke scope -> 403 again
        registry.revokeScope("scope-1");
        const revokedRes = await sendRawHttp({
          port: serverPort,
          method: "GET",
          path: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${cidStr}/state-order`,
          headers: loopbackHeaders,
        });
        expect(revokedRes.status).toBe(403);
        assertPreviewErrorHeaders(revokedRes.headers);
      } finally {
        await new Promise<void>((accept) => {
          server.close(() => {
            accept();
          });
        });
        await store.close().catch(() => {});
      }
    });

    it("protects snapshots[*].path from .bundle-ignore exclusions and degrades safely on broken preview manifest (TC-06.1)", async () => {
      const dir = await makeTempDir("authoring-snapshot-protect-");
      const validSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100"/></svg>`;
      const manifest = {
        title: "Slides & Diagrams",
        description: "",
        entry: "doc.json",
        type: ".bundle-type.yaml",
        preview: ".bundle-preview.yaml",
      };

      await mkdir(join(dir, "preview", "slides"), { recursive: true });
      await mkdir(join(dir, "preview", "diagrams"), { recursive: true });
      await writeFile(
        join(dir, ".bundle.yaml"),
        [
          "title: Slides & Diagrams",
          "entry: doc.json",
          "type: .bundle-type.yaml",
          "preview: .bundle-preview.yaml",
        ].join("\n"),
      );
      await writeFile(
        join(dir, ".bundle-type.yaml"),
        "contentType: application/json\n",
      );
      await writeFile(join(dir, "doc.json"), JSON.stringify({ ok: true }));
      await writeFile(
        join(dir, ".bundle-preview.yaml"),
        [
          "title: Slides & Diagrams",
          "thumbnail:",
          "  path: preview/thumb.png",
          "snapshots:",
          "  - id: slide-01",
          "    path: preview/slides/01.webp",
          "  - id: state-diagram",
          "    path: preview/diagrams/state.svg",
        ].join("\n"),
      );
      await writeFile(join(dir, "preview", "thumb.png"), VALID_PNG_A);
      await writeFile(join(dir, "preview", "slides", "01.webp"), VALID_WEBP);
      await writeFile(join(dir, "preview", "diagrams", "state.svg"), validSvg);

      const tree = await filesystemTree(dir);
      const protectedPaths = await deriveProtectedPreviewPaths(tree, manifest);
      expect(protectedPaths).toEqual([
        ".bundle-preview.yaml",
        "preview/thumb.png",
        "preview/slides/01.webp",
        "preview/diagrams/state.svg",
      ]);

      // Ignoring preview/** must be rejected by selectedTree
      await writeFile(join(dir, ".bundle-ignore"), "preview/**\n");
      await expect(selectedTree(dir, undefined, undefined, {})).rejects.toThrow(
        /Required bundle file is excluded/,
      );

      // Ignoring *.svg must also be rejected because preview/diagrams/state.svg is protected
      await writeFile(join(dir, ".bundle-ignore"), "*.svg\n");
      await expect(selectedTree(dir, undefined, undefined, {})).rejects.toThrow(
        /Required bundle file is excluded: preview\/diagrams\/state\.svg/,
      );

      // Corrupted preview manifest degrades safely without throwing
      await writeFile(join(dir, ".bundle-preview.yaml"), ":\n  - [broken");
      const fallbackPaths = await deriveProtectedPreviewPaths(tree, manifest);
      expect(fallbackPaths).toEqual([".bundle-preview.yaml"]);
    });

    it("projects cardPreview.snapshots in system-console-fs, authorizes bundleCid, and reads zero snapshot bytes (TC-06.2)", async () => {
      const dir = await makeTempDir("console-fs-snapshots-");
      const store = new IpfsStore({ dataDir: dir });
      const previewRegistry = new PreviewThumbnailRegistry();
      const scopeId = "console:snapshots-scope";

      const validSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800"><rect width="1200" height="800"/></svg>`;

      const snapSvg = await putRaw(store, validSvg);
      const snapWebp = await putRaw(store, VALID_WEBP);

      const snapshotsBundleCid = await putUnixfsFiles(store, {
        ".bundle.yaml": [
          "title: Order Domain UML",
          "entry: doc.json",
          "type: .bundle-type.yaml",
          "preview: .bundle-preview.yaml",
        ].join("\n"),
        ".bundle-type.yaml": "contentType: application/json\n",
        "doc.json": JSON.stringify({ ok: true }),
        ".bundle-preview.yaml": [
          "title: Order Domain UML",
          "description: State and sequence views",
          "layout: large",
          "snapshots:",
          "  - id: state-order",
          "    title: Order State Machine",
          "    path: preview/state-order.svg",
          "    alt: Order state flow",
          "    width: 1200",
          "    height: 800",
          "  - id: seq-payment",
          "    title: Payment Sequence",
          "    path: preview/seq-payment.webp",
          "    width: 1440",
          "    height: 900",
        ].join("\n"),
        "preview/state-order.svg": validSvg,
        "preview/seq-payment.webp": VALID_WEBP,
      });

      const rootDir = await encodeUnixfsDirectory([
        { Name: "order-uml", Hash: snapshotsBundleCid, Tsize: 100 },
      ]);
      await store.put(rootDir.cid, rootDir.bytes);

      const snapshotBlockCids = new Set([
        snapSvg.cid.toV1().toString(),
        snapWebp.cid.toV1().toString(),
      ]);
      let snapshotBlockReads = 0;
      const originalBlockGet = store.block.get.bind(store.block);
      const countingStore = Object.create(store) as IpfsStore;
      Object.defineProperty(countingStore, "block", {
        value: {
          ...store.block,
          get: async (cid: string, opts?: { signal?: AbortSignal }) => {
            if (snapshotBlockCids.has(cid)) {
              snapshotBlockReads += 1;
            }
            return originalBlockGet(cid, opts);
          },
        },
      });

      try {
        const lsRes = await listV7ConsoleFs({
          store: countingStore,
          fsRootCid: rootDir.cid,
          path: "",
          limit: 50,
          skipRootFiles: new Set(),
          source: "cache",
          previewContext: {
            previewRegistry,
            scopeId,
          },
        });

        const entry = lsRes.entries.find((e) => e.name === "order-uml");
        expect(entry?.cardPreview).toEqual({
          title: "Order Domain UML",
          description: "State and sequence views",
          layout: "large",
          thumbnail: null,
          snapshots: [
            {
              id: "state-order",
              title: "Order State Machine",
              alt: "Order state flow",
              width: 1200,
              height: 800,
              mimeType: "image/svg+xml",
              url: `/ui/preview/snapshot/${snapshotsBundleCid.toString()}/state-order`,
            },
            {
              id: "seq-payment",
              title: "Payment Sequence",
              alt: "Payment Sequence",
              width: 1440,
              height: 900,
              mimeType: "image/webp",
              url: `/ui/preview/snapshot/${snapshotsBundleCid.toString()}/seq-payment`,
            },
          ],
          source: "preview-file",
          degradedReason: null,
        });

        // Scope authorization must succeed even when thumbnail is null and only snapshots exist
        expect(
          previewRegistry.isAuthorized(snapshotsBundleCid.toString()),
        ).toBe(true);
        // Zero snapshot content blocks read during list projection
        expect(snapshotBlockReads).toBe(0);
      } finally {
        await store.close().catch(() => {});
      }
    });

    it("covers preview thumbnail/snapshot handler edge cases (array If-None-Match, undefined url/method, unmapped ContentBundleError, non-Error throws, client disconnect, post-headers error)", async () => {
      const storeDir = await makeTempDir("preview-edge-");
      const store = new IpfsStore({ dataDir: storeDir });
      try {
        const schema = await encodeSchema({
          contentType: "application/json",
        });
        await store.put(schema.cid, schema.bytes);
        const manifestText = [
          "title: Edge Preview",
          "entry: data.json",
          "type: .bundle-type.yaml",
          "preview: .bundle-preview.yaml",
          "",
        ].join("\n");
        const previewYaml = [
          "thumbnail:",
          "  path: thumb.png",
          "snapshots:",
          "  - id: snap-1",
          "    path: snap.png",
          "    title: Snap 1",
          "",
        ].join("\n");
        const rootCid = await putUnixfsFiles(store, {
          ".bundle.yaml": manifestText,
          ".bundle-type.yaml": schema.bytes,
          ".bundle-preview.yaml": previewYaml,
          "data.json": "{}",
          "thumb.png": VALID_PNG_A,
          "snap.png": VALID_PNG_B,
        });
        const bundleCid = rootCid.toString();

        const registry = new PreviewThumbnailRegistry();
        registry.authorize("edge-scope", bundleCid);

        const makeFakeRes = (opts?: {
          headersSent?: boolean;
          writableEnded?: boolean;
          throwOnWriteHead?: Error;
        }) => {
          const state = {
            status: 0,
            headers: {} as Record<string, string>,
            body: "" as string | Uint8Array,
            headersSent: opts?.headersSent ?? false,
            writableEnded: opts?.writableEnded ?? false,
            endCalls: 0,
          };
          const res = {
            get headersSent() {
              return state.headersSent;
            },
            get writableEnded() {
              return state.writableEnded;
            },
            writeHead(status: number, headers?: Record<string, string>) {
              if (opts?.throwOnWriteHead !== undefined) {
                state.headersSent = true;
                throw opts.throwOnWriteHead;
              }
              state.status = status;
              state.headers = headers ?? {};
              state.headersSent = true;
              return res;
            },
            end(chunk?: string | Uint8Array) {
              state.endCalls += 1;
              if (chunk !== undefined) state.body = chunk;
              state.writableEnded = true;
              return res;
            },
          };
          return { res: res as unknown as ServerResponse, state };
        };

        const makeFakeReq = (init: {
          url?: string | undefined;
          method?: string | undefined;
          headers?: Record<string, string | string[] | undefined>;
        }) => {
          const emitter = new EventEmitter();
          return Object.assign(emitter, {
            url: init.url,
            method: init.method,
            headers: init.headers ?? { host: "127.0.0.1:4321" },
            socket: { localPort: 4321 },
          }) as unknown as IncomingMessage;
        };

        const resolveFromStore = (cid: CID) =>
          store.block.get(cid.toV1().toString());

        // 1. Undefined request.url returns false for both handlers
        expect(
          await handlePreviewThumbnailRequest(
            makeFakeReq({ url: undefined }),
            makeFakeRes().res,
            { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
          ),
        ).toBe(false);
        expect(
          await handlePreviewSnapshotRequest(
            makeFakeReq({ url: undefined }),
            makeFakeRes().res,
            { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
          ),
        ).toBe(false);

        // 2. Undefined request.method defaults to GET and array If-None-Match triggers 304
        const thumb304 = makeFakeRes();
        await handlePreviewThumbnailRequest(
          makeFakeReq({
            url: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${bundleCid}`,
            method: undefined,
            headers: {
              host: "127.0.0.1:4321",
              "if-none-match": [`"other"`, `W/"${bundleCid}"`],
            },
          }),
          thumb304.res,
          { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
        );
        expect(thumb304.state.status).toBe(304);

        const snap304 = makeFakeRes();
        await handlePreviewSnapshotRequest(
          makeFakeReq({
            url: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${bundleCid}/snap-1`,
            method: undefined,
            headers: {
              host: "127.0.0.1:4321",
              "if-none-match": [`"${bundleCid}:snap-1"`],
            },
          }),
          snap304.res,
          { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
        );
        expect(snap304.state.status).toBe(304);

        // 3. Unmapped ContentBundleError code -> 400; Error -> 503 with message; non-Error -> 503 fallback
        const unmappedErr = new ContentBundleError(
          "UNKNOWN_CUSTOM_CODE" as never,
          "unmapped detail",
        );
        for (const [errVal, expectedStatus, expectedSubstr] of [
          [unmappedErr, 400, "unmapped detail"],
          [new Error("store offline"), 503, "store offline"],
          ["raw-string-throw", 503, "Cannot read bundle preview"],
        ] as const) {
          let thrownOnce = false;
          const makePreHeaderThrowRes = () => {
            const state = {
              status: 0,
              body: "" as string | Uint8Array,
              headersSent: false,
              writableEnded: false,
            };
            const res = {
              get headersSent() {
                return state.headersSent;
              },
              get writableEnded() {
                return state.writableEnded;
              },
              writeHead(status: number) {
                if (!thrownOnce) {
                  thrownOnce = true;
                  // eslint-disable-next-line @typescript-eslint/only-throw-error -- Intentionally tests non-Error throw mapping.
                  throw errVal;
                }
                state.status = status;
                state.headersSent = true;
                return res;
              },
              end(chunk?: string | Uint8Array) {
                if (chunk !== undefined) state.body = chunk;
                state.writableEnded = true;
                return res;
              },
            };
            return { res: res as unknown as ServerResponse, state };
          };

          const tRes = makePreHeaderThrowRes();
          await handlePreviewThumbnailRequest(
            makeFakeReq({
              url: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${bundleCid}`,
              method: "GET",
            }),
            tRes.res,
            { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
          );
          expect(tRes.state.status).toBe(expectedStatus);
          expect(String(tRes.state.body)).toContain(expectedSubstr);

          thrownOnce = false;
          const sRes = makePreHeaderThrowRes();
          await handlePreviewSnapshotRequest(
            makeFakeReq({
              url: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${bundleCid}/snap-1`,
              method: "GET",
            }),
            sRes.res,
            { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
          );
          expect(sRes.state.status).toBe(expectedStatus);
          expect(String(sRes.state.body)).toContain(expectedSubstr);
        }

        // 4. Client disconnect before writableEnded aborts signal in both handlers
        const thumbDiscReq = makeFakeReq({
          url: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${bundleCid}`,
          method: "GET",
        });
        const thumbDiscRes = makeFakeRes();
        await handlePreviewThumbnailRequest(thumbDiscReq, thumbDiscRes.res, {
          registry,
          resolveCid: async (cid) => {
            (thumbDiscReq as unknown as EventEmitter).emit("close");
            return resolveFromStore(cid);
          },
          getPort: () => 4321,
        });
        expect(thumbDiscRes.state.status).toBe(503);
        expect(String(thumbDiscRes.state.body)).toContain("ABORTED");

        const snapDiscReq = makeFakeReq({
          url: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${bundleCid}/snap-1`,
          method: "GET",
        });
        const snapDiscRes = makeFakeRes();
        await handlePreviewSnapshotRequest(snapDiscReq, snapDiscRes.res, {
          registry,
          resolveCid: async (cid) => {
            (snapDiscReq as unknown as EventEmitter).emit("close");
            return resolveFromStore(cid);
          },
          getPort: () => 4321,
        });
        expect(snapDiscRes.state.status).toBe(503);
        expect(String(snapDiscRes.state.body)).toContain("ABORTED");

        // 5. Error thrown after headersSent ends open response (and skips if already ended)
        const thumbPostHeadersOpen = makeFakeRes({
          throwOnWriteHead: new Error("socket write failed"),
        });
        await handlePreviewThumbnailRequest(
          makeFakeReq({
            url: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${bundleCid}`,
            method: "GET",
          }),
          thumbPostHeadersOpen.res,
          { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
        );
        expect(thumbPostHeadersOpen.state.endCalls).toBe(1);

        const snapPostHeadersOpen = makeFakeRes({
          throwOnWriteHead: new Error("socket write failed"),
        });
        await handlePreviewSnapshotRequest(
          makeFakeReq({
            url: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${bundleCid}/snap-1`,
            method: "GET",
          }),
          snapPostHeadersOpen.res,
          { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
        );
        expect(snapPostHeadersOpen.state.endCalls).toBe(1);

        const thumbPostHeadersEnded = makeFakeRes({
          writableEnded: true,
          throwOnWriteHead: new Error("already ended"),
        });
        await handlePreviewThumbnailRequest(
          makeFakeReq({
            url: `${PREVIEW_THUMBNAIL_ROUTE_PREFIX}${bundleCid}`,
            method: "GET",
          }),
          thumbPostHeadersEnded.res,
          { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
        );
        expect(thumbPostHeadersEnded.state.endCalls).toBe(0);

        const snapPostHeadersEnded = makeFakeRes({
          writableEnded: true,
          throwOnWriteHead: new Error("already ended"),
        });
        await handlePreviewSnapshotRequest(
          makeFakeReq({
            url: `${PREVIEW_SNAPSHOT_ROUTE_PREFIX}${bundleCid}/snap-1`,
            method: "GET",
          }),
          snapPostHeadersEnded.res,
          { registry, resolveCid: resolveFromStore, getPort: () => 4321 },
        );
        expect(snapPostHeadersEnded.state.endCalls).toBe(0);
      } finally {
        await store.close().catch(() => {});
      }
    });
  },
);
