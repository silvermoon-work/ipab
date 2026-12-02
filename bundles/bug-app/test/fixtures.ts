import { readFile } from "node:fs/promises";
import { encodeSchema } from "@ipab/bundle/data";
import type { OpenBundleReader, OpenStorage } from "@ipab/open-sdk";
import { createOpenSession } from "@ipab/open-sdk";
import definition from "../schemas/bug.json" with { type: "json" };
import { bugApp } from "../src/app.js";
import { parseBug } from "../src/model.js";

export async function example() {
  return parseBug(
    JSON.parse(
      await readFile(new URL("../content/bug.json", import.meta.url), "utf8"),
    ) as unknown,
  );
}
export async function fixture(extra: Record<string, Uint8Array> = {}) {
  const bug = await example();
  const typeCid = (await encodeSchema(definition)).cid.toString();
  const files: Record<string, Uint8Array> = {
    "bug.json": new TextEncoder().encode(JSON.stringify(bug)),
    "companion.txt": new TextEncoder().encode("Preserve me"),
    ...extra,
  };
  const paths: string[] = [];
  const bundle: OpenBundleReader = {
    cid: typeCid,
    typeCid,
    type: definition,
    manifest: {
      title: "Bug",
      description: "",
      entry: "bug.json",
      type: "bug-type.json",
    },
    files: Object.keys(files),
    readFile(path, { signal } = {}) {
      signal?.throwIfAborted();
      paths.push(path);
      if (!files[path])
        return Promise.reject(new Error(`Missing file: ${path}`));
      return Promise.resolve(
        new ReadableStream({
          start(controller) {
            controller.enqueue(files[path]!);
            controller.close();
          },
        }),
      );
    },
  };
  return { bug, bundle, files, paths };
}
export async function sessionFixture() {
  const original = await fixture();
  const snapshots = new Map([[original.bundle.cid, original.files]]);
  const patches: Record<string, Uint8Array>[] = [];
  const submitted: string[] = [];
  const storage: OpenStorage = {
    async open(cid) {
      const files = snapshots.get(cid);
      if (!files) throw new Error("Missing test snapshot");
      return { ...(await fixture(files)).bundle, cid };
    },
    async save({ baseCid, files }) {
      patches.push({ ...files });
      const cid = (
        await encodeSchema({
          contentType: "application/json",
          schema: { const: patches.length },
        })
      ).cid.toString();
      snapshots.set(cid, { ...snapshots.get(baseCid), ...files });
      return cid;
    },
    checkpoint: () => Promise.resolve(),
    submit(cid) {
      submitted.push(cid);
      return Promise.resolve();
    },
  };
  const session = await createOpenSession({
    app: bugApp,
    bundleCid: original.bundle.cid,
    storage,
  });
  return { session, patches, submitted, snapshots, original };
}
