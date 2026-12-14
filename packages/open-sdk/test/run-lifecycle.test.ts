import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IpabChannel, JsonRpcMessage, VfsNode } from "@ipab/app-sdk";
import { createIpabChannelTransport } from "@ipab/mcp-apps-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { defineEditor, runEditor, type OpenHostContext } from "../src/index.js";

const BUNDLE_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const DERIVED_CID_1 =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";
const TARGET_URI = "ipab://local/notes/a.note";

const noteModel = z.object({ text: z.string() }).strict();
const noteType = { contentType: "application/json" };

function createNoteEditor(options: { readonly failLoad?: boolean } = {}) {
  return defineEditor({
    name: "lifecycle-note",
    version: "1.0.0",
    model: noteModel,
    codecs: [
      {
        type: noteType,
        async load(bundle, ctx) {
          if (options.failLoad) {
            throw new Error("corrupt-bundle-load");
          }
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
    operators: {
      set_text: {
        description: "Set text",
        input: z.object({ text: z.string() }).strict(),
        apply: (_prev, input) => ({ model: { text: input.text } }),
      },
    },
  });
}

function createChannelPair() {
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
    channelId: "ch-life",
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
    channelId: "ch-life",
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

function createHostFixture() {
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
  let targetCid = BUNDLE_CID;
  let onChannelOpened!: (clientChannel: IpabChannel) => void;
  const channelReady = new Promise<IpabChannel>((resolve) => {
    onChannelOpened = resolve;
  });

  const beginOpenSession = vi.fn(async () => {});
  const cancelOpenSession = vi.fn(async () => {});
  const submitBundleResult = vi.fn<OpenHostContext["submitBundleResult"]>(
    async () => {},
  );
  const saveOpenDraft = vi.fn(() =>
    Promise.resolve({
      status: "saved" as const,
      draftPath: "ipab://local/.ipab/drafts/swarms/local/notes/a.note",
    }),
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
    deriveBundle: vi.fn(
      (
        inputCid: string,
        replacements: Readonly<Record<string, Uint8Array>>,
      ) => {
        const nextCid = DERIVED_CID_1;
        bundles.set(nextCid, { ...bundles.get(inputCid)!, ...replacements });
        return Promise.resolve(nextCid);
      },
    ),
    submitBundleResult,
    getOpenTarget: () =>
      Promise.resolve({
        uri: TARGET_URI,
        writable: true,
        baseCid: targetCid,
      }),
    saveOpenTarget: ({ cid, expectCid }) => {
      const previousCid = targetCid;
      targetCid = cid;
      return Promise.resolve({
        status: "saved" as const,
        uri: TARGET_URI,
        cid,
        previousCid: expectCid || previousCid,
      });
    },
    saveOpenDraft,
  };

  return {
    context,
    channelReady,
    beginOpenSession,
    cancelOpenSession,
    submitBundleResult,
    saveOpenDraft,
    getTargetCid: () => targetCid,
  };
}

describe(
  "TC-06: abnormal abort (AbortSignal / fatal load / unexpected channel close) and suspend",
  { tags: ["mock"] },
  () => {
    it("TC-06A: aborts cleanly on AbortSignal, calls cancelOpenSession without submitBundleResult, and preserves prior saved target", async () => {
      const host = createHostFixture();
      const abortController = new AbortController();
      const running = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: host.context,
        signal: abortController.signal,
      });

      const clientChannel = await host.channelReady;
      const client = new Client({ name: "abort-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(clientChannel));

      // Edit and save to target URI
      await client.callTool({
        name: "set_text",
        arguments: { text: "confirmed-on-target" },
      });
      await client.callTool({ name: "save", arguments: {} });
      expect(host.getTargetCid()).toBe(DERIVED_CID_1);

      // Make another unsaved edit, then abort
      await client.callTool({
        name: "set_text",
        arguments: { text: "unsaved-before-abort" },
      });
      abortController.abort();

      const outcome = await running;
      expect(outcome).toEqual({ status: "aborted" });
      expect(host.cancelOpenSession).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult).not.toHaveBeenCalled();
      // Target URI retains previously saved checkpoint
      expect(host.getTargetCid()).toBe(DERIVED_CID_1);
      await client.close();
    });

    it("TC-06B: calls cancelOpenSession and propagates error when Codec.load throws during startup", async () => {
      const host = createHostFixture();
      await expect(
        runEditor({
          editor: createNoteEditor({ failLoad: true }),
          bundleCid: BUNDLE_CID,
          context: host.context,
        }),
      ).rejects.toThrow("corrupt-bundle-load");

      expect(host.beginOpenSession).toHaveBeenCalledTimes(1);
      expect(host.cancelOpenSession).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult).not.toHaveBeenCalled();
    });

    it("TC-06B: treats unexpected channel disconnect as aborted (never implicit submit)", async () => {
      const host = createHostFixture();
      const running = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: host.context,
      });

      const clientChannel = await host.channelReady;
      await clientChannel.close("transport-dropped");

      const outcome = await running;
      expect(outcome).toEqual({ status: "aborted" });
      expect(host.cancelOpenSession).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult).not.toHaveBeenCalled();
    });

    it("supports host-initiated session_suspend over MCP: saves dirty draft and submits confirmedCid", async () => {
      const host = createHostFixture();
      const running = runEditor({
        editor: createNoteEditor(),
        bundleCid: BUNDLE_CID,
        context: host.context,
      });

      const clientChannel = await host.channelReady;
      const client = new Client({ name: "suspend-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(clientChannel));

      await client.callTool({
        name: "set_text",
        arguments: { text: "dirty-for-suspend" },
      });
      const suspendRes = await client.callTool({
        name: "session_suspend",
        arguments: {},
      });
      expect(suspendRes.structuredContent).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
        revision: 1,
      });

      const outcome = await running;
      expect(outcome).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
        revision: 1,
      });
      expect(host.saveOpenDraft).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult).toHaveBeenCalledTimes(1);
      expect(host.submitBundleResult.mock.calls[0]?.[0]).toBe(BUNDLE_CID);
      expect(host.cancelOpenSession).not.toHaveBeenCalled();
      await client.close();
    });

    it("rejects missing channels capability, unsupported ABI version, and pre-aborted signal", async () => {
      const host = createHostFixture();
      await expect(
        runEditor({
          editor: createNoteEditor(),
          bundleCid: BUNDLE_CID,
          context: {
            ...host.context,
            capabilities: new Set(["open-session"]),
          },
        }),
      ).rejects.toThrow("channels");

      await expect(
        runEditor({
          editor: createNoteEditor(),
          bundleCid: BUNDLE_CID,
          context: {
            ...host.context,
            abiVersion: 0,
          },
        }),
      ).rejects.toThrow("ABI version");

      await expect(
        runEditor({
          editor: createNoteEditor(),
          argv: [BUNDLE_CID, "--no-open"],
          context: host.context,
          signal: AbortSignal.abort(new Error("pre-aborted")),
        }),
      ).rejects.toThrow("pre-aborted");

      // Startup openChannel failure triggers cleanup & cancelOpenSession
      const hostFail = createHostFixture();
      await expect(
        runEditor({
          editor: createNoteEditor(),
          bundleCid: BUNDLE_CID,
          metadata: { source: "test" },
          context: {
            ...hostFail.context,
            openChannel: () => Promise.reject(new Error("channel-open-failed")),
          },
        }),
      ).rejects.toThrow("channel-open-failed");
      expect(hostFail.cancelOpenSession).toHaveBeenCalledTimes(1);
    });
  },
);
