import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  defineEditor,
  defineViewer,
  type BundleCodec,
  type OpenFilePatch,
  type CallToolResult,
} from "../src/declarations.js";
import {
  createEditorMcpServer,
  createViewerMcpServer,
  DEFAULT_MCP_APP_ASSET_ROOT,
  MCP_APPS_MIME_TYPE,
  normalizeAssetRoot,
} from "../src/mcp-apps/index.js";
import {
  createOpenSession,
  type OpenPendingDraft,
  type OpenStorage,
  type OpenTargetInfo,
} from "../src/session.js";
import { imageInput, imageResult, pixel } from "./tool-fixtures.js";

const INPUT_CID = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const DRAFT_CID = "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

const noteModel = z.object({ title: z.string() }).strict();
const noteType: BundleType = { contentType: "application/json" };
const toBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

function makeEditor(options: { readonly writable?: boolean } = {}) {
  const codec: BundleCodec<z.infer<typeof noteModel>> = {
    type: noteType,
    async load(bundle, ctx) {
      const reader = (
        await bundle.readFile(bundle.manifest.entry, ctx)
      ).getReader();
      try {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Missing entry");
        return JSON.parse(new TextDecoder().decode(chunk.value)) as {
          title: string;
        };
      } finally {
        reader.releaseLock();
      }
    },
    ...(options.writable !== false
      ? {
          save: (model, { bundle }) => ({
            [bundle.manifest.entry]: toBytes(model),
          }),
        }
      : {}),
  };
  return defineEditor({
    name: "test-note-editor",
    version: "1.0.0",
    model: noteModel,
    codecs: [codec],
    queries: {
      read_summary: {
        description: "Read note summary",
        input: z.object({}).strict(),
        viewUri: "ui://note/main",
        execute: (model) => ({
          content: [{ type: "text", text: `Title: ${model.title}` }],
          structuredContent: { summary: `Title: ${model.title}` },
        }),
      },
    },
    operators: {
      set_title: {
        description: "Set note title",
        input: z.object({ title: z.string().min(1) }).strict(),
        apply: (_prev, input) => ({ model: { title: input.title } }),
      },
    },
    views: [
      {
        name: "note-main",
        resourceUri: "ui://note/main",
        description: "Interactive note editor",
        entry: "resources/mcp/note.html",
      },
    ],
  });
}

async function setupServerClient(
  options: {
    readonly writable?: boolean;
    readonly target?: OpenTargetInfo | null;
    readonly conflictOnSave?: boolean;
    readonly pendingDraft?: OpenPendingDraft | null;
    readonly definition?: ReturnType<typeof makeEditor>;
    readonly viewer?: boolean;
  } = {},
) {
  const editor =
    options.definition ??
    makeEditor({
      ...(options.writable !== undefined ? { writable: options.writable } : {}),
    });
  const typeCid = (await encodeSchema(noteType)).cid.toString();
  const bundles = new Map<string, Uint8Array>([
    [INPUT_CID, toBytes({ title: "initial" })],
    [DRAFT_CID, toBytes({ title: "from-draft" })],
  ]);
  let seq = 0;
  const saveOpenDraft = vi.fn(() =>
    Promise.resolve({
      status: "saved" as const,
      draftPath: "ipab://local/.ipab/drafts/cids/note",
    }),
  );
  const clearOpenDraft = vi.fn(async () => {});
  const submit = vi.fn<OpenStorage["submit"]>(async () => {});

  const storage: OpenStorage = {
    open(cid) {
      const data = bundles.get(cid);
      if (!data) return Promise.reject(new Error(`Missing ${cid}`));
      return Promise.resolve({
        cid,
        typeCid,
        type: noteType,
        manifest: {
          title: "Note",
          description: "",
          entry: "entry.json",
          type: "type.json",
        },
        files: [".bundle.yaml", "type.json", "entry.json"],
        readFile: () => Promise.resolve(ReadableStream.from([data])),
      });
    },
    save({
      files,
    }: {
      readonly baseCid: string;
      readonly files: OpenFilePatch;
    }) {
      const cid = `bafy-mcp-${String(++seq)}`;
      bundles.set(cid, files["entry.json"]!);
      return Promise.resolve(cid);
    },
    submit,
    getOpenTarget: () => Promise.resolve(options.target ?? null),
    saveOpenTarget: ({ cid, expectCid }) => {
      const uri = options.target?.uri ?? "ipab://local/notes/a.note";
      if (options.conflictOnSave) {
        return Promise.resolve({
          status: "conflict" as const,
          uri,
          baseCid: expectCid,
          localCid: cid,
          remoteCid: "bafy-remote",
        });
      }
      return Promise.resolve({
        status: "saved" as const,
        uri,
        cid,
        previousCid: expectCid,
      });
    },
    getOpenDraft: () => Promise.resolve(options.pendingDraft ?? null),
    saveOpenDraft,
    clearOpenDraft,
  };

  const session = await createOpenSession({
    editor,
    bundleCid: INPUT_CID,
    storage,
  });

  const server = (
    options.viewer ? createViewerMcpServer : createEditorMcpServer
  )(editor, session, {
    readAppAsset: (path) => {
      if (path === "resources/mcp/note.html") {
        return Promise.resolve(
          new TextEncoder().encode("<html><body>Note View</body></html>"),
        );
      }
      return Promise.reject(new Error(`Missing asset: ${path}`));
    },
  });

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  return {
    editor,
    session,
    server,
    client,
    submit,
    saveOpenDraft,
    clearOpenDraft,
    async cleanup() {
      await client.close();
      await server.close();
    },
  };
}

describe("native multimodal MCP bindings", { tags: ["mock"] }, () => {
  it.each(["arguments", "result", "metadata"] as const)(
    "TC-04/05: enforces the full %s budget over MCP with bounded payload-free errors",
    async (location) => {
      const sentinel = "PRIVATE-RAW-TOOL-DATA";
      const makeValue = (pad: string) =>
        location === "arguments"
          ? { images: [pixel, pixel], text: "多字节", sentinel, pad }
          : location === "result"
            ? { ...imageResult(), structuredContent: { sentinel, pad } }
            : { content: [], _meta: { sentinel, pad } };
      const base = makeValue("");
      const padding = "x".repeat(
        786_432 - Buffer.byteLength(JSON.stringify(base)),
      );
      const exact = makeValue(padding);
      const over = makeValue(`${padding}x`);
      expect(Buffer.byteLength(JSON.stringify(exact))).toBe(786_432);
      expect(Buffer.byteLength(JSON.stringify(over))).toBe(786_433);
      let output: unknown = location === "arguments" ? imageResult() : exact;
      const baseEditor = makeEditor();
      const definition = defineEditor({
        ...baseEditor,
        queries: {
          inspect: {
            description: "Budget preview",
            input: z.object({}),
            execute: () => output as CallToolResult,
          },
        },
        operators: {
          change: {
            description: "Budget write",
            input: z.object({}),
            apply: () => ({
              model: { title: "changed" },
              result: output as CallToolResult,
            }),
          },
        },
      });
      const ctx = await setupServerClient({ definition });
      try {
        const args = location === "arguments" ? exact : {};
        for (const name of ["inspect", "change"]) {
          expect(
            (await ctx.client.callTool({ name, arguments: args })).isError,
          ).toBeFalsy();
        }
        expect(ctx.session.revision).toBe(1);
        if (location !== "arguments") output = over;
        for (const name of ["inspect", "change"]) {
          const failure = await ctx.client.callTool({
            name,
            arguments: location === "arguments" ? over : {},
          });
          expect(failure.isError).toBe(true);
          const text = JSON.stringify(failure);
          expect(text).toContain("768 KiB");
          expect(text.length).toBeLessThan(2200);
          expect(text).not.toContain(sentinel);
          expect(text).not.toContain(pixel.data);
          expect(ctx.session.revision).toBe(1);
        }
      } finally {
        await ctx.cleanup();
      }
    },
  );
  it.each([false, true])(
    "TC-02/03/11: advertises and preserves real PNG for viewer=%s",
    async (viewer) => {
      const observed: unknown[] = [];
      const base = makeEditor();
      const definition = defineEditor({
        ...base,
        queries: {
          inspect_image: {
            description: "Inspect image",
            input: imageInput,
            execute: (_model, input) => {
              observed.push(input);
              return imageResult(input.image);
            },
          },
        },
        operators: {
          annotate_image: {
            description: "Annotate image",
            input: imageInput,
            apply: (_prev, input) => {
              observed.push(input);
              return {
                model: { title: input.title },
                result: imageResult(input.image),
              };
            },
          },
        },
      });
      const ctx = await setupServerClient({ definition, viewer });
      try {
        const tools = await ctx.client.listTools();
        const schema = tools.tools.find(
          (tool) => tool.name === "inspect_image",
        )?.inputSchema;
        expect(schema).toMatchObject({
          type: "object",
          properties: {
            image: {
              type: "object",
              properties: {
                type: { const: "image" },
                data: { type: "string" },
                mimeType: { type: "string" },
              },
            },
          },
        });
        const args = { image: pixel, title: "red" };
        for (const name of viewer
          ? ["inspect_image"]
          : ["inspect_image", "annotate_image"]) {
          const result = await ctx.client.callTool({ name, arguments: args });
          expect(result).toEqual(imageResult());
          expect(JSON.stringify(result)).not.toContain("initial");
        }
        expect(observed).toEqual(viewer ? [args] : [args, args]);
        expect(ctx.session.revision).toBe(viewer ? 0 : 1);
        expect(
          (await ctx.client.readResource({ uri: "ui://note/main" }))
            .contents[0],
        ).toMatchObject({
          text: "<html><body>Note View</body></html>",
        });
        const before = observed.length;
        for (const image of [
          { data: pixel.data, mimeType: "image/png" },
          { type: "image", mimeType: "image/png" },
          { type: "image", data: pixel.data },
          { ...pixel, data: "not base64!!" },
          { ...pixel, data: `data:image/png;base64,${pixel.data}` },
          {
            type: "resource_link",
            uri: "file:///not-fetched",
            name: "not-fetched",
          },
        ]) {
          const result = await ctx.client.callTool({
            name: "inspect_image",
            arguments: { image, title: "rejected" },
          });
          expect(result.isError).toBe(true);
        }
        expect(observed).toHaveLength(before);
      } finally {
        await ctx.cleanup();
      }
    },
  );
});

describe(
  "TC-01: createEditorMcpServer auto-registers views, queries, operators, and built-in lifecycle tools",
  { tags: ["unit"] },
  () => {
    it("exposes queries, operators, session_state, save, close, session_suspend — and NO checkpoint/finish/cancel", async () => {
      const ctx = await setupServerClient({
        target: {
          uri: "ipab://local/notes/a.note",
          writable: true,
          baseCid: INPUT_CID,
        },
      });
      try {
        const listed = await ctx.client.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toEqual(
          expect.arrayContaining([
            "read_summary",
            "set_title",
            "session_state",
            "save",
            "close",
            "session_suspend",
          ]),
        );
        expect(names).not.toContain("checkpoint");
        expect(names).not.toContain("finish");
        expect(names).not.toContain("cancel");
        expect(names).not.toContain("restore_draft");
        expect(names).not.toContain("discard_draft");

        // Query has readOnlyHint: true and viewUri metadata
        const queryTool = listed.tools.find((t) => t.name === "read_summary")!;
        expect(queryTool.annotations?.readOnlyHint).toBe(true);
        expect(queryTool._meta).toMatchObject({
          ui: { visibility: ["model", "app"], resourceUri: "ui://note/main" },
        });

        // View resource loads via readAppAsset
        const res = await ctx.client.readResource({ uri: "ui://note/main" });
        expect(res.contents[0]).toMatchObject({
          uri: "ui://note/main",
          mimeType: MCP_APPS_MIME_TYPE,
          text: "<html><body>Note View</body></html>",
        });

        // session_state returns { model, meta }
        const initState = await ctx.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(initState.structuredContent).toEqual({
          model: { title: "initial" },
          meta: {
            revision: 0,
            confirmedCid: INPUT_CID,
            dirty: false,
            readOnly: false,
            status: "open",
            target: {
              uri: "ipab://local/notes/a.note",
              writable: true,
              baseCid: INPUT_CID,
            },
            pendingDraft: null,
          },
        });

        // Query returns projection without mutating revision
        const qRes = await ctx.client.callTool({
          name: "read_summary",
          arguments: {},
        });
        expect(qRes.structuredContent).toEqual({ summary: "Title: initial" });
        expect(ctx.session.revision).toBe(0);

        // Operator mutates model and returns updated { model, meta }
        const opRes = await ctx.client.callTool({
          name: "set_title",
          arguments: { title: "updated" },
        });
        expect(opRes.isError).toBeFalsy();
        expect(opRes).toEqual({ content: [] });
        expect(ctx.session.state()).toMatchObject({
          model: { title: "updated" },
          meta: { revision: 1, dirty: true, confirmedCid: INPUT_CID },
        });

        // Save confirms checkpoint
        const saveRes = await ctx.client.callTool({
          name: "save",
          arguments: {},
        });
        expect(saveRes.isError).toBe(false);
        expect(saveRes.structuredContent).toEqual({
          status: "saved",
          bundleCid: "bafy-mcp-1",
          revision: 1,
          uri: "ipab://local/notes/a.note",
        });

        // Close submits confirmedCid
        const closeRes = await ctx.client.callTool({
          name: "close",
          arguments: {},
        });
        expect(closeRes.structuredContent).toEqual({
          status: "closed",
          bundleCid: "bafy-mcp-1",
          revision: 1,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it("returns isError: false with structured conflict payload on CAS conflict", async () => {
      const ctx = await setupServerClient({
        target: {
          uri: "ipab://local/notes/a.note",
          writable: true,
          baseCid: INPUT_CID,
        },
        conflictOnSave: true,
      });
      try {
        await ctx.client.callTool({
          name: "set_title",
          arguments: { title: "conflicting" },
        });
        const saveRes = await ctx.client.callTool({
          name: "save",
          arguments: {},
        });
        expect(saveRes.isError).toBe(false);
        expect(saveRes.structuredContent).toEqual({
          status: "conflict",
          uri: "ipab://local/notes/a.note",
          baseCid: INPUT_CID,
          localCid: "bafy-mcp-1",
          remoteCid: "bafy-remote",
          revision: 1,
        });
        expect(ctx.session.confirmedCid).toBe(INPUT_CID);
        expect(ctx.session.dirty).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it("omits operators and save in read-only sessions", async () => {
      const ctx = await setupServerClient({ writable: false });
      try {
        const listed = await ctx.client.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toContain("read_summary");
        expect(names).toContain("session_state");
        expect(names).toContain("close");
        expect(names).not.toContain("set_title");
        expect(names).not.toContain("save");

        const state = await ctx.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(state.structuredContent).toMatchObject({
          meta: { readOnly: true },
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it("exposes restore_draft and discard_draft when pendingDraft is present, and supports session_suspend", async () => {
      const pendingDraft: OpenPendingDraft = {
        baseCid: INPUT_CID,
        draftCid: DRAFT_CID,
        remoteCid: INPUT_CID,
        updatedAt: "2026-12-13T00:00:00.000Z",
      };
      const ctx = await setupServerClient({ pendingDraft });
      try {
        const listed = await ctx.client.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toContain("restore_draft");
        expect(names).toContain("discard_draft");

        const restored = await ctx.client.callTool({
          name: "restore_draft",
          arguments: {},
        });
        expect(restored.structuredContent).toMatchObject({
          model: { title: "from-draft" },
          meta: {
            revision: 1,
            confirmedCid: INPUT_CID,
            dirty: true,
            pendingDraft: null,
          },
        });

        // session_suspend exports dirty draft and submits confirmedCid
        const suspended = await ctx.client.callTool({
          name: "session_suspend",
          arguments: {},
        });
        expect(suspended.structuredContent).toEqual({
          status: "closed",
          bundleCid: INPUT_CID,
          revision: 1,
        });
        expect(ctx.saveOpenDraft).toHaveBeenCalledTimes(1);
        expect(ctx.submit).toHaveBeenCalledTimes(1);
        expect(ctx.submit.mock.calls[0]?.[0]).toBe(INPUT_CID);
      } finally {
        await ctx.cleanup();
      }
    });

    it("handles discard_draft, unchanged save, tool error results, and non-Zod SchemaParser", async () => {
      const pendingDraft: OpenPendingDraft = {
        baseCid: INPUT_CID,
        draftCid: DRAFT_CID,
        remoteCid: INPUT_CID,
        updatedAt: "2026-12-13T00:00:00.000Z",
      };
      const ctx = await setupServerClient({ pendingDraft });
      try {
        const discarded = await ctx.client.callTool({
          name: "discard_draft",
          arguments: {},
        });
        expect(discarded.structuredContent).toMatchObject({
          meta: { pendingDraft: null, dirty: false },
        });
        expect(ctx.clearOpenDraft).toHaveBeenCalledTimes(1);

        // Save when unchanged returns status: "unchanged"
        const unchanged = await ctx.client.callTool({
          name: "save",
          arguments: {},
        });
        expect(unchanged.isError).toBe(false);
        expect(unchanged.structuredContent).toEqual({
          status: "unchanged",
          bundleCid: INPUT_CID,
          revision: 0,
          uri: null,
        });

        // Calling restore_draft after discard returns isError: true
        const restoreErr = await ctx.client.callTool({
          name: "restore_draft",
          arguments: {},
        });
        expect(restoreErr.isError).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it("formats errors for failing query/operator/save/close/session_suspend, supports custom SchemaParser, and guards missing readAppAsset", async () => {
      const customParser = {
        parse(v: unknown) {
          return v as { readonly fail?: boolean };
        },
      };
      const customEditor = defineEditor({
        name: "err-editor",
        version: "1.0.0",
        model: noteModel,
        codecs: [
          {
            type: noteType,
            load: () => ({ title: "ok" }),
            save: (m, { bundle }) => ({
              [bundle.manifest.entry]: toBytes(m),
            }),
          },
        ],
        queries: {
          maybe_undef: {
            description: "Returns undefined or throws",
            input: customParser,
            execute: (_m, input) => {
              if (input.fail) throw new Error("query-fail");
              return { content: [] };
            },
          },
        },
        operators: {
          maybe_fail: {
            description: "Fails on demand",
            input: customParser,
            apply: (prev, input) => {
              if (input.fail) throw new Error("op-fail");
              return { model: { title: `${prev.title}!` } };
            },
          },
        },
        views: [
          {
            name: "v",
            resourceUri: "ui://err/view",
            entry: "view.html",
          },
        ],
      });

      const typeCid = (await encodeSchema(noteType)).cid.toString();
      const submit = vi.fn<OpenStorage["submit"]>(() =>
        Promise.reject(new Error("submit-fail")),
      );
      const storage: OpenStorage = {
        open: (cid) =>
          Promise.resolve({
            cid,
            typeCid,
            type: noteType,
            manifest: {
              title: "E",
              description: "",
              entry: "entry.json",
              type: "type.json",
            },
            files: [".bundle.yaml", "type.json", "entry.json"],
            readFile: () =>
              Promise.resolve(ReadableStream.from([toBytes({ title: "ok" })])),
          }),
        save: () => Promise.reject(new Error("derive-fail")),
        submit,
      };
      const session = await createOpenSession({
        editor: customEditor,
        bundleCid: INPUT_CID,
        storage,
      });
      const server = createEditorMcpServer(customEditor, session);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "err-client", version: "1.0.0" });
      await Promise.all([server.connect(st), client.connect(ct)]);

      try {
        // Missing readAppAsset
        await expect(
          client.readResource({ uri: "ui://err/view" }),
        ).rejects.toThrow("App asset reader is required");

        // Query returning undefined
        const uRes = await client.callTool({
          name: "maybe_undef",
          arguments: {},
        });
        expect(uRes.isError).toBeFalsy();

        // Query throwing
        const qErr = await client.callTool({
          name: "maybe_undef",
          arguments: { fail: true },
        });
        expect(qErr.isError).toBe(true);

        // Operator throwing
        const opErr = await client.callTool({
          name: "maybe_fail",
          arguments: { fail: true },
        });
        expect(opErr.isError).toBe(true);

        // Make dirty, then save failing
        await client.callTool({ name: "maybe_fail", arguments: {} });
        const saveErr = await client.callTool({ name: "save", arguments: {} });
        expect(saveErr.isError).toBe(true);

        // close failing
        const closeErr = await client.callTool({
          name: "close",
          arguments: {},
        });
        expect(closeErr.isError).toBe(true);

        // session_suspend failing
        const suspErr = await client.callTool({
          name: "session_suspend",
          arguments: {},
        });
        expect(suspErr.isError).toBe(true);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("validates assetRoot in defineViewer/defineEditor and propagates _meta.ui.assetRoot", async () => {
      expect(DEFAULT_MCP_APP_ASSET_ROOT).toBe("resources/mcp");
      expect(normalizeAssetRoot("./resources/ui/")).toBe("resources/ui");

      const baseCodec: BundleCodec<{ title: string }> = {
        type: noteType,
        load: () => ({ title: "ok" }),
      };

      // Invalid assetRoot rejected in defineViewer and defineEditor
      expect(() =>
        defineViewer({
          name: "bad-viewer",
          version: "1.0.0",
          assetRoot: "resources",
          model: noteModel,
          codecs: [baseCodec],
        }),
      ).toThrow(/assetRoot/);

      expect(() =>
        defineEditor({
          name: "bad-editor",
          version: "1.0.0",
          model: noteModel,
          codecs: [baseCodec],
          views: [
            {
              name: "v",
              resourceUri: "ui://bad/v",
              assetRoot: "resources/.hidden",
              entry: "index.html",
            },
          ],
        }),
      ).toThrow(/hidden/);

      // Mismatched entry outside assetRoot rejected
      expect(() =>
        defineViewer({
          name: "mismatch-viewer",
          version: "1.0.0",
          assetRoot: "resources/ui",
          model: noteModel,
          codecs: [baseCodec],
          views: [
            {
              name: "v",
              resourceUri: "ui://mismatch/v",
              entry: "resources/mcp/view.html",
            },
          ],
        }),
      ).toThrow(/must be inside assetRoot/);

      const viewer = defineViewer({
        name: "custom-root-viewer",
        version: "1.0.0",
        assetRoot: "./resources/ui/",
        model: noteModel,
        codecs: [baseCodec],
        views: [
          {
            name: "main",
            resourceUri: "ui://custom/main",
            entry: "resources/ui/main.html",
          },
          {
            name: "admin",
            resourceUri: "ui://custom/admin",
            assetRoot: "resources/admin",
            entry: "panel.html",
          },
        ],
      });
      expect(viewer.assetRoot).toBe("resources/ui");
      expect(viewer.views?.[0]?.assetRoot).toBeUndefined();
      expect(viewer.views?.[1]?.assetRoot).toBe("resources/admin");

      const typeCid = (await encodeSchema(noteType)).cid.toString();
      const storage: OpenStorage = {
        open: (cid) =>
          Promise.resolve({
            cid,
            typeCid,
            type: noteType,
            manifest: {
              title: "Custom",
              description: "",
              entry: "entry.json",
              type: "type.json",
            },
            files: [".bundle.yaml", "type.json", "entry.json"],
            readFile: () =>
              Promise.resolve(ReadableStream.from([toBytes({ title: "hi" })])),
          }),
        save: () => Promise.resolve(INPUT_CID),
        submit: () => Promise.resolve(),
      };
      const session = await createOpenSession({
        editor: viewer,
        bundleCid: INPUT_CID,
        storage,
      });
      const server = createViewerMcpServer(viewer, session, {
        readAppAsset: (p) =>
          Promise.resolve(new TextEncoder().encode(`<html>${p}</html>`)),
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "root-open-client", version: "1.0.0" });
      await Promise.all([server.connect(st), client.connect(ct)]);

      try {
        const listed = await client.listResources();
        const byUri = new Map(listed.resources.map((r) => [r.uri, r]));
        expect(byUri.get("ui://custom/main")?._meta).toEqual({
          ui: {
            assetRoot: "resources/ui",
            assetEntry: "resources/ui/main.html",
          },
        });
        expect(byUri.get("ui://custom/admin")?._meta).toEqual({
          ui: {
            assetRoot: "resources/admin",
            assetEntry: "panel.html",
          },
        });

        const mainRead = await client.readResource({ uri: "ui://custom/main" });
        expect(mainRead.contents[0]).toMatchObject({
          text: "<html>resources/ui/main.html</html>",
          _meta: {
            ui: {
              assetRoot: "resources/ui",
              assetEntry: "resources/ui/main.html",
            },
          },
        });

        const adminRead = await client.readResource({
          uri: "ui://custom/admin",
        });
        expect(adminRead.contents[0]).toMatchObject({
          text: "<html>resources/admin/panel.html</html>",
          _meta: {
            ui: {
              assetRoot: "resources/admin",
              assetEntry: "panel.html",
            },
          },
        });
      } finally {
        await client.close();
        await server.close();
      }
    });
  },
);
