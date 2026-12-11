import { lstat } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { CarBlockIterator } from "@ipld/car/iterator";
import { encodeBundleCar, memoryTree, readBytes } from "@ipab/bundle-builder";
import { filesystemTree } from "@ipab/bundle-builder/node";
import { bundleLimits } from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import type { IpfsReadOptions, StagedBlock } from "@ipab/ipfs-store";
import type { Ownership } from "./history.js";
import { HostError } from "./errors.js";
import {
  importBundle,
  nodeError,
  selectedTree,
  snapshotLocalBundle,
} from "./authoring.js";
import { captureSource, sourceFingerprint } from "./source-bundle.js";
import { exactCid } from "./state.js";

export async function publicationSource(
  input: string,
  store: IpfsStore,
  operation?: {
    owner: Pick<Ownership, "retain" | "importBlocks">;
    session: string;
    options?: IpfsReadOptions;
    onImportFailure?: () => void;
  },
): Promise<string> {
  const options = operation?.options ?? {};
  options.signal?.throwIfAborted();
  let inputCid: string | undefined;
  try {
    inputCid = exactCid(CID.parse(input).toString());
  } catch {
    // Non-CID inputs must be explicit existing local sources.
  }
  if (inputCid) {
    if (operation) {
      try {
        await operation.owner.retain([inputCid], options.signal);
      } catch (cause) {
        operation.onImportFailure?.();
        throw cause;
      }
    }
    return inputCid;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(input) && !/^[A-Za-z]:[\\/]/.test(input))
    throw new HostError(
      "Publication SOURCE does not accept URIs; use an exact CID or an explicit local source.",
    );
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
  if (stat.isFile() && extname(path).toLowerCase() === ".car") {
    if (!operation)
      return (await importBundle(path, () => Promise.resolve(store), options))
        .cid;
    try {
      return await snapshotLocalBundle(
        { kind: "car", path },
        operation.owner,
        operation.session,
        {
          ...options,
          onImportFailure: operation.onImportFailure,
        },
      );
    } catch (cause) {
      options.signal?.throwIfAborted();
      throw cause;
    }
  }
  let tree;
  let snapshot: Map<string, Uint8Array> | undefined;
  if (stat.isDirectory()) {
    let hasManifest = false;
    try {
      await lstat(resolve(path, ".bundle.yaml"));
      hasManifest = true;
    } catch (cause) {
      if (!nodeError(cause, "ENOENT")) throw cause;
    }
    if (hasManifest) {
      tree = await selectedTree(
        path,
        undefined,
        resolve(path, "dist"),
        options,
      );
    } else {
      snapshot = await captureSource(path, [], options);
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
    const reservedNames = new Set([
      ".bundle.yaml",
      ".bundle-type.yaml",
      ".bundle-ignore",
    ]);
    if (reservedNames.has(name.toLowerCase()))
      throw new HostError(
        `Cannot publish standalone file "${name}" because it conflicts with reserved Bundle metadata filenames.`,
      );
    const contentType = types[extname(path).toLowerCase()];
    if (!contentType)
      throw new HostError(
        "File entry/type is ambiguous. Put the file in a directory with an explicit .bundle.yaml and referenced type file; standalone .json, .yaml, .yml, .md and .txt files are supported.",
      );
    const data = await readBytes(
      await filesystemTree(dirname(path)),
      name,
      bundleLimits.bytes,
      options,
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
  const encoded = await encodeBundleCar(tree, options);
  try {
    const blocks: StagedBlock[] = [];
    for await (const block of await CarBlockIterator.fromIterable(
      encoded.stream,
    )) {
      options.signal?.throwIfAborted();
      if (operation) blocks.push({ cid: block.cid, bytes: block.bytes });
      else await store.put(block.cid, block.bytes);
    }
    if (
      snapshot &&
      sourceFingerprint(snapshot) !==
        sourceFingerprint(await captureSource(path, [], options))
    )
      throw new HostError(
        "Publication source changed while capturing its Bundle; retry.",
      );
    options.signal?.throwIfAborted();
    if (operation) {
      let cid: string;
      try {
        cid = await operation.owner.importBlocks(
          operation.session,
          blocks,
          encoded.cid,
          options,
        );
      } catch (cause) {
        operation.onImportFailure?.();
        throw cause;
      }
      options.signal?.throwIfAborted();
      if (
        snapshot &&
        sourceFingerprint(snapshot) !==
          sourceFingerprint(await captureSource(path, [], options))
      )
        throw new HostError(
          "Publication source changed while capturing its Bundle; retry.",
        );
      return cid;
    }
    return encoded.cid.toString();
  } finally {
    await encoded.close();
  }
}
