import {
  IpabAbiError,
  type IpabChannel,
  type JsonRpcMessage,
} from "@ipab/app-sdk";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { createIpabChannelTransport } from "../src/index.js";

function createChannelPair(name = "ipab.mcp"): {
  readonly left: IpabChannel;
  readonly right: IpabChannel;
  readonly injectRawToLeft: (payload: unknown) => void;
} {
  const leftMsgListeners = new Set<(message: JsonRpcMessage) => void>();
  const rightMsgListeners = new Set<(message: JsonRpcMessage) => void>();
  const leftCloseListeners = new Set<(reason?: string) => void>();
  const rightCloseListeners = new Set<(reason?: string) => void>();

  let leftClosed = false;
  let rightClosed = false;

  function fireClose(
    listeners: Set<(reason?: string) => void>,
    reason?: string,
  ): void {
    for (const listener of [...listeners]) {
      listener(reason);
    }
  }

  const left: IpabChannel = {
    channelId: "ch-left",
    name,
    get closed() {
      return leftClosed;
    },
    send(message) {
      if (leftClosed || rightClosed) {
        return Promise.reject(
          new IpabAbiError("CHANNEL_CLOSED", "Channel is closed"),
        );
      }
      for (const listener of [...rightMsgListeners]) {
        listener(message);
      }
      return Promise.resolve();
    },
    onMessage(listener) {
      leftMsgListeners.add(listener);
      return () => {
        leftMsgListeners.delete(listener);
      };
    },
    onClose(listener) {
      leftCloseListeners.add(listener);
      return () => {
        leftCloseListeners.delete(listener);
      };
    },
    close(reason) {
      if (leftClosed) return Promise.resolve();
      leftClosed = true;
      fireClose(leftCloseListeners, reason);
      if (!rightClosed) {
        rightClosed = true;
        fireClose(rightCloseListeners, reason);
      }
      return Promise.resolve();
    },
  };

  const right: IpabChannel = {
    channelId: "ch-right",
    name,
    get closed() {
      return rightClosed;
    },
    send(message) {
      if (rightClosed || leftClosed) {
        return Promise.reject(
          new IpabAbiError("CHANNEL_CLOSED", "Channel is closed"),
        );
      }
      for (const listener of [...leftMsgListeners]) {
        listener(message);
      }
      return Promise.resolve();
    },
    onMessage(listener) {
      rightMsgListeners.add(listener);
      return () => {
        rightMsgListeners.delete(listener);
      };
    },
    onClose(listener) {
      rightCloseListeners.add(listener);
      return () => {
        rightCloseListeners.delete(listener);
      };
    },
    close(reason) {
      if (rightClosed) return Promise.resolve();
      rightClosed = true;
      fireClose(rightCloseListeners, reason);
      if (!leftClosed) {
        leftClosed = true;
        fireClose(leftCloseListeners, reason);
      }
      return Promise.resolve();
    },
  };

  return {
    left,
    right,
    injectRawToLeft(payload: unknown) {
      for (const listener of [...leftMsgListeners]) {
        listener(payload as JsonRpcMessage);
      }
    },
  };
}

describe(
  "TC-01: createIpabChannelTransport bidirectional transport and close semantics",
  { tags: ["unit"] },
  () => {
    it("delivers JSON-RPC 2.0 requests, responses, and notifications in order bidirectionally", async () => {
      const { left, right } = createChannelPair();
      const leftTransport = createIpabChannelTransport(left);
      const rightTransport = createIpabChannelTransport(right);

      const leftReceived: JSONRPCMessage[] = [];
      const rightReceived: JSONRPCMessage[] = [];
      leftTransport.onmessage = (msg) => leftReceived.push(msg);
      rightTransport.onmessage = (msg) => rightReceived.push(msg);

      await leftTransport.start();
      await leftTransport.start(); // idempotent
      await rightTransport.start();

      const req: JSONRPCMessage = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      };
      const notif: JSONRPCMessage = {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      };
      const res: JSONRPCMessage = {
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [] },
      };
      const errRes: JSONRPCMessage = {
        jsonrpc: "2.0",
        id: "req-2",
        error: { code: -32601, message: "Method not found" },
      };

      await leftTransport.send(req);
      await leftTransport.send(notif);
      await rightTransport.send(res);
      await rightTransport.send(errRes);

      expect(rightReceived).toEqual([req, notif]);
      expect(leftReceived).toEqual([res, errRes]);
      expect(leftTransport.sessionId).toBe("ch-left");
    });

    it("reports invalid incoming frames via onerror without crashing", async () => {
      const { left, injectRawToLeft } = createChannelPair();
      const transport = createIpabChannelTransport(left);
      const onMessage = vi.fn();
      const onError = vi.fn();
      transport.onmessage = onMessage;
      transport.onerror = onError;

      await transport.start();

      const invalidPayloads: unknown[] = [
        null,
        "raw-string",
        [1, 2, 3],
        { method: "ping" },
        { jsonrpc: "1.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", method: "" },
        { jsonrpc: "2.0", id: 1 },
        { jsonrpc: "2.0", result: {} },
        { jsonrpc: "2.0", id: 1, error: "not-an-object" },
        new Date(),
      ];

      for (const bad of invalidPayloads) {
        injectRawToLeft(bad);
      }

      expect(onMessage).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(invalidPayloads.length);
      for (const call of onError.mock.calls) {
        expect(call[0]).toBeInstanceOf(Error);
      }

      // Synchronous exception thrown by onmessage is also routed to onerror
      transport.onmessage = () => {
        throw new Error("handler boom");
      };
      injectRawToLeft({ jsonrpc: "2.0", method: "notifications/ping" });
      expect(onError).toHaveBeenCalledTimes(invalidPayloads.length + 1);
      expect((onError.mock.calls.at(-1)?.[0] as Error).message).toBe(
        "handler boom",
      );
    });

    it("enforces idempotent close, single onclose notification, and rejects send after close", async () => {
      const { left, right } = createChannelPair();
      const leftTransport = createIpabChannelTransport(left);
      const rightTransport = createIpabChannelTransport(right);

      const leftOnClose = vi.fn();
      const rightOnClose = vi.fn();
      leftTransport.onclose = leftOnClose;
      rightTransport.onclose = rightOnClose;

      await leftTransport.start();
      await rightTransport.start();

      // Local double close is idempotent
      await leftTransport.close();
      await leftTransport.close();

      expect(leftOnClose).toHaveBeenCalledTimes(1);
      expect(rightOnClose).toHaveBeenCalledTimes(1);

      // Sending after close explicitly rejects
      await expect(
        leftTransport.send({ jsonrpc: "2.0", method: "ping" }),
      ).rejects.toThrowError(IpabAbiError);
      await expect(
        rightTransport.send({ jsonrpc: "2.0", method: "ping" }),
      ).rejects.toThrowError(IpabAbiError);
    });

    it("notifies onclose once when started on an already-closed channel", async () => {
      const { left } = createChannelPair();
      await left.close("pre-closed");

      const transport = createIpabChannelTransport(left);
      const onClose = vi.fn();
      transport.onclose = onClose;

      await transport.start();
      await transport.close();

      expect(onClose).toHaveBeenCalledTimes(1);
    });
  },
);
