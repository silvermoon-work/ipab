import { IpabAbiError, type IpabChannel } from "@ipab/app-sdk";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidJsonRpcMessage(value: unknown): value is JSONRPCMessage {
  if (!isPlainObject(value) || value["jsonrpc"] !== "2.0") {
    return false;
  }

  const method = value["method"];
  if (typeof method === "string") {
    return method.length > 0;
  }

  const id = value["id"];
  const hasValidId = typeof id === "string" || typeof id === "number";
  if (!hasValidId) {
    return false;
  }

  return "result" in value || isPlainObject(value["error"]);
}

function sanitizeJsonRpcMessage(message: JSONRPCMessage): JSONRPCMessage {
  return JSON.parse(JSON.stringify(message)) as JSONRPCMessage;
}

export function createIpabChannelTransport(channel: IpabChannel): Transport {
  let started = false;
  let closed = false;
  let closeNotified = false;
  let closePromise: Promise<void> | undefined;
  let unsubMessage: (() => void) | undefined;
  let unsubClose: (() => void) | undefined;

  function unsubscribeAll(): void {
    const messageUnsub = unsubMessage;
    const closeUnsub = unsubClose;
    unsubMessage = undefined;
    unsubClose = undefined;
    messageUnsub?.();
    closeUnsub?.();
  }

  function notifyClose(): void {
    if (closeNotified) return;
    closeNotified = true;
    transport.onclose?.();
  }

  const transport: Transport = {
    sessionId: channel.channelId,

    start(): Promise<void> {
      if (closed || channel.closed) {
        closed = true;
        unsubscribeAll();
        notifyClose();
        return Promise.resolve();
      }
      if (started) {
        return Promise.resolve();
      }
      started = true;

      unsubMessage = channel.onMessage((payload) => {
        if (closed) return;
        if (!isValidJsonRpcMessage(payload)) {
          transport.onerror?.(
            new Error(
              "Received invalid JSON-RPC 2.0 message on IPAB MCP channel.",
            ),
          );
          return;
        }
        try {
          transport.onmessage?.(payload);
        } catch (error) {
          transport.onerror?.(
            error instanceof Error
              ? error
              : new Error("Unhandled error in MCP transport onmessage handler"),
          );
        }
      });

      unsubClose = channel.onClose(() => {
        closed = true;
        unsubscribeAll();
        notifyClose();
      });

      return Promise.resolve();
    },

    async send(message: JSONRPCMessage): Promise<void> {
      if (closed || channel.closed) {
        throw new IpabAbiError(
          "CHANNEL_CLOSED",
          "Cannot send message on a closed IPAB MCP transport.",
        );
      }
      await channel.send(sanitizeJsonRpcMessage(message));
    },

    close(): Promise<void> {
      if (closePromise) {
        return closePromise;
      }
      closed = true;
      unsubscribeAll();

      closePromise = (async () => {
        try {
          if (!channel.closed) {
            await channel.close();
          }
        } finally {
          notifyClose();
        }
      })();

      return closePromise;
    },
  };

  return transport;
}
