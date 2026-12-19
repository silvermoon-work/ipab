import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, expect, test, vi } from "vitest";
import { createIpfsGatewayClient, GatewayReadError } from "../src/index.js";
import {
  setGatewayPhaseObserverForTesting,
  type GatewayAttemptPhases,
} from "../src/gateway.js";

interface MockHeliaNode {
  blockstore: {
    get: (
      cid: CID,
      options?: { signal?: AbortSignal },
    ) => AsyncIterable<Uint8Array>;
  };
  stop: () => Promise<void>;
}

const { onLoad, createNodeImpl, trustlessGatewayImpl, httpGatewayRoutingImpl } =
  vi.hoisted(() => ({
    onLoad: vi.fn<() => void>(),
    createNodeImpl: vi.fn<(options: unknown) => Promise<MockHeliaNode>>(),
    trustlessGatewayImpl: vi.fn<(options: unknown) => unknown>(
      (options) => options,
    ),
    httpGatewayRoutingImpl: vi.fn<(options: unknown) => unknown>(
      (options) => options,
    ),
  }));

vi.mock("@helia/http", () => {
  onLoad();
  return {
    createHeliaHTTP: (options: unknown) => createNodeImpl(options),
  };
});
vi.mock("@helia/block-brokers", () => ({
  trustlessGateway: (options: unknown) => trustlessGatewayImpl(options),
}));
vi.mock("@helia/routers", () => ({
  httpGatewayRouting: (options: unknown) => httpGatewayRoutingImpl(options),
}));

afterEach(() => {
  setGatewayPhaseObserverForTesting(undefined);
  vi.useRealTimers();
  vi.clearAllMocks();
});

test(
  "loads the gateway on demand and honors cancellation during import",
  { tags: ["mock"] },
  async () => {
    createNodeImpl.mockImplementation(() => {
      throw new Error("A canceled read must not start a gateway node.");
    });
    const client = createIpfsGatewayClient("http://127.0.0.1:1");
    const cid = CID.createV1(0x55, await sha256.digest(new Uint8Array()));
    const controller = new AbortController();
    const reason = new Error("Canceled during gateway load.");
    onLoad.mockImplementationOnce(() => {
      controller.abort(reason);
    });
    try {
      expect(onLoad).not.toHaveBeenCalled();
      await expect(
        client.block.get(cid.toString(), { signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(onLoad).toHaveBeenCalledOnce();
    } finally {
      await client.close();
    }
    expect(createNodeImpl).not.toHaveBeenCalled();
  },
);

test(
  "single-source cold initialization exceeding 5s succeeds within total budget and records bounded phases",
  { tags: ["mock"] },
  async () => {
    vi.useFakeTimers();
    const payload = Buffer.from("cold-start-verified-bytes");
    const cid = CID.createV1(0x55, await sha256.digest(payload));
    const phases: GatewayAttemptPhases[] = [];
    setGatewayPhaseObserverForTesting((entry) => phases.push(entry));

    const stopSpy = vi.fn(() => Promise.resolve());
    let blockstoreGets = 0;

    createNodeImpl.mockImplementation(async (options) => {
      // Simulate 6s cold initialization delay on Windows.
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      const opts = options as {
        blockBrokers?: Array<{
          transformRequestInit?: (init: RequestInit) => RequestInit;
        }>;
      };
      const broker = opts.blockBrokers?.[0];
      return {
        blockstore: {
          async *get(_targetCid, req) {
            blockstoreGets += 1;
            const prepared = broker?.transformRequestInit?.({});
            prepared?.signal?.throwIfAborted();
            req?.signal?.throwIfAborted();
            await new Promise((resolve) => setTimeout(resolve, 25));
            yield payload;
          },
        },
        stop: stopSpy,
      };
    });

    const client = createIpfsGatewayClient("http://127.0.0.1:41001");
    try {
      const readPromise = client.block.get(cid.toString());
      await vi.advanceTimersByTimeAsync(6_050);
      const result = await readPromise;
      expect(Buffer.from(result)).toEqual(payload);
      expect(blockstoreGets).toBe(1);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(phases).toHaveLength(1);
      expect(phases[0]).toMatchObject({
        transport: "helia",
        attemptTimeoutMs: 30_000,
        totalTimeoutMs: 30_000,
        requestPrepCount: 1,
        outcome: "ok",
      });
      expect(phases[0]!.loadMs).not.toBeNull();
      expect(phases[0]!.nodeReadyMs).not.toBeNull();
      expect(phases[0]!.firstRequestPrepMs).not.toBeNull();
      expect(phases[0]!.firstBytesMs).not.toBeNull();
      expect(phases[0]!.stopMs).not.toBeNull();
    } finally {
      await client.close();
    }
  },
);

test(
  "explicit 5s attemptTimeoutMs still times out a 6s cold start without issuing late HTTP",
  { tags: ["mock"] },
  async () => {
    vi.useFakeTimers();
    const payload = Buffer.from("slow-explicit-cap");
    const cid = CID.createV1(0x55, await sha256.digest(payload));
    const phases: GatewayAttemptPhases[] = [];
    setGatewayPhaseObserverForTesting((entry) => phases.push(entry));

    const stopSpy = vi.fn(() => Promise.resolve());
    let blockstoreGets = 0;

    createNodeImpl.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return {
        blockstore: {
          async *get() {
            await Promise.resolve();
            blockstoreGets += 1;
            yield payload;
          },
        },
        stop: stopSpy,
      };
    });

    const client = createIpfsGatewayClient("http://127.0.0.1:41002", {
      timeoutMs: 30_000,
      attemptTimeoutMs: 5_000,
    });
    try {
      const readPromise = client.block.get(cid.toString());
      const rejected =
        expect(readPromise).rejects.toBeInstanceOf(GatewayReadError);
      await vi.advanceTimersByTimeAsync(5_050);
      await rejected;
      // Finish the in-flight createHeliaHTTP resolution and verify post-init guard prevents late HTTP and stops node once.
      await vi.advanceTimersByTimeAsync(1_050);
      expect(blockstoreGets).toBe(0);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(phases).toHaveLength(1);
      expect(phases[0]).toMatchObject({
        attemptTimeoutMs: 5_000,
        requestPrepCount: 0,
        outcome: "timeout",
      });
    } finally {
      await client.close();
    }
  },
);

test(
  "total expiry, caller abort, client close, init failure, and node stop failure clean up safely without late HTTP",
  { tags: ["mock"] },
  async () => {
    vi.useFakeTimers();
    const payload = Buffer.from("guard-check");
    const cid = CID.createV1(0x55, await sha256.digest(payload));
    const phases: GatewayAttemptPhases[] = [];
    setGatewayPhaseObserverForTesting((entry) => phases.push(entry));

    // 1. Total budget expiry during node creation stops node once and skips blockstore.get.
    let lateGets = 0;
    const stopOnExpiry = vi.fn(() => Promise.resolve());
    createNodeImpl.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return {
        blockstore: {
          async *get() {
            await Promise.resolve();
            lateGets += 1;
            yield payload;
          },
        },
        stop: stopOnExpiry,
      };
    });
    const expiringClient = createIpfsGatewayClient("http://127.0.0.1:41003", {
      timeoutMs: 1_000,
    });
    const expiryRead = expiringClient.block.get(cid.toString());
    const expiryCheck = expect(expiryRead).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GatewayReadError && err.budgetExhausted === true,
    );
    await vi.advanceTimersByTimeAsync(2_100);
    await expiryCheck;
    await expiringClient.close();
    expect(lateGets).toBe(0);
    expect(stopOnExpiry).toHaveBeenCalledTimes(1);

    // 2. Caller abort during node creation stops node once and skips blockstore.get.
    const stopOnAbort = vi.fn(() => Promise.resolve());
    createNodeImpl.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return {
        blockstore: {
          async *get() {
            await Promise.resolve();
            lateGets += 1;
            yield payload;
          },
        },
        stop: stopOnAbort,
      };
    });
    const abortClient = createIpfsGatewayClient("http://127.0.0.1:41004");
    const controller = new AbortController();
    const abortedRead = abortClient.block.get(cid.toString(), {
      signal: controller.signal,
    });
    const abortCheck = expect(abortedRead).rejects.toThrow("caller-stop");
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(new Error("caller-stop"));
    await vi.advanceTimersByTimeAsync(500);
    await abortCheck;
    await abortClient.close();
    expect(lateGets).toBe(0);
    expect(stopOnAbort).toHaveBeenCalledTimes(1);

    // 3. Client close during node creation stops node once and skips blockstore.get.
    const stopOnClose = vi.fn(() => Promise.resolve());
    createNodeImpl.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return {
        blockstore: {
          async *get() {
            await Promise.resolve();
            lateGets += 1;
            yield payload;
          },
        },
        stop: stopOnClose,
      };
    });
    const closingClient = createIpfsGatewayClient("http://127.0.0.1:41005");
    const closingRead = closingClient.block.get(cid.toString());
    const closeReadCheck = expect(closingRead).rejects.toThrow(
      /Gateway client is closing/,
    );
    await vi.advanceTimersByTimeAsync(100);
    const closePromise = closingClient.close();
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([closePromise, closeReadCheck]);
    expect(lateGets).toBe(0);
    expect(stopOnClose).toHaveBeenCalledTimes(1);

    // 4. Failed createHeliaHTTP init is handled cleanly.
    createNodeImpl.mockRejectedValueOnce(new Error("init boom"));
    const failInitClient = createIpfsGatewayClient("http://127.0.0.1:41006");
    await expect(
      failInitClient.block.get(cid.toString()),
    ).rejects.toBeInstanceOf(GatewayReadError);
    await failInitClient.close();

    // 5. Node stop failure is recorded as cleanup_failed and surfaced on close().
    createNodeImpl.mockImplementationOnce(() =>
      Promise.resolve({
        blockstore: {
          async *get() {
            await Promise.resolve();
            yield payload;
          },
        },
        stop: () => Promise.reject(new Error("stop failed")),
      }),
    );
    const badStopClient = createIpfsGatewayClient("http://127.0.0.1:41007");
    await expect(
      badStopClient.block.get(cid.toString()),
    ).rejects.toBeInstanceOf(GatewayReadError);
    await expect(badStopClient.close()).rejects.toBeInstanceOf(AggregateError);
    expect(phases.some((p) => p.outcome === "cleanup_failed")).toBe(true);
  },
);
