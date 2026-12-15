import { describe, expect, it, vi } from "vitest";
import type { JsonRpcMessage } from "@ipab/app-protocol";
import type { KernelChannelEndpoint } from "@ipab/app-protocol/protocol";
import { createKernelChannelTransport } from "../src/daemon-session-registry.js";

function createFakeEndpoint(initiallyClosed = false) {
  let closed = initiallyClosed;
  const msgListeners = new Set<(m: JsonRpcMessage) => void>();
  const closeListeners = new Set<(r?: string) => void>();
  const sent: JsonRpcMessage[] = [];

  const endpoint: KernelChannelEndpoint = {
    channelId: "ch-test",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    async send(msg) {
      sent.push(msg);
      await Promise.resolve();
    },
    onMessage(listener) {
      msgListeners.add(listener);
      return () => {
        msgListeners.delete(listener);
      };
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    async close(reason) {
      if (closed) return;
      closed = true;
      for (const fn of [...closeListeners]) fn(reason);
      await Promise.resolve();
    },
  };

  return {
    endpoint,
    sent,
    emitMessage(payload: unknown) {
      for (const fn of [...msgListeners]) fn(payload as JsonRpcMessage);
    },
    emitClose(reason?: string) {
      closed = true;
      for (const fn of [...closeListeners]) fn(reason);
    },
  };
}

describe("createKernelChannelTransport", { tags: ["unit"] }, () => {
  it("handles already-closed endpoints and rejects send when closed", async () => {
    const fake = createFakeEndpoint(true);
    const transport = createKernelChannelTransport(fake.endpoint);
    const onclose = vi.fn();
    transport.onclose = onclose;

    await transport.start();
    expect(onclose).toHaveBeenCalledTimes(1);
    await expect(
      transport.send({ jsonrpc: "2.0", method: "ping" }),
    ).rejects.toMatchObject({ code: "CHANNEL_CLOSED" });
    await transport.close();
  });

  it("validates incoming JSON-RPC messages, catches handler errors, and deduplicates start/close", async () => {
    const fake = createFakeEndpoint(false);
    const transport = createKernelChannelTransport(fake.endpoint);
    const errors: Error[] = [];
    const received: unknown[] = [];
    const onclose = vi.fn();
    transport.onerror = (err) => errors.push(err);
    transport.onmessage = (msg) => {
      received.push(msg);
      if ("method" in msg && msg.method === "throw-err") {
        throw new Error("boom-error");
      }
      if ("method" in msg && msg.method === "throw-str") {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw "boom-string";
      }
    };
    transport.onclose = onclose;

    await transport.start();
    await transport.start(); // idempotent

    // Invalid JSON-RPC shapes
    for (const bad of [
      null,
      {},
      { jsonrpc: "1.0", method: "x" },
      { jsonrpc: "2.0", method: "" },
      { jsonrpc: "2.0", id: {} },
      { jsonrpc: "2.0", id: 1 },
      { jsonrpc: "2.0", id: 2, error: "not-obj" },
    ]) {
      fake.emitMessage(bad);
    }
    expect(errors.length).toBe(7);

    // Valid response with result and error object
    fake.emitMessage({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    fake.emitMessage({
      jsonrpc: "2.0",
      id: "s1",
      error: { code: -32000, message: "err" },
    });
    expect(received.length).toBe(2);

    // Handler throwing Error and non-Error
    fake.emitMessage({ jsonrpc: "2.0", method: "throw-err" });
    fake.emitMessage({ jsonrpc: "2.0", method: "throw-str" });
    expect(errors.some((e) => e.message === "boom-error")).toBe(true);
    expect(errors.some((e) => e.message.includes("Unhandled error"))).toBe(
      true,
    );

    // Send valid message
    await transport.send({ jsonrpc: "2.0", method: "notifications/ping" });
    expect(fake.sent).toEqual([
      { jsonrpc: "2.0", method: "notifications/ping" },
    ]);

    // Close idempotency
    const p1 = transport.close();
    const p2 = transport.close();
    expect(p1).toBe(p2);
    await p1;
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("propagates remote endpoint close to transport.onclose", async () => {
    const fake = createFakeEndpoint(false);
    const transport = createKernelChannelTransport(fake.endpoint);
    const onclose = vi.fn();
    transport.onclose = onclose;
    await transport.start();
    fake.emitClose("remote-gone");
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});
