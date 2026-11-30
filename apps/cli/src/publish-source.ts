import { lstat } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { CarBlockIterator } from "@ipld/car/iterator";
import { encodeBundleCar, memoryTree, readBytes } from "@ipab/bundle-builder";
import { filesystemTree } from "@ipab/bundle-builder/node";
import { bundleLimits } from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import { HostError } from "./errors.js";
import { importBundle, nodeError, selectedTree } from "./authoring.js";
import { captureSource, sourceFingerprint } from "./source-bundle.js";
import { exactCid } from "./state.js";

export async function publicationSource(
  input: string,
  store: IpfsStore,
): Promise<string> {
  try {
    CID.parse(input);
    return exactCid(input);
  } catch {
    // Non-CID inputs must be explicit existing local sources.
  }
  const path = resolve(input);
  let stat;
  try {
    stat = await lstat(path);
  } catch (cause) {
    if (nodeError(cause, "ENOENT"))
      throw new HostError(
        "Publication SOURCE must be an exact CID, a CAR, a regular file or a directory.",
      );
    throw cause;
  }
  if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
    throw new HostError(
      "Publication SOURCE must be a regular file or directory, never a symlink.",
    );
  if (stat.isFile() && extname(path).toLowerCase() === ".car")
    return (await importBundle(path, () => Promise.resolve(store))).cid;
  let tree;
  let snapshot: Map<string, Uint8Array> | undefined;
  if (stat.isDirectory()) {
    try {
      await lstat(resolve(path, ".bundle.yaml"));
      tree = await selectedTree(path, undefined, resolve(path, "dist"), {});
    } catch (cause) {
      if (!nodeError(cause, "ENOENT")) throw cause;
      snapshot = await captureSource(path, []);
      tree = memoryTree(snapshot);
    }
  } else {
    const name = basename(path);
    const types: Record<string, string> = {
      ".json": "application/json",
      ".yaml": "application/yaml",
      ".yml": "application/yaml",
      ".md": "text/markdown",
      ".txt": "text/plain",
    };
    const contentType = types[extname(path).toLowerCase()];
    if (!contentType || name.startsWith("."))
      throw new HostError(
        "File entry/type is ambiguous. Put the file in a directory with an explicit .bundle.yaml and referenced type file; standalone .json, .yaml, .yml, .md and .txt files are supported.",
      );
    const data = await readBytes(
      await filesystemTree(dirname(path)),
      name,
      bundleLimits.bytes,
      {},
    );
    const bytes = (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value));
    tree = memoryTree(
      new Map([
        [
          ".bundle.yaml",
          bytes({ title: name, entry: name, type: ".bundle-type.yaml" }),
        ],
        [".bundle-type.yaml", bytes({ contentType })],
        [name, data],
      ]),
    );
  }
  const encoded = await encodeBundleCar(tree);
  try {
    for await (const block of await CarBlockIterator.fromIterable(
      encoded.stream,
    ))
      await store.put(block.cid, block.bytes);
    if (
      snapshot &&
      sourceFingerprint(snapshot) !==
        sourceFingerprint(await captureSource(path, []))
    )
      throw new HostError(
        "Publication source changed while capturing its Bundle; retry.",
      );
    return encoded.cid.toString();
  } finally {
    await encoded.close();
  }
}
