import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { test, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { encodeDagCbor } from "@silvermoon-work/ipfs-payload/dag-cbor";
import { ContentBlocks } from "../src/dag.js";
import { IpfsStore } from "../src/index.js";
import { Retention } from "../src/retention.js";

// Lazy loading is covered separately in gateway-loading.test.ts;
// pre-warm Helia ESM modules at top-level so test timeouts do not include cold Vite transforms.
await Promise.all([
  import("@helia/http"),
  import("@helia/block-brokers"),
  import("@helia/routers"),
]);

async function bytes(store: IpfsStore, cid: string, signal?: AbortSignal) {
  const node = await store.read(cid, signal ? { signal } : {});
  assert.ok(node.type === "file" || node.type === "raw");
  const parts: Uint8Array[] = [];
  for await (const part of node.content(signal ? { signal } : {}))
    parts.push(part);
  return Buffer.concat(parts);
}

test(
  "retention metadata commits atomically before acquisition and preserves failed acquisition intents",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `atomic-retention-${randomUUID()}`);
    const root = CID.createV1(
      0x55,
      await sha256.digest(Buffer.from("root")),
    ).toString();
    let prepared = 0;
    const retention = new Retention(directory, {
      prepare: () => {
        prepared++;
        assert.deepEqual(
          db.prepare("SELECT roots FROM owners WHERE id='owner'").get()?.roots,
          JSON.stringify([root]),
        );
        assert.equal(
          db.prepare("SELECT count FROM intents WHERE id='owner'").get()?.count,
          1,
        );
        return Promise.reject(new Error("acquisition failed"));
      },
    });
    const db = new DatabaseSync(join(directory, "retention.sqlite"));
    t.onTestFinished(async () => {
      db.close();
      await retention.close();
      await rm(directory, { recursive: true, force: true });
    });
    db.exec(
      "CREATE TRIGGER refuse_intent BEFORE INSERT ON intents BEGIN SELECT RAISE(FAIL,'injected metadata failure'); END",
    );
    await assert.rejects(retention.retain("owner", [root]), {
      code: "retention_unfinished",
    });
    assert.equal(prepared, 0);
    assert.equal(db.prepare("SELECT * FROM owners").all().length, 0);
    assert.equal(db.prepare("SELECT * FROM intents").all().length, 0);
    db.exec("DROP TRIGGER refuse_intent");
    await assert.rejects(retention.retain("owner", [root]), {
      code: "retention_unfinished",
    });
    assert.equal(prepared, 1);
    assert.equal(
      db.prepare("SELECT count FROM intents WHERE id='owner'").get()?.count,
      1,
    );
    assert.equal(
      db.prepare("SELECT phase FROM pins WHERE cid=?").get(root)?.phase,
      "pin-pending",
    );
    await retention.recover("owner", []);
    assert.equal(db.prepare("SELECT * FROM intents").all().length, 0);
  },
);

test(
  "usage counts mixed recursive pin closures once and GC collects only unprotected block bytes",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `usage-${randomUUID()}`);
    const graph = new ContentBlocks();
    let root!: CID;
    for await (const entry of importer(
      [{ path: "nested/file", content: Buffer.alloc(1001, 42) }],
      graph,
      {
        cidVersion: 1,
        rawLeaves: true,
        wrapWithDirectory: true,
        chunker: fixedSize({ chunkSize: 100 }),
      },
    ))
      root = entry.cid;
    const parentBytes = encodeDagCbor({ first: root, repeated: root });
    const parent = CID.createV1(0x71, await sha256.digest(parentBytes));
    await graph.put(parent, parentBytes);
    const pinnedBytes = [...graph.blocks.values()].reduce(
      (sum, block) => sum + block.byteLength,
      0,
    );
    const orphan = Buffer.from("unprotected cache");
    const orphanCid = CID.createV1(0x55, await sha256.digest(orphan));
    const store = new IpfsStore({ dataDir: directory });
    const reopened = new IpfsStore({ dataDir: directory });
    const scope = reopened.scope();
    t.onTestFinished(async () => {
      await scope.close();
      await reopened.close();
      await store.close();
      await graph.close();
      await rm(directory, { recursive: true, force: true });
    });
    for (const [cid, block] of graph.blocks)
      await store.put(CID.parse(cid), block);
    await store.put(orphanCid, orphan);
    await store.pin(parent);
    await store.pin(root);
    await store.pin(root.toV0());
    await writeFile(join(directory, "blocks", ".pending-foreign"), "temporary");
    await writeFile(join(directory, "blocks", "custom-note"), "custom");
    assert.deepEqual(await store.usage(), {
      cachedBytes: pinnedBytes + orphan.length,
      pinnedBytes,
    });
    await store.close();
    assert.deepEqual(await scope.gc(), {
      removedBlocks: 1,
      reclaimedBytes: orphan.length,
    });
    assert.deepEqual(await reopened.usage(), {
      cachedBytes: pinnedBytes,
      pinnedBytes,
    });
    await assert.rejects(
      readFile(join(directory, "blocks", orphanCid.toString())),
      { code: "ENOENT" },
    );
    assert.equal(
      await readFile(join(directory, "blocks", ".pending-foreign"), "utf8"),
      "temporary",
    );
    await reopened.prepare(parent);
    await reopened.unpin(parent);
    assert.deepEqual(await reopened.gc(), {
      removedBlocks: 1,
      reclaimedBytes: parentBytes.length,
    });
    await reopened.unpin(root);
    const remaining = pinnedBytes - parentBytes.length;
    assert.deepEqual(await reopened.gc(), {
      removedBlocks: graph.blocks.size - 1,
      reclaimedBytes: remaining,
    });
    assert.deepEqual(await reopened.usage(), {
      cachedBytes: 0,
      pinnedBytes: 0,
    });
  },
);

test(
  "GC protects owner references, unfinished pins and incomplete imports without treating staged parents as complete DAGs",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `gc-references-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: directory });
    t.onTestFinished(async () => {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    });
    const ownerBytes = Buffer.from("owner");
    const owner = CID.createV1(0x55, await sha256.digest(ownerBytes));
    const childBytes = Buffer.from("late child");
    const child = CID.createV1(0x55, await sha256.digest(childBytes));
    const parentBytes = encodeDagCbor({ child });
    const parent = CID.createV1(0x71, await sha256.digest(parentBytes));
    await store.put(owner, ownerBytes);
    store.registerOwner("other-participant", [owner.toString()]);
    await store.stageBlock("import", parent, parentBytes);
    assert.deepEqual(await store.gc(), { removedBlocks: 0, reclaimedBytes: 0 });
    assert.deepEqual(await store.usage(), {
      cachedBytes: ownerBytes.length + parentBytes.length,
      pinnedBytes: 0,
    });
    await store.discardImport("import");
    assert.deepEqual(await store.gc(), {
      removedBlocks: 1,
      reclaimedBytes: parentBytes.length,
    });
    await store.stageBlock("retry", parent, parentBytes);
    await assert.rejects(store.retain("pending-owner", [parent.toString()]));
    await assert.rejects(store.gc(), { code: "retention_unfinished" });
    assert.deepEqual(
      await readFile(join(directory, "blocks", owner.toString())),
      ownerBytes,
    );
    await store.stageBlock("retry", child, childBytes);
    await store.finishImport("retry", parent, "pending-owner");
    await store.confirmRetained("pending-owner", [parent.toString()]);
    assert.deepEqual(await store.gc(), { removedBlocks: 0, reclaimedBytes: 0 });
    await store.recoverOwner("pending-owner", []);
    await store.reconcile("pending-owner", []);
    assert.deepEqual(await store.gc(), {
      removedBlocks: 2,
      reclaimedBytes: parentBytes.length + childBytes.length,
    });
    assert.deepEqual(await store.usage(), {
      cachedBytes: ownerBytes.length,
      pinnedBytes: ownerBytes.length,
    });
  },
);

test(
  "maintenance verifies fresh local blocks and never fetches a missing protected DAG or deletes before marking succeeds",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `gc-invalid-${randomUUID()}`);
    let fetches = 0;
    const base = new IpfsStore({ dataDir: directory });
    const store = base.withLocalSource({
      block: {
        get: () => {
          fetches++;
          return Promise.reject(new Error("unexpected fetch"));
        },
      },
    });
    t.onTestFinished(async () => {
      await store.close();
      await base.close();
      await rm(directory, { recursive: true, force: true });
    });
    const block = Buffer.from("protected");
    const cid = CID.createV1(0x55, await sha256.digest(block));
    const orphan = Buffer.from("orphan");
    const orphanCid = CID.createV1(0x55, await sha256.digest(orphan));
    await store.put(cid, block);
    await store.put(orphanCid, orphan);
    await store.pin(cid);
    await store.block.get(cid.toString());
    const path = join(directory, "blocks", cid.toString());
    await writeFile(path, "corrupt");
    for (const operation of [() => store.usage(), () => store.gc()])
      await assert.rejects(operation(), { code: "retention_unfinished" });
    await rm(path);
    for (const operation of [() => store.usage(), () => store.gc()])
      await assert.rejects(operation(), { code: "retention_unfinished" });
    assert.equal(fetches, 0);
    assert.deepEqual(
      await readFile(join(directory, "blocks", orphanCid.toString())),
      orphan,
    );
  },
);

test(
  "GC protects in-flight retain safely and succeeds once acquisition completes",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `gc-lock-${randomUUID()}`);
    const block = Buffer.from("concurrent retain");
    const cid = CID.createV1(0x55, await sha256.digest(block));
    let started!: () => void;
    const fetching = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish!: (bytes: Uint8Array) => void;
    const source = new Promise<Uint8Array>((resolve) => {
      finish = resolve;
    });
    const base = new IpfsStore({ dataDir: directory });
    const writer = base.withLocalSource({
      block: {
        get: () => {
          started();
          return source;
        },
      },
    });
    const collector = new IpfsStore({ dataDir: directory });
    t.onTestFinished(async () => {
      finish(block);
      await writer.close();
      await collector.close();
      await base.close();
      await rm(directory, { recursive: true, force: true });
    });
    const retaining = writer.retain("concurrent-owner", [cid.toString()]);
    await fetching;
    // While cid is still being fetched (not yet on disk), durable owner+intent
    // prevents GC from collecting blindly.
    await assert.rejects(collector.gc(), { code: "retention_unfinished" });
    finish(block);
    await retaining;
    assert.deepEqual(await collector.gc(), {
      removedBlocks: 0,
      reclaimedBytes: 0,
    });
    await collector.prepare(cid);
  },
);

test(
  "local retention recovery preserves active owners and removes only abandoned imports before GC",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `local-recovery-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: directory });
    t.onTestFinished(async () => {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    });
    const bytes = Buffer.from("owner block");
    const cid = CID.createV1(0x55, await sha256.digest(bytes));
    await store.put(cid, bytes);
    await store.retain("owner", [cid.toString()]);
    await store.retain("owner", [cid.toString()]);
    await store.confirmRetained("owner", [cid.toString()]);
    await store.confirmRetained("owner", [cid.toString()]);
    await assert.rejects(store.unpin(cid), { code: "retention_unfinished" });
    await store.stageBlock("owner/abandoned", cid, bytes);
    await store.recoverOwner("owner", () => [], { isIdle: () => false });
    assert.deepEqual(await store.gc(), { removedBlocks: 0, reclaimedBytes: 0 });
    await store.recoverOwner("owner", () => [], { isIdle: () => true });
    await store.reconcile("owner", () => []);
    assert.deepEqual(await store.gc(), {
      removedBlocks: 1,
      reclaimedBytes: bytes.length,
    });
    await store.unpin(cid);
    for (const owner of ["", "x".repeat(4097)])
      assert.throws(() => {
        store.registerOwner(owner, []);
      }, /stable retention owner/);

    await store.put(cid, bytes);
    store.registerOwner("corrupt", [cid.toString()]);
    const db = new DatabaseSync(
      join(directory, "retention", "retention.sqlite"),
    );
    try {
      db.prepare("UPDATE owners SET roots=? WHERE id=?").run(
        '["valid",1]',
        "corrupt",
      );
      await assert.rejects(store.gc(), /unfinished/);
      assert.deepEqual(
        await readFile(join(directory, "blocks", cid.toString())),
        bytes,
      );
    } finally {
      db.close();
    }
  },
);

test(
  "local coordination reports lock deadlines and canceled acquisition without successful pin results",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `local-lock-${randomUUID()}`);
    const cid = CID.createV1(
      0x55,
      await sha256.digest(Buffer.from("block")),
    ).toString();
    let failure: Error | undefined;
    let cancel: AbortController | undefined;
    const coordinator = new Retention(directory, {
      prepare: () => {
        cancel?.abort(new Error("cancel pin acquisition"));
        return failure ? Promise.reject(failure) : Promise.resolve();
      },
    });
    let closed = false;
    const mutex = new DatabaseSync(join(directory, "mutex.sqlite"));
    t.onTestFinished(async () => {
      vi.restoreAllMocks();
      mutex.close();
      if (!closed) await coordinator.close();
      await rm(directory, { recursive: true, force: true });
    });
    mutex.exec("BEGIN IMMEDIATE");
    assert.throws(() => {
      coordinator.register("owner", []);
    }, /coordination is unavailable/);
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(0)
      .mockReturnValue(30_001);
    await assert.rejects(coordinator.pin(cid), /coordination is unavailable/);
    clock.mockRestore();
    mutex.exec("ROLLBACK");
    failure = new DOMException("upstream timed out", "TimeoutError");
    await assert.rejects(coordinator.pin(cid), /TimeoutError/);
    assert.deepEqual(coordinator.pins(), []);
    cancel = new AbortController();
    failure = new Error("acquisition interrupted");
    await assert.rejects(
      coordinator.pin(cid, cancel.signal),
      /cancel pin acquisition/,
    );
    cancel = undefined;
    failure = undefined;
    await coordinator.pin(cid);
    assert.deepEqual(coordinator.pins(), [cid]);
    await coordinator.close();
    closed = true;
    assert.throws(() => {
      coordinator.register("owner", []);
    }, /coordination is unavailable/);
    await assert.rejects(coordinator.pin(cid), /coordination is unavailable/);
  },
);

test(
  "maintenance rejects unsupported stores, cancellation and invalid block directory entries",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `gc-boundaries-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: directory });
    const adapter = IpfsStore.fromClient({
      block: { get: () => Promise.resolve(new Uint8Array()) },
    });
    t.onTestFinished(async () => {
      await store.close();
      await adapter.close();
      await rm(directory, { recursive: true, force: true });
    });
    assert.deepEqual(await store.usage(), { cachedBytes: 0, pinnedBytes: 0 });
    assert.deepEqual(await store.gc(), { removedBlocks: 0, reclaimedBytes: 0 });
    for (const unsupported of [adapter]) {
      await assert.rejects(unsupported.usage(), {
        code: "unsupported_content",
      });
      await assert.rejects(unsupported.gc(), { code: "unsupported_content" });
    }
    const controller = new AbortController();
    controller.abort(new Error("stop maintenance"));
    await assert.rejects(
      store.gc({ signal: controller.signal }),
      /stop maintenance/,
    );
    await writeFile(join(directory, "blocks"), "not a directory");
    await assert.rejects(store.usage(), { code: "retention_unfinished" });
    await rm(join(directory, "blocks"));
    const cid = CID.createV1(
      0x55,
      await sha256.digest(Buffer.from("directory")),
    );
    await mkdir(join(directory, "blocks", cid.toString()), { recursive: true });
    await assert.rejects(store.gc(), { code: "retention_unfinished" });
  },
);

test(
  "local source overrides share scoped retention, validate ranges and keep borrowed ports open",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `scoped-source-${randomUUID()}`);
    const source = new ContentBlocks();
    const payload = Buffer.from("scoped source");
    const cid = CID.createV1(0x55, await sha256.digest(payload));
    await source.put(cid, payload);
    const parent = new IpfsStore({ dataDir: directory });
    const reader = parent.withLocalSource(source);
    const scope = reader.scope();
    const adapter = IpfsStore.fromClient(source);
    t.onTestFinished(async () => {
      await scope.close();
      await reader.close();
      await parent.close();
      await adapter.close();
      await source.close();
      await rm(directory, { recursive: true, force: true });
    });
    assert.deepEqual(await bytes(scope, cid.toString()), payload);
    await scope.retain("scoped-owner", [cid.toString()]);
    await scope.confirmRetained("scoped-owner", [cid.toString()]);
    assert.equal(await scope.reconcile("scoped-owner", []), 1);
    const file = await scope.read(cid);
    assert.ok(file.type === "file" || file.type === "raw");
    for (const options of [
      { offset: -1 },
      { length: -1 },
      { offset: 0.5 },
      { length: 100 },
    ]) {
      await assert.rejects(async () => {
        for await (const chunk of file.content(options))
          assert.fail(`Invalid range produced ${chunk.length} bytes.`);
      }, /range/);
    }
    const access = await scope.readContent(cid);
    assert.ok(access.kind === "file");
    await access.content.cancel();
    assert.throws(() => adapter.withLocalSource(source), { code: "read_only" });
    for (const value of [null, {}, { block: {} }, { block: { get: 1 } }]) {
      assert.throws(() => IpfsStore.fromClient(value as never), /block port/);
    }
    await reader.close();
    assert.deepEqual(
      Buffer.from(await source.block.get(cid.toString())),
      payload,
    );
  },
);

test(
  "cold verified UnixFS nodes stream files, traverse generic names, cache originals and then stay offline",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `store-${randomUUID()}`);
    const graph = new ContentBlocks();
    const payload = Buffer.alloc(20_001, 123);
    let root = "";
    for await (const node of importer(
      [{ path: "CON", content: payload, mode: 0o640, mtime: { secs: 123n } }],
      graph,
      {
        wrapWithDirectory: true,
        cidVersion: 1,
        rawLeaves: false,
        chunker: fixedSize({ chunkSize: 777 }),
      },
    ))
      root = node.cid.toString();
    let calls = 0;
    let corrupt = false;
    const server = createServer((request, response) => {
      calls++;
      const cid = new URL(request.url!, "http://localhost").pathname
        .split("/")
        .at(-1)!;
      const block = graph.blocks.get(cid);
      response
        .writeHead(block ? 200 : 404)
        .end(corrupt ? Buffer.from("corrupt") : block);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const gateway = `http://127.0.0.1:${address.port}/gateway`;
    const store = new IpfsStore({ dataDir: directory, gateway });
    t.onTestFinished(async () => {
      await store.close();
      server.closeAllConnections();
      await new Promise<void>((done) =>
        server.close(() => {
          done();
        }),
      );
      await rm(directory, { recursive: true, force: true });
    });
    await store.prepare(root);
    assert.equal(calls, graph.blocks.size, "One acquisition per unique CID.");
    const node = await store.read(root);
    assert.equal(node.type, "directory");
    const entries = [];
    for await (const entry of node.entries()) entries.push(entry);
    assert.deepEqual(
      entries.map((entry) => entry.name),
      ["CON"],
      "No task portable-path policy.",
    );
    const canceledDirectory = new AbortController();
    canceledDirectory.abort(new Error("stop directory reader"));
    await assert.rejects(
      node.entries({ signal: canceledDirectory.signal }).next(),
      /stop directory reader/,
    );
    assert.deepEqual(await bytes(store, `${root}/CON`), payload);
    for (const [cid, block] of graph.blocks)
      assert.deepEqual(
        await readFile(join(directory, "blocks", cid)),
        Buffer.from(block),
      );
    const warmed = calls;
    await store.pin(root);
    const pinnedBytes = [...graph.blocks.values()].reduce(
      (sum, block) => sum + block.byteLength,
      0,
    );
    assert.deepEqual(await store.usage(), {
      cachedBytes: pinnedBytes,
      pinnedBytes,
    });
    assert.deepEqual(await store.gc(), { removedBlocks: 0, reclaimedBytes: 0 });
    assert.equal(
      calls,
      warmed,
      "Local pin, usage and GC never contact the upstream.",
    );
    corrupt = true;
    const independent = new IpfsStore({ dataDir: directory, gateway });
    try {
      await independent.prepare(root);
      assert.deepEqual(await bytes(independent, `${root}/CON`), payload);
      assert.equal(
        calls,
        warmed,
        "Local disk hits never contact a configured gateway.",
      );
    } finally {
      await independent.close();
    }
    const badBytes = Buffer.from("not published");
    const missing = CID.createV1(0x55, await sha256.digest(badBytes));
    await graph.put(missing, badBytes);
    await assert.rejects(store.block.get(missing.toString()), /verification/);
    assert.equal(
      (await readdir(join(directory, "blocks"))).includes(missing.toString()),
      false,
    );
    const local = new IpfsStore({ dataDir: directory });
    try {
      await local.prepare(root);
      await assert.rejects(local.read(missing), /Missing local content block/);
      assert.equal(calls, warmed + 1);
    } finally {
      await local.close();
    }
  },
);

test(
  "canceling a file stream does not interrupt another stream of its shared chunk",
  { tags: ["mock"] },
  async () => {
    const graph = new ContentBlocks();
    const payload = Buffer.alloc(600_001, 123);
    let root = "";
    for await (const entry of importer([{ content: payload }], graph, {
      cidVersion: 1,
      rawLeaves: true,
    }))
      root = entry.cid.toString();
    const chunk = [...graph.blocks.keys()].find(
      (cid) => CID.parse(cid).code === 0x55,
    )!;
    let release = () => {},
      began = () => {};
    const started = new Promise<void>((done) => {
      began = done;
    });
    const source = {
      block: {
        get: async (cid: string) => {
          if (cid === chunk) {
            began();
            await new Promise<void>((done) => {
              release = done;
            });
          }
          return graph.block.get(cid);
        },
      },
    };
    const store = IpfsStore.fromClient(source);
    const canceled = new AbortController();
    const first = assert.rejects(
      bytes(store, root, canceled.signal),
      /stop file reader/,
    );
    const second = bytes(store, root);
    try {
      await started;
      canceled.abort(new Error("stop file reader"));
      await first;
      release();
      assert.deepEqual(await second, payload);
      assert.deepEqual(await bytes(store, root), payload);
    } finally {
      release();
      await store.close();
    }
  },
);

test(
  "store close cancels even an uncooperative source without owning its close",
  { tags: ["mock"] },
  async () => {
    const cid = CID.createV1(0x55, await sha256.digest(Buffer.from("absent")));
    let began = () => {};
    const started = new Promise<void>((done) => {
      began = done;
    });
    let closed = 0;
    const source = {
      block: {
        get: async () => {
          began();
          return new Promise<Uint8Array>(() => {});
        },
      },
      close() {
        closed++;
        return Promise.resolve();
      },
    };
    const store = IpfsStore.fromClient(source);
    const reading = assert.rejects(store.read(cid), /closed/);
    await started;
    await Promise.all([store.close(), store.close(), reading]);
    assert.equal(closed, 0);
  },
);

test(
  "concurrent close waits for owned publications and preserves previously shared blocks",
  { tags: ["release-e2e"] },
  async () => {
    const directory = resolve(".cache", `store-close-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: directory });
    const original = Buffer.from("published before closing");
    const cid = CID.createV1(0x55, await sha256.digest(original));
    try {
      await store.put(cid, original);
      const data = Buffer.alloc(100_001, 123);
      const next = CID.createV1(0x55, await sha256.digest(data));
      const pending = store.put(next, data).then(
        () => undefined,
        (error: unknown) => error,
      );
      const a = store.close(),
        b = store.close();
      assert.equal(a, b);
      await Promise.all([a, b, pending]);
      assert.ok(
        (await readdir(join(directory, "blocks"))).every(
          (name) => !name.startsWith(".pending"),
        ),
      );
      const other = new IpfsStore({ dataDir: directory });
      try {
        assert.deepEqual(await bytes(other, cid.toString()), original);
      } finally {
        await other.close();
      }
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "reader cancellation and scope close do not own shared acquisition or caller resources",
  { tags: ["mock"] },
  async () => {
    const payload = Buffer.from("one immutable node");
    const cid = CID.createV1(0x55, await sha256.digest(payload));
    let calls = 0,
      closed = 0;
    let release = () => {};
    const source = {
      block: {
        get: async () => {
          calls++;
          await new Promise<void>((done) => {
            release = done;
          });
          return payload;
        },
      },
      close() {
        closed++;
        return Promise.resolve();
      },
    };
    const store = IpfsStore.fromClient(source);
    const first = store.scope(),
      second = store.scope();
    const controller = new AbortController();
    const canceled = assert.rejects(
      bytes(first, cid.toString(), controller.signal),
      /reader canceled/,
    );
    const survivor = bytes(second, cid.toString());
    try {
      const deadline = Date.now() + 2000;
      while (!calls) {
        assert.ok(Date.now() < deadline);
        await new Promise((done) => setTimeout(done, 5));
      }
      controller.abort(new Error("reader canceled"));
      await canceled;
      await first.close();
      release();
      assert.deepEqual(await survivor, payload);
      assert.equal(calls, 1);
      const a = store.close(),
        b = store.close();
      assert.equal(a, b);
      await Promise.all([a, b, second.close()]);
      assert.equal(closed, 0, "Injected sources remain caller-owned.");
      await assert.rejects(store.read(cid), /closed/);
    } finally {
      release();
      await Promise.all([first.close(), second.close(), store.close()]);
    }
  },
);

test(
  "reader budgets account unique blocks, while a narrower full-prepare budget fails explicitly",
  { tags: ["mock"] },
  async () => {
    const graph = new ContentBlocks();
    let root = "";
    for await (const entry of importer(
      [
        { path: "a", content: Buffer.from("shared") },
        { path: "b", content: Buffer.from("shared") },
      ],
      graph,
      { cidVersion: 1, rawLeaves: true, wrapWithDirectory: true },
    ))
      root = entry.cid.toString();
    const store = IpfsStore.fromClient(graph);
    try {
      await store.prepare(root);
      assert.equal(store.retainedBytes, graph.retainedBytes);
      await store.prepare(root);
      assert.equal(store.retainedBytes, graph.retainedBytes);
      const limited = store.scope({ blocks: 1 });
      try {
        await assert.rejects(limited.prepare(root), /capacity/);
      } finally {
        await limited.close();
      }
      assert.deepEqual(await bytes(store, `${root}/a`), Buffer.from("shared"));
    } finally {
      await store.close();
    }
  },
);

test(
  "structured block preparation does not expand the file/directory resource profile",
  { tags: ["release-e2e"] },
  async () => {
    const directory = resolve(".cache", `store-codec-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: directory });
    const bytes = Uint8Array.of(0xa0);
    const cid = CID.createV1(0x71, await sha256.digest(bytes));
    try {
      await store.put(cid, bytes);
      assert.deepEqual(await store.block.get(cid.toString()), bytes);
      await store.prepare(cid);
      await assert.rejects(store.read(cid), /regular UnixFS files/);
      await assert.rejects(store.readContent(cid), /regular UnixFS files/);
      await assert.rejects(
        store.resolveContent(cid, ""),
        /regular UnixFS files/,
      );
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "builtin local store is not a public distribution endpoint",
  { tags: ["release-e2e"] },
  async () => {
    const directory = resolve(".cache", `store-private-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: directory });
    try {
      assert.equal(store.configuration.backend, "local");
      assert.equal("gateway" in store.configuration, false);
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "direct non-recursive retention protects single directory blocks without requiring sibling subtrees during GC",
  { tags: ["unit"] },
  async (t) => {
    const directory = resolve(".cache", `direct-retention-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: directory });
    t.onTestFinished(async () => {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    });
    // Build a UnixFS directory with two children, then only store the root dir + one child + one unpinned block
    const graph = new ContentBlocks();
    let dirRoot = "";
    for await (const entry of importer(
      [
        { path: "present.txt", content: Buffer.from("present content") },
        {
          path: "missing-sibling.txt",
          content: Buffer.from("sibling content"),
        },
      ],
      graph,
      { cidVersion: 1, rawLeaves: true, wrapWithDirectory: true },
    ))
      dirRoot = entry.cid.toString();
    const rootCid = CID.parse(dirRoot);
    const rootBytes = await graph.block.get(dirRoot);
    const presentBytes = Buffer.from("present content");
    const presentCid = CID.createV1(0x55, await sha256.digest(presentBytes));
    const garbageBytes = Buffer.from("unpinned garbage");
    const garbageCid = CID.createV1(0x55, await sha256.digest(garbageBytes));
    await store.put(rootCid, rootBytes);
    await store.put(presentCid, presentBytes);
    await store.put(garbageCid, garbageBytes);

    // Direct retain of dirRoot + recursive retain of presentCid succeeds
    store.registerDirectOwner("v7:dirs", [dirRoot]);
    await store.retainDirect("v7:dirs", [dirRoot]);
    await store.confirmDirectRetained("v7:dirs", [dirRoot]);
    store.registerOwner("v7:target", [presentCid.toString()]);
    await store.retain("v7:target", [presentCid.toString()]);
    await store.confirmRetained("v7:target", [presentCid.toString()]);
    assert.deepEqual(store.directPins(), [dirRoot]);

    // GC removes garbageCid while preserving both the direct dirRoot and recursive presentCid
    const gcResult = await store.gc();
    assert.equal(gcResult.removedBlocks, 1);
    assert.equal(gcResult.reclaimedBytes, garbageBytes.byteLength);
    assert.deepEqual(await store.block.get(dirRoot), rootBytes);
    assert.deepEqual(
      Buffer.from(await store.block.get(presentCid.toString())),
      presentBytes,
    );
    await assert.rejects(
      store.block.get(garbageCid.toString()),
      /Missing local content block/,
    );

    // usage() counts both direct and recursive pinned bytes without failing on missing sibling
    const usage = await store.usage();
    assert.equal(
      usage.pinnedBytes,
      rootBytes.byteLength + presentBytes.byteLength,
    );
    assert.equal(usage.cachedBytes, usage.pinnedBytes);

    // Recursive pin of dirRoot still fails because missing-sibling.txt is absent
    await assert.rejects(
      store.pin(dirRoot),
      /retention_unfinished|missing_block/,
    );
    await store.unpin(dirRoot);

    // unpinDirect fails while an owner holds it, succeeds after reconcileDirect clears the owner
    await assert.rejects(store.unpinDirect(dirRoot), {
      code: "retention_unfinished",
    });
    assert.equal(await store.reconcileDirect("v7:dirs", []), 1);
    assert.deepEqual(store.directPins(), []);
    const gcAfter = await store.gc();
    assert.equal(gcAfter.removedBlocks, 1);
    assert.equal(gcAfter.reclaimedBytes, rootBytes.byteLength);
  },
);

test(
  "direct retention preserves repeated acquisition intents through reconciliation and retries failed preparation",
  { tags: ["release-e2e"] },
  async (t) => {
    const directory = resolve(".cache", `direct-intents-${randomUUID()}`);
    const roots = await Promise.all(
      ["retained", "unowned"].map(async (value) =>
        CID.createV1(0x55, await sha256.digest(Buffer.from(value))).toString(),
      ),
    );
    const [root, other] = roots as [string, string];
    let failPreparation = false;
    const prepare = vi.fn(() => {
      if (failPreparation) return Promise.reject(new Error("offline"));
      return Promise.resolve();
    });
    const retention = new Retention(directory, { prepare });
    t.onTestFinished(async () => {
      await retention.close();
      await rm(directory, { recursive: true, force: true });
    });

    await retention.retainDirect("owner", [root]);
    assert.deepEqual(prepare.mock.calls[0], [root, undefined]);
    await retention.retainDirect("owner", [root]);
    await retention.confirmDirect("owner", [root]);
    assert.equal(await retention.reconcileDirect("owner", []), 0);
    assert.deepEqual(retention.directPins(), [root]);
    await assert.rejects(retention.unpinDirect(root), {
      code: "retention_unfinished",
    });

    await retention.confirmDirect("owner", [root]);
    await retention.pinDirect(other);
    assert.equal(await retention.reconcileDirect("owner", () => [root]), 1);
    assert.deepEqual(retention.directPins(), [root]);
    await retention.unpinDirect(other);
    assert.equal(await retention.reconcileDirect("owner", []), 1);
    assert.deepEqual(retention.directPins(), []);
    await retention.unpinDirect(root);

    failPreparation = true;
    await assert.rejects(retention.retainDirect("retry", [other]), {
      code: "retention_unfinished",
    });
    assert.deepEqual(retention.directPins(), []);
    await retention.maintain(({ directRoots }) => {
      assert.deepEqual(directRoots, [other]);
      return Promise.resolve();
    });
    failPreparation = false;
    await retention.retainDirect("retry", [other]);
    await retention.confirmDirect("retry", [other]);
    await retention.confirmDirect("retry", [other]);
    assert.equal(await retention.reconcileDirect("retry", []), 1);
    assert.deepEqual(retention.directPins(), []);
  },
);

test(
  "in-process retention queue serializes concurrent coordinators across stores and async registration",
  { tags: ["unit"] },
  async (t) => {
    const directory = resolve(".cache", `retention-queue-${randomUUID()}`);
    const coordinationDir = join(directory, "retention");
    const storeA = new IpfsStore({ dataDir: directory });
    const storeB = new IpfsStore({ dataDir: directory });
    const storeC = new IpfsStore({ dataDir: directory });
    let holdLock = () => {};
    let enteredLock = () => {};
    const lockEntered = new Promise<void>((done) => {
      enteredLock = done;
    });
    const lockGate = new Promise<void>((done) => {
      holdLock = done;
    });
    let activeLocks = 0;
    let maxConcurrentLocks = 0;
    const coordA = new Retention(coordinationDir, {
      prepare: () => Promise.resolve(),
    });
    const coordB = new Retention(coordinationDir, {
      prepare: () => Promise.resolve(),
    });
    t.onTestFinished(async () => {
      holdLock();
      await Promise.allSettled([
        coordA.close(),
        coordB.close(),
        storeA.close(),
        storeB.close(),
        storeC.close(),
      ]);
      await rm(directory, { recursive: true, force: true });
    });

    const blocks = await Promise.all(
      ["swarm-1", "swarm-2", "swarm-3", "swarm-4"].map(async (label) => {
        const payload = Buffer.from(label);
        const cid = CID.createV1(0x55, await sha256.digest(payload));
        await storeA.put(cid, payload);
        return cid.toString();
      }),
    );
    const [c1, c2, c3, c4] = blocks as [string, string, string, string];

    const firstMaintain = coordA.maintain(async () => {
      activeLocks++;
      maxConcurrentLocks = Math.max(maxConcurrentLocks, activeLocks);
      enteredLock();
      try {
        await lockGate;
      } finally {
        activeLocks--;
      }
    });
    await lockEntered;

    // Cross-process / sync contract: synchronous register fails immediately while mutex.sqlite is held.
    assert.throws(() => {
      coordB.register("sync-probe", [c2]);
    }, /Retention coordination is unavailable; retry\./);

    const queuedOrder: string[] = [];
    const secondRegister = coordB.registerAsync("swarm-2", [c2]).then(() => {
      queuedOrder.push("register");
    });
    const thirdDirect = coordB
      .registerDirectAsync("swarm-2-direct", [c3])
      .then(() => {
        queuedOrder.push("registerDirect");
      });
    const fourthMaintain = coordB
      .maintain(() => {
        activeLocks++;
        maxConcurrentLocks = Math.max(maxConcurrentLocks, activeLocks);
        activeLocks--;
        queuedOrder.push("maintain");
        return Promise.resolve();
      })
      .then(() => coordB.retain("swarm-3", [c4]));

    await new Promise((done) => setTimeout(done, 25));
    assert.deepEqual(queuedOrder, []);

    holdLock();
    await Promise.all([
      firstMaintain,
      secondRegister,
      thirdDirect,
      fourthMaintain,
    ]);
    assert.equal(maxConcurrentLocks, 1);
    assert.deepEqual(queuedOrder, ["register", "registerDirect", "maintain"]);
    assert.deepEqual(coordA.pins(), [c4]);

    // Multi-store concurrent daemon pattern using IpfsStore public async methods.
    const activeSignal = new AbortController().signal;
    await Promise.all([
      storeA.registerOwnerAsync("daemon-a", [c1]),
      storeA.registerOwnerAsync("daemon-a", [c1], { signal: activeSignal }),
      storeB.registerDirectOwnerAsync("daemon-b", [c2]),
      storeB.registerDirectOwnerAsync("daemon-b", [c2], {
        signal: activeSignal,
      }),
      storeC.retain("daemon-c", [c3]),
      storeA.retain("daemon-a", [c1]),
      storeB.retainDirect("daemon-b", [c2]),
      storeC.confirmRetained("daemon-c", [c3]),
      storeA.reconcile("daemon-a", [c1]),
    ]);
    assert.deepEqual(await storeA.gc(), {
      removedBlocks: 0,
      reclaimedBytes: 0,
    });
  },
);

test(
  "in-process retention queue honors abort while waiting and preserves cross-process mutex contention",
  { tags: ["unit"] },
  async (t) => {
    const directory = resolve(".cache", `retention-abort-${randomUUID()}`);
    let releaseHolder = () => {};
    let holderEntered = () => {};
    const entered = new Promise<void>((done) => {
      holderEntered = done;
    });
    const gate = new Promise<void>((done) => {
      releaseHolder = done;
    });
    const coordA = new Retention(directory, {
      prepare: () => Promise.resolve(),
    });
    const coordB = new Retention(directory, {
      prepare: () => Promise.resolve(),
    });
    const externalMutex = new DatabaseSync(join(directory, "mutex.sqlite"));
    let externalLocked = false;
    t.onTestFinished(async () => {
      releaseHolder();
      if (externalLocked) externalMutex.exec("ROLLBACK");
      externalMutex.close();
      await Promise.allSettled([coordA.close(), coordB.close()]);
      await rm(directory, { recursive: true, force: true });
    });

    const c2 = CID.createV1(
      0x55,
      await sha256.digest(Buffer.from("aborted")),
    ).toString();
    const c3 = CID.createV1(
      0x55,
      await sha256.digest(Buffer.from("after")),
    ).toString();

    const holder = coordA.maintain(async () => {
      holderEntered();
      await gate;
    });
    await entered;

    const controller = new AbortController();
    const trailingController = new AbortController();
    const abortedWaiter = coordB.registerAsync(
      "aborted-owner",
      [c2],
      controller.signal,
    );
    const trailingWaiter = coordB.registerAsync(
      "after-aborted",
      [c3],
      trailingController.signal,
    );

    controller.abort(new Error("caller canceled"));
    await assert.rejects(abortedWaiter, /caller canceled/);

    releaseHolder();
    await Promise.all([holder, trailingWaiter]);

    // External process holding mutex.sqlite still blocks async registration until released.
    externalMutex.exec("BEGIN IMMEDIATE");
    externalLocked = true;
    let completed = false;
    const crossProcessWaiter = coordB
      .registerAsync("cross-process", [c3])
      .then(() => {
        completed = true;
      });
    await new Promise((done) => setTimeout(done, 25));
    assert.equal(completed, false);
    externalMutex.exec("ROLLBACK");
    externalLocked = false;
    await crossProcessWaiter;
    assert.equal(completed, true);
  },
);

test(
  "stageBlocks and importBlocks acquire mutex.sqlite once and preserve GC protection",
  { tags: ["unit"] },
  async (t) => {
    const directory = resolve(".cache", `batch-import-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: directory });
    t.onTestFinished(async () => {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    });

    const childBytes = Buffer.from("batch child");
    const child = CID.createV1(0x55, await sha256.digest(childBytes));
    const parentBytes = encodeDagCbor({ child });
    const parent = CID.createV1(0x71, await sha256.digest(parentBytes));

    // stageBlocks protects staged blocks from GC until discardImport.
    await store.stageBlocks("stage-session", [
      { cid: parent, bytes: parentBytes },
      { cid: child, bytes: childBytes },
    ]);
    assert.deepEqual(await store.gc(), { removedBlocks: 0, reclaimedBytes: 0 });
    await store.discardImport("stage-session");
    assert.deepEqual(await store.gc(), {
      removedBlocks: 2,
      reclaimedBytes: parentBytes.length + childBytes.length,
    });

    // importBlocks stages, pins, retains, runs onRetained outside the coordination lock, and confirms.
    let onRetainedSawLock = false;
    await store.importBlocks(
      "import-session",
      [
        { cid: parent, bytes: parentBytes },
        { cid: child, bytes: childBytes },
      ],
      parent,
      "batch-owner",
      {
        onRetained: () => {
          const probe = new DatabaseSync(
            join(directory, "retention", "mutex.sqlite"),
          );
          probe.exec("PRAGMA busy_timeout=0");
          try {
            probe.exec("BEGIN IMMEDIATE");
            probe.exec("ROLLBACK");
          } catch (error) {
            if ((error as { errcode?: number }).errcode === 5)
              onRetainedSawLock = true;
          } finally {
            probe.close();
          }
        },
      },
    );
    assert.equal(onRetainedSawLock, false);
    assert.deepEqual(store.pins(), [parent.toString()]);
    assert.deepEqual(await store.gc(), { removedBlocks: 0, reclaimedBytes: 0 });

    const db = new DatabaseSync(
      join(directory, "retention", "retention.sqlite"),
    );
    try {
      assert.equal(db.prepare("SELECT * FROM stages").all().length, 0);
      assert.equal(db.prepare("SELECT * FROM intents").all().length, 0);
    } finally {
      db.close();
    }

    await store.recoverOwner("batch-owner", []);
    await store.reconcile("batch-owner", []);
    assert.deepEqual(await store.gc(), {
      removedBlocks: 2,
      reclaimedBytes: parentBytes.length + childBytes.length,
    });
  },
);

test(
  "importBlocks preserves recovery on block failure, onRetained failure, and AbortSignal cancellation",
  { tags: ["unit"] },
  async (t) => {
    const directory = resolve(".cache", `batch-failure-${randomUUID()}`);
    const store = new IpfsStore({ dataDir: directory });
    t.onTestFinished(async () => {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    });

    const existingBytes = Buffer.from("already pinned");
    const existing = CID.createV1(0x55, await sha256.digest(existingBytes));
    await store.put(existing, existingBytes);
    await store.retain("existing-owner", [existing.toString()]);
    await store.confirmRetained("existing-owner", [existing.toString()]);

    const goodBytes = Buffer.from("good block");
    const good = CID.createV1(0x55, await sha256.digest(goodBytes));
    const expectedBadBytes = Buffer.from("expected");
    const badCid = CID.createV1(0x55, await sha256.digest(expectedBadBytes));
    const corruptBytes = Buffer.from("corrupt!");

    // Corrupt block fails batch, skips onRetained, preserves already-pinned block, and protects staged block until discardImport.
    let onRetainedCalled = false;
    await assert.rejects(
      store.importBlocks(
        "corrupt-session",
        [
          { cid: good, bytes: goodBytes },
          { cid: badCid, bytes: corruptBytes },
          { cid: existing, bytes: existingBytes },
        ],
        good,
        "corrupt-owner",
        {
          onRetained: () => {
            onRetainedCalled = true;
          },
        },
      ),
      { code: "retention_unfinished" },
    );
    assert.equal(onRetainedCalled, false);
    assert.deepEqual(store.pins(), [existing.toString()]);
    assert.deepEqual(await store.gc(), { removedBlocks: 0, reclaimedBytes: 0 });
    await store.discardImport("corrupt-session");
    assert.deepEqual(await store.gc(), {
      removedBlocks: 1,
      reclaimedBytes: goodBytes.length,
    });

    // onRetained failure leaves durable owner/intent so GC protects the root until recovery.
    await assert.rejects(
      store.importBlocks(
        "commit-fail-session",
        [{ cid: good, bytes: goodBytes }],
        good,
        "commit-fail-owner",
        {
          onRetained: () => {
            throw new Error("state commit failed");
          },
        },
      ),
      { code: "retention_unfinished" },
    );
    assert.deepEqual(await store.gc(), { removedBlocks: 0, reclaimedBytes: 0 });
    await store.recoverOwner("commit-fail-owner", []);
    await store.reconcile("commit-fail-owner", []);
    assert.deepEqual(await store.gc(), {
      removedBlocks: 1,
      reclaimedBytes: goodBytes.length,
    });

    // AbortSignal cancellation aborts immediately when pre-aborted and preserves abort reason mid-batch.
    const preAborted = new AbortController();
    preAborted.abort(new Error("pre-aborted"));
    await assert.rejects(
      store.stageBlocks("abort-session", [{ cid: good, bytes: goodBytes }], {
        signal: preAborted.signal,
      }),
      /pre-aborted/,
    );

    const midBatch = new AbortController();
    const coord = new Retention(join(directory, "mid-abort"), {
      prepare: () => Promise.resolve(),
    });
    t.onTestFinished(() => coord.close());
    await assert.rejects(
      coord.stageBatch(
        "mid-session",
        [
          {
            cid: good.toString(),
            write: () => {
              midBatch.abort(new Error("mid-batch abort"));
              return Promise.resolve();
            },
          },
          {
            cid: badCid.toString(),
            write: () => Promise.resolve(),
          },
        ],
        midBatch.signal,
      ),
      /mid-batch abort/,
    );
  },
);

test(
  "IpfsStore validates constructor limits, content ranges, retention capacity, and prepare limits",
  { tags: ["mock"] },
  async (t) => {
    const directory = resolve(".cache", `store-edge-${randomUUID()}`);
    t.onTestFinished(() => rm(directory, { recursive: true, force: true }));

    for (const limits of [
      { blockBytes: 0 },
      { depth: 0 },
      { unknownLimit: 1 } as unknown as Record<string, number>,
    ]) {
      assert.throws(
        () => new IpfsStore({ dataDir: directory, limits }),
        /Invalid IPFS content capacity|Invalid/,
      );
    }

    // Retention capacity exceeded in contentStore when finite block limit is hit.
    const smallStore = new IpfsStore({
      dataDir: directory,
      limits: { blocks: 1, bytes: 1024 },
    });
    t.onTestFinished(() => smallStore.close());
    const b1 = Buffer.from("block-one");
    const c1 = CID.createV1(0x55, await sha256.digest(b1));
    const b2 = Buffer.from("block-two");
    const c2 = CID.createV1(0x55, await sha256.digest(b2));
    await smallStore.put(c1, b1);
    await smallStore.put(c2, b2);
    assert.deepEqual(
      Buffer.from(await smallStore.block.get(c1.toString())),
      b1,
    );
    await assert.rejects(smallStore.block.get(c2.toString()), {
      code: "capacity_exceeded",
    });

    // Invalid UnixFS content ranges rejected by openContent.
    const node = await smallStore.read(c1);
    assert.equal(node.type, "raw");
    for (const badRange of [
      { offset: -1 },
      { offset: 0, length: -1 },
      { offset: 0, length: b1.length + 1 },
    ]) {
      await assert.rejects(
        () => node.content(badRange)[Symbol.asyncIterator]().next(),
        /Invalid UnixFS content range/,
      );
    }

    // prepareContent DAG byte capacity exceeded via retentionPort (cacheBlocks: false).
    const bigBytes = Buffer.alloc(60, 7);
    const bigCid = CID.createV1(0x55, await sha256.digest(bigBytes));
    const tinyByteStore = new IpfsStore({
      dataDir: join(directory, "tiny-bytes"),
      limits: { bytes: 32 },
    });
    t.onTestFinished(() => tinyByteStore.close());
    await tinyByteStore.put(bigCid, bigBytes);
    await assert.rejects(tinyByteStore.pin(bigCid), {
      code: "retention_unfinished",
    });

    // prepareContent diamond DAG depth check (depth + known > limit) and localClosure depth check.
    const leaf = Buffer.from("leaf");
    const leafCid = CID.createV1(0x55, await sha256.digest(leaf));
    const midBytes = encodeDagCbor({ leaf: leafCid });
    const midCid = CID.createV1(0x71, await sha256.digest(midBytes));
    const branchBytes = encodeDagCbor({ mid: midCid });
    const branchCid = CID.createV1(0x71, await sha256.digest(branchBytes));
    const topBytes = encodeDagCbor({ shallow: midCid, deep: branchCid });
    const topCid = CID.createV1(0x71, await sha256.digest(topBytes));

    const dagDir = join(directory, "dag-depth");
    const fullStore = new IpfsStore({ dataDir: dagDir });
    t.onTestFinished(() => fullStore.close());
    for (const [cid, data] of [
      [leafCid, leaf],
      [midCid, midBytes],
      [branchCid, branchBytes],
      [topCid, topBytes],
    ] as const) {
      await fullStore.put(cid, data);
    }
    await fullStore.pin(topCid);
    // Overlap directPin with recursive pin so gc() skips already-marked directRoots.
    await fullStore.pinDirect(leafCid);
    await fullStore.gc();

    const shallowStore = new IpfsStore({
      dataDir: dagDir,
      limits: { depth: 2 },
    });
    t.onTestFinished(() => shallowStore.close());
    await assert.rejects(
      shallowStore.prepare(topCid),
      /DAG depth capacity exceeded/,
    );
    await assert.rejects(shallowStore.usage(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, "retention_unfinished");
      assert.match(String(error.cause), /DAG depth capacity exceeded/);
      return true;
    });
  },
);

test(
  "IpfsStore resolves gateway hints without default gateway",
  { tags: ["mock"] },
  async (t) => {
    const directory = resolve(".cache", `store-hint-${randomUUID()}`);
    t.onTestFinished(() => rm(directory, { recursive: true, force: true }));

    // Gateway hints work even when IpfsStore has no default gateway configured.
    const remoteBytes = Buffer.from("fetched-via-hint-only");
    const remoteCid = CID.createV1(0x55, await sha256.digest(remoteBytes));
    const server = createServer((_req, res) => {
      res
        .writeHead(200, { "content-type": "application/vnd.ipld.raw" })
        .end(remoteBytes);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    t.onTestFinished(
      () =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => {
            done();
          });
        }),
    );
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const hintUrl = `http://127.0.0.1:${addr.port}`;
    const noGwStore = new IpfsStore({ dataDir: join(directory, "no-gw") });
    t.onTestFinished(() => noGwStore.close());
    const hintNode = await noGwStore.read(remoteCid, {
      hints: [hintUrl],
      allowGateway: (u) => u.origin === hintUrl,
    });
    assert.equal(hintNode.type, "raw");
    const chunks: Uint8Array[] = [];
    for await (const chunk of hintNode.content()) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), remoteBytes);
  },
);

test(
  "readContent enumerates directories and propagates stream errors; putContent validates streams, chunks and byte limits",
  { tags: ["mock"] },
  async (t) => {
    const directory = resolve(".cache", `content-io-${randomUUID()}`);
    t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const store = new IpfsStore({
      dataDir: directory,
      limits: { bytes: 64, blockBytes: 32 },
    });
    t.onTestFinished(() => store.close());

    // Build a directory containing a file and a subdirectory.
    const graph = new ContentBlocks();
    t.onTestFinished(() => graph.close());
    let dirRoot!: CID;
    for await (const entry of importer(
      [
        { path: "hello.txt", content: Buffer.from("hi") },
        { path: "sub/nested.txt", content: Buffer.from("nested") },
      ],
      graph,
      { cidVersion: 1, rawLeaves: true, wrapWithDirectory: true },
    )) {
      dirRoot = entry.cid;
    }
    const dirStore = new IpfsStore({ dataDir: join(directory, "dir-store") });
    t.onTestFinished(() => dirStore.close());
    for (const [cid, data] of graph.blocks) {
      await dirStore.put(CID.parse(cid), data);
    }

    const dirNode = await dirStore.readContent(dirRoot);
    assert.equal(dirNode.kind, "directory");
    const listed: Array<{ name: string; kind: string }> = [];
    for await (const entry of dirNode.entries) {
      listed.push({ name: entry.name, kind: entry.kind });
    }
    listed.sort((a, b) => a.name.localeCompare(b.name));
    assert.deepEqual(listed, [
      { name: "hello.txt", kind: "file" },
      { name: "sub", kind: "directory" },
    ]);

    // readContent file stream propagates abort error during pull().
    const fileData = Buffer.from("stream-error-test");
    const fileCid = CID.createV1(0x55, await sha256.digest(fileData));
    await dirStore.put(fileCid, fileData);
    const controller = new AbortController();
    const fileNode = await dirStore.readContent(fileCid, {
      signal: controller.signal,
    });
    assert.equal(fileNode.kind, "file");
    controller.abort(new Error("aborted-before-pull"));
    const reader = fileNode.content.getReader();
    await assert.rejects(reader.read(), /aborted-before-pull/);

    // putContent rejects non-ReadableStream input.
    await assert.rejects(
      store.putContent("not-a-stream" as unknown as ReadableStream<Uint8Array>),
      { code: "unsupported_content" },
    );

    // putContent rejects non-Uint8Array chunks.
    const badChunkStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue("string-chunk" as unknown as Uint8Array);
        c.close();
      },
    });
    await assert.rejects(store.putContent(badChunkStream), {
      code: "unsupported_content",
    });

    // putContent rejects streams exceeding limits.bytes.
    const tooLargeStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(65));
        c.close();
      },
    });
    await assert.rejects(store.putContent(tooLargeStream), {
      code: "capacity_exceeded",
    });

    // putContent rejects blocks exceeding limits.blockBytes.
    const tooBigBlockStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(40));
        c.close();
      },
    });
    await assert.rejects(store.putContent(tooBigBlockStream), {
      code: "capacity_exceeded",
    });
  },
);
