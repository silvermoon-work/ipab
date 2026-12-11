import { encodeSchema } from "@ipab/bundle/data";
import { createOpenSession, type OpenHostContext } from "@ipab/open-sdk";
import {
  IPAB_MCP_CHANNEL_NAME,
  MCP_APPS_MIME_TYPE,
  runMcpApp,
} from "@ipab/open-sdk/mcp-apps";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { applyNoteUpdate, noteApp } from "../src/app.js";
import {
  NOTE_EDITOR_ASSET_PATH,
  NOTE_EDITOR_VIEW_URI,
  metadata,
  noteMcp,
  noteMcpApp,
} from "../src/note.js";
import { cid, fixture, sessionFixture } from "./fixtures.js";

type HostChannel = Awaited<ReturnType<OpenHostContext["openChannel"]>>;
type HostMessage = Parameters<HostChannel["send"]>[0];
type HostVfsNode = Awaited<ReturnType<OpenHostContext["get"]>>;

function createChannelPair(): {
  serverChannel: HostChannel;
  clientChannel: HostChannel;
} {
  const serverListeners = new Set<(message: HostMessage) => void>();
  const clientListeners = new Set<(message: HostMessage) => void>();
  const serverClose = new Set<(reason?: string) => void>();
  const clientClose = new Set<(reason?: string) => void>();
  let isClosed = false;

  const closeBoth = (reason?: string): Promise<void> => {
    if (isClosed) return Promise.resolve();
    isClosed = true;
    for (const listener of [...serverClose]) listener(reason);
    for (const listener of [...clientClose]) listener(reason);
    return Promise.resolve();
  };

  return {
    serverChannel: {
      channelId: "ch-open-note",
      name: IPAB_MCP_CHANNEL_NAME,
      get closed() {
        return isClosed;
      },
      send(message) {
        if (isClosed) return Promise.reject(new Error("Channel closed"));
        for (const listener of [...clientListeners]) listener(message);
        return Promise.resolve();
      },
      onMessage(listener) {
        serverListeners.add(listener);
        return () => serverListeners.delete(listener);
      },
      onClose(listener) {
        serverClose.add(listener);
        return () => serverClose.delete(listener);
      },
      close: closeBoth,
    },
    clientChannel: {
      channelId: "ch-open-note",
      name: IPAB_MCP_CHANNEL_NAME,
      get closed() {
        return isClosed;
      },
      send(message) {
        if (isClosed) return Promise.reject(new Error("Channel closed"));
        for (const listener of [...serverListeners]) listener(message);
        return Promise.resolve();
      },
      onMessage(listener) {
        clientListeners.add(listener);
        return () => clientListeners.delete(listener);
      },
      onClose(listener) {
        clientClose.add(listener);
        return () => clientClose.delete(listener);
      },
      close: closeBoth,
    },
  };
}

function createClientTransport(channel: HostChannel): Transport {
  let unsubMessage: (() => void) | undefined;
  let unsubClose: (() => void) | undefined;
  const transport: Transport = {
    start() {
      unsubMessage = channel.onMessage((message) => {
        transport.onmessage?.(message as JSONRPCMessage);
      });
      unsubClose = channel.onClose(() => {
        transport.onclose?.();
      });
      return Promise.resolve();
    },
    send(message) {
      return channel.send(message);
    },
    async close() {
      unsubMessage?.();
      unsubClose?.();
      if (!channel.closed) {
        await channel.close("client-closed");
      }
    },
  };
  return transport;
}

const APP_CID = "bafyreid2x6a43h3i5w63c2j7m2e4r7f4w5v3q2x6a43h3i5w63c2j7m2e4";

async function createMockHostContext(version = 1) {
  const source = await fixture(version);
  const snapshots = new Map<string, Record<string, Uint8Array>>([
    [cid, { ...source.files }],
  ]);
  const appFiles: Record<string, Uint8Array> = {
    [NOTE_EDITOR_ASSET_PATH]: new TextEncoder().encode(
      '<!doctype html><html><body><div id="open-note-root"></div></body></html>',
    ),
  };
  const saves: Record<string, Uint8Array>[] = [];
  const submitted: string[] = [];
  const pair = createChannelPair();

  const get = vi.fn((target: string, path?: string): Promise<HostVfsNode> => {
    const tree = target === APP_CID ? appFiles : snapshots.get(target);
    if (!tree) {
      return Promise.reject(new Error(`Missing bundle ${target}`));
    }
    if (path === undefined) {
      return Promise.resolve({
        type: "directory",
        cid: target,
        entries: Object.keys(tree).map((name) => ({
          name,
          type: "file" as const,
          cid: target,
        })),
      });
    }
    const bytes = tree[path];
    if (!bytes) {
      return Promise.reject(new Error(`Missing file ${path}`));
    }
    return Promise.resolve({
      type: "file",
      cid: target,
      content: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    });
  });
  const put = vi.fn(() => Promise.resolve(cid));
  const openChannel = vi.fn(() => Promise.resolve(pair.serverChannel));
  const beginOpenSession = vi.fn(() => Promise.resolve());
  const cancelOpenSession = vi.fn(() => Promise.resolve());
  const deriveBundle = vi.fn(
    async (baseCid: string, files: Readonly<Record<string, Uint8Array>>) => {
      saves.push({ ...files });
      const derivedCid = (
        await encodeSchema({
          contentType: "application/json",
          schema: { const: saves.length },
        })
      ).cid.toString();
      snapshots.set(derivedCid, { ...snapshots.get(baseCid), ...files });
      return derivedCid;
    },
  );
  const submitBundleResult = vi.fn((resultCid: string) => {
    submitted.push(resultCid);
    return Promise.resolve();
  });

  const context: OpenHostContext = {
    abiVersion: 1,
    appCid: APP_CID,
    capabilities: new Set(["channels", "open-session"]),
    get,
    put,
    openChannel,
    beginOpenSession,
    cancelOpenSession,
    deriveBundle,
    submitBundleResult,
  };

  return {
    context,
    clientChannel: pair.clientChannel,
    saves,
    submitted,
    snapshots,
    openChannel,
    beginOpenSession,
    cancelOpenSession,
    submitBundleResult,
  };
}

describe("single-track Note MCP App interface", { tags: ["mock"] }, () => {
  it.each([1, 2])(
    "validates inputs, exposes resources, and preserves original v%s format",
    async (version) => {
      const { session, saves, submitted, snapshots } =
        await sessionFixture(version);
      const server = noteMcp(session);
      const client = new Client({ name: "test", version: "1" });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const resources = (await client.listResources()).resources;
        expect(resources.map((resource) => resource.name)).toEqual([
          "editor",
          "metadata",
          "entry",
        ]);
        expect(
          (await client.readResource({ uri: resources[1]!.uri })).contents[0],
        ).toMatchObject({ text: JSON.stringify(metadata(session)) });
        expect(
          (
            await client.callTool({
              name: "read_entry",
              arguments: { path: "secret" },
            })
          ).isError,
        ).toBe(true);
        expect(
          (
            await client.callTool({
              name: "update_note",
              arguments: { title: 2, text: "bad" },
            })
          ).isError,
        ).toBe(true);
        expect(
          (
            await client.callTool({
              name: "update_note",
              arguments: { title: "X", text: "Y", cid },
            })
          ).isError,
        ).toBe(true);

        const first = { title: `<&"'`, text: "<script>secret</script>" };
        expect(
          (await client.callTool({ name: "update_note", arguments: first }))
            .structuredContent,
        ).toEqual({ status: "updated", model: first, revision: 1 });
        expect(
          (await client.callTool({ name: "read_entry", arguments: {} }))
            .structuredContent,
        ).toEqual(first);

        const next = { title: "Agent edit", text: "Shared model" };
        expect(
          (await client.callTool({ name: "update_note", arguments: next }))
            .structuredContent,
        ).toEqual({ status: "updated", model: next, revision: 2 });
        expect(
          (await client.readResource({ uri: resources[2]!.uri })).contents[0],
        ).toMatchObject({ text: JSON.stringify(next) });

        const checkpoint = await client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(checkpoint.isError).not.toBe(true);
        expect(saves).toHaveLength(1);
        expect(Object.keys(saves[0]!)).toEqual(["note.json"]);
        const decoded = JSON.parse(
          new TextDecoder().decode(saves[0]!["note.json"]),
        ) as unknown;
        expect(decoded).toEqual(
          version === 1
            ? next
            : { version: 2, title: next.title, body: { text: next.text } },
        );

        const finished = await client.callTool({
          name: "finish",
          arguments: {},
        });
        expect(finished.isError).not.toBe(true);
        expect(submitted).toHaveLength(1);
        expect(snapshots.get(submitted[0]!)!["companion.txt"]).toEqual(
          snapshots.get(cid)!["companion.txt"],
        );
      } finally {
        await client.close();
        await server.close();
        await session.close();
      }
    },
  );

  it("forwards cancellation to Actions/save and supports MCP cancel", async () => {
    const { session } = await sessionFixture();
    const aborted = AbortSignal.abort();
    await expect(
      applyNoteUpdate(session, { title: "ignored", text: "ignored" }, aborted),
    ).rejects.toThrow();
    await expect(session.checkpoint({ signal: aborted })).rejects.toThrow();
    await expect(session.finish({ signal: aborted })).rejects.toThrow();
    await session.finish();

    const second = await sessionFixture();
    const server = noteMcp(second.session);
    const client = new Client({ name: "cancel", version: "1" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(right);
      await client.connect(left);
      expect(
        (await client.callTool({ name: "cancel", arguments: {} })).isError,
      ).not.toBe(true);
      expect(second.submitted).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
      await second.session.close();
    }
  });

  it("refuses an undeclared exact type before entry loading", async () => {
    const { storage, session } = await sessionFixture();
    await session.close();
    const open = storage.open.bind(storage);
    const wrong = {
      ...storage,
      open: async (...args: Parameters<typeof open>) => ({
        ...(await open(...args)),
        typeCid: cid,
      }),
    };
    await expect(
      createOpenSession({ app: noteApp, bundleCid: cid, storage: wrong }),
    ).rejects.toThrow();
  });

  it.each([1, 2])(
    "runs full openChannel(ipab.mcp) lifecycle for v%s: read, update, conflict retry, checkpoint, finish (TC-09)",
    async (version) => {
      const host = await createMockHostContext(version);
      const running = await runMcpApp({
        app: noteApp,
        mcpApp: noteMcpApp,
        context: host.context,
        bundleCid: cid,
      });
      const client = new Client({
        name: "open-note-channel-test",
        version: "1",
      });
      try {
        expect(host.openChannel).toHaveBeenCalledWith(
          IPAB_MCP_CHANNEL_NAME,
          expect.any(Object),
        );
        expect(host.beginOpenSession).toHaveBeenCalledWith(
          cid,
          expect.objectContaining({
            supportedTypes: expect.any(Array) as unknown,
          }),
        );

        await client.connect(createClientTransport(host.clientChannel));

        const editorRes = await client.readResource({
          uri: NOTE_EDITOR_VIEW_URI,
        });
        expect(editorRes.contents[0]).toMatchObject({
          uri: NOTE_EDITOR_VIEW_URI,
          mimeType: MCP_APPS_MIME_TYPE,
          text: expect.stringContaining("open-note-root") as unknown,
        });

        // 1. Read note
        const initial = await client.callTool({
          name: "read_entry",
          arguments: {},
        });
        expect(initial.structuredContent).toMatchObject({
          title: expect.stringContaining("Hello, Open") as unknown,
          text: expect.any(String) as unknown,
        });

        // 2. Update note (rev 0 -> 1)
        const firstUpdate = await client.callTool({
          name: "update_note",
          arguments: {
            title: "Channel Edit 1",
            text: "# Section\n\nBody 1",
            expectedRevision: 0,
          },
        });
        expect(firstUpdate.structuredContent).toEqual({
          status: "updated",
          model: { title: "Channel Edit 1", text: "# Section\n\nBody 1" },
          revision: 1,
        });

        // 3. Optimistic concurrency conflict (stale expectedRevision: 0)
        const conflict = await client.callTool({
          name: "update_note",
          arguments: {
            title: "Stale Edit",
            text: "should conflict",
            expectedRevision: 0,
          },
        });
        expect(conflict.isError).not.toBe(true);
        expect(conflict.structuredContent).toEqual({
          status: "conflict",
          model: { title: "Channel Edit 1", text: "# Section\n\nBody 1" },
          revision: 1,
          expectedRevision: 0,
        });

        // 4. Retry with latest expectedRevision: 1 (rev 1 -> 2)
        const retried = await client.callTool({
          name: "update_note",
          arguments: {
            title: "Channel Edit 2",
            text: "# Section\n\nBody 2",
            expectedRevision: 1,
          },
        });
        expect(retried.structuredContent).toEqual({
          status: "updated",
          model: { title: "Channel Edit 2", text: "# Section\n\nBody 2" },
          revision: 2,
        });

        // 5. Checkpoint (keeps session open)
        const cp = await client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(cp.isError).not.toBe(true);
        expect(cp.structuredContent).toMatchObject({
          bundleCid: expect.any(String) as unknown,
          revision: 2,
          status: "open",
        });

        // 6. Finish (submits final bundle & closes channel)
        const fin = await client.callTool({
          name: "finish",
          arguments: {},
        });
        expect(fin.isError).not.toBe(true);

        const outcome = await running.closed;
        expect(outcome).toMatchObject({
          status: "finished",
          revision: 2,
        });
        expect(host.submitBundleResult).toHaveBeenCalledTimes(1);
        expect(host.cancelOpenSession).not.toHaveBeenCalled();

        const finalCid = host.submitted[0]!;
        const finalFiles = host.snapshots.get(finalCid)!;
        const decoded = JSON.parse(
          new TextDecoder().decode(finalFiles["note.json"]),
        ) as unknown;
        expect(decoded).toEqual(
          version === 1
            ? { title: "Channel Edit 2", text: "# Section\n\nBody 2" }
            : {
                version: 2,
                title: "Channel Edit 2",
                body: { text: "# Section\n\nBody 2" },
              },
        );
        expect(finalFiles["companion.txt"]).toEqual(
          host.snapshots.get(cid)!["companion.txt"],
        );
      } finally {
        await client.close();
      }
    },
  );

  it("cancels over openChannel(ipab.mcp) without submitting a final Bundle (TC-09)", async () => {
    const host = await createMockHostContext(1);
    const running = await runMcpApp({
      app: noteApp,
      mcpApp: noteMcpApp,
      context: host.context,
      bundleCid: cid,
    });
    const client = new Client({
      name: "open-note-cancel-channel-test",
      version: "1",
    });
    try {
      await client.connect(createClientTransport(host.clientChannel));
      await client.callTool({
        name: "update_note",
        arguments: { title: "Unsaved", text: "discard me" },
      });
      const cancelled = await client.callTool({
        name: "cancel",
        arguments: {},
      });
      expect(cancelled.isError).not.toBe(true);
      const outcome = await running.closed;
      expect(outcome).toEqual({ status: "cancelled" });
      expect(host.cancelOpenSession).toHaveBeenCalled();
      expect(host.submitBundleResult).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
});
