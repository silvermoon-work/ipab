import { readFile } from "node:fs/promises";
import {
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
} from "@ipab/bundle/data";
import {
  createOpenSession,
  type OpenBundleReader,
  type OpenStorage,
} from "@ipab/open-sdk";
import { noteApp } from "../src/app.js";

export const cid =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
export async function fixture(
  version = 1,
  overrides: Record<string, Uint8Array> = {},
) {
  const files: Record<string, Uint8Array> = {};
  for (const path of [
    ".bundle.yaml",
    ".bundle-type.yaml",
    "note.json",
    "companion.txt",
  ])
    files[path] = await readFile(
      new URL(
        `../${version === 1 ? "content" : "content-v2"}/${path}`,
        import.meta.url,
      ),
    );
  Object.assign(files, overrides);
  const paths: string[] = [];
  const type = parseBundleType(files[".bundle-type.yaml"]!);
  const bundle: OpenBundleReader = {
    cid,
    manifest: parseBundleManifest(files[".bundle.yaml"]!),
    type,
    typeCid: (await encodeSchema(type)).cid.toString(),
    files: Object.keys(files),
    readFile(path, { signal } = {}) {
      signal?.throwIfAborted();
      paths.push(path);
      const value = files[path];
      if (!value) return Promise.reject(new Error("No such file"));
      return Promise.resolve(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(value);
            controller.close();
          },
        }),
      );
    },
  };
  return { bundle, files, paths };
}

export async function sessionFixture(version = 1) {
  const source = await fixture(version);
  const saves: Record<string, Uint8Array>[] = [];
  const submitted: string[] = [];
  const snapshots = new Map([[cid, source.files]]);
  const storage: OpenStorage = {
    async open(root, { signal } = {}) {
      signal?.throwIfAborted();
      const files = snapshots.get(root);
      if (!files) throw new Error("Missing fixture Bundle");
      const next = await fixture(version, files);
      return { ...next.bundle, cid: root };
    },
    async save({ baseCid, files, signal }) {
      signal?.throwIfAborted();
      saves.push({ ...files });
      const root = (
        await encodeSchema({
          contentType: "application/json",
          schema: { const: saves.length },
        })
      ).cid.toString();
      snapshots.set(root, { ...snapshots.get(baseCid), ...files });
      return root;
    },
    checkpoint: () => Promise.resolve(),
    submit(root) {
      submitted.push(root);
      return Promise.resolve();
    },
  };
  const session = await createOpenSession({
    app: noteApp,
    bundleCid: cid,
    storage,
  });
  return { session, storage, saves, submitted, snapshots };
}
