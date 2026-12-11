import { describe, expect, it } from "vitest";
import { z } from "zod";
import { encodeSchema, type BundleType } from "@ipab/bundle/data";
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
} from "../src/index.js";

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

describe("OpenSession metadata reporting", { tags: ["mock"] }, () => {
  it("reports monotonic sequence, dirty/reverted states, checkpoints, and finish outcome without rolling back on report errors", async () => {
    const typeCid = (await encodeSchema(docType)).cid.toString();
    const bundles = new Map<string, Uint8Array>([
      ["cid-init", new TextEncoder().encode(JSON.stringify({ text: "hello" }))],
    ]);
    let derivedSeq = 0;
    const reports: OpenSessionReport[] = [];
    const diagnostics: string[] = [];
    let failNextReport = false;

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
        const nextCid = `cid-derived-${++derivedSeq}`;
        bundles.set(nextCid, files["doc.json"]!);
        return Promise.resolve(nextCid);
      },
      checkpoint: () => Promise.resolve(),
      submit: () => Promise.resolve(),
      reportOpenSession(report) {
        if (failNextReport) {
          failNextReport = false;
          return Promise.reject(new Error("host report channel unavailable"));
        }
        reports.push(report);
        return Promise.resolve();
      },
    };

    const session = await createOpenSession({
      app: docApp,
      bundleCid: "cid-init",
      storage,
      onDiagnostic: (msg) => diagnostics.push(msg),
    });

    // Edit -> revert to original -> edit -> checkpoint -> report error during edit -> finish
    await session.invoke("setText", { text: "edited" });
    await session.invoke("setText", { text: "hello" });
    await session.invoke("setText", { text: "saved-v1" });
    const cp = await session.checkpoint();
    expect(cp.bundleCid).toBe("cid-derived-1");

    failNextReport = true;
    await session.invoke("setText", { text: "final-v2" });
    expect(session.model.text).toBe("final-v2");

    const done = await session.finish();
    expect(done.status).toBe("finished");

    // Verify monotonic sequence and expected state transitions
    expect(reports.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < reports.length; i++) {
      expect(reports[i]!.sequence).toBeGreaterThan(reports[i - 1]!.sequence);
    }
    expect(reports[0]).toMatchObject({
      revision: 0,
      dirty: false,
      changedFromInput: false,
      status: "open",
    });
    expect(reports[1]).toMatchObject({
      revision: 1,
      dirty: true,
      changedFromInput: true,
    });
    // Reverted back to original content: revision=2 yet dirty=false, changedFromInput=false
    expect(reports[2]).toMatchObject({
      revision: 2,
      dirty: false,
      changedFromInput: false,
    });
    const cpReport = reports.find((r) => r.checkpoint !== undefined);
    expect(cpReport?.checkpoint).toEqual({
      bundleCid: "cid-derived-1",
      revision: 3,
    });
    expect(cpReport?.dirty).toBe(false);
    expect(cpReport?.lastSavedRevision).toBe(3);

    const finalReport = reports[reports.length - 1]!;
    expect(finalReport.status).toBe("finished");
    expect(finalReport.outcome).toMatchObject({
      status: "finished",
      bundleCid: "cid-derived-2",
    });
    expect(
      diagnostics.some((d) => d.includes("report channel unavailable")),
    ).toBe(true);
  });

  it("forwards optional reportOpenSession in createHostStorage when present", async () => {
    const received: OpenSessionReport[] = [];
    const context: OpenHostContext = {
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
      reportOpenSession: (report) => {
        received.push(report as OpenSessionReport);
        return Promise.resolve();
      },
    };
    const storage = createHostStorage(context);
    expect(typeof storage.reportOpenSession).toBe("function");
    await storage.reportOpenSession!({
      sequence: 1,
      revision: 0,
      status: "open",
      inputCid: "cid-init",
      lastSavedRevision: null,
      dirty: false,
      changedFromInput: false,
    });
    expect(received).toHaveLength(1);
  });
});
