import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IpabChannel, JsonRpcMessage, VfsNode } from "@ipab/app-sdk";
import {
  createEmbeddedViewRegistry,
  createIpabChannelTransport,
} from "@ipab/mcp-apps-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  defineEditor,
  parseOpenInput,
  runEditor,
  type OpenHostContext,
} from "../src/index.js";

const BUNDLE_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const DERIVED_CID_1 =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

const noteModel = z.object({ text: z.string() }).strict();
const noteType = { contentType: "application/json" };

const noteEditor = defineEditor({
  name: "run-note-editor",
  version: "1.0.0",
  model: noteModel,
  codecs: [
    {
      type: noteType,
      async load(bundle, ctx) {
        const reader = (
          await bundle.readFile(bundle.manifest.entry, ctx)
        ).getReader();
        try {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Missing entry");
          return JSON.parse(new TextDecoder().decode(chunk.value)) as {
            text: string;
          };
        } finally {
          reader.releaseLock();
        }
      },
      save: (model, { bundle }) => ({
        [bundle.manifest.entry]: new TextEncoder().encode(
          JSON.stringify(model),
        ),
      }),
    },
  ],
  queries: {
    get_text: {
      description: "Get note text",
      input: z.object({}).strict(),
      execute: (m, _input, ctx) => ({
        content: [],
        structuredContent: {
          text: m.text,
          sessionId: ctx.sessionId,
          revision: ctx.revision,
        },
      }),
    },
  },
  operators: {
    set_text: {
      description: "Set note text",
      input: z.object({ text: z.string() }).strict(),
      apply: (_prev, input) => ({ model: { text: input.text } }),
    },
  },
});

function createChannelPair(): {
  readonly serverChannel: IpabChannel;
  readonly clientChannel: IpabChannel;
} {
  let closed = false;
  const serverListeners = new Set<(m: JsonRpcMessage) => void>();
  const pendingServerMessages: JsonRpcMessage[] = [];
  const clientListeners = new Set<(m: JsonRpcMessage) => void>();
  const serverCloseListeners = new Set<(reason?: string) => void>();
  const clientCloseListeners = new Set<(reason?: string) => void>();

  function closeBoth(reason?: string): Promise<void> {
    if (closed) return Promise.resolve();
    closed = true;
    for (const l of [...serverCloseListeners]) l(reason);
    for (const l of [...clientCloseListeners]) l(reason);
    return Promise.resolve();
  }

  const serverChannel: IpabChannel = {
    channelId: "ch-1",
    sessionId: "s-editor",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    send(message) {
      if (closed) return Promise.reject(new Error("closed"));
      queueMicrotask(() => {
        if (closed) return;
        for (const l of [...clientListeners]) l(message);
      });
      return Promise.resolve();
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
    channelId: "ch-1",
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

function createMockHost() {
  const bundles = new Map<string, Record<string, Uint8Array>>([
    [
      BUNDLE_CID,
      {
        ".bundle.yaml": new TextEncoder().encode(
          "title: Note\nentry: entry.json\ntype: type.json\n",
        ),
        "type.json": new TextEncoder().encode(JSON.stringify(noteType)),
        "entry.json": new TextEncoder().encode(
          JSON.stringify({ text: "initial" }),
        ),
      },
    ],
  ]);
  let onChannelOpened!: (clientChannel: IpabChannel) => void;
  const channelReady = new Promise<IpabChannel>((resolve) => {
    onChannelOpened = resolve;
  });

  const beginOpenSession = vi.fn(async () => {});
  const cancelOpenSession = vi.fn(async () => {});
  const submitBundleResult = vi.fn<OpenHostContext["submitBundleResult"]>(
    async () => {},
  );
  const deriveBundle = vi.fn(
    (inputCid: string, replacements: Readonly<Record<string, Uint8Array>>) => {
      const nextCid = DERIVED_CID_1;
      const base = bundles.get(inputCid)!;
      bundles.set(nextCid, { ...base, ...replacements });
      return Promise.resolve(nextCid);
    },
  );

  const context: OpenHostContext = {
    abiVersion: 1,
    appCid: BUNDLE_CID,
    capabilities: new Set(["channels", "open-session"]),
    get(target, path): Promise<VfsNode> {
      const files = bundles.get(target);
      if (!files) return Promise.reject(new Error(`Missing target: ${target}`));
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
      const bytes = files[path];
      if (!bytes) return Promise.reject(new Error(`Missing file: ${path}`));
      return Promise.resolve({
        type: "file",
        cid: target,
        size: bytes.byteLength,
        content: ReadableStream.from([bytes]),
      });
    },
    put: vi.fn(() => Promise.resolve(BUNDLE_CID)),
    openChannel: vi.fn(() => {
      const pair = createChannelPair();
      onChannelOpened(pair.clientChannel);
      return Promise.resolve(pair.serverChannel);
    }),
    beginOpenSession,
    cancelOpenSession,
    deriveBundle,
    submitBundleResult,
  };

  return {
    context,
    channelReady,
    beginOpenSession,
    cancelOpenSession,
    deriveBundle,
    submitBundleResult,
  };
}

describe("parseOpenInput", { tags: ["unit"] }, () => {
  it("parses exact Bundle CID with optional --no-open flag", () => {
    expect(parseOpenInput([BUNDLE_CID])).toEqual({
      bundleCid: BUNDLE_CID,
      openBrowser: true,
    });
    expect(parseOpenInput([BUNDLE_CID, "--no-open"])).toEqual({
      bundleCid: BUNDLE_CID,
      openBrowser: false,
    });
    expect(() => parseOpenInput([])).toThrow("exactly one");
    expect(() => parseOpenInput([""])).toThrow("valid content Bundle CID");
    expect(() => parseOpenInput(["not-a-cid"])).toThrow();
  });
});

describe(
  "runEditor end-to-end over ipab.mcp channel (TC-01, TC-04, TC-05)",
  { tags: ["mock"] },
  () => {
    it("runs full edit -> save -> dirty edit -> close lifecycle and submits last confirmedCid", async () => {
      const host = createMockHost();
      const running = runEditor({
        editor: noteEditor,
        bundleCid: BUNDLE_CID,
        context: host.context,
      });

      const clientChannel = await host.channelReady;
      const client = new Client({ name: "runner-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(clientChannel));

      // Edit 1 + Save -> confirmedCid = bafy-run-1
      await client.callTool({
        name: "set_text",
        arguments: { text: "saved-v1" },
      });
      const saveResult = await client.callTool({
        name: "save",
        arguments: {},
      });
      expect(saveResult.structuredContent).toEqual({
        status: "saved",
        bundleCid: DERIVED_CID_1,
        revision: 1,
        uri: null,
      });
      expect(
        (await client.callTool({ name: "get_text", arguments: {} }))
          .structuredContent,
      ).toEqual({ text: "saved-v1", sessionId: "s-editor", revision: 1 });

      // Unsaved dirty edit 2 -> Close -> submits DERIVED_CID_1 (NOT dirty edit 2)
      await client.callTool({
        name: "set_text",
        arguments: { text: "unsaved-v2" },
      });
      const closeResult = await client.callTool({
        name: "close",
        arguments: {},
      });
      expect(closeResult.structuredContent).toEqual({
        status: "closed",
        bundleCid: DERIVED_CID_1,
        revision: 2,
      });

      const outcome = await running;
      expect(outcome).toEqual({
        status: "closed",
        bundleCid: DERIVED_CID_1,
        revision: 2,
      });
      expect(host.beginOpenSession).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult.mock.calls[0]?.[0]).toBe(DERIVED_CID_1);
      expect(host.cancelOpenSession).not.toHaveBeenCalled();
      expect(host.deriveBundle).toHaveBeenCalledTimes(1);
      await client.close();
    });

    it("rejects providing both bundleCid and argv", async () => {
      const host = createMockHost();
      await expect(
        runEditor({
          editor: noteEditor,
          bundleCid: BUNDLE_CID,
          argv: [BUNDLE_CID],
          context: host.context,
        }),
      ).rejects.toThrow("not both");
    });

    it("forwards argv, metadata, bare embeddedViews registry, signal, and onDiagnostic in runEditor", async () => {
      const host = createMockHost();
      const controller = new AbortController();
      const diagnostics: string[] = [];

      const running = runEditor({
        editor: noteEditor,
        argv: [BUNDLE_CID, "--no-open"],
        context: host.context,
        metadata: { source: "test" },
        embeddedViews: createEmbeddedViewRegistry([]),
        signal: controller.signal,
        onDiagnostic: (msg) => diagnostics.push(msg),
      });

      const clientChannel = await host.channelReady;
      const client = new Client({ name: "runner-opts", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(clientChannel));

      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain(
        "ipab_embedded_view_load",
      );

      // Save with no changes -> unchanged branch in MCP save tool
      const unchangedSave = await client.callTool({
        name: "save",
        arguments: {},
      });
      expect(unchangedSave.structuredContent).toEqual({
        status: "unchanged",
        bundleCid: BUNDLE_CID,
        revision: 0,
        uri: null,
      });

      // Trigger abort via signal -> interrupt cancels session and returns aborted
      controller.abort(new Error("user cancelled"));
      const outcome = await running;
      expect(outcome).toEqual({ status: "aborted" });
      expect(host.cancelOpenSession).toHaveBeenCalled();
      expect(diagnostics).toEqual([]);
      await client.close();
    });

    it("handles session_suspend MCP tool and reports errors cleanly for invalid/post-close tool calls", async () => {
      const host = createMockHost();
      const running = runEditor({
        editor: noteEditor,
        bundleCid: BUNDLE_CID,
        context: host.context,
      });

      const clientChannel = await host.channelReady;
      const client = new Client({ name: "runner-suspend", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(clientChannel));

      // Invalid operator input -> MCP error payload
      const badOp = await client.callTool({
        name: "set_text",
        arguments: { text: 123 },
      });
      expect(badOp.isError).toBe(true);

      // Invalid save input -> MCP error payload
      const badSave = await client.callTool({
        name: "save",
        arguments: { expectCid: "" },
      });
      expect(badSave.isError).toBe(true);

      // Valid expectCid exercises save expectCid forwarding branch
      const explicitSave = await client.callTool({
        name: "save",
        arguments: { expectCid: BUNDLE_CID },
      });
      expect(explicitSave.isError).not.toBe(true);

      // session_suspend cleanly closes and submits confirmedCid
      const suspended = await client.callTool({
        name: "session_suspend",
        arguments: {},
      });
      expect(suspended.isError).not.toBe(true);
      expect(suspended.structuredContent).toEqual({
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
      await client.close();
    });

    it("throws AggregateError when startup aborts before connect and cleanup fails", async () => {
      const controller = new AbortController();
      const host = createMockHost();
      const failingContext = {
        ...host.context,
        openChannel: vi.fn(async () => {
          const ch = await host.context.openChannel("ipab.mcp");
          controller.abort(new Error("aborted-before-connect"));
          return ch;
        }),
        cancelOpenSession: vi.fn(() =>
          Promise.reject(new Error("cancel-cleanup-failed")),
        ),
      };

      await expect(
        runEditor({
          editor: noteEditor,
          bundleCid: BUNDLE_CID,
          context: failingContext,
          signal: controller.signal,
          onDiagnostic: () => {},
        }),
      ).rejects.toThrow("Open startup and cleanup failed");
    });

    it("aborts immediately when channel is already closed right after connect", async () => {
      const host = createMockHost();
      const preClosedContext = {
        ...host.context,
        openChannel: vi.fn(async () => {
          const ch = await host.context.openChannel("ipab.mcp");
          await ch.close("pre-closed");
          return ch;
        }),
      };

      const outcome = await runEditor({
        editor: noteEditor,
        bundleCid: BUNDLE_CID,
        context: preClosedContext,
        onDiagnostic: () => {},
      });
      expect(outcome).toEqual({ status: "aborted" });
    });
  },
);
