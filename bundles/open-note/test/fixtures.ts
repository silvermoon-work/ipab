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

export interface SessionFixtureOptions {
  readonly readOnly?: boolean;
  readonly target?: {
    readonly uri: string;
    readonly writable: boolean;
    readonly baseCid?: string;
  };
}

export async function sessionFixture(
  version = 1,
  options: SessionFixtureOptions = {},
) {
  const source = await fixture(version);
  const saves: Record<string, Uint8Array>[] = [];
  const submitted: string[] = [];
  const snapshots = new Map([[cid, source.files]]);
  let remoteCid: string | null = options.target
    ? (options.target.baseCid ?? cid)
    : null;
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
    ...(options.target
      ? {
          getOpenTarget() {
            return Promise.resolve({
              uri: options.target!.uri,
              writable: options.target!.writable,
              baseCid: remoteCid ?? cid,
            });
          },
          saveOpenTarget({ cid: nextCid, expectCid }) {
            if (!options.target!.writable) {
              return Promise.reject(new Error("Target is not writable"));
            }
            if (remoteCid !== expectCid) {
              return Promise.resolve({
                status: "conflict" as const,
                uri: options.target!.uri,
                baseCid: expectCid,
                localCid: nextCid,
                remoteCid,
              });
            }
            const previousCid = remoteCid;
            remoteCid = nextCid;
            return Promise.resolve({
              status: "saved" as const,
              uri: options.target!.uri,
              cid: nextCid,
              previousCid,
            });
          },
        }
      : {}),
  };
  const session = await createOpenSession({
    app: noteApp,
    bundleCid: cid,
    storage,
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
  });
  return {
    session,
    storage,
    saves,
    submitted,
    snapshots,
    getRemoteCid: () => remoteCid,
    setRemoteCid: (next: string | null) => {
      remoteCid = next;
    },
  };
}
