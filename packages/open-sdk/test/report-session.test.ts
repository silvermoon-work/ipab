import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import { defineEditor, type OpenFilePatch } from "../src/declarations.js";
import {
  createOpenSession,
  type OpenSessionReport,
  type OpenStorage,
} from "../src/session.js";

const INPUT_CID = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

const modelSchema = z.object({ count: z.number().int() }).strict();
const bundleType: BundleType = { contentType: "application/json" };
const toBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

const editor = defineEditor({
  name: "report-editor",
  version: "1.0.0",
  model: modelSchema,
  codecs: [
    {
      type: bundleType,
      async load(bundle, ctx) {
        const reader = (
          await bundle.readFile(bundle.manifest.entry, ctx)
        ).getReader();
        try {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Missing entry");
          return JSON.parse(new TextDecoder().decode(chunk.value)) as {
            count: number;
          };
        } finally {
          reader.releaseLock();
        }
      },
      save: (model, { bundle }) => ({
        [bundle.manifest.entry]: toBytes(model),
      }),
    },
  ],
  operators: {
    inc: {
      description: "Increment",
      input: z.object({}).strict(),
      apply: (prev) => ({ model: { count: prev.count + 1 } }),
    },
  },
});

describe("OpenSessionReport metadata reporting", { tags: ["unit"] }, () => {
  it("emits ordered reports with confirmedCid, dirty, changedFromInput, status, and terminal outcome", async () => {
    const typeCid = (await encodeSchema(bundleType)).cid.toString();
    const bundles = new Map<string, Uint8Array>([
      [INPUT_CID, toBytes({ count: 0 })],
    ]);
    let seq = 0;
    const reports: OpenSessionReport[] = [];

    const storage: OpenStorage = {
      open(cid) {
        const data = bundles.get(cid);
        if (!data) return Promise.reject(new Error("Missing"));
        return Promise.resolve({
          cid,
          typeCid,
          type: bundleType,
          manifest: {
            title: "R",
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
        const cid = `bafy-r-${String(++seq)}`;
        bundles.set(cid, files["entry.json"]!);
        return Promise.resolve(cid);
      },
      submit: async () => {},
      reportOpenSession(report) {
        reports.push(report);
        return Promise.resolve();
      },
    };

    const session = await createOpenSession({
      editor,
      bundleCid: INPUT_CID,
      storage,
    });

    await session.apply("inc", {});
    await session.save();
    await session.apply("inc", {});
    await session.close();

    expect(reports.length).toBeGreaterThanOrEqual(5);
    expect(reports.map((r) => r.sequence)).toEqual(
      reports.map((_, i) => i + 1),
    );
    expect(reports[0]).toMatchObject({
      revision: 0,
      status: "open",
      inputCid: INPUT_CID,
      confirmedCid: INPUT_CID,
      dirty: false,
      changedFromInput: false,
      targetBaseCid: null,
    });
    expect(reports[1]).toMatchObject({
      revision: 1,
      status: "open",
      confirmedCid: INPUT_CID,
      dirty: true,
      changedFromInput: true,
    });
    expect(reports[2]).toMatchObject({
      revision: 1,
      status: "open",
      confirmedCid: "bafy-r-1",
      dirty: false,
      changedFromInput: true,
    });
    expect(reports[3]).toMatchObject({
      revision: 2,
      status: "open",
      confirmedCid: "bafy-r-1",
      dirty: true,
      changedFromInput: true,
    });
    const finalReport = reports[reports.length - 1]!;
    expect(finalReport).toMatchObject({
      revision: 2,
      status: "closed",
      confirmedCid: "bafy-r-1",
      outcome: { status: "closed", bundleCid: "bafy-r-1", revision: 2 },
    });
  });

  it("logs diagnostics when reportOpenSession rejects without breaking session operations", async () => {
    const typeCid = (await encodeSchema(bundleType)).cid.toString();
    const onDiagnostic = vi.fn();
    const storage: OpenStorage = {
      open: (cid) =>
        Promise.resolve({
          cid,
          typeCid,
          type: bundleType,
          manifest: {
            title: "R",
            description: "",
            entry: "entry.json",
            type: "type.json",
          },
          files: [".bundle.yaml", "type.json", "entry.json"],
          readFile: () =>
            Promise.resolve(ReadableStream.from([toBytes({ count: 0 })])),
        }),
      save: () => Promise.resolve(INPUT_CID),
      submit: async () => {},
      reportOpenSession: () => Promise.reject(new Error("report-boom")),
    };

    const session = await createOpenSession({
      editor,
      bundleCid: INPUT_CID,
      storage,
      onDiagnostic,
    });
    await session.close();
    expect(onDiagnostic).toHaveBeenCalledWith(
      expect.stringContaining("report-boom"),
    );
  });
});
