import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import type { IpabChannel, JsonRpcMessage, VfsNode } from "@ipab/app-sdk";
import {
  createEmbeddedViewRegistry,
  createIpabChannelTransport,
} from "@ipab/mcp-apps-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import * as editorEntry from "../src/editor/index.js";
import * as rootEntry from "../src/index.js";
import {
  defineViewer,
  readOpenFile,
  runViewer,
  supportedTypes,
  type OpenHostContext,
  type ViewerCodec,
  type ViewerDefinition,
  type ViewerSessionOutcome,
  type OpenQueryContext,
} from "../src/viewer/index.js";
import * as viewerEntry from "../src/viewer/index.js";

const BUNDLE_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

const docModel = z.object({ title: z.string(), body: z.string() }).strict();
type DocModel = z.infer<typeof docModel>;
const docType = { contentType: "application/json" };

const docCodec: ViewerCodec<DocModel> = {
  type: docType,
  async load(bundle, ctx) {
    const bytes = await readOpenFile(
      await bundle.readFile(bundle.manifest.entry, ctx),
      64 * 1024,
      ctx.signal,
    );
    return docModel.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  },
};

const docViewer = defineViewer({
  name: "test-doc-viewer",
  version: "1.0.0",
  model: docModel,
  codecs: [docCodec],
  queries: {
    read_doc: {
      description: "Read the document",
      input: z.object({}).strict(),
      viewUri: "ui://test-doc-viewer/main",
      execute: (model, _input, ctx) => ({
        content: [],
        structuredContent: {
          title: model.title,
          length: model.body.length,
          sessionId: ctx.sessionId,
          revision: ctx.revision,
        },
      }),
    },
  },
  views: [
    {
      resourceUri: "ui://test-doc-viewer/main",
      name: "main",
      description: "Read-only document viewer",
      entry: "resources/mcp/viewer.html",
    },
  ],
});

function createChannelPair(sessionId: string | null = "s-viewer"): {
  readonly serverChannel: IpabChannel;
  readonly clientChannel: IpabChannel;
} {
  let closed = false;
  const serverListeners = new Set<(m: JsonRpcMessage) => void>();
  const clientListeners = new Set<(m: JsonRpcMessage) => void>();
  const serverQueue: JsonRpcMessage[] = [];
  const clientQueue: JsonRpcMessage[] = [];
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
    channelId: "ch-viewer-1",
    ...(sessionId !== null ? { sessionId } : {}),
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    send(message) {
      if (closed) return Promise.reject(new Error("closed"));
      queueMicrotask(() => {
        if (closed) return;
        if (clientListeners.size === 0) {
          clientQueue.push(message);
          return;
        }
        for (const l of [...clientListeners]) l(message);
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      serverListeners.add(listener);
      if (serverQueue.length > 0) {
        const queued = serverQueue.splice(0, serverQueue.length);
        queueMicrotask(() => {
          if (closed) return;
          for (const m of queued) listener(m);
        });
      }
      return () => serverListeners.delete(listener);
    },
    onClose(listener) {
      serverCloseListeners.add(listener);
      return () => serverCloseListeners.delete(listener);
    },
    close: closeBoth,
  };

  const clientChannel: IpabChannel = {
    channelId: "ch-viewer-1",
    name: "ipab.mcp",
    get closed() {
      return closed;
    },
    send(message) {
      if (closed) return Promise.reject(new Error("closed"));
      queueMicrotask(() => {
        if (closed) return;
        if (serverListeners.size === 0) {
          serverQueue.push(message);
          return;
        }
        for (const l of [...serverListeners]) l(message);
      });
      return Promise.resolve();
    },
    onMessage(listener) {
      clientListeners.add(listener);
      if (clientQueue.length > 0) {
        const queued = clientQueue.splice(0, clientQueue.length);
        queueMicrotask(() => {
          if (closed) return;
          for (const m of queued) listener(m);
        });
      }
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

function makeFileStream(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function createMockHostContext(serverChannel: IpabChannel) {
  const files: Record<string, string> = {
    ".bundle.yaml": [
      "entry: doc.json",
      "type: .bundle-type.yaml",
      "title: Sample Doc",
      "description: Read-only sample",
    ].join("\n"),
    ".bundle-type.yaml": "contentType: application/json\n",
    "doc.json": JSON.stringify({ title: "Hello", body: "World" }),
  };

  const submitted: string[] = [];
  const cancelled = vi.fn(() => Promise.resolve());
  const deriveBundle = vi.fn(() =>
    Promise.reject(new Error("Viewer must not derive")),
  );
  const saveOpenTarget = vi.fn(() =>
    Promise.reject(new Error("Viewer must not saveOpenTarget")),
  );
  const getOpenDraft = vi.fn(() =>
    Promise.resolve({
      baseCid: BUNDLE_CID,
      draftCid: BUNDLE_CID,
      remoteCid: BUNDLE_CID,
      updatedAt: "2026-12-13T00:00:00.000Z",
    }),
  );
  const clearOpenDraft = vi.fn(() => Promise.resolve());

  const context: OpenHostContext = {
    abiVersion: 1,
    capabilities: new Set(["channels", "open-session"]),
    appCid: "bafyappviewer",
    get(cid, path): Promise<VfsNode> {
      if (cid === "bafyappviewer" && path === "resources/mcp/viewer.html") {
        return Promise.resolve({
          type: "file",
          cid,
          content: makeFileStream(
            "<!doctype html><html><body>viewer</body></html>",
          ),
        });
      }
      if (cid === BUNDLE_CID) {
        if (!path) {
          return Promise.resolve({
            type: "directory",
            cid,
            entries: Object.keys(files).map((name) => ({
              name,
              cid,
              type: "file" as const,
            })),
          });
        }
        const text = files[path];
        if (text !== undefined) {
          return Promise.resolve({
            type: "file",
            cid,
            content: makeFileStream(text),
          });
        }
      }
      return Promise.reject(new Error(`Missing ${cid}/${path ?? ""}`));
    },
    put() {
      return Promise.reject(new Error("Viewer must not put"));
    },
    openChannel() {
      return Promise.resolve(serverChannel);
    },
    beginOpenSession() {
      return Promise.resolve();
    },
    cancelOpenSession: cancelled,
    deriveBundle,
    submitBundleResult(cid) {
      submitted.push(cid);
      return Promise.resolve();
    },
    saveOpenTarget,
    getOpenDraft,
    clearOpenDraft,
  };

  return {
    context,
    submitted,
    cancelled,
    deriveBundle,
    saveOpenTarget,
    getOpenDraft,
    clearOpenDraft,
  };
}

describe(
  "@ipab/open-sdk/viewer subpath & defineViewer",
  { tags: ["unit"] },
  () => {
    it("keeps viewer and editor subpath exports cleanly separated while root exports both", () => {
      expect(typeof viewerEntry.defineViewer).toBe("function");
      expect(typeof viewerEntry.runViewer).toBe("function");
      expect(typeof viewerEntry.supportedTypes).toBe("function");
      expect(typeof viewerEntry.readOpenFile).toBe("function");
      expect("defineEditor" in viewerEntry).toBe(false);
      expect("runEditor" in viewerEntry).toBe(false);
      expect("createOpenSession" in viewerEntry).toBe(false);

      expect(typeof editorEntry.defineEditor).toBe("function");
      expect(typeof editorEntry.runEditor).toBe("function");
      expect(typeof editorEntry.createOpenSession).toBe("function");
      expect(typeof editorEntry.createHostStorage).toBe("function");

      expect(typeof rootEntry.defineViewer).toBe("function");
      expect(typeof rootEntry.runViewer).toBe("function");
      expect(typeof rootEntry.defineEditor).toBe("function");
      expect(typeof rootEntry.runEditor).toBe("function");
    });

    it("validates viewer declarations and strips any extraneous save method at runtime", async () => {
      const codecWithSneakySave = {
        type: docType,
        load: (
          bundle: Parameters<ViewerCodec<DocModel>["load"]>[0],
          ctx: Parameters<ViewerCodec<DocModel>["load"]>[1],
        ) => docCodec.load(bundle, ctx),
        save: () => ({}),
      } as unknown as ViewerCodec<DocModel>;

      const viewer = defineViewer<DocModel>({
        name: "strict-viewer",
        version: "0.1.0",
        model: docModel,
        codecs: [codecWithSneakySave],
      });

      expect("save" in viewer.codecs[0]).toBe(false);
      expect("operators" in viewer).toBe(false);
      expectTypeOf(viewer).toEqualTypeOf<ViewerDefinition<DocModel>>();

      const types = await supportedTypes(viewer);
      expect(types).toHaveLength(1);
      expect(types[0]!.type.contentType).toBe("application/json");

      expect(() =>
        defineViewer({
          name: " ",
          version: "1.0.0",
          model: docModel,
          codecs: [docCodec],
        }),
      ).toThrow(/Viewer name must not be empty/);

      expect(() =>
        defineViewer({
          name: "bad-ver",
          version: "",
          model: docModel,
          codecs: [docCodec],
        }),
      ).toThrow(/Viewer version must not be empty/);

      expect(() =>
        defineViewer({
          name: "reserved-query",
          version: "1.0.0",
          model: docModel,
          codecs: [docCodec],
          queries: {
            save: {
              description: "Reserved",
              input: z.object({}).strict(),
              execute: () => ({ content: [] }),
            },
          },
        }),
      ).toThrow(/reserved/);

      expect(() =>
        defineViewer({
          name: "missing-view",
          version: "1.0.0",
          model: docModel,
          codecs: [docCodec],
          queries: {
            q: {
              description: "Undeclared view",
              input: z.object({}).strict(),
              viewUri: "ui://missing/view",
              execute: () => ({ content: [] }),
            },
          },
        }),
      ).toThrow(/undeclared viewUri/);
    });
  },
);

describe("runViewer read-only lifecycle", { tags: ["unit"] }, () => {
  it.each(["s-viewer", null])(
    "keeps viewer tools read-only and binds query identity %s; close submits inputCid",
    async (sessionId) => {
      const { serverChannel, clientChannel } = createChannelPair(sessionId);
      const host = createMockHostContext(serverChannel);

      const running = runViewer({
        viewer: docViewer,
        bundleCid: BUNDLE_CID,
        context: host.context,
      });

      const client = new Client({
        name: "viewer-test-client",
        version: "1.0.0",
      });
      await client.connect(createIpabChannelTransport(clientChannel));

      const { tools } = await client.listTools();
      const toolNames = tools.map((tool) => tool.name);
      expect(toolNames).toEqual(["read_doc", "session_state", "close"]);
      expect(toolNames).not.toContain("save");
      expect(toolNames).not.toContain("session_suspend");
      expect(toolNames).not.toContain("restore_draft");
      expect(toolNames).not.toContain("discard_draft");

      // Verify viewer never touches draft or write host primitives
      expect(host.getOpenDraft).not.toHaveBeenCalled();
      expect(host.deriveBundle).not.toHaveBeenCalled();
      expect(host.saveOpenTarget).not.toHaveBeenCalled();

      // Verify session_state returns ViewerSessionMeta without dirty/confirmedCid/pendingDraft
      const stateResult = await client.callTool({
        name: "session_state",
        arguments: {},
      });
      expect(stateResult.isError).not.toBe(true);
      const statePayload = stateResult.structuredContent as {
        model: DocModel;
        meta: Record<string, unknown>;
      };
      expect(statePayload.model).toEqual({ title: "Hello", body: "World" });
      expect(statePayload.meta).toMatchObject({
        status: "open",
        bundle: {
          cid: BUNDLE_CID,
          title: "Sample Doc",
          description: "Read-only sample",
        },
      });
      expect("dirty" in statePayload.meta).toBe(false);
      expect("confirmedCid" in statePayload.meta).toBe(false);
      expect("pendingDraft" in statePayload.meta).toBe(false);

      // Query works
      const queryResult = await client.callTool({
        name: "read_doc",
        arguments: {},
      });
      expect(queryResult.isError).not.toBe(true);
      expect(queryResult.structuredContent).toEqual({
        title: "Hello",
        length: 5,
        sessionId,
        revision: 0,
      });
      expectTypeOf<OpenQueryContext>().toEqualTypeOf<editorEntry.OpenQueryContext>();

      // Close submits inputCid directly and returns ViewerSessionOutcome
      const closeResult = await client.callTool({
        name: "close",
        arguments: {},
      });
      expect(closeResult.isError).not.toBe(true);
      expect(closeResult.structuredContent).toEqual({
        status: "closed",
        bundleCid: BUNDLE_CID,
      });

      const outcome = await running;
      expectTypeOf(outcome).toEqualTypeOf<ViewerSessionOutcome>();
      expect(outcome).toEqual({ status: "closed", bundleCid: BUNDLE_CID });
      expect(host.submitted).toEqual([BUNDLE_CID]);
      expect(host.clearOpenDraft).not.toHaveBeenCalled();

      await client.close();
    },
  );

  it("aborts cleanly on unexpected channel disconnect without submitting", async () => {
    const { serverChannel, clientChannel } = createChannelPair();
    const host = createMockHostContext(serverChannel);

    const running = runViewer({
      viewer: docViewer,
      bundleCid: BUNDLE_CID,
      context: host.context,
    });

    const client = new Client({
      name: "viewer-abort-client",
      version: "1.0.0",
    });
    await client.connect(createIpabChannelTransport(clientChannel));
    await client.listTools();
    await client.close();
    await clientChannel.close("disconnect");

    const outcome = await running;
    expect(outcome).toEqual({ status: "aborted" });
    expect(host.submitted).toEqual([]);
    expect(host.cancelled).toHaveBeenCalled();
  });

  it("supports argv, metadata, embeddedViews, signal, and onDiagnostic options in runViewer", async () => {
    const { serverChannel, clientChannel } = createChannelPair();
    const host = createMockHostContext(serverChannel);
    const controller = new AbortController();
    const diagnostics: string[] = [];

    const running = runViewer({
      viewer: docViewer,
      argv: [BUNDLE_CID],
      context: host.context,
      metadata: { viewerMode: "strict" },
      embeddedViews: {
        registry: createEmbeddedViewRegistry([]),
      },
      signal: controller.signal,
      onDiagnostic: (msg) => diagnostics.push(msg),
    });

    const client = new Client({ name: "viewer-opts-client", version: "1.0.0" });
    await client.connect(createIpabChannelTransport(clientChannel));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("ipab_embedded_view_load");

    await client.callTool({ name: "close", arguments: {} });
    const outcome = await running;
    expect(outcome).toEqual({ status: "closed", bundleCid: BUNDLE_CID });
    expect(diagnostics).toEqual([]);
    await client.close();
  });
});
