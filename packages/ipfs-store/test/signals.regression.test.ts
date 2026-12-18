import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { composeSignals, withComposedSignal } from "../src/signals.js";
import { IpfsStore } from "../src/store.js";

function lifetimeOf(store: IpfsStore): AbortController {
  return (store as unknown as { lifetime: AbortController }).lifetime;
}

function backendLifetimeOf(store: IpfsStore): AbortController {
  return (store as unknown as { backend: { lifetime: AbortController } })
    .backend.lifetime;
}

describe("composeSignals (AbortSignal.any leak regression)", () => {
  it(
    "short-circuits single signal without adding listeners",
    { tags: ["unit"] },
    () => {
      const ac = new AbortController();
      const composed = composeSignals(ac.signal, undefined, ac.signal);
      expect(composed.signal).toBe(ac.signal);
      expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
      composed.dispose();
    },
  );

  it(
    "short-circuits already-aborted signal with original reason",
    { tags: ["unit"] },
    () => {
      const live = new AbortController();
      const aborted = new AbortController();
      const reason = new Error("already-aborted");
      aborted.abort(reason);

      const composed = composeSignals(live.signal, aborted.signal);
      expect(composed.signal.aborted).toBe(true);
      expect(composed.signal.reason).toBe(reason);
      expect(getEventListeners(live.signal, "abort")).toHaveLength(0);
      composed.dispose();
    },
  );

  it(
    "propagates abort from any source and removes listeners on siblings",
    { tags: ["unit"] },
    () => {
      const a = new AbortController();
      const b = new AbortController();
      const composed = composeSignals(a.signal, b.signal);
      expect(composed.signal.aborted).toBe(false);
      expect(getEventListeners(a.signal, "abort")).toHaveLength(1);
      expect(getEventListeners(b.signal, "abort")).toHaveLength(1);

      const reason = new Error("boom");
      b.abort(reason);
      expect(composed.signal.aborted).toBe(true);
      expect(composed.signal.reason).toBe(reason);
      expect(getEventListeners(a.signal, "abort")).toHaveLength(0);
      expect(getEventListeners(b.signal, "abort")).toHaveLength(0);
    },
  );

  it(
    "leaves zero listeners on a long-lived signal after 10,000 compositions",
    { tags: ["unit"] },
    async () => {
      const longLived = new AbortController();
      for (let i = 0; i < 10_000; i += 1) {
        const perOp = new AbortController();
        await withComposedSignal([longLived.signal, perOp.signal], (sig) => {
          sig.throwIfAborted();
          return Promise.resolve();
        });
      }
      expect(getEventListeners(longLived.signal, "abort")).toHaveLength(0);
    },
  );

  it(
    "leaves zero listeners on mock-backed IpfsStore and scoped Store after repeated block.get calls",
    { tags: ["mock"] },
    async () => {
      const payload = new TextEncoder().encode("mock block payload");
      const digest = await sha256.digest(payload);
      const cid = CID.createV1(0x55, digest);
      const source = {
        block: {
          get: () => Promise.resolve(payload),
        },
      };
      const store = IpfsStore.fromClient(source);
      const scoped = store.scope();
      try {
        // 50 block.get calls with per-request signal on root store
        for (let i = 0; i < 50; i += 1) {
          const req = new AbortController();
          const bytes = await store.block.get(cid.toString(), {
            signal: req.signal,
          });
          expect(bytes.byteLength).toBe(payload.byteLength);
        }
        expect(
          getEventListeners(lifetimeOf(store).signal, "abort"),
        ).toHaveLength(0);

        // 50 block.get calls WITHOUT request signal on scoped store
        for (let i = 0; i < 50; i += 1) {
          const bytes = await scoped.block.get(cid.toString());
          expect(bytes.byteLength).toBe(payload.byteLength);
        }
        expect(
          getEventListeners(lifetimeOf(store).signal, "abort"),
        ).toHaveLength(0);
        expect(
          getEventListeners(lifetimeOf(scoped).signal, "abort"),
        ).toHaveLength(0);
      } finally {
        await scoped.close();
        await store.close();
      }
    },
  );

  it(
    "leaves zero listeners on IpfsStore, scoped Store, and SharedContent after public API calls",
    { tags: ["release-e2e"] },
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipfs-store-signal-leak-"));
      const store = new IpfsStore({ dataDir: dir });
      const scoped = store.scope();
      try {
        const data = new TextEncoder().encode("hello ipab leak-free world");
        const cid = await store.putContent(
          new ReadableStream({
            start(controller) {
              controller.enqueue(data);
              controller.close();
            },
          }),
        );

        // 1. Repeated block.get & put with per-request AbortSignal
        const rawBytes = new TextEncoder().encode("raw-put-block");
        const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
        for (let i = 0; i < 50; i += 1) {
          const req = new AbortController();
          await store.put(rawCid, rawBytes, { signal: req.signal });
          const fetched = await store.block.get(rawCid.toString(), {
            signal: req.signal,
          });
          expect(fetched.byteLength).toBe(rawBytes.byteLength);
        }

        // 2. Repeated retention APIs with per-request AbortSignal
        for (let i = 0; i < 20; i += 1) {
          const req = new AbortController();
          await store.pinDirect(rawCid, { signal: req.signal });
          await store.usage({ signal: req.signal });
          await store.unpinDirect(rawCid, { signal: req.signal });
        }

        // 3. Repeated scoped Store block.get & read WITHOUT per-request AbortSignal
        for (let i = 0; i < 50; i += 1) {
          const fetched = await scoped.block.get(rawCid.toString());
          expect(fetched.byteLength).toBe(rawBytes.byteLength);
          const node = await scoped.read(cid);
          if (node.type === "file" || node.type === "raw") {
            let bytesRead = 0;
            for await (const chunk of node.content()) {
              bytesRead += chunk.byteLength;
            }
            expect(bytesRead).toBe(data.byteLength);
          }
        }

        // 4. Repeated read + content() WITH per-request AbortSignal
        for (let i = 0; i < 50; i += 1) {
          const req = new AbortController();
          const node = await store.read(cid, { signal: req.signal });
          if (node.type === "file" || node.type === "raw") {
            let bytesRead = 0;
            for await (const chunk of node.content({ signal: req.signal })) {
              bytesRead += chunk.byteLength;
            }
            expect(bytesRead).toBe(data.byteLength);
          }
        }

        expect(
          getEventListeners(lifetimeOf(store).signal, "abort"),
        ).toHaveLength(0);
        expect(
          getEventListeners(lifetimeOf(scoped).signal, "abort"),
        ).toHaveLength(0);
        expect(
          getEventListeners(backendLifetimeOf(store).signal, "abort"),
        ).toHaveLength(0);
      } finally {
        await scoped.close();
        await store.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it(
    "propagates caller abort while observeRetention is queued behind an active coordinator lock and cleans up listeners",
    { tags: ["unit"] },
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipfs-store-observe-abort-"));
      const store = new IpfsStore({
        dataDir: dir,
        singleProcessCoordination: true,
      });
      let releaseLock = () => {};
      const lockHeld = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      let enteredLock = () => {};
      const lockEntered = new Promise<void>((resolve) => {
        enteredLock = resolve;
      });
      try {
        const coordinator = (
          store as unknown as {
            coordinator(): {
              maintain<T>(
                fn: () => Promise<T>,
                signal: AbortSignal,
              ): Promise<T>;
            };
          }
        ).coordinator();

        const holder = coordinator.maintain(async () => {
          enteredLock();
          await lockHeld;
        }, new AbortController().signal);
        await lockEntered;

        const req = new AbortController();
        const queued = store.observeRetention({ signal: req.signal });

        // Abort while observeRetention is still queued waiting for the coordinator lock
        const reason = new Error("caller-aborted-while-queued");
        req.abort(reason);

        const raceOutcome = await Promise.race([
          queued.then(
            () => "resolved" as const,
            (err: unknown) => ({ rejected: err }),
          ),
          new Promise<"timed_out">((resolve) => {
            setTimeout(() => {
              resolve("timed_out");
            }, 500);
          }),
        ]);

        expect(raceOutcome).not.toBe("timed_out");
        expect(raceOutcome).not.toBe("resolved");
        expect(
          getEventListeners(lifetimeOf(store).signal, "abort"),
        ).toHaveLength(0);

        releaseLock();
        await holder;
      } finally {
        releaseLock();
        await store.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
