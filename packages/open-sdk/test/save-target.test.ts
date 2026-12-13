import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import { defineEditor, type OpenFilePatch } from "../src/declarations.js";
import {
  createOpenSession,
  type OpenStorage,
  type OpenTargetInfo,
} from "../src/session.js";

const INPUT_CID = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const REMOTE_CID =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

const noteModel = z.object({ title: z.string(), body: z.string() }).strict();
type Note = z.infer<typeof noteModel>;

const noteType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["title", "body"],
    properties: { title: { type: "string" }, body: { type: "string" } },
    additionalProperties: false,
  },
};

const toBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

const noteEditor = defineEditor({
  name: "note-editor",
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
          return JSON.parse(new TextDecoder().decode(chunk.value)) as Note;
        } finally {
          reader.releaseLock();
        }
      },
      save(model, { bundle }) {
        return { [bundle.manifest.entry]: toBytes(model) };
      },
    },
  ],
  operators: {
    set_title: {
      description: "Update title",
      input: z.object({ title: z.string() }).strict(),
      apply: (prev, input) => ({ ...prev, title: input.title }),
    },
  },
});

async function createTargetFixture(options: {
  readonly target: OpenTargetInfo | null;
  readonly remoteCid?: string | null;
}) {
  const typeCid = (await encodeSchema(noteType)).cid.toString();
  const bundles = new Map<string, Uint8Array>([
    [INPUT_CID, toBytes({ title: "v0", body: "hello" })],
  ]);
  let seq = 0;
  let currentRemoteCid: string | null = options.remoteCid ?? INPUT_CID;

  const derive = vi.fn(
    ({
      files,
    }: {
      readonly baseCid: string;
      readonly files: OpenFilePatch;
    }) => {
      const nextCid = `bafy-cp-${String(++seq)}`;
      bundles.set(nextCid, files["entry.json"]!);
      return Promise.resolve(nextCid);
    },
  );

  const saveOpenTarget = vi.fn(
    ({
      cid,
      expectCid,
    }: {
      readonly cid: string;
      readonly expectCid: string;
    }) => {
      const uri = options.target?.uri ?? "ipab://local/notes/a.note";
      if (currentRemoteCid !== expectCid) {
        return Promise.resolve({
          status: "conflict" as const,
          uri,
          baseCid: expectCid,
          localCid: cid,
          remoteCid: currentRemoteCid,
        });
      }
      const previousCid = currentRemoteCid;
      currentRemoteCid = cid;
      return Promise.resolve({
        status: "saved" as const,
        uri,
        cid,
        previousCid,
      });
    },
  );

  const submit = vi.fn<OpenStorage["submit"]>(async () => {});

  const storage: OpenStorage = {
    open(bundleCid) {
      const data = bundles.get(bundleCid);
      if (!data) return Promise.reject(new Error(`Missing ${bundleCid}`));
      return Promise.resolve({
        cid: bundleCid,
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
    save: derive,
    submit,
    getOpenTarget: () => Promise.resolve(options.target),
    saveOpenTarget,
  };

  const session = await createOpenSession({
    editor: noteEditor,
    bundleCid: INPUT_CID,
    storage,
  });

  return {
    session,
    derive,
    saveOpenTarget,
    submit,
    setRemoteCid(cid: string | null) {
      currentRemoteCid = cid;
    },
  };
}

describe(
  "TC-03: writable Target URI save (Checkpoint) CAS write-back and conflict",
  { tags: ["unit"] },
  () => {
    it("saves via CAS, rejects conflict without advancing confirmedCid, and succeeds on retry with expectCid", async () => {
      const targetUri = "ipab://local/notes/a.note";
      const fix = await createTargetFixture({
        target: { uri: targetUri, writable: true, baseCid: INPUT_CID },
      });

      // Unchanged before any edit
      expect(await fix.session.save()).toEqual({
        status: "unchanged",
        bundleCid: INPUT_CID,
        revision: 0,
        uri: targetUri,
      });
      expect(fix.derive).not.toHaveBeenCalled();
      expect(fix.saveOpenTarget).not.toHaveBeenCalled();

      // Edit -> save succeeds
      await fix.session.apply("set_title", { title: "v1" });
      expect(fix.session.dirty).toBe(true);
      const res1 = await fix.session.save();
      expect(res1).toEqual({
        status: "saved",
        bundleCid: "bafy-cp-1",
        revision: 1,
        uri: targetUri,
      });
      expect(fix.session.confirmedCid).toBe("bafy-cp-1");
      expect(fix.session.dirty).toBe(false);
      expect(fix.session.target?.baseCid).toBe("bafy-cp-1");

      // Edit again -> remote concurrently updates -> conflict
      await fix.session.apply("set_title", { title: "v2" });
      fix.setRemoteCid(REMOTE_CID);
      const conflict = await fix.session.save();
      expect(conflict).toEqual({
        status: "conflict",
        uri: targetUri,
        baseCid: "bafy-cp-1",
        localCid: "bafy-cp-2",
        remoteCid: REMOTE_CID,
        revision: 2,
      });
      // confirmedCid, target.baseCid, and dirty MUST NOT advance on conflict
      expect(fix.session.confirmedCid).toBe("bafy-cp-1");
      expect(fix.session.target?.baseCid).toBe("bafy-cp-1");
      expect(fix.session.dirty).toBe(true);

      // Retry with expectCid: REMOTE_CID succeeds
      const res2 = await fix.session.save({ expectCid: REMOTE_CID });
      expect(res2).toEqual({
        status: "saved",
        bundleCid: "bafy-cp-3",
        revision: 2,
        uri: targetUri,
      });
      expect(fix.session.confirmedCid).toBe("bafy-cp-3");
      expect(fix.session.dirty).toBe(false);
      expect(fix.session.target?.baseCid).toBe("bafy-cp-3");
    });

    it("TC-05D: closing after a save conflict submits the prior confirmedCid (or inputCid if never saved)", async () => {
      const targetUri = "ipab://local/notes/a.note";
      // First save conflicts -> close submits inputCid
      const fix1 = await createTargetFixture({
        target: { uri: targetUri, writable: true, baseCid: INPUT_CID },
      });
      await fix1.session.apply("set_title", { title: "v1" });
      fix1.setRemoteCid(REMOTE_CID);
      expect((await fix1.session.save()).status).toBe("conflict");
      const out1 = await fix1.session.close();
      expect(out1).toEqual({
        status: "closed",
        bundleCid: INPUT_CID,
        revision: 1,
      });
      expect(fix1.submit).toHaveBeenCalledTimes(1);
      expect(fix1.submit.mock.calls[0]?.[0]).toBe(INPUT_CID);

      // Second save conflicts -> close submits cp1
      const fix2 = await createTargetFixture({
        target: { uri: targetUri, writable: true, baseCid: INPUT_CID },
      });
      await fix2.session.apply("set_title", { title: "v1" });
      const cp1 = await fix2.session.save();
      expect(cp1.status).toBe("saved");
      if (cp1.status !== "saved") throw new Error("expected saved");
      await fix2.session.apply("set_title", { title: "v2" });
      fix2.setRemoteCid(REMOTE_CID);
      expect((await fix2.session.save()).status).toBe("conflict");
      const out2 = await fix2.session.close();
      expect(out2).toEqual({
        status: "closed",
        bundleCid: cp1.bundleCid,
        revision: 2,
      });
      expect(fix2.submit).toHaveBeenCalledTimes(1);
      expect(fix2.submit.mock.calls[0]?.[0]).toBe(cp1.bundleCid);
    });
  },
);

describe(
  "TC-04: local Checkpoint without writable Target URI and unchanged idempotency",
  { tags: ["unit"] },
  () => {
    it("produces local Checkpoint with uri: null for bare CID (target === null) and is idempotent when clean", async () => {
      const fix = await createTargetFixture({ target: null });

      // Clean save -> unchanged, no deriveBundle or saveOpenTarget
      expect(await fix.session.save()).toEqual({
        status: "unchanged",
        bundleCid: INPUT_CID,
        revision: 0,
        uri: null,
      });
      expect(fix.derive).not.toHaveBeenCalled();
      expect(fix.saveOpenTarget).not.toHaveBeenCalled();

      // Dirty save -> local Checkpoint, uri: null
      await fix.session.apply("set_title", { title: "local-v1" });
      expect(await fix.session.save()).toEqual({
        status: "saved",
        bundleCid: "bafy-cp-1",
        revision: 1,
        uri: null,
      });
      expect(fix.derive).toHaveBeenCalledTimes(1);
      expect(fix.saveOpenTarget).not.toHaveBeenCalled();
      expect(fix.session.confirmedCid).toBe("bafy-cp-1");
      expect(fix.session.dirty).toBe(false);

      // Repeat save while clean -> unchanged, no extra deriveBundle
      expect(await fix.session.save()).toEqual({
        status: "unchanged",
        bundleCid: "bafy-cp-1",
        revision: 1,
        uri: null,
      });
      expect(fix.derive).toHaveBeenCalledTimes(1);
    });

    it("produces local Checkpoint with uri: null for read-only target (writable: false) and never calls saveOpenTarget", async () => {
      const fix = await createTargetFixture({
        target: {
          uri: "file:///local-fixture/note",
          writable: false,
          baseCid: INPUT_CID,
        },
      });
      await fix.session.apply("set_title", { title: "local-ro-target" });
      expect(await fix.session.save()).toEqual({
        status: "saved",
        bundleCid: "bafy-cp-1",
        revision: 1,
        uri: null,
      });
      expect(fix.saveOpenTarget).not.toHaveBeenCalled();
      expect(fix.session.confirmedCid).toBe("bafy-cp-1");
    });
  },
);
