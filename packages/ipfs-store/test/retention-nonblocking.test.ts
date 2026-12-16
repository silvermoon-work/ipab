import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as dagPb from "@ipld/dag-pb";
import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { test } from "vitest";
import { validateConfiguration } from "../src/configuration.js";
import { ContentBlocks } from "../src/dag.js";
import { IpfsStore } from "../src/index.js";
import {
  Retention,
  type RetentionCoordinationEvent,
  type RetentionSqlEvent,
} from "../src/retention.js";

function deferred() {
  let resolvePromise!: () => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

async function rawCid(text: string): Promise<{ cid: CID; bytes: Uint8Array }> {
  const bytes = Buffer.from(text);
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  return { cid, bytes };
}

test("TC-RET-01: slow retain/retainDirect prepare does not block concurrent registerOwnerAsync, retain, or registerDirectAsync", async (t) => {
  const directory = resolve(".cache", `tc-ret-01-${randomUUID()}`);
  const slowRoot = (await rawCid("slow-root")).cid.toString();
  const localRoot = (await rawCid("local-root")).cid.toString();
  const slowDirect = (await rawCid("slow-direct")).cid.toString();

  const slowPrepareEntered = deferred();
  const slowPrepareGate = deferred();
  const slowDirectEntered = deferred();
  const slowDirectGate = deferred();

  const retention = new Retention(directory, {
    prepare: async (root) => {
      if (root === slowRoot) {
        slowPrepareEntered.resolve();
        await slowPrepareGate.promise;
      }
    },
    prepareDirect: async (root) => {
      if (root === slowDirect) {
        slowDirectEntered.resolve();
        await slowDirectGate.promise;
      }
    },
  });
  t.onTestFinished(async () => {
    slowPrepareGate.resolve();
    slowDirectGate.resolve();
    await retention.close();
    await rm(directory, { recursive: true, force: true });
  });

  // Task A: slow retain suspended in lock-free prepare
  const taskA = retention.retain("daemon-bg", [slowRoot]);
  await slowPrepareEntered.promise;

  // Task B & C: concurrent registerOwnerAsync and fast retain finish while Task A is suspended
  await retention.registerAsync("open:1", []);
  await retention.retain("open:1", [localRoot]);
  await retention.retain("open:empty", []);
  assert.deepEqual(retention.pins(), [localRoot]);

  // Task D: slow retainDirect suspended in lock-free prepareDirect
  const taskD = retention.retainDirect("daemon-direct", [slowDirect]);
  await slowDirectEntered.promise;

  // Concurrent registerDirectAsync finishes while Task D is suspended
  await retention.registerDirectAsync("open:direct", []);

  // Release both gates and verify final pinned sets
  slowPrepareGate.resolve();
  slowDirectGate.resolve();
  await Promise.all([taskA, taskD]);

  assert.deepEqual(retention.pins(), [localRoot, slowRoot].sort());
  assert.deepEqual(retention.directPins(), [slowDirect]);
});

test("TC-RET-01 (IpfsStore): concurrent registerOwnerAsync, retain, and registerDirectOwnerAsync do not block on slow source", async (t) => {
  const directory = resolve(".cache", `tc-ret-01-store-${randomUUID()}`);
  const slowBlock = await rawCid("store-slow-root");
  const localBlock = await rawCid("store-local-root");
  const slowDirectBlock = await rawCid("store-slow-direct");

  const slowEntered = deferred();
  const slowGate = deferred();
  const directEntered = deferred();
  const directGate = deferred();

  const baseStore = new IpfsStore({ dataDir: directory });
  await baseStore.put(localBlock.cid, localBlock.bytes);

  const slowStore = baseStore.withLocalSource({
    block: {
      get: async (cid) => {
        const key = CID.parse(cid).toV1().toString();
        if (key === slowBlock.cid.toString()) {
          slowEntered.resolve();
          await slowGate.promise;
          return slowBlock.bytes;
        }
        if (key === slowDirectBlock.cid.toString()) {
          directEntered.resolve();
          await directGate.promise;
          return slowDirectBlock.bytes;
        }
        throw new Error(`Unexpected block request: ${key}`);
      },
    },
  });

  t.onTestFinished(async () => {
    slowGate.resolve();
    directGate.resolve();
    await slowStore.close();
    await baseStore.close();
    await rm(directory, { recursive: true, force: true });
  });

  const taskA = slowStore.retain("daemon-bg", [slowBlock.cid.toString()]);
  await slowEntered.promise;

  await baseStore.registerOwnerAsync("open:1", []);
  await baseStore.retain("open:1", [localBlock.cid.toString()]);

  const taskD = slowStore.retainDirect("daemon-direct", [
    slowDirectBlock.cid.toString(),
  ]);
  await directEntered.promise;

  await baseStore.registerDirectOwnerAsync("open:direct", []);

  slowGate.resolve();
  directGate.resolve();
  await Promise.all([taskA, taskD]);

  assert.deepEqual(
    baseStore.pins(),
    [localBlock.cid.toString(), slowBlock.cid.toString()].sort(),
  );
  assert.deepEqual(baseStore.directPins(), [slowDirectBlock.cid.toString()]);
});

test("TC-RET-02: concurrent gc protects in-flight retain blocks, reclaims orphan, preserves intents on failure/abort, and recoverOwner+reconcile cleans up", async (t) => {
  const directory = resolve(".cache", `tc-ret-02-${randomUUID()}`);
  const graph = new ContentBlocks();
  let rootCid!: CID;
  for await (const entry of importer(
    [{ path: "payload.bin", content: Buffer.alloc(350, 7) }],
    graph,
    {
      cidVersion: 1,
      rawLeaves: true,
      chunker: fixedSize({ chunkSize: 100 }),
    },
  )) {
    rootCid = entry.cid;
  }
  const childEntries = [...graph.blocks.entries()].filter(
    ([key]) => key !== rootCid.toV1().toString(),
  );
  assert.ok(childEntries.length >= 2);
  const [gatedChildKey, gatedChildBytes] = childEntries[0]!;
  const orphan = await rawCid("orphan-garbage-block");

  const baseStore = new IpfsStore({ dataDir: directory });
  // Pre-populate root, remaining children, and an unreferenced orphan block
  for (const [key, bytes] of graph.blocks) {
    if (key === gatedChildKey) continue;
    await baseStore.put(CID.parse(key), bytes);
  }
  await baseStore.put(orphan.cid, orphan.bytes);

  const prepareEntered = deferred();
  const prepareGate = deferred();
  const derived = baseStore.withLocalSource({
    block: {
      get: async (cid, options) => {
        const key = CID.parse(cid).toV1().toString();
        assert.equal(key, gatedChildKey);
        // Persist the child block so localClosure can verify the full DAG while retain stays suspended
        await baseStore.put(CID.parse(key), gatedChildBytes);
        prepareEntered.resolve();
        await new Promise<void>((res, rej) => {
          const onAbort = () => {
            const reason: unknown = options?.signal?.reason;
            rej(reason instanceof Error ? reason : new Error(String(reason)));
          };
          options?.signal?.addEventListener("abort", onAbort, { once: true });
          void prepareGate.promise.then(
            () => {
              options?.signal?.removeEventListener("abort", onAbort);
              res();
            },
            (err: unknown) => {
              options?.signal?.removeEventListener("abort", onAbort);
              rej(err instanceof Error ? err : new Error(String(err)));
            },
          );
        });
        return gatedChildBytes;
      },
    },
  });

  const dbPath = join(directory, "retention", "retention.sqlite");
  const openDbs: DatabaseSync[] = [];
  t.onTestFinished(async () => {
    prepareGate.resolve();
    for (const handle of openDbs) handle.close();
    await derived.close();
    await baseStore.close();
    await graph.close();
    await rm(directory, { recursive: true, force: true });
  });

  // Start retain and wait until it enters lock-free prepare
  const retainPromise = derived.retain("owner-a", [rootCid.toString()]);
  await prepareEntered.promise;

  // Concurrent GC while retain is in lock-free prepare:
  // reclaims orphanCid but preserves rootCid and all its child blocks
  const gcDuringPrepare = await baseStore.gc();
  assert.equal(gcDuringPrepare.removedBlocks, 1);
  assert.equal(gcDuringPrepare.reclaimedBytes, orphan.bytes.byteLength);

  // Simulate mid-flight failure during prepare
  prepareGate.reject(new Error("simulated network drop"));
  await assert.rejects(retainPromise, { code: "retention_unfinished" });

  // Durable intent and pin-pending remain persisted in SQLite
  const db = new DatabaseSync(dbPath);
  openDbs.push(db);
  assert.equal(
    db
      .prepare("SELECT count FROM intents WHERE id=? AND cid=?")
      .get("owner-a", rootCid.toString())?.count,
    1,
  );
  assert.equal(
    db.prepare("SELECT phase FROM pins WHERE cid=?").get(rootCid.toString())
      ?.phase,
    "pin-pending",
  );

  // Abort during prepare also preserves durable intent and rejects with abort reason
  const abortController = new AbortController();
  const abortEntered = deferred();
  const abortStore = baseStore.withLocalSource({
    block: {
      get: async (_cid, options) => {
        abortEntered.resolve();
        await new Promise<never>((_res, rej) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              const reason: unknown = options.signal?.reason;
              rej(reason instanceof Error ? reason : new Error(String(reason)));
            },
            { once: true },
          );
        });
        throw new Error("unreachable");
      },
    },
  });
  t.onTestFinished(async () => {
    await abortStore.close();
  });
  const missingRoot = await rawCid("abort-target");
  const abortedRetain = abortStore.retain(
    "owner-a",
    [missingRoot.cid.toString()],
    {
      signal: abortController.signal,
    },
  );
  await abortEntered.promise;
  abortController.abort(new Error("cancelled by caller"));
  await assert.rejects(abortedRetain, /cancelled by caller/);
  assert.equal(
    db
      .prepare("SELECT count FROM intents WHERE id=? AND cid=?")
      .get("owner-a", missingRoot.cid.toString())?.count,
    1,
  );

  // recoverOwner + reconcile cleans up residual intents and pins
  await baseStore.recoverOwner("owner-a", []);
  const removedPins = await baseStore.reconcile("owner-a", []);
  assert.equal(removedPins, 2);
  assert.equal(db.prepare("SELECT * FROM intents").all().length, 0);
  assert.equal(db.prepare("SELECT * FROM pins").all().length, 0);

  // Now GC can reclaim all unreferenced blocks of rootCid
  const gcAfterCleanup = await baseStore.gc();
  assert.equal(gcAfterCleanup.removedBlocks, graph.blocks.size);
});

test("TC-RET-03: reconcile and reconcileDirect skip prepare for already-pinned roots of other owners", async (t) => {
  const directory = resolve(".cache", `tc-ret-03-reconcile-${randomUUID()}`);
  const rootA = (await rawCid("root-a")).cid.toString();
  const rootB = (await rawCid("root-b")).cid.toString();
  const rootB2 = (await rawCid("root-b2")).cid.toString();
  const directA = (await rawCid("direct-a")).cid.toString();
  const directB = (await rawCid("direct-b")).cid.toString();
  const directB2 = (await rawCid("direct-b2")).cid.toString();

  const preparedRoots: string[] = [];
  const preparedDirect: string[] = [];
  const retention = new Retention(
    directory,
    {
      prepare: (root) => {
        preparedRoots.push(root);
        return Promise.resolve();
      },
      prepareDirect: (root) => {
        preparedDirect.push(root);
        return Promise.resolve();
      },
    },
    { singleProcessCoordination: true },
  );
  t.onTestFinished(async () => {
    await retention.close();
    await rm(directory, { recursive: true, force: true });
  });

  await retention.retain("owner-a", [rootA]);
  await retention.retain("owner-b", [rootB]);
  await retention.confirm("owner-a", [rootA]);
  await retention.confirm("owner-b", [rootB]);
  preparedRoots.length = 0;

  // Replacing owner-b's root prepares ONLY rootB2, skips already-pinned rootA, removes rootB
  const removed = await retention.reconcile("owner-b", [rootB2]);
  assert.equal(removed, 1);
  assert.deepEqual(preparedRoots, [rootB2]);
  assert.deepEqual(retention.pins(), [rootA, rootB2].sort());

  // Reconcile fast-path when toPrepare is empty (using callback roots): no prepare calls
  preparedRoots.length = 0;
  const removedFast = await retention.reconcile("owner-b", () => []);
  assert.equal(removedFast, 1);
  assert.deepEqual(preparedRoots, []);
  assert.deepEqual(retention.pins(), [rootA]);

  // Same check for reconcileDirect
  await retention.retainDirect("owner-a", [directA]);
  await retention.retainDirect("owner-b", [directB]);
  await retention.confirmDirect("owner-a", [directA]);
  await retention.confirmDirect("owner-b", [directB]);
  preparedDirect.length = 0;

  const removedDirect = await retention.reconcileDirect("owner-b", [directB2]);
  assert.equal(removedDirect, 1);
  assert.deepEqual(preparedDirect, [directB2]);
  assert.deepEqual(retention.directPins(), [directA, directB2].sort());

  preparedDirect.length = 0;
  const removedDirectFast = await retention.reconcileDirect(
    "owner-b",
    () => [],
  );
  assert.equal(removedDirectFast, 1);
  assert.deepEqual(preparedDirect, []);
  assert.deepEqual(retention.directPins(), [directA]);
});

test("TC-RET-03 (IpfsStore): withLocalSource shares parent Retention coordinator and reads through derived source", async (t) => {
  const directory = resolve(".cache", `tc-ret-03-shared-${randomUUID()}`);
  const blockA = await rawCid("swarm-a-block");
  const blockB = await rawCid("swarm-b-block");
  const directB = await rawCid("swarm-b-direct");

  const coordEvents: RetentionCoordinationEvent[] = [];
  const sqlEvents: RetentionSqlEvent[] = [];

  const baseStore = new IpfsStore({
    dataDir: directory,
    singleProcessCoordination: true,
    onCoordinationEvent: (event) => coordEvents.push(event),
    onSqlEvent: (event) => sqlEvents.push(event),
  });

  const sourceACalls: string[] = [];
  const sourceBCalls: string[] = [];
  const swarmA = baseStore.withLocalSource({
    block: {
      get: (cid) => {
        const key = CID.parse(cid).toV1().toString();
        sourceACalls.push(key);
        if (key === blockA.cid.toString()) return Promise.resolve(blockA.bytes);
        return Promise.reject(new Error(`Missing in swarm A: ${key}`));
      },
    },
  });
  // Chained withLocalSource still shares the root parent's Retention coordinator
  const swarmB = swarmA.withLocalSource({
    block: {
      get: (cid) => {
        const key = CID.parse(cid).toV1().toString();
        sourceBCalls.push(key);
        if (key === blockB.cid.toString()) return Promise.resolve(blockB.bytes);
        if (key === directB.cid.toString())
          return Promise.resolve(directB.bytes);
        return Promise.reject(new Error(`Missing in swarm B: ${key}`));
      },
    },
  });

  t.onTestFinished(async () => {
    await swarmB.close();
    await swarmA.close();
    await baseStore.close();
    await rm(directory, { recursive: true, force: true });
  });

  await Promise.all([
    swarmA.retain("swarm-a", [blockA.cid.toString()]),
    swarmB.retain("swarm-b", [blockB.cid.toString()]),
    swarmA.registerOwnerAsync("swarm-a-reg", []),
    swarmB.registerDirectOwnerAsync("swarm-b-reg", []),
    swarmB.retainDirect("swarm-b-direct", [directB.cid.toString()]),
  ]);

  assert.deepEqual(sourceACalls, [blockA.cid.toString()]);
  assert.deepEqual(
    sourceBCalls.sort(),
    [blockB.cid.toString(), directB.cid.toString()].sort(),
  );
  assert.deepEqual(
    baseStore.pins(),
    [blockA.cid.toString(), blockB.cid.toString()].sort(),
  );
  assert.deepEqual(baseStore.directPins(), [directB.cid.toString()]);

  // All derived operations emitted telemetry through the shared parent coordinator
  assert.ok(coordEvents.some((e) => e.op === "retain" && e.phase === "wait"));
  assert.ok(coordEvents.some((e) => e.op === "retain" && e.phase === "hold"));
  assert.ok(
    coordEvents.some((e) => e.op === "retain" && e.phase === "prepare"),
  );
  assert.ok(
    coordEvents.some((e) => e.op === "registerAsync" && e.phase === "hold"),
  );
  assert.ok(
    coordEvents.some(
      (e) => e.op === "registerDirectAsync" && e.phase === "hold",
    ),
  );
  assert.ok(sqlEvents.some((e) => e.op === "exec"));
  assert.ok(sqlEvents.some((e) => e.op === "get"));
  assert.ok(sqlEvents.some((e) => e.op === "all"));
  assert.ok(sqlEvents.some((e) => e.op === "run"));
  assert.ok(sqlEvents.some((e) => e.op === "tx"));

  // Closing derived stores does not close the parent's shared Retention coordinator
  await swarmA.close();
  await swarmB.close();
  await baseStore.registerOwnerAsync("parent-still-alive", []);
});

test("singleProcessCoordination fast path, wait-queue abort, closed errors, and telemetry resilience", async (t) => {
  const directory = resolve(".cache", `retention-single-proc-${randomUUID()}`);
  const root = (await rawCid("sp-root")).cid.toString();
  const coordEvents: RetentionCoordinationEvent[] = [];
  const sqlEvents: RetentionSqlEvent[] = [];

  const retention = new Retention(
    directory,
    { prepare: () => Promise.resolve() },
    {
      singleProcessCoordination: true,
      onCoordinationEvent: (event) => {
        coordEvents.push(event);
        if (event.op === "register" && !event.error) {
          throw new Error("ignored coordination telemetry failure");
        }
      },
      onSqlEvent: (event) => {
        sqlEvents.push(event);
        if (event.op === "run") {
          throw new Error("ignored sql telemetry failure");
        }
      },
    },
  );
  let closed = false;
  t.onTestFinished(async () => {
    if (!closed) await retention.close();
    await rm(directory, { recursive: true, force: true });
  });

  // Sync register succeeds even when telemetry callbacks throw
  retention.register("sync-owner", [root]);
  retention.registerDirect("sync-direct", [root]);

  // Sync register error emits hold event with error and rethrows
  assert.throws(() => {
    retention.register("", [root]);
  }, /stable retention owner/);
  assert.ok(
    coordEvents.some(
      (e) => e.op === "register" && e.phase === "hold" && e.error !== undefined,
    ),
  );

  // Hold the single-process queue via maintain() to test waitForTurn abort & sync contention
  const holdEntered = deferred();
  const holdGate = deferred();
  const holder = retention.maintain(async () => {
    holdEntered.resolve();
    await holdGate.promise;
  });
  await holdEntered.promise;

  // Sync register while queue is busy fails immediately with retention_unfinished
  assert.throws(
    () => {
      retention.register("busy-owner", []);
    },
    {
      code: "retention_unfinished",
    },
  );

  // Queued async call aborted while waiting in waitForTurn
  const waiterController = new AbortController();
  const abortedWaiter = retention.registerAsync(
    "aborted-waiter",
    [],
    waiterController.signal,
  );
  const survivingWaiter = retention.registerAsync(
    "surviving-waiter",
    [],
    new AbortController().signal,
  );
  waiterController.abort(new Error("waiter aborted"));
  await assert.rejects(abortedWaiter, /waiter aborted/);
  assert.ok(
    coordEvents.some(
      (e) =>
        e.op === "registerAsync" &&
        e.phase === "wait" &&
        e.error === "waiter aborted",
    ),
  );

  holdGate.resolve();
  await Promise.all([holder, survivingWaiter]);

  // Action error inside single-process lock emits hold error and wraps as retention_unfinished
  await assert.rejects(retention.unpin(root), { code: "retention_unfinished" });
  assert.ok(
    coordEvents.some(
      (e) => e.op === "unpin" && e.phase === "hold" && e.error !== undefined,
    ),
  );

  // Trigger a SQL error so onSqlEvent records error branch
  await retention.stage("sess-1", root, () => Promise.resolve());
  const db = new DatabaseSync(join(directory, "retention.sqlite"));
  db.exec(
    "CREATE TRIGGER fail_stage_delete BEFORE DELETE ON stages BEGIN SELECT RAISE(FAIL,'sql boom'); END",
  );
  await assert.rejects(retention.discard("sess-1"), {
    code: "retention_unfinished",
  });
  db.exec("DROP TRIGGER fail_stage_delete");
  db.close();
  assert.ok(sqlEvents.some((e) => e.error?.includes("sql boom")));

  // Closed coordinator rejects both sync register and async lock
  closed = true;
  await retention.close();
  assert.throws(
    () => {
      retention.register("after-close", []);
    },
    {
      code: "retention_unfinished",
    },
  );
  await assert.rejects(retention.registerAsync("after-close", []), {
    code: "retention_unfinished",
  });
  assert.ok(
    coordEvents.some(
      (e) =>
        e.op === "registerAsync" &&
        e.phase === "wait" &&
        e.error === "Retention coordination is unavailable.",
    ),
  );
});

test("multi-process coordination error paths, stageBatch rollback, prepareDirect fallback, and concurrent unpin/recover races", async (t) => {
  const directory = resolve(".cache", `retention-edges-${randomUUID()}`);
  const root1 = (await rawCid("edge-1")).cid.toString();
  const root2 = (await rawCid("edge-2")).cid.toString();
  const root3 = (await rawCid("edge-3")).cid.toString();
  const directRoot = (await rawCid("edge-direct")).cid.toString();

  const coordEvents: RetentionCoordinationEvent[] = [];
  const preparedFallback: string[] = [];
  const pinGateEntered = deferred();
  const pinGate = deferred();
  const retainRaceEntered = deferred();
  const retainRaceGate = deferred();

  // Intentionally omit prepareDirect to exercise fallback to prepare
  const retention = new Retention(
    directory,
    {
      prepare: async (root) => {
        preparedFallback.push(root);
        if (root === root2) {
          pinGateEntered.resolve();
          await pinGate.promise;
        }
        if (root === root3) {
          retainRaceEntered.resolve();
          await retainRaceGate.promise;
        }
      },
    },
    {
      singleProcessCoordination: false,
      onCoordinationEvent: (event) => coordEvents.push(event),
    },
  );
  let closed = false;
  t.onTestFinished(async () => {
    pinGate.resolve();
    retainRaceGate.resolve();
    if (!closed) await retention.close();
    await rm(directory, { recursive: true, force: true });
  });

  // Multi-process register error emits hold event with error
  assert.throws(() => {
    retention.register("", [root1]);
  }, /stable retention owner/);
  assert.ok(
    coordEvents.some(
      (e) => e.op === "register" && e.phase === "hold" && e.error !== undefined,
    ),
  );

  // retainDirect falls back to port.prepare when prepareDirect is undefined
  await retention.retainDirect("owner-d", [directRoot]);
  assert.ok(preparedFallback.includes(directRoot));
  assert.deepEqual(retention.directPins(), [directRoot]);

  // stageBatch empty entries fast-return
  await retention.stageBatch("empty-session", []);

  // Pin root1 first, then stageBatch with already-pinned root1 + new root2 where second write fails
  await retention.pin(root1);
  assert.deepEqual(retention.pins(), [root1]);
  await assert.rejects(
    retention.stageBatch("rollback-session", [
      { cid: root1, write: () => Promise.resolve() },
      { cid: root2, write: () => Promise.resolve() },
      { cid: root3, write: () => Promise.reject(new Error("disk full")) },
    ]),
    { code: "retention_unfinished" },
  );
  // root1 stayed pinned, root2 was rolled back to staged
  assert.deepEqual(retention.pins(), [root1]);
  const db = new DatabaseSync(join(directory, "retention.sqlite"));
  assert.equal(
    db.prepare("SELECT phase FROM pins WHERE cid=?").get(root2)?.phase,
    "staged",
  );
  db.close();
  await retention.discard("rollback-session");

  // pin(root2) while unpin(root2) runs concurrently during lock-free prepare:
  // Phase 2 sees pinPhase === undefined and does not re-pin
  const pinPromise = retention.pin(root2);
  await pinGateEntered.promise;
  await retention.unpin(root2);
  pinGate.resolve();
  await pinPromise;
  assert.ok(!retention.pins().includes(root2));

  // retain(root3) while recover() clears owner & intent during lock-free prepare:
  // Phase 3 sees !referenced.has(root3) and does not mark root3 as pinned
  const retainPromise = retention.retain("race-owner", [root3]);
  await retainRaceEntered.promise;
  await retention.recover("race-owner", []);
  retainRaceGate.resolve();
  await retainPromise;
  assert.ok(!retention.pins().includes(root3));

  // Multi-process closed state rejects register and lock with wait error
  closed = true;
  await retention.close();
  assert.throws(
    () => {
      retention.register("closed-mp", []);
    },
    {
      code: "retention_unfinished",
    },
  );
  await assert.rejects(retention.registerAsync("closed-mp", []), {
    code: "retention_unfinished",
  });
});

test("retention edge branches: pinDirect/finish/reconcile/importBatch races, first-entry stageBatch failure, and ContentError passthrough", async (t) => {
  const directory = resolve(".cache", `retention-races-${randomUUID()}`);
  const rootA = (await rawCid("race-a")).cid.toString();
  const rootB = (await rawCid("race-b")).cid.toString();
  const rootC = (await rawCid("race-c")).cid.toString();
  const rootD = (await rawCid("race-d")).cid.toString();
  const directA = (await rawCid("race-direct-a")).cid.toString();

  const gates = new Map<
    string,
    { entered: ReturnType<typeof deferred>; gate: ReturnType<typeof deferred> }
  >();
  const gateFor = (cid: string) => {
    const g = { entered: deferred(), gate: deferred() };
    gates.set(cid, g);
    return g;
  };
  const pinDirectGate = gateFor(directA);
  const finishGate = gateFor(rootB);
  const reconcileGate = gateFor(rootC);
  const importGate = gateFor(rootD);

  const retention = new Retention(
    directory,
    {
      prepare: async (root) => {
        if (root === rootA) {
          throw new (await import("../src/errors.js")).ContentError(
            "retention_unfinished",
            "already wrapped",
          );
        }
        const entry = gates.get(root);
        if (entry) {
          entry.entered.resolve();
          await entry.gate.promise;
        }
      },
      prepareDirect: async (root) => {
        const entry = gates.get(root);
        if (entry) {
          entry.entered.resolve();
          await entry.gate.promise;
        }
      },
    },
    { singleProcessCoordination: true },
  );
  t.onTestFinished(async () => {
    for (const { gate } of gates.values()) gate.resolve();
    await retention.close();
    await rm(directory, { recursive: true, force: true });
  });

  // wrapUnfinished preserves existing retention_unfinished ContentError directly
  await assert.rejects(
    retention.retain("err-owner", [rootA]),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, "already wrapped");
      return true;
    },
  );
  await retention.recover("err-owner", []);
  await retention.reconcile("err-owner", []);

  // stageBatch failure on very first entry (written.size === 0) skips rollback lock
  await assert.rejects(
    retention.stageBatch("first-fail", [
      { cid: rootA, write: () => Promise.reject(new Error("first failed")) },
    ]),
    { code: "retention_unfinished" },
  );
  await retention.discard("first-fail");

  // pinDirect concurrently unpinned during lock-free prepareDirect does not re-pin
  const pinDirectPromise = retention.pinDirect(directA);
  await pinDirectGate.entered.promise;
  await retention.unpinDirect(directA);
  pinDirectGate.gate.resolve();
  await pinDirectPromise;
  assert.ok(!retention.directPins().includes(directA));

  // finish concurrently cleared by recover during lock-free prepare does not mark pinned
  await retention.stage("fin-owner/s1", rootB, () => Promise.resolve());
  const finishPromise = retention.finish("fin-owner/s1", rootB, "fin-owner");
  await finishGate.entered.promise;
  await retention.recover("fin-owner", []);
  finishGate.gate.resolve();
  await finishPromise;
  assert.ok(!retention.pins().includes(rootB));

  // reconcile concurrently cleared by recover during lock-free prepare does not mark pinned
  const reconcilePromise = retention.reconcile("rec-owner", [rootC]);
  await reconcileGate.entered.promise;
  await retention.recover("rec-owner", []);
  reconcileGate.gate.resolve();
  await reconcilePromise;
  assert.ok(!retention.pins().includes(rootC));

  // importBatch concurrently cleared by recover during lock-free prepare does not mark pinned
  const importPromise = retention.importBatch(
    "imp-owner/s1",
    [{ cid: rootD, write: () => Promise.resolve() }],
    rootD,
    "imp-owner",
  );
  await importGate.entered.promise;
  await retention.recover("imp-owner", []);
  importGate.gate.resolve();
  await importPromise;
  assert.ok(!retention.pins().includes(rootD));

  // importBatch without owner on an already-pinned root preserves pinned phase
  gates.delete(rootB);
  await retention.pin(rootB);
  await retention.importBatch(
    "no-owner/s1",
    [{ cid: rootB, write: () => Promise.resolve() }],
    rootB,
  );
  await retention.finish("no-owner/s2", rootB);
  assert.ok(retention.pins().includes(rootB));
});

test("configuration validates singleProcessCoordination, onCoordinationEvent, and onSqlEvent", () => {
  const onCoordinationEvent = () => {};
  const onSqlEvent = () => {};
  const valid = validateConfiguration({
    dataDir: ".cache/valid-dir",
    singleProcessCoordination: true,
    onCoordinationEvent,
    onSqlEvent,
  });
  assert.equal(valid.singleProcessCoordination, true);
  assert.equal(valid.onCoordinationEvent, onCoordinationEvent);
  assert.equal(valid.onSqlEvent, onSqlEvent);

  assert.throws(
    () =>
      validateConfiguration({
        dataDir: ".cache/valid-dir",
        singleProcessCoordination: "true",
      }),
    /singleProcessCoordination must be a boolean/,
  );
  assert.throws(
    () =>
      validateConfiguration({
        dataDir: ".cache/valid-dir",
        onCoordinationEvent: "not-a-fn",
      }),
    /onCoordinationEvent must be a function/,
  );
  assert.throws(
    () =>
      validateConfiguration({
        dataDir: ".cache/valid-dir",
        onSqlEvent: 42,
      }),
    /onSqlEvent must be a function/,
  );
});

test("aborted tail waiter does not delete coordination queue entry while holder A is still active", async (t) => {
  const directory = resolve(
    ".cache",
    `retention-abort-queue-race-${randomUUID()}`,
  );
  const retention = new Retention(
    directory,
    { prepare: () => Promise.resolve() },
    { singleProcessCoordination: true },
  );
  t.onTestFinished(async () => {
    await retention.close();
    await rm(directory, { recursive: true, force: true });
  });

  const holderAEntered = deferred();
  const holderAGate = deferred();
  const callerDEntered = deferred();
  let activeHolders = 0;
  let maxConcurrentHolders = 0;
  let waiterBEntered = false;
  let callerDStarted = false;

  // Holder A enters the critical section and holds the lock
  const holderA = retention.maintain(async () => {
    activeHolders += 1;
    maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
    holderAEntered.resolve();
    try {
      await holderAGate.promise;
    } finally {
      activeHolders -= 1;
    }
  });
  await holderAEntered.promise;

  // Waiter B queues behind A as the current tail, then aborts while A is still running
  const abortB = new AbortController();
  const waiterB = retention.maintain(() => {
    waiterBEntered = true;
    return Promise.resolve();
  }, abortB.signal);
  abortB.abort(new Error("waiter B aborted"));
  await assert.rejects(waiterB, /waiter B aborted/);

  // Queue entry must remain active while A is still holding the lock
  assert.throws(
    () => {
      retention.register("busy-after-abort", []);
    },
    { code: "retention_unfinished" },
  );

  // Caller D arrives while A is still running and must NOT enter concurrently with A
  const callerD = retention.maintain(() => {
    callerDStarted = true;
    activeHolders += 1;
    maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
    callerDEntered.resolve();
    activeHolders -= 1;
    return Promise.resolve();
  });

  await new Promise((resolveTimer) => setTimeout(resolveTimer, 20));
  assert.equal(callerDStarted, false);
  assert.equal(waiterBEntered, false);
  assert.equal(maxConcurrentHolders, 1);

  // Release A; D should now run exclusively and the queue should clean up afterwards
  holderAGate.resolve();
  await Promise.all([holderA, callerD]);
  await callerDEntered.promise;

  assert.equal(callerDStarted, true);
  assert.equal(waiterBEntered, false);
  assert.equal(maxConcurrentHolders, 1);

  // Yield for tail.finally() cleanup and verify the queue entry is deleted
  await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
  retention.register("after-cleanup", []);
});

test("reconcile isolates owner preparation from unrelated owners with missing-block intents", async (t) => {
  const directory = resolve(
    ".cache",
    `retention-reconcile-isolation-${randomUUID()}`,
  );
  const store = new IpfsStore({ dataDir: directory });
  t.onTestFinished(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  // Build a DAG where the child block is missing locally
  const missingChild = await rawCid("missing-child-block");
  const brokenParentBytes = dagPb.encode({
    Data: new Uint8Array([0x08, 0x01]),
    Links: [
      {
        Name: "broken",
        Tsize: missingChild.bytes.byteLength,
        Hash: missingChild.cid,
      },
    ],
  });
  const brokenParentCid = CID.createV1(
    dagPb.code,
    await sha256.digest(brokenParentBytes),
  );
  await store.put(brokenParentCid, brokenParentBytes);

  const healthyA = await rawCid("healthy-a");
  const healthyB = await rawCid("healthy-b");
  await store.put(healthyA.cid, healthyA.bytes);
  await store.put(healthyB.cid, healthyB.bytes);

  // owner-broken leaves a durable intent and pin-pending entry for brokenParentCid
  await assert.rejects(
    store.retain("owner-broken", [brokenParentCid.toString()]),
    { code: "retention_unfinished" },
  );

  // Unrelated owner-healthy must NOT be head-of-line blocked during reconcile
  await store.retain("owner-healthy", [healthyA.cid.toString()]);
  await store.confirmRetained("owner-healthy", [healthyA.cid.toString()]);
  const removed = await store.reconcile("owner-healthy", [
    healthyB.cid.toString(),
  ]);
  assert.equal(removed, 1);
  assert.ok(store.pins().includes(healthyB.cid.toString()));
  assert.ok(!store.pins().includes(healthyA.cid.toString()));

  // owner-broken itself still sees its own unfinished intent until recoverOwner
  await assert.rejects(store.reconcile("owner-broken", []), {
    code: "retention_unfinished",
  });
  await store.recoverOwner("owner-broken", []);
  await store.reconcile("owner-broken", []);
});
