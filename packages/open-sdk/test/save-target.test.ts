import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeSchema, type BundleType } from "@ipab/bundle/data";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createHostStorage,
  createOpenSession,
  defineAction,
  defineEditor,
  defineFormat,
  defineModel,
  defineOpenApp,
  type OpenHostContext,
  type OpenSessionReport,
  type OpenStorage,
  type OpenTargetHostSaveResult,
  type OpenTargetInfo,
} from "../src/index.js";
import { createMcpAppServer, defineMcpApp } from "../src/mcp-apps/index.js";

const docType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["text"],
    properties: { text: { type: "string" } },
  },
};

const docModel = defineModel<{ text: string }>({
  parse: (v) => z.object({ text: z.string() }).parse(v),
});

const setText = defineAction({
  kind: "write",
  model: docModel,
  input: z.object({ text: z.string() }),
  output: z.object({ text: z.string() }),
  run: ({ model, input }) => {
    model.text = input.text;
    return { text: model.text };
  },
});

const docFormat = defineFormat({
  type: docType,
  model: docModel,
  load: async (bundle) => {
    const reader = (await bundle.readFile("doc.json")).getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      text: string;
    };
  },
  save: (model) => ({
    "doc.json": new TextEncoder().encode(JSON.stringify(model)),
  }),
});

const docApp = defineOpenApp({
  editors: [
    defineEditor({
      id: "doc",
      model: docModel,
      formats: [docFormat],
      actions: { setText },
    }),
  ],
});

function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function createTargetFixture(options: {
  readonly target: OpenTargetInfo | null;
  readonly readOnly?: boolean;
}) {
  const typeCid = (await encodeSchema(docType)).cid.toString();
  const baseCid = "cid-base-0";
  const bundles = new Map<string, Uint8Array>([
    [baseCid, new TextEncoder().encode(JSON.stringify({ text: "initial" }))],
  ]);
  let derivedSeq = 0;
  let remoteHeadCid = options.target?.baseCid ?? baseCid;
  const reports: OpenSessionReport[] = [];

  const saveOpenTarget = vi.fn<NonNullable<OpenStorage["saveOpenTarget"]>>(
    ({ cid, expectCid }) => {
      if (!options.target) {
        return Promise.reject(new Error("No target"));
      }
      if (expectCid !== remoteHeadCid) {
        const conflict: OpenTargetHostSaveResult = {
          status: "conflict",
          uri: options.target.uri,
          baseCid: expectCid,
          localCid: cid,
          remoteCid: remoteHeadCid,
        };
        return Promise.resolve(conflict);
      }
      const previousCid = remoteHeadCid;
      remoteHeadCid = cid;
      const saved: OpenTargetHostSaveResult = {
        status: "saved",
        uri: options.target.uri,
        cid,
        previousCid,
      };
      return Promise.resolve(saved);
    },
  );

  const storage: OpenStorage = {
    open(cid) {
      const payload = bundles.get(cid);
      if (!payload) return Promise.reject(new Error(`Missing ${cid}`));
      return Promise.resolve({
        cid,
        typeCid,
        type: docType,
        manifest: {
          title: "Doc",
          description: "Test doc",
          entry: "doc.json",
          type: ".bundle-type.yaml",
        },
        files: ["doc.json"],
        readFile: () => Promise.resolve(bytesStream(payload)),
      });
    },
    save({ files }) {
      const nextCid = `cid-local-${String(++derivedSeq)}`;
      bundles.set(nextCid, files["doc.json"]!);
      return Promise.resolve(nextCid);
    },
    checkpoint: () => Promise.resolve(),
    submit: () => Promise.resolve(),
    reportOpenSession(report) {
      reports.push(report);
      return Promise.resolve();
    },
    getOpenTarget: () => Promise.resolve(options.target),
    saveOpenTarget,
  };

  const session = await createOpenSession({
    app: docApp,
    bundleCid: baseCid,
    storage,
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
  });

  const mcpDef = defineMcpApp({
    serverInfo: { name: "doc-test", version: "1.0.0" },
    views: [],
    tools: [
      {
        name: "set_text",
        description: "Update document text",
        inputSchema: z.object({ text: z.string() }),
        handler: async (input, { session: s }) => {
          const parsed = input as { text: string };
          const next = (await s.invoke("setText", parsed)) as { text: string };
          return {
            content: [{ type: "text", text: next.text }],
            structuredContent: next,
          };
        },
      },
    ],
  });

  const server = createMcpAppServer(mcpDef, session);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  return {
    baseCid,
    session,
    server,
    client,
    reports,
    saveOpenTarget,
    setRemoteHead(cid: string) {
      remoteHeadCid = cid;
    },
    async teardown() {
      await client.close();
      await server.close();
    },
  };
}

describe(
  "TC-15: OpenSession saveTarget lifecycle, repeated saves, conflict, and opt-in boundary",
  { tags: ["mock"] },
  () => {
    it("exposes session_state.target without auto-registering save, supports repeated saves, CAS conflict retry, and keeps checkpoint/finish free of target writes", async () => {
      const target: OpenTargetInfo = {
        uri: "ipab://local/demo/doc",
        writable: true,
        baseCid: "cid-base-0",
      };
      const fx = await createTargetFixture({ target });
      try {
        // Step 1: tools/list does NOT include SDK auto-registered "save"; session_state includes target
        const listed = await fx.client.listTools();
        const toolNames = listed.tools.map((t) => t.name);
        expect(toolNames).not.toContain("save");
        expect(toolNames).toContain("session_state");

        const stateRes = await fx.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(stateRes.structuredContent).toMatchObject({
          revision: 0,
          status: "open",
          target: {
            uri: "ipab://local/demo/doc",
            writable: true,
            baseCid: "cid-base-0",
          },
        });

        // Step 2: unchanged saveTarget skips Swarm write
        const unchanged = await fx.session.saveTarget();
        expect(unchanged).toEqual({
          status: "unchanged",
          uri: "ipab://local/demo/doc",
          bundleCid: "cid-base-0",
          revision: 0,
        });
        expect(fx.saveOpenTarget).not.toHaveBeenCalled();

        // Step 3: first write + saveTarget updates baseCid and keeps session open
        const observer = vi.fn();
        const unsub = fx.session.subscribe(observer);
        await fx.session.invoke("setText", { text: "v1" });
        const save1 = await fx.session.saveTarget();
        expect(save1).toEqual({
          status: "saved",
          uri: "ipab://local/demo/doc",
          bundleCid: "cid-local-1",
          previousCid: "cid-base-0",
          revision: 1,
        });
        expect(fx.session.status).toBe("open");
        expect(fx.session.target).toEqual({
          uri: "ipab://local/demo/doc",
          writable: true,
          baseCid: "cid-local-1",
        });
        expect(fx.saveOpenTarget).toHaveBeenCalledTimes(1);
        expect(fx.saveOpenTarget).toHaveBeenLastCalledWith(
          expect.objectContaining({
            cid: "cid-local-1",
            expectCid: "cid-base-0",
          }),
        );
        expect(observer).toHaveBeenCalledTimes(2); // invoke + saveTarget publish
        unsub();

        // Step 4: second write + saveTarget automatically uses expectCid = cid-local-1
        await fx.session.invoke("setText", { text: "v2" });
        const save2 = await fx.session.saveTarget();
        expect(save2).toEqual({
          status: "saved",
          uri: "ipab://local/demo/doc",
          bundleCid: "cid-local-2",
          previousCid: "cid-local-1",
          revision: 2,
        });
        expect(fx.session.status).toBe("open");
        expect(fx.session.target?.baseCid).toBe("cid-local-2");
        expect(fx.saveOpenTarget).toHaveBeenLastCalledWith(
          expect.objectContaining({
            cid: "cid-local-2",
            expectCid: "cid-local-1",
          }),
        );

        // Step 5: remote concurrent change causes conflict; session stays open and baseCid is not overwritten
        fx.setRemoteHead("cid-remote-99");
        await fx.session.invoke("setText", { text: "v3" });
        const conflict = await fx.session.saveTarget();
        expect(conflict).toEqual({
          status: "conflict",
          uri: "ipab://local/demo/doc",
          baseCid: "cid-local-2",
          localCid: "cid-local-3",
          remoteCid: "cid-remote-99",
          revision: 3,
        });
        expect(fx.session.status).toBe("open");
        expect(fx.session.target?.baseCid).toBe("cid-local-2");

        // Retry with explicit expectCid = remoteCid succeeds
        const resolved = await fx.session.saveTarget({
          expectCid: "cid-remote-99",
        });
        expect(resolved).toEqual({
          status: "saved",
          uri: "ipab://local/demo/doc",
          bundleCid: "cid-local-3",
          previousCid: "cid-remote-99",
          revision: 3,
        });
        expect(fx.session.target?.baseCid).toBe("cid-local-3");

        // Step 6: checkpoint() and finish() never call saveOpenTarget
        const saveCallsBeforeLifecycle = fx.saveOpenTarget.mock.calls.length;
        await fx.session.invoke("setText", { text: "v4-unsaved" });
        const cp = await fx.session.checkpoint();
        expect(cp.bundleCid).toBe("cid-local-4");
        const done = await fx.session.finish();
        expect(done).toMatchObject({
          status: "finished",
          bundleCid: "cid-local-4",
          revision: 4,
        });
        expect(fx.saveOpenTarget).toHaveBeenCalledTimes(
          saveCallsBeforeLifecycle,
        );

        // Verify reportOpenSession carried updated targetBaseCid
        expect(fx.reports.some((r) => r.targetBaseCid === "cid-local-3")).toBe(
          true,
        );
      } finally {
        await fx.teardown();
      }
    });

    it("returns target: null and rejects saveTarget when opened without a target URI or when read-only", async () => {
      const bareFx = await createTargetFixture({ target: null });
      try {
        const stateRes = await bareFx.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(stateRes.structuredContent).toMatchObject({ target: null });
        expect(bareFx.session.target).toBeNull();
        await expect(bareFx.session.saveTarget()).rejects.toThrow(
          "no target URI",
        );
      } finally {
        await bareFx.teardown();
      }

      const roTargetFx = await createTargetFixture({
        target: {
          uri: "ipab://ro/demo/doc",
          writable: false,
          baseCid: "cid-base-0",
        },
      });
      try {
        expect(roTargetFx.session.target?.writable).toBe(false);
        await expect(roTargetFx.session.saveTarget()).rejects.toThrow(
          "not writable",
        );
      } finally {
        await roTargetFx.teardown();
      }

      const roSessionFx = await createTargetFixture({
        target: {
          uri: "ipab://local/demo/doc",
          writable: true,
          baseCid: "cid-base-0",
        },
        readOnly: true,
      });
      try {
        await expect(roSessionFx.session.saveTarget()).rejects.toThrow(
          "Read-only session",
        );
      } finally {
        await roSessionFx.teardown();
      }
    });

    it("feature-detects optional getOpenTarget and saveOpenTarget in createHostStorage", async () => {
      const baseContext: OpenHostContext = {
        abiVersion: 1,
        appCid: "app-cid",
        capabilities: new Set(["channels", "open-session"]),
        get: () => Promise.reject(new Error("unused")),
        put: () => Promise.reject(new Error("unused")),
        openChannel: () => Promise.reject(new Error("unused")),
        beginOpenSession: () => Promise.resolve(),
        cancelOpenSession: () => Promise.resolve(),
        deriveBundle: () => Promise.resolve("derived"),
        submitBundleResult: () => Promise.resolve(),
      };

      const withoutTarget = createHostStorage(baseContext);
      expect("getOpenTarget" in withoutTarget).toBe(false);
      expect("saveOpenTarget" in withoutTarget).toBe(false);

      const getOpenTarget = vi.fn(() =>
        Promise.resolve({
          uri: "ipab://local/demo/doc",
          writable: true,
          baseCid: "cid-1",
        }),
      );
      const saveOpenTarget = vi.fn(() =>
        Promise.resolve<OpenTargetHostSaveResult>({
          status: "saved",
          uri: "ipab://local/demo/doc",
          cid: "cid-2",
          previousCid: "cid-1",
        }),
      );
      const withTarget = createHostStorage({
        ...baseContext,
        getOpenTarget,
        saveOpenTarget,
      });

      expect(await withTarget.getOpenTarget?.()).toEqual({
        uri: "ipab://local/demo/doc",
        writable: true,
        baseCid: "cid-1",
      });
      expect(
        await withTarget.saveOpenTarget?.({
          cid: "cid-2",
          expectCid: "cid-1",
        }),
      ).toEqual({
        status: "saved",
        uri: "ipab://local/demo/doc",
        cid: "cid-2",
        previousCid: "cid-1",
      });
      expect(getOpenTarget).toHaveBeenCalledTimes(1);
      expect(saveOpenTarget).toHaveBeenCalledWith(
        { cid: "cid-2", expectCid: "cid-1" },
        undefined,
      );
    });
  },
);
