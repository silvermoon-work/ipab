import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IpabChannel, JsonRpcMessage, VfsNode } from "@ipab/app-sdk";
import { createIpabChannelTransport } from "@ipab/mcp-apps-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { defineEditor, runEditor, type OpenHostContext } from "../src/index.js";

const BUNDLE_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

const noteModel = z.object({ text: z.string() }).strict();
const noteType = { contentType: "application/json" };

const testEditor = defineEditor({
  name: "drain-test",
  version: "1.0.0",
  model: noteModel,
  codecs: [
    {
      type: noteType,
      load: () => ({ text: "initial" }),
      save: (value) => ({
        "entry.json": new TextEncoder().encode(JSON.stringify(value)),
      }),
    },
  ],
  operators: {
    update_note: {
      description: "Update note",
      input: z.object({ text: z.string() }).strict(),
      apply: (_prev, input) => ({ model: { text: input.text } }),
    },
  },
});

function createDelayedChannelPair(options: {
  readonly sendDelayMs: number;
  readonly events: string[];
}) {
  let closed = false;
  const serverListeners = new Set<(m: JsonRpcMessage) => void>();
  const pendingServerMessages: JsonRpcMessage[] = [];
  const clientListeners = new Set<(m: JsonRpcMessage) => void>();
  const serverCloseListeners = new Set<(reason?: string) => void>();
  const clientCloseListeners = new Set<(reason?: string) => void>();

  function closeBoth(reason?: string): Promise<void> {
    if (closed) return Promise.resolve();
    closed = true;
    options.events.push(`channel-close:${reason ?? ""}`);
    for (const l of [...serverCloseListeners]) l(reason);
    for (const l of [...clientCloseListeners]) l(reason);
    return Promise.resolve();
  }

  const serverChannel: IpabChannel = {
    channelId: "ch-drain",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    async send(message) {
      if (closed) throw new Error("closed");
      await new Promise((resolve) => setTimeout(resolve, options.sendDelayMs));
      if ("result" in message) {
        options.events.push("response-flushed");
      }
      for (const l of [...clientListeners]) l(message);
    },
    onMessage(listener) {
      serverListeners.add(listener);
      for (const message of pendingServerMessages.splice(0)) listener(message);
      return () => serverListeners.delete(listener);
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
      return closed;
    },
    send(message) {
      if (closed) return Promise.reject(new Error("closed"));
      queueMicrotask(() => {
        if (closed) return;
        if (serverListeners.size === 0) {
          pendingServerMessages.push(message);
          return;
        }
        for (const l of [...serverListeners]) l(message);
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      clientListeners.add(listener);
      return () => clientListeners.delete(listener);
    },
    onClose(listener) {
      clientCloseListeners.add(listener);
      return () => clientCloseListeners.delete(listener);
    },
    close: closeBoth,
  };

  return { serverChannel, clientChannel };
}

describe(
  "Draining channel flushes terminal tool replies before closing",
  { tags: ["mock"] },
  () => {
    it("flushes the close tool JSON-RPC response before closing the channel", async () => {
      const events: string[] = [];
      let onChannelOpened!: (clientChannel: IpabChannel) => void;
      const channelReady = new Promise<IpabChannel>((resolve) => {
        onChannelOpened = resolve;
      });

      const files: Record<string, Uint8Array> = {
        ".bundle.yaml": new TextEncoder().encode(
          "title: Drain\nentry: entry.json\ntype: type.json\n",
        ),
        "type.json": new TextEncoder().encode(JSON.stringify(noteType)),
        "entry.json": new TextEncoder().encode(
          JSON.stringify({ text: "initial" }),
        ),
      };

      const context: OpenHostContext = {
        abiVersion: 1,
        appCid: BUNDLE_CID,
        capabilities: new Set(["channels", "open-session"]),
        get(target, path): Promise<VfsNode> {
          if (path === undefined) {
            return Promise.resolve({
              type: "directory",
              cid: target,
              entries: Object.keys(files).map((name) => ({
                name,
                type: "file" as const,
                cid: target,
              })),
            });
          }
          const bytes = files[path]!;
          return Promise.resolve({
            type: "file",
            cid: target,
            content: ReadableStream.from([bytes]),
          });
        },
        put: vi.fn(() => Promise.resolve(BUNDLE_CID)),
        openChannel: vi.fn(() => {
          const pair = createDelayedChannelPair({ sendDelayMs: 25, events });
          onChannelOpened(pair.clientChannel);
          return Promise.resolve(pair.serverChannel);
        }),
        beginOpenSession: vi.fn(async () => {}),
        cancelOpenSession: vi.fn(async () => {}),
        deriveBundle: vi.fn(() => Promise.resolve(BUNDLE_CID)),
        submitBundleResult: vi.fn(async () => {}),
      };

      const running = runEditor({
        editor: testEditor,
        bundleCid: BUNDLE_CID,
        context,
      });

      const clientChannel = await channelReady;
      const client = new Client({ name: "drain-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(clientChannel));

      const closeRes = await client.callTool({ name: "close", arguments: {} });
      expect(closeRes.structuredContent).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
        revision: 0,
      });

      const outcome = await running;
      expect(outcome).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
        revision: 0,
      });

      const flushedIdx = events.lastIndexOf("response-flushed");
      const closedIdx = events.findIndex((e) => e.startsWith("channel-close:"));
      expect(flushedIdx).toBeGreaterThanOrEqual(0);
      expect(closedIdx).toBeGreaterThan(flushedIdx);
      await client.close();
    });
  },
);
