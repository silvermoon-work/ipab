import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { composeSignals, withComposedSignal } from "../src/signals.js";
import { IpfsStore } from "../src/store.js";

describe("composeSignals (AbortSignal.any leak regression)", () => {
  it("short-circuits single signal without adding listeners", () => {
    const ac = new AbortController();
    const composed = composeSignals(ac.signal, undefined, ac.signal);
    expect(composed.signal).toBe(ac.signal);
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
    composed.dispose();
  });

  it("short-circuits already-aborted signal with original reason", () => {
    const live = new AbortController();
    const aborted = new AbortController();
    const reason = new Error("already-aborted");
    aborted.abort(reason);

    const composed = composeSignals(live.signal, aborted.signal);
    expect(composed.signal.aborted).toBe(true);
    expect(composed.signal.reason).toBe(reason);
    expect(getEventListeners(live.signal, "abort")).toHaveLength(0);
    composed.dispose();
  });

  it("propagates abort from any source and removes listeners on siblings", () => {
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
  });

  it("leaves zero listeners on a long-lived signal after 10,000 compositions", async () => {
    const longLived = new AbortController();
    for (let i = 0; i < 10_000; i += 1) {
      const perOp = new AbortController();
      await withComposedSignal([longLived.signal, perOp.signal], (sig) => {
        sig.throwIfAborted();
        return Promise.resolve();
      });
    }
    expect(getEventListeners(longLived.signal, "abort")).toHaveLength(0);
  });

  it("leaves zero listeners on IpfsStore & SharedContent lifetime signals after repeated reads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ipfs-store-signal-leak-"));
    const store = new IpfsStore({ dataDir: dir });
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

      for (let i = 0; i < 200; i += 1) {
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

      const storeLifetime = (store as unknown as { lifetime: AbortController })
        .lifetime;
      const backendLifetime = (
        store as unknown as { backend: { lifetime: AbortController } }
      ).backend.lifetime;
      expect(getEventListeners(storeLifetime.signal, "abort")).toHaveLength(0);
      expect(getEventListeners(backendLifetime.signal, "abort")).toHaveLength(
        0,
      );
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
