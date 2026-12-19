import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, test } from "vitest";
import { ContentError, IpfsStore, type GatewayClient } from "../src/index.js";
import {
  canonicalizeGatewayConfig,
  GatewayGenerationManager,
  gatewayEndpointsEqual,
  setGatewayClientFactoryForTesting,
} from "../src/gateway-generation.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockGatewayPort {
  readonly urls: readonly string[];
  readonly client: GatewayClient;
  readonly gets: Array<{ cid: string; signal?: AbortSignal }>;
  closeCalls: number;
}

function createMockGatewayPort(
  urls: readonly string[],
  handler: (cid: string, signal?: AbortSignal) => Promise<Uint8Array>,
  closeHandler?: () => Promise<void>,
): MockGatewayPort {
  const gets: Array<{ cid: string; signal?: AbortSignal }> = [];
  const port: MockGatewayPort = {
    urls,
    gets,
    closeCalls: 0,
    client: {
      block: {
        get: (cid, options) => {
          gets.push({
            cid,
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          return handler(cid, options?.signal);
        },
      },
      close: () => {
        port.closeCalls += 1;
        return closeHandler ? closeHandler() : Promise.resolve();
      },
    },
  };
  return port;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  setGatewayClientFactoryForTesting(undefined);
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  mkdirSync(resolve(".cache"), { recursive: true });
  const dir = await mkdtemp(
    join(resolve(".cache"), `${prefix}-${randomUUID().slice(0, 8)}-`),
  );
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe(
  "GatewayGenerationManager lifecycle, canonicalization, and adapter guards",
  { tags: ["unit"] },
  () => {
    test("canonicalizes gateway configurations and rejects malformed inputs", () => {
      expect(canonicalizeGatewayConfig(undefined)).toEqual({
        gateway: undefined,
        urls: [],
      });
      expect(canonicalizeGatewayConfig("http://127.0.0.1:8080")).toEqual({
        gateway: "http://127.0.0.1:8080/",
        urls: ["http://127.0.0.1:8080/"],
      });
      expect(
        canonicalizeGatewayConfig([
          "http://127.0.0.1:8080",
          "https://gw.example/sub",
        ]),
      ).toEqual({
        gateway: ["http://127.0.0.1:8080/", "https://gw.example/sub"],
        urls: ["http://127.0.0.1:8080/", "https://gw.example/sub"],
      });
      expect(
        gatewayEndpointsEqual(
          ["http://127.0.0.1:8080/"],
          ["http://127.0.0.1:8080/"],
        ),
      ).toBe(true);
      expect(
        gatewayEndpointsEqual(
          ["http://127.0.0.1:8080/"],
          ["http://127.0.0.1:8081/"],
        ),
      ).toBe(false);

      for (const invalid of [
        "",
        "   ",
        "not-a-url",
        "ftp://example.test",
        "http://user:pass@127.0.0.1:8080",
        "http://127.0.0.1:8080/?a=1",
        "http://127.0.0.1:8080/#frag",
        [],
        Array.from({ length: 17 }, (_, i) => `http://127.0.0.1:${8000 + i}`),
        ["http://127.0.0.1:8080", "http://127.0.0.1:8080/"],
        123 as unknown as string,
      ]) {
        expect(() => canonicalizeGatewayConfig(invalid)).toThrow();
      }
    });

    test("enforces one-use prepare/commit/discard transitions, stale guards, and no-op reuse", async () => {
      const created: MockGatewayPort[] = [];
      const manager = new GatewayGenerationManager(undefined, (urls) => {
        const port = createMockGatewayPort(urls, () =>
          Promise.reject(new Error("unused")),
        );
        created.push(port);
        return port.client;
      });

      expect(manager.generation).toBe(0);
      expect(manager.gateway).toBeUndefined();

      // No-op undefined -> undefined does not bump generation or allocate client.
      const noop0 = manager.prepareChange(undefined);
      expect(noop0.changed).toBe(false);
      noop0.commit();
      expect(manager.generation).toBe(0);
      expect(created).toHaveLength(0);
      expect(() => {
        noop0.commit();
      }).toThrow(/already been finalized/);
      await noop0.discard(); // Safe no-op after commit.

      // Prepare A, discard unused candidate -> closes candidate once, leaves gen 0 active.
      const discarded = manager.prepareChange("http://127.0.0.1:9001");
      expect(discarded.changed).toBe(true);
      expect(created).toHaveLength(1);
      await discarded.discard();
      await discarded.discard(); // Idempotent.
      expect(created[0]!.closeCalls).toBe(1);
      expect(() => {
        discarded.commit();
      }).toThrow(/already been finalized/);
      expect(manager.generation).toBe(0);

      // Prepare stale & fresh concurrently; committing fresh invalidates stale.
      const stale = manager.prepareChange("http://127.0.0.1:9002");
      const fresh = manager.prepareChange("http://127.0.0.1:9003");
      fresh.commit();
      expect(manager.generation).toBe(1);
      expect(manager.gateway).toBe("http://127.0.0.1:9003/");
      expect(() => {
        stale.commit();
      }).toThrow(/stale/);
      await stale.discard();
      expect(created[1]!.closeCalls).toBe(1);

      // Equivalent URL (trailing slash / single-element array) is a no-op without rotating client.
      const sameUrl = manager.prepareChange(["http://127.0.0.1:9003/"]);
      expect(sameUrl.changed).toBe(false);
      const countBefore = created.length;
      sameUrl.commit();
      expect(created).toHaveLength(countBefore);
      expect(manager.generation).toBe(1);
      expect(manager.gateway).toEqual(["http://127.0.0.1:9003/"]);
      expect(Object.isFrozen(manager.gateway)).toBe(true);

      // Close seals manager and closes active client once.
      await manager.close();
      expect(created[2]!.closeCalls).toBe(1);
      expect(() => manager.prepareChange("http://127.0.0.1:9004")).toThrow(
        /closed/,
      );
    });

    test("rejects prepareGatewayChange on closed, scoped, custom-source, and fromClient stores", async () => {
      const dir = await makeTempDir("gw-guards");
      const root = new IpfsStore({ dataDir: dir });
      const scoped = root.scope();
      const overlay = root.withLocalSource({
        block: { get: () => Promise.reject(new Error("overlay miss")) },
      });
      const fromMem = IpfsStore.fromClient({
        block: { get: () => Promise.reject(new Error("mem miss")) },
      });
      const fromDisk = IpfsStore.fromClient(
        {
          block: { get: () => Promise.reject(new Error("disk miss")) },
        },
        {},
        dir,
      );
      cleanups.push(async () => {
        await Promise.allSettled([
          scoped.close(),
          overlay.close(),
          fromMem.close(),
          fromDisk.close(),
          root.close(),
        ]);
      });

      // Configuration snapshot omits gateway when unset and stays serializable.
      expect("gateway" in root.configuration).toBe(false);
      expect(JSON.parse(JSON.stringify(root.configuration))).toMatchObject({
        backend: "local",
        dataDir: dir,
      });

      for (const forbidden of [scoped, overlay, fromMem, fromDisk]) {
        expect(() =>
          forbidden.prepareGatewayChange("http://127.0.0.1:8080"),
        ).toThrow(ContentError);
      }

      // Prepared before close cannot commit after close.
      const pendingBeforeClose = root.prepareGatewayChange(
        "http://127.0.0.1:8080",
      );
      await root.close();
      expect(() => {
        pendingBeforeClose.commit();
      }).toThrow(/closed/);
      await pendingBeforeClose.discard();
      expect(() => root.prepareGatewayChange("http://127.0.0.1:8081")).toThrow(
        /closed/,
      );
    });
  },
);

describe(
  "IpfsStore live gateway rotation, overlay isolation, draining, and cleanup errors",
  { tags: ["mock"] },
  () => {
    test("same-CID overlap across generations isolates both root and withLocalSource overlay and closes retired client once", async () => {
      const dir = await makeTempDir("gw-overlap");
      const bytesX = Buffer.from("overlap-cid-x");
      const cidX = CID.createV1(0x55, await sha256.digest(bytesX)).toString();
      const gateA = deferred<Uint8Array>();
      const gateB = deferred<Uint8Array>();
      const enteredA = deferred<void>();
      const ports = new Map<string, MockGatewayPort>();

      setGatewayClientFactoryForTesting((urls) => {
        const key = urls[0]!;
        const port = createMockGatewayPort(urls, () => {
          if (key.includes(":9101")) {
            enteredA.resolve();
            return gateA.promise;
          }
          return gateB.promise;
        });
        ports.set(key, port);
        return port.client;
      });

      const root = new IpfsStore({
        dataDir: dir,
        gateway: "http://127.0.0.1:9101",
      });
      const scope = root.scope();
      const overlay = root.withLocalSource({
        block: {
          get: (cid, opts) => root.block.get(cid, opts),
        },
      });
      cleanups.push(async () => {
        gateA.resolve(bytesX);
        gateB.resolve(bytesX);
        await Promise.allSettled([
          overlay.close(),
          scope.close(),
          root.close(),
        ]);
      });

      // Only one gateway client created (withLocalSource must not create a second unused client).
      expect(ports.size).toBe(1);
      const portA = ports.get("http://127.0.0.1:9101/")!;

      // Start stalled read on overlay (generation 0 -> Gateway A).
      const oldOverlayRead = overlay.block.get(cidX);
      await enteredA.promise;
      expect(portA.gets).toHaveLength(1);

      // Rotate live to Gateway B while oldOverlayRead is still pending on Gateway A.
      const change = root.prepareGatewayChange("http://127.0.0.1:9102");
      expect(change.changed).toBe(true);
      change.commit();
      expect(root.configuration.gateway).toBe("http://127.0.0.1:9102/");
      expect(scope.configuration.gateway).toBe("http://127.0.0.1:9102/");
      expect(overlay.configuration.gateway).toBe("http://127.0.0.1:9102/");

      const portB = ports.get("http://127.0.0.1:9102/")!;
      // Gateway A must NOT be closed yet because oldOverlayRead holds a lease.
      expect(portA.closeCalls).toBe(0);

      // New miss on BOTH overlay and scope after commit must NOT join stale Gen 0 pending entry!
      const newOverlayRead = overlay.block.get(cidX);
      const newScopeRead = scope.block.get(cidX);
      gateB.resolve(bytesX);
      expect(Buffer.from(await newOverlayRead)).toEqual(bytesX);
      expect(Buffer.from(await newScopeRead)).toEqual(bytesX);
      expect(portB.gets).toHaveLength(1);

      // Completing Gen 0 drains and closes retired Gateway A exactly once.
      gateA.resolve(bytesX);
      expect(Buffer.from(await oldOverlayRead)).toEqual(bytesX);
      await Promise.resolve();
      expect(portA.closeCalls).toBe(1);

      // Root close closes active Gateway B once and does not re-close Gateway A.
      await overlay.close();
      await scope.close();
      await root.close();
      expect(portA.closeCalls).toBe(1);
      expect(portB.closeCalls).toBe(1);
    });

    test("old generation failure does not poison new generation; reset stops new misses while preserving cached reads", async () => {
      const dir = await makeTempDir("gw-reset");
      const bytes1 = Buffer.from("block-fail-old-succeed-new");
      const cid1 = CID.createV1(0x55, await sha256.digest(bytes1)).toString();
      const bytes2 = Buffer.from("block-cold-after-reset");
      const cid2 = CID.createV1(0x55, await sha256.digest(bytes2)).toString();
      const gateA = deferred<Uint8Array>();
      const enteredA = deferred<void>();
      const ports = new Map<string, MockGatewayPort>();

      setGatewayClientFactoryForTesting((urls) => {
        const key = urls[0]!;
        const port = createMockGatewayPort(urls, (cid) => {
          if (key.includes(":9201")) {
            enteredA.resolve();
            return gateA.promise;
          }
          if (cid === cid1) return Promise.resolve(bytes1);
          return Promise.reject(new Error("not found"));
        });
        ports.set(key, port);
        return port.client;
      });

      const root = new IpfsStore({
        dataDir: dir,
        gateway: "http://127.0.0.1:9201",
      });
      cleanups.push(() => root.close());

      // Start read on Gateway A, swap to Gateway B, fail Gateway A -> Gen 1 still succeeds!
      const readOld = root.block.get(cid1);
      await enteredA.promise;
      root.prepareGatewayChange("http://127.0.0.1:9202").commit();
      const oldFailure = expect(readOld).rejects.toThrow(/gateway A failed/);
      gateA.reject(new Error("gateway A failed"));
      await oldFailure;
      expect(ports.get("http://127.0.0.1:9201/")!.closeCalls).toBe(1);

      // Gen 1 succeeds and caches cid1 locally.
      expect(Buffer.from(await root.block.get(cid1))).toEqual(bytes1);

      // Reset to undefined -> cold cid2 misses immediately with zero upstream requests; cached cid1 still hits offline!
      root.prepareGatewayChange(undefined).commit();
      expect("gateway" in root.configuration).toBe(false);
      const portB = ports.get("http://127.0.0.1:9202/")!;
      expect(portB.closeCalls).toBe(1);
      const bGetsBefore = portB.gets.length;

      await expect(root.block.get(cid2)).rejects.toMatchObject({
        code: "missing_block",
      });
      expect(portB.gets.length).toBe(bGetsBefore);
      expect(Buffer.from(await root.block.get(cid1))).toEqual(bytes1);

      // Corrupt local block still fails without calling any gateway even after re-enabling one.
      root.prepareGatewayChange("http://127.0.0.1:9203").commit();
      const portC = ports.get("http://127.0.0.1:9203/")!;
      await writeFile(join(dir, "blocks", cid1), Buffer.from("corrupted!"));
      const freshScope = root.scope();
      cleanups.push(() => freshScope.close());
      await expect(freshScope.block.get(cid1)).rejects.toThrow(
        /verification failed/,
      );
      expect(portC.gets).toHaveLength(0);
    });

    test("surfaces retired client cleanup failures on root close and honors policy-gated hints across generations", async () => {
      const dir = await makeTempDir("gw-cleanup");
      const bytesH = Buffer.from("hinted-after-rotate");
      const cidH = CID.createV1(0x55, await sha256.digest(bytesH));
      const ports = new Map<string, MockGatewayPort>();

      setGatewayClientFactoryForTesting((urls) => {
        const key = urls[0]!;
        const port = createMockGatewayPort(
          urls,
          () => Promise.resolve(bytesH),
          key.includes(":9301")
            ? () => Promise.reject(new Error("retired close boom"))
            : () => Promise.resolve(),
        );
        ports.set(key, port);
        return port.client;
      });

      const root = new IpfsStore({
        dataDir: dir,
        gateway: "http://127.0.0.1:9301",
      });

      // Rotate away from :9301; its retired close fails silently in background and must surface on root.close().
      root.prepareGatewayChange("http://127.0.0.1:9302").commit();
      await Promise.resolve();
      expect(ports.get("http://127.0.0.1:9301/")!.closeCalls).toBe(1);

      // Hinted read uses Gen 1 (:9302) as primary and succeeds without hitting retired :9301.
      const node = await root.read(cidH, {
        hints: ["http://127.0.0.1:9399"],
        allowGateway: () => false,
      });
      assert.equal(node.type, "raw");
      const chunks: Uint8Array[] = [];
      for await (const chunk of node.content()) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(bytesH);
      expect(ports.get("http://127.0.0.1:9301/")!.gets).toHaveLength(0);
      expect(ports.get("http://127.0.0.1:9302/")!.gets).toHaveLength(1);

      await expect(root.close()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof AggregateError &&
          err.errors.length === 1 &&
          String(err.errors[0]).includes("retired close boom"),
      );
    });
  },
);
