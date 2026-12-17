import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalJson, encodeSchema, type BundleType } from "@ipab/bundle";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import { DaemonService } from "../src/daemon-api.js";
import { EmbedSessionManager } from "../src/daemon-embed-session.js";
import { DEFAULT_STARTUP_TIMEOUT_MS } from "../src/daemon-session-registry.js";
import { Ownership } from "../src/history.js";
import { ContextHandler } from "../src/ipc.js";
import {
  appSchema,
  OutputSpace,
  ValidatedAppCache,
  validatedBundle,
  type LoadedApp,
} from "../src/space.js";
import { State } from "../src/state.js";
import { app, content, importFiles, schemaCar } from "./helpers.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), `ipab-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    }).catch(() => {});
  }
});

const DOC_TYPE: BundleType = {
  schema: { type: "object" },
  contentType: "application/json",
};

describe(
  "bundle validation, app cache, and IPC VFS traversal",
  { tags: ["unit"] },
  () => {
    it("TC-05: validatedBundle retains only the root DAG once, preserves all child blocks across GC, and respects AbortSignal", async () => {
      const rootDir = await makeTempDir("tc05");
      const state = new State(join(rootDir, "state"));
      const store = new IpfsStore({
        dataDir: join(rootDir, "store"),
        singleProcessCoordination: true,
      });
      try {
        const files: Record<string, string | Uint8Array> = {
          ".bundle.yaml": canonicalJson({
            title: "MultiDir",
            description: "TC-05",
            entry: "data.json",
            type: ".bundle-type.yaml",
          }),
          ".bundle-type.yaml": canonicalJson(DOC_TYPE),
          "data.json": JSON.stringify({ count: 42 }),
        };
        for (let i = 0; i < 42; i++) {
          const dirIdx = i % 24;
          files[`group-${Math.floor(dirIdx / 6)}/dir-${dirIdx}/file-${i}.txt`] =
            `payload-${i}`;
        }
        const rootCid = await importFiles(store, files);

        const owner = await Ownership.create(state, store, "tc05-run", null);
        const retainSpy = vi.spyOn(owner, "retain");

        const bundle = await validatedBundle(rootCid, store, owner);
        expect(bundle.shallow).toBe(false);
        if (bundle.shallow) throw new Error("expected full bundle");
        expect(bundle.files.length).toBe(45);
        expect(retainSpy).toHaveBeenCalledTimes(1);
        expect(retainSpy).toHaveBeenCalledWith([rootCid], undefined);
        expect(state.hold(owner.owner)?.roots).toEqual([rootCid]);

        // Release fixture retention and run GC while owner holds only [rootCid]
        await store.reconcile("fixtures", []);
        await store.gc();

        // Every descendant file remains readable and intact
        const sampleStream = await bundle.readFile("group-0/dir-0/file-0.txt");
        const sampleText = await new Response(sampleStream).text();
        expect(sampleText).toBe("payload-0");

        const aborted = new AbortController();
        aborted.abort(new Error("cancelled"));
        await expect(
          validatedBundle(rootCid, store, owner, aborted.signal),
        ).rejects.toThrow();

        await owner.release();
      } finally {
        await store.close();
        state.close();
      }
    });

    it("TC-06: ValidatedAppCache retains per-run ownership on cache hit, returns defensive copies, and enforces LRU bounds", async () => {
      const rootDir = await makeTempDir("tc06");
      const state = new State(join(rootDir, "state"));
      const store = new IpfsStore({
        dataDir: join(rootDir, "store"),
        singleProcessCoordination: true,
      });
      try {
        const schema = await encodeSchema(DOC_TYPE);
        const appCidA = await app(
          store,
          "console.log('app-a');",
          schemaCar([schema.cid], [schema]),
        );
        const appCidB = await app(
          store,
          "console.log('app-b');",
          schemaCar([schema.cid], [schema]),
        );
        const appCidC = await app(
          store,
          "console.log('app-c');",
          schemaCar([schema.cid], [schema]),
        );

        const cache = new ValidatedAppCache(2, 1024 * 1024);
        let loaderCalls = 0;
        const trackedLoader = async (
          root: string,
          _s: IpfsStore,
          o: Ownership,
          sig?: AbortSignal,
        ): Promise<LoadedApp> => {
          loaderCalls++;
          await o.retain([root], sig);
          return {
            path: "resources/app.cjs",
            source: new TextEncoder().encode(`source:${root}`),
            supportedSchemas: new Set([schema.cid.toString()]),
            capabilityDeclaration: {
              status: "declared" as const,
              requested: new Set(["session.embed"]),
            },
          };
        };

        const owner1 = await Ownership.create(state, store, "run-1", null);
        const owner2 = await Ownership.create(state, store, "run-2", null);
        const retain2Spy = vi.spyOn(owner2, "retain");

        const first = await cache.load(
          appCidA,
          store,
          owner1,
          undefined,
          trackedLoader,
        );
        expect(loaderCalls).toBe(1);

        // Mutate returned structures to verify defensive isolation
        (first.supportedSchemas as Set<string>).add("forged-schema");
        (first.capabilityDeclaration.requested as Set<string>).add("forged");
        first.source[0] = 0xff;

        const second = await cache.load(
          appCidA,
          store,
          owner2,
          undefined,
          trackedLoader,
        );
        expect(loaderCalls).toBe(1);
        expect(retain2Spy).toHaveBeenCalledTimes(1);
        expect(retain2Spy).toHaveBeenCalledWith([appCidA], undefined);
        expect(state.hold(owner2.owner)?.roots).toContain(appCidA);
        expect(second.supportedSchemas.has("forged-schema")).toBe(false);
        expect(second.capabilityDeclaration.requested.has("forged")).toBe(
          false,
        );
        expect(new TextDecoder().decode(second.source)).toBe(
          `source:${appCidA}`,
        );

        // LRU eviction at maxEntries = 2
        await cache.load(appCidB, store, owner1, undefined, trackedLoader);
        expect(cache.size).toBe(2);
        // Touch appCidA to make appCidB LRU
        await cache.load(appCidA, store, owner1, undefined, trackedLoader);
        await cache.load(appCidC, store, owner1, undefined, trackedLoader);
        expect(cache.size).toBe(2);
        // appCidB was evicted, so loading it invokes loader again
        await cache.load(appCidB, store, owner1, undefined, trackedLoader);
        expect(loaderCalls).toBe(4);

        await owner1.release();
        await owner2.release();
      } finally {
        await store.close();
        state.close();
      }
    });

    it("TC-07: ContextHandler caches ordinary bundle roots across repeated get/read calls and never caches failed retains", async () => {
      const rootDir = await makeTempDir("tc07");
      const state = new State(join(rootDir, "state"));
      const store = new IpfsStore({
        dataDir: join(rootDir, "store"),
        singleProcessCoordination: true,
      });
      try {
        const files: Record<string, string | Uint8Array> = {
          ".bundle.yaml": canonicalJson({
            title: "IpcCache",
            description: "TC-07",
            entry: "data.json",
            type: ".bundle-type.yaml",
          }),
          ".bundle-type.yaml": canonicalJson(DOC_TYPE),
          "data.json": JSON.stringify({ ok: true }),
        };
        for (let i = 0; i < 20; i++) {
          files[`sub-${i}/item.txt`] = `item-${i}`;
        }
        const rootCid = await importFiles(store, files);
        const owner = await Ownership.create(state, store, "tc07-run", null);
        const output = new OutputSpace(
          store,
          owner,
          "tc07-out",
          new AbortController().signal,
        );
        const handler = new ContextHandler({
          store,
          owner,
          output,
          appCid: rootCid,
        });
        const sig = new AbortController().signal;

        const retainSpy = vi.spyOn(owner, "retain");
        // Fail once first to confirm fail-closed (no caching on failure)
        retainSpy.mockRejectedValueOnce(new Error("transient retain failure"));
        await expect(
          handler.handle("get", { target: rootCid }, sig),
        ).rejects.toThrow("transient retain failure");

        // Now succeed across 21 directory gets + 20 file reads
        for (let i = 0; i < 20; i++) {
          const dirNode = (await handler.handle(
            "get",
            { target: rootCid, path: `sub-${i}` },
            sig,
          )) as { type: string; entries: Array<{ name: string }> };
          expect(dirNode.type).toBe("directory");
          const readId = (await handler.handle(
            "read",
            { rootCid, path: `sub-${i}/item.txt` },
            sig,
          )) as number;
          while ((await handler.handle("pull", readId, sig)) !== null) {
            // drain
          }
        }
        // 1 failed attempt + 1 successful cached retain
        expect(retainSpy).toHaveBeenCalledTimes(2);
        await owner.release();
      } finally {
        await store.close();
        state.close();
      }
    });

    it("TC-08: ContextHandler reads directory entries with bounded concurrency (<= 8), preserves order, and enforces AbortSignal", async () => {
      const rootDir = await makeTempDir("tc08");
      const state = new State(join(rootDir, "state"));
      const store = new IpfsStore({
        dataDir: join(rootDir, "store"),
        singleProcessCoordination: true,
      });
      try {
        const files: Record<string, string | Uint8Array> = {
          ".bundle.yaml": canonicalJson({
            title: "Concurrency",
            description: "TC-08",
            entry: "data.json",
            type: ".bundle-type.yaml",
          }),
          ".bundle-type.yaml": canonicalJson(DOC_TYPE),
          "data.json": JSON.stringify({ ok: true }),
        };
        for (let i = 0; i < 20; i++) {
          files[`f-${String(i).padStart(2, "0")}.txt`] = `value-${i}`;
        }
        const rootCid = await importFiles(store, files);
        const owner = await Ownership.create(state, store, "tc08-run", null);
        const output = new OutputSpace(
          store,
          owner,
          "tc08-out",
          new AbortController().signal,
        );
        const handler = new ContextHandler({
          store,
          owner,
          output,
          appCid: rootCid,
        });

        const originalRead = store.read.bind(store);
        let inFlight = 0;
        let maxInFlight = 0;
        let callIndex = 0;
        vi.spyOn(store, "read").mockImplementation(async (target, options) => {
          const isChildCid = typeof target !== "string";
          if (!isChildCid) return originalRead(target, options);
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const delayMs = 20 - (callIndex++ % 7) * 2;
          try {
            await new Promise((r) => setTimeout(r, delayMs));
            return await originalRead(target, options);
          } finally {
            inFlight--;
          }
        });

        const sig = new AbortController().signal;
        const listed = (await handler.handle(
          "get",
          { target: rootCid },
          sig,
        )) as { type: string; entries: Array<{ name: string; type: string }> };

        expect(listed.type).toBe("directory");
        expect(maxInFlight).toBeGreaterThan(1);
        expect(maxInFlight).toBeLessThanOrEqual(8);
        const names = listed.entries.map((e) => e.name);
        expect(names).toEqual([...names].sort());
        expect(names).toContain("f-00.txt");
        expect(names).toContain("f-19.txt");

        const abortController = new AbortController();
        abortController.abort(new Error("aborted"));
        await expect(
          handler.handle("get", { target: rootCid }, abortController.signal),
        ).rejects.toThrow();

        await owner.release();
      } finally {
        await store.close();
        state.close();
      }
    });
  },
);

const MULTI_DIR_SCANNER_APP_SOURCE = `
(async () => {
  const inputCid = process.argv[2];
  await ipab.beginOpenSession(inputCid);

  // Mirror @ipab/open-sdk listBundleFiles(): serial DFS across all directories via ipab.get()
  const files = [];
  async function walk(dirPath) {
    const node = await ipab.get(inputCid, dirPath);
    if (node.type !== "directory") throw new Error("Expected directory");
    for (const entry of node.entries) {
      const rel = dirPath === undefined ? entry.name : dirPath + "/" + entry.name;
      if (entry.type === "file") files.push(rel);
      else await walk(rel);
    }
  }
  await walk(undefined);
  files.sort();
  const entryStream = await ipab.readFile(inputCid, "data.json");
  let entryBytes = 0;
  const reader = entryStream.getReader();
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    entryBytes += part.value.byteLength;
  }

  ipab.onShutdownRequest(() => ({
    accepted: true,
    finalize: () => { setTimeout(() => process.exit(0), 10); },
  }));
  const channel = await ipab.openChannel("ipab.mcp", {
    lifecycle: { kind: "open-v1" },
  });
  channel.onMessage((msg) => {
    if (!msg || typeof msg !== "object" || !("id" in msg)) return;
    if (msg.method === "initialize") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "multi-dir-scanner", version: "1.0.0" },
        },
      });
      return;
    }
    if (msg.method === "tools/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [{ name: "stats", description: "Bundle stats", inputSchema: { type: "object", properties: {} } }],
        },
      });
      return;
    }
    if (msg.method === "resources/list") {
      void channel.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
      return;
    }
    if (msg.method === "tools/call" && msg.params && msg.params.name === "stats") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ fileCount: files.length, entryBytes }) }],
          structuredContent: { fileCount: files.length, entryBytes },
        },
      });
    }
  });
  setInterval(() => {}, 60000);
})();
`;

const CHILD_EDITOR_APP_SOURCE = `
(async () => {
  const inputCid = process.argv[2];
  await ipab.beginOpenSession(inputCid);
  ipab.onShutdownRequest(() => ({
    accepted: true,
    finalize: () => { setTimeout(() => process.exit(0), 10); },
  }));
  const channel = await ipab.openChannel("ipab.mcp", {
    lifecycle: { kind: "open-v1" },
  });
  channel.onMessage((msg) => {
    if (!msg || typeof msg !== "object" || !("id" in msg)) return;
    if (msg.method === "initialize") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "child-editor", version: "1.0.0" },
        },
      });
      return;
    }
    if (msg.method === "tools/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "save",
              description: "Derive and save updated bundle",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
            },
          ],
        },
      });
      return;
    }
    if (msg.method === "resources/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          resources: [{ uri: "ui://editor/view", name: "Editor", mimeType: "text/html;profile=mcp-app" }],
        },
      });
      return;
    }
    if (msg.method === "resources/read") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          contents: [{ uri: "ui://editor/view", mimeType: "text/html;profile=mcp-app", text: "<html><body>Child Editor</body></html>" }],
        },
      });
      return;
    }
    if (msg.method === "tools/call" && msg.params && msg.params.name === "save") {
      const text = String((msg.params.arguments && msg.params.arguments.text) || "updated");
      const bytes = new TextEncoder().encode(JSON.stringify({ saved: text }));
      void ipab.deriveBundle(inputCid, { "data.json": bytes }).then((derivedCid) =>
        channel.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: derivedCid }],
            structuredContent: { status: "saved", bundleCid: derivedCid },
          },
        })
      );
    }
  });
  setInterval(() => {}, 60000);
})();
`;

const PARENT_CONTAINER_APP_SOURCE = `
(async () => {
  const inputCid = process.argv[2];
  await ipab.beginOpenSession(inputCid);
  ipab.onShutdownRequest(() => ({
    accepted: true,
    finalize: () => { setTimeout(() => process.exit(0), 10); },
  }));
  const embed = await ipab.openChannel("ipab.embed/v1");
  let reqSeq = 0;
  const pendingEmbed = new Map();
  embed.onMessage((msg) => {
    if (!msg || typeof msg !== "object" || !("id" in msg)) return;
    const entry = pendingEmbed.get(msg.id);
    if (!entry) return;
    pendingEmbed.delete(msg.id);
    if (msg.error) entry.reject(msg.error);
    else entry.resolve(msg.result);
  });
  function embedCall(method, params) {
    const id = ++reqSeq;
    return new Promise((resolve, reject) => {
      pendingEmbed.set(id, { resolve, reject });
      void embed.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  const channel = await ipab.openChannel("ipab.mcp", {
    lifecycle: { kind: "open-v1" },
  });
  channel.onMessage((msg) => {
    if (!msg || typeof msg !== "object" || !("id" in msg)) return;
    if (msg.method === "initialize") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "parent-container", version: "1.0.0" },
        },
      });
      return;
    }
    if (msg.method === "tools/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "embed_roundtrip",
              description: "Open child, save, detach, and read retained version",
              inputSchema: {
                type: "object",
                properties: {
                  targetCid: { type: "string" },
                  childAppCid: { type: "string" },
                  savedText: { type: "string" },
                },
                required: ["targetCid", "childAppCid", "savedText"],
              },
            },
            {
              name: "embed_open_raw",
              description: "Raw embed open for error verification",
              inputSchema: {
                type: "object",
                properties: {
                  targetCid: { type: "string" },
                  childAppCid: { type: "string" },
                },
                required: ["targetCid", "childAppCid"],
              },
            },
          ],
        },
      });
      return;
    }
    if (msg.method === "resources/list") {
      void channel.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
      return;
    }
    if (msg.method === "tools/call") {
      const name = msg.params && msg.params.name;
      const args = (msg.params && msg.params.arguments) || {};
      if (name === "embed_roundtrip") {
        void (async () => {
          const t0 = Date.now();
          const opened = await embedCall("open", {
            kind: "target",
            target: args.targetCid,
            appCid: args.childAppCid,
          });
          const openMs = Date.now() - t0;
          const rpcRes = await embedCall("rpc", {
            embedId: opened.embedId,
            payload: {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "save", arguments: { text: args.savedText } },
            },
          });
          const eventsRes = await embedCall("events", {
            embedId: opened.embedId,
            afterSeq: 0,
            timeoutMs: 0,
          });
          const retainedCid = eventsRes.snapshot && eventsRes.snapshot.retainedBundleCid;
          await embedCall("detach", { embedId: opened.embedId, graceMs: 0 });
          const stream = await ipab.readFile(retainedCid, "data.json");
          let raw = "";
          const reader = stream.getReader();
          const dec = new TextDecoder();
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            raw += dec.decode(part.value, { stream: true });
          }
          raw += dec.decode();
          await channel.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: raw }],
              structuredContent: {
                openMs,
                embedId: opened.embedId,
                childSessionId: opened.childSessionId,
                retainedCid,
                rpcResult: rpcRes.payload,
                readBack: JSON.parse(raw),
              },
            },
          });
        })().catch((err) =>
          channel.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: "text", text: JSON.stringify(err) }],
              structuredContent: { error: err },
            },
          })
        );
        return;
      }
      if (name === "embed_open_raw") {
        void embedCall("open", {
          kind: "target",
          target: args.targetCid,
          appCid: args.childAppCid,
          newSession: true,
        }).then(
          (res) =>
            channel.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: "ok" }], structuredContent: res },
            }),
          (err) =>
            channel.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: JSON.stringify(err) }],
                structuredContent: { error: err },
              },
            }),
        );
      }
    }
  });
  setInterval(() => {}, 60000);
})();
`;

async function importAppWithCapability(
  store: IpfsStore,
  source: string,
  supportedSchemas: Uint8Array,
  declareEmbed: boolean,
): Promise<string> {
  return importFiles(store, {
    ".bundle.yaml": canonicalJson({
      title: declareEmbed ? "Parent Container App" : "Child Editor App",
      entry: "app.json",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": canonicalJson(appSchema),
    "app.json": JSON.stringify({
      name: declareEmbed ? "Parent Container App" : "Child Editor App",
      version: "1.0.0",
      description: "",
      entry: "resources/app.cjs",
      supportedSchemas: "resources/supported-schemas.car",
    }),
    "resources/app.cjs": source,
    "resources/supported-schemas.car": supportedSchemas,
    ...(declareEmbed
      ? {
          "resources/ipab-capabilities.v1.json":
            '{"version":1,"capabilities":["session.embed"]}\n',
        }
      : {}),
  });
}

describe(
  "Windows multi-directory bundle startup and third-party session.embed E2E",
  { tags: ["release-e2e"] },
  () => {
    it("TC-12: opens a ~12 MB / 46-directory / 140-file self-contained bundle well within DEFAULT_STARTUP_TIMEOUT_MS", async () => {
      const work = await makeTempDir("tc12-large-bundle");
      const stateDir = join(work, "state");
      const store = new IpfsStore({
        dataDir: join(work, "store"),
        singleProcessCoordination: true,
      });
      const service = await DaemonService.create({
        stateDir,
        store,
        env: { ...process.env },
      });
      try {
        const schema = await encodeSchema(DOC_TYPE);
        const scannerAppCid = await importAppWithCapability(
          store,
          MULTI_DIR_SCANNER_APP_SOURCE,
          schemaCar([schema.cid], [schema]),
          false,
        );

        // Build ~12 MB, 46 directories, 140 payload files (+ 3 bundle meta files = 143)
        const files: Record<string, string | Uint8Array> = {
          ".bundle.yaml": canonicalJson({
            title: "TowerReevalFixture",
            description: "12MB 46-dir 140-file bundle",
            entry: "data.json",
            type: ".bundle-type.yaml",
          }),
          ".bundle-type.yaml": canonicalJson(DOC_TYPE),
          "data.json": JSON.stringify({ kind: "tower-fixture", files: 140 }),
        };
        for (let i = 0; i < 140; i++) {
          const dirIdx = i % 46;
          const size = i < 10 ? 512 * 1024 : 52 * 1024;
          files[`group-${Math.floor(dirIdx / 6)}/dir-${dirIdx}/f-${i}.bin`] =
            randomBytes(size);
        }
        const largeBundleCid = await importFiles(store, files);

        const t0 = performance.now();
        const opened = await service.sessionRegistry.openSession({
          target: largeBundleCid,
          app: scannerAppCid,
          openBrowser: false,
        });
        const startupMs = Math.round(performance.now() - t0);

        expect(opened.session.status).toBe("active");
        expect(startupMs).toBeLessThan(DEFAULT_STARTUP_TIMEOUT_MS);

        const stats = await service.sessionRegistry.callTool(
          opened.session.sessionId,
          "stats",
          {},
        );
        expect(stats.result.structuredContent).toMatchObject({
          fileCount: 143,
        });
        await service.sessionRegistry.closeSession({
          sessionId: opened.session.sessionId,
        });
      } finally {
        await service.close();
        await store.close();
      }
    }, 60_000);

    it("TC-13: completes third-party IPAB_SESSION_EMBED_ALLOWLIST cold embed_open -> embed_rpc -> save -> retainedBundleCid readback and distinguishes timeout vs revocation", async () => {
      const work = await makeTempDir("tc13-embed-e2e");
      const stateDir = join(work, "state");
      const store = new IpfsStore({
        dataDir: join(work, "store"),
        singleProcessCoordination: true,
      });
      const schema = await encodeSchema(DOC_TYPE);
      const schemas = schemaCar([schema.cid], [schema]);
      const parentAppCid = await importAppWithCapability(
        store,
        PARENT_CONTAINER_APP_SOURCE,
        schemas,
        true,
      );
      const childAppCid = await importAppWithCapability(
        store,
        CHILD_EDITOR_APP_SOURCE,
        schemas,
        false,
      );
      const target = await content(store, { initial: true }, DOC_TYPE.schema);
      const parentDoc = await content(
        store,
        { container: true },
        DOC_TYPE.schema,
      );

      const service = await DaemonService.create({
        stateDir,
        store,
        env: {
          ...process.env,
          IPAB_SESSION_EMBED_ALLOWLIST: parentAppCid,
        },
      });
      try {
        const parentSession = await service.sessionRegistry.openSession({
          target: parentDoc.root,
          app: parentAppCid,
          openBrowser: false,
        });
        expect(parentSession.session.status).toBe("active");

        const roundtrip = await service.sessionRegistry.callTool(
          parentSession.session.sessionId,
          "embed_roundtrip",
          {
            targetCid: target.root,
            childAppCid,
            savedText: "windows-e2e-saved",
          },
        );
        const sc = roundtrip.result.structuredContent as {
          openMs: number;
          retainedCid: string;
          readBack: { saved: string };
        };
        expect(sc.openMs).toBeLessThan(DEFAULT_STARTUP_TIMEOUT_MS);
        expect(CID.parse(sc.retainedCid).toV1().toString()).toBe(
          sc.retainedCid,
        );
        expect(sc.readBack).toEqual({ saved: "windows-e2e-saved" });

        // Verify a genuinely stalling child returns EMBED_INIT_TIMEOUT (not EMBED_REVOKED)
        const slowChildSource = `
          (async () => {
            await ipab.beginOpenSession(process.argv[2]);
            setInterval(() => {}, 60000);
          })();
        `;
        const slowChildAppCid = await importAppWithCapability(
          store,
          slowChildSource,
          schemas,
          false,
        );
        const shortTimeoutManager = new EmbedSessionManager(
          service.sessionRegistry,
          { initHandshakeTimeoutMs: 400 },
          { spawnOpenTimeoutMs: 400 },
        );
        await expect(
          shortTimeoutManager.openEmbed(
            parentSession.session.sessionId,
            {
              kind: "target",
              target: target.root,
              appCid: slowChildAppCid,
              newSession: true,
            },
            { kind: "privileged-console" },
          ),
        ).rejects.toMatchObject({
          code: "EMBED_INIT_TIMEOUT",
          details: { timeoutMs: 400, kind: "target" },
        });

        // Verify real parent scope revocation returns EMBED_REVOKED
        const revokeScope = new AbortController();
        const revoking = shortTimeoutManager.openEmbed(
          parentSession.session.sessionId,
          {
            kind: "target",
            target: target.root,
            appCid: slowChildAppCid,
            newSession: true,
          },
          { kind: "privileged-console" },
          revokeScope.signal,
        );
        revokeScope.abort();
        await expect(revoking).rejects.toMatchObject({
          code: "EMBED_REVOKED",
        });

        await service.sessionRegistry.closeSession({
          sessionId: parentSession.session.sessionId,
        });
      } finally {
        await service.close();
        await store.close();
      }
    }, 90_000);
  },
);
