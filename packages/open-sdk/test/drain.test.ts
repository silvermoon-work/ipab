import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IpabChannel, JsonRpcMessage, VfsNode } from "@ipab/app-sdk";
import { createIpabChannelTransport } from "@ipab/mcp-apps-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
  type OpenHostContext,
} from "../src/index.js";
import { defineMcpApp, runMcpApp } from "../src/mcp-apps/index.js";

const BUNDLE_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const DERIVED_CID =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

const noteModel = z.object({ text: z.string() });
const noteType = { contentType: "application/json" };

const testApp = defineOpenApp({
  editors: [
    defineEditor({
      id: "note",
      model: noteModel,
      formats: [
        defineFormat({
          model: noteModel,
          type: noteType,
          load: () => ({ text: "initial" }),
          save: (value) => ({
            "entry.json": new TextEncoder().encode(JSON.stringify(value)),
          }),
        }),
      ],
      actions: {
        update: defineAction({
          kind: "write",
          model: noteModel,
          input: z.object({ text: z.string() }).strict(),
          output: noteModel,
          run: ({ model, input }) => {
            model.text = input.text;
            return model;
          },
        }),
      },
    }),
  ],
});

const testMcpApp = defineMcpApp({
  serverInfo: { name: "drain-test", version: "1.0.0" },
  views: [
    {
      name: "main",
      resourceUri: "ui://drain-test/main",
      renderHtml: () => "<html><body>drain</body></html>",
    },
  ],
  tools: [
    {
      name: "update_note",
      description: "Update note",
      inputSchema: z.object({ text: z.string() }).strict(),
      handler: async (input, { session }) => {
        const parsed = z.object({ text: z.string() }).parse(input);
        const updated = noteModel.parse(await session.invoke("update", parsed));
        return { content: [{ type: "text", text: updated.text }] };
      },
    },
  ],
});

function createChannelPair(
  options: {
    readonly sendDelayMs?: number;
    readonly events?: string[];
  } = {},
): { serverChannel: IpabChannel; clientChannel: IpabChannel } {
  const serverMsgListeners = new Set<(m: JsonRpcMessage) => void>();
  const clientMsgListeners = new Set<(m: JsonRpcMessage) => void>();
  const serverCloseListeners = new Set<(r?: string) => void>();
  const clientCloseListeners = new Set<(r?: string) => void>();
  let isClosed = false;

  function closeBoth(reason?: string): Promise<void> {
    if (isClosed) return Promise.resolve();
    isClosed = true;
    options.events?.push("channel-closed");
    for (const listener of [...serverCloseListeners]) listener(reason);
    for (const listener of [...clientCloseListeners]) listener(reason);
    return Promise.resolve();
  }

  const serverChannel: IpabChannel = {
    channelId: "ch-drain",
    name: "ipab.mcp",
    get closed() {
      return isClosed;
    },
    async send(message) {
      if (isClosed) throw new Error("Channel closed before send");
      if (options.sendDelayMs) {
        await new Promise((resolve) =>
          setTimeout(resolve, options.sendDelayMs),
        );
      }
      if ("result" in message || "error" in message) {
        options.events?.push("response-sent");
      }
      for (const listener of [...clientMsgListeners]) listener(message);
    },
    onMessage(listener) {
      serverMsgListeners.add(listener);
      return () => serverMsgListeners.delete(listener);
    },
    onClose(listener) {
      serverCloseListeners.add(listener);
      return () => serverCloseListeners.delete(listener);
    },
    close: closeBoth,
  };

  const clientChannel: IpabChannel = {
    channelId: "ch-drain",
    name: "ipab.mcp",
    get closed() {
      return isClosed;
    },
    send(message) {
      if (isClosed) return Promise.reject(new Error("Channel closed"));
      for (const listener of [...serverMsgListeners]) listener(message);
      return Promise.resolve();
    },
    onMessage(listener) {
      clientMsgListeners.add(listener);
      return () => clientMsgListeners.delete(listener);
    },
    onClose(listener) {
      clientCloseListeners.add(listener);
      return () => clientCloseListeners.delete(listener);
    },
    close: closeBoth,
  };

  return { serverChannel, clientChannel };
}

function createHostContext(serverChannel: IpabChannel) {
  const files: Record<string, string> = {
    ".bundle.yaml": "title: Drain\nentry: entry.json\ntype: type.json\n",
    "type.json": JSON.stringify(noteType),
    "entry.json": JSON.stringify({ text: "initial" }),
  };

  const cancelOpenSession = vi.fn(async () => {});
  const submitBundleResult = vi.fn(async () => {});
  const host: OpenHostContext = {
    abiVersion: 1,
    appCid: BUNDLE_CID,
    capabilities: new Set(["channels", "open-session"]),
    get: vi.fn((_target: string, path?: string): Promise<VfsNode> => {
      if (path === undefined) {
        return Promise.resolve({
          type: "directory",
          cid: BUNDLE_CID,
          entries: Object.keys(files).map((name) => ({
            name,
            type: "file" as const,
            cid: BUNDLE_CID,
          })),
        });
      }
      const content = files[path];
      if (content === undefined) {
        return Promise.reject(new Error(`Missing ${path}`));
      }
      return Promise.resolve({
        type: "file",
        cid: BUNDLE_CID,
        content: ReadableStream.from([Buffer.from(content)]),
      });
    }),
    put: vi.fn(() => Promise.resolve(BUNDLE_CID)),
    openChannel: vi.fn(() => Promise.resolve(serverChannel)),
    beginOpenSession: vi.fn(async () => {}),
    cancelOpenSession,
    deriveBundle: vi.fn(() => Promise.resolve(DERIVED_CID)),
    submitBundleResult,
  };
  return { host, cancelOpenSession, submitBundleResult };
}

describe("IpabChannel terminal response drain", { tags: ["mock"] }, () => {
  it("flushes the MCP finish tool JSON-RPC response before closing the channel", async () => {
    const events: string[] = [];
    const { serverChannel, clientChannel } = createChannelPair({
      sendDelayMs: 25,
      events,
    });
    const { host, cancelOpenSession, submitBundleResult } =
      createHostContext(serverChannel);
    const running = await runMcpApp({
      app: testApp,
      context: host,
      bundleCid: BUNDLE_CID,
      mcpApp: testMcpApp,
      onDiagnostic: () => {},
    });

    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(createIpabChannelTransport(clientChannel));
      events.length = 0;

      const reply = await client.callTool({ name: "finish", arguments: {} });
      expect(reply.isError).not.toBe(true);
      expect(reply.structuredContent).toEqual({
        status: "finished",
        bundleCid: BUNDLE_CID,
        revision: 0,
      });

      const outcome = await running.closed;
      expect(outcome).toEqual({
        status: "finished",
        bundleCid: BUNDLE_CID,
        revision: 0,
      });
      expect(events).toEqual(["response-sent", "channel-closed"]);
      expect(submitBundleResult).toHaveBeenCalledExactlyOnceWith(
        BUNDLE_CID,
        expect.anything(),
      );
      expect(cancelOpenSession).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("flushes the MCP cancel tool JSON-RPC response before closing the channel", async () => {
    const events: string[] = [];
    const { serverChannel, clientChannel } = createChannelPair({
      sendDelayMs: 25,
      events,
    });
    const { host, cancelOpenSession, submitBundleResult } =
      createHostContext(serverChannel);
    const running = await runMcpApp({
      app: testApp,
      context: host,
      bundleCid: BUNDLE_CID,
      mcpApp: testMcpApp,
      onDiagnostic: () => {},
    });

    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(createIpabChannelTransport(clientChannel));
      events.length = 0;

      const reply = await client.callTool({ name: "cancel", arguments: {} });
      expect(reply.isError).not.toBe(true);
      expect(reply.structuredContent).toEqual({ status: "cancelled" });

      const outcome = await running.closed;
      expect(outcome).toEqual({ status: "cancelled" });
      expect(events).toEqual(["response-sent", "channel-closed"]);
      expect(cancelOpenSession).toHaveBeenCalledOnce();
      expect(submitBundleResult).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("aborts drain and revokes host success if signal fires while flushing finish response", async () => {
    let releaseSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let holdSend = false;
    let finishSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      finishSend = resolve;
    });

    const serverMsgListeners = new Set<(m: JsonRpcMessage) => void>();
    const clientMsgListeners = new Set<(m: JsonRpcMessage) => void>();
    const closeListeners = new Set<(r?: string) => void>();
    let isClosed = false;

    const serverChannel: IpabChannel = {
      channelId: "ch-abort-drain",
      name: "ipab.mcp",
      get closed() {
        return isClosed;
      },
      async send(message) {
        if (holdSend && "result" in message) {
          releaseSend();
          await sendGate;
        }
        for (const listener of [...clientMsgListeners]) listener(message);
      },
      onMessage(listener) {
        serverMsgListeners.add(listener);
        return () => serverMsgListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      close(reason) {
        isClosed = true;
        for (const listener of [...closeListeners]) listener(reason);
        return Promise.resolve();
      },
    };

    const clientChannel: IpabChannel = {
      channelId: "ch-abort-drain",
      name: "ipab.mcp",
      get closed() {
        return isClosed;
      },
      send(message) {
        for (const listener of [...serverMsgListeners]) listener(message);
        return Promise.resolve();
      },
      onMessage(listener) {
        clientMsgListeners.add(listener);
        return () => clientMsgListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      close(reason) {
        isClosed = true;
        for (const listener of [...closeListeners]) listener(reason);
        return Promise.resolve();
      },
    };

    const { host, cancelOpenSession } = createHostContext(serverChannel);
    const controller = new AbortController();
    const running = await runMcpApp({
      app: testApp,
      context: host,
      bundleCid: BUNDLE_CID,
      mcpApp: testMcpApp,
      signal: controller.signal,
      onDiagnostic: () => {},
    });

    const client = new Client({ name: "test", version: "1.0.0" });
    try {
      await client.connect(createIpabChannelTransport(clientChannel));
      holdSend = true;
      const pendingCall = client
        .callTool({ name: "finish", arguments: {} })
        .catch(() => null);
      await sendStarted;
      controller.abort();
      expect(await running.closed).toEqual({ status: "cancelled" });
      expect(cancelOpenSession).toHaveBeenCalledOnce();
      finishSend();
      await pendingCall;
    } finally {
      await client.close();
    }
  });
});
