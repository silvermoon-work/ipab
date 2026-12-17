import { dirname, join, resolve } from "node:path";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { bundleLimits } from "@ipab/bundle";
import { CID } from "multiformats/cid";
import type { IpfsStore } from "@ipab/ipfs-store";
import { scaffoldFiles, nodeError } from "./authoring.js";
import { HostError } from "./errors.js";
import {
  CaseCollisionTracker,
  isWindowsReservedDeviceName,
  relativePath,
} from "./space-path.js";
import { artifactValue } from "./swarm.js";

export type FsExportKind = "directory" | "bundle" | "file" | "raw" | "cbor";

export interface FsExportOptions {
  readonly output?: string;
  readonly raw?: boolean;
  readonly sourcePath?: string;
  readonly signal?: AbortSignal;
}

export interface FsExportResult {
  readonly targetCid: string;
  readonly cid: string;
  readonly kind: FsExportKind;
  readonly unwrapped: boolean;
  readonly raw: boolean;
  readonly destination: string;
  readonly filesWritten: number;
  readonly bytesWritten: number;
}

function assertSafeChildSegment(name: string): void {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    isWindowsReservedDeviceName(name)
  ) {
    throw new HostError(`Unsafe export path segment "${name}".`);
  }
}

async function assertNoSymlinkAncestors(
  targetPath: string,
  allowLeafFile = false,
): Promise<void> {
  for (let current = targetPath; ; current = dirname(current)) {
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) {
        throw new HostError(
          "Download destination must not cross a symbolic link.",
          1,
          "DESTINATION_UNSAFE",
        );
      }
      if (!stat.isDirectory() && !(allowLeafFile && current === targetPath)) {
        throw new HostError(
          "Download destination must not cross a file.",
          1,
          "DESTINATION_EXISTS",
        );
      }
    } catch (cause) {
      if (!nodeError(cause, "ENOENT") && !nodeError(cause, "ENOTDIR"))
        throw cause;
    }
    if (dirname(current) === current) break;
  }
}

function deriveSingleFileName(
  sourcePath: string | undefined,
  cid: CID,
  kind: "file" | "raw" | "cbor",
): string {
  const rawName = sourcePath?.split("/").filter(Boolean).at(-1);
  if (rawName) {
    try {
      assertSafeChildSegment(rawName);
      relativePath(rawName);
      return rawName;
    } catch {
      /* Fall back to CID-based filename. */
    }
  }
  const ext = kind === "cbor" ? "cbor" : "bin";
  return `${cid.toString()}.${ext}`;
}

export async function exportFsTarget(
  store: IpfsStore,
  targetCidInput: string,
  options: FsExportOptions = {},
): Promise<FsExportResult> {
  const targetCid = CID.parse(targetCidInput).toV1();
  const raw = Boolean(options.raw);
  const readOptions = options.signal ? { signal: options.signal } : {};

  let exportCid = targetCid;
  let unwrapped = false;
  if (!raw) {
    try {
      const resolved = await artifactValue(store, targetCid.toString());
      const resolvedCid = CID.parse(resolved).toV1();
      if (!resolvedCid.equals(targetCid)) {
        exportCid = resolvedCid;
        unwrapped = true;
      }
    } catch {
      // Not an IPAB Artifact bundle; export targetCid directly.
    }
  }

  let singleFileContent: Uint8Array | AsyncIterable<Uint8Array> | undefined;
  let kind: FsExportKind;
  const files = new Map<string, AsyncIterable<Uint8Array>>();
  let totalBytes = 0;
  async function* track(content: AsyncIterable<Uint8Array>) {
    for await (const chunk of content) {
      options.signal?.throwIfAborted();
      totalBytes += chunk.byteLength;
      yield chunk;
    }
  }

  if (exportCid.code === 0x71) {
    kind = "cbor";
    singleFileContent = await store.block.get(
      exportCid.toString(),
      readOptions,
    );
    totalBytes = singleFileContent.byteLength;
  } else if (exportCid.code === 0x55) {
    kind = "raw";
    singleFileContent = await store.block.get(
      exportCid.toString(),
      readOptions,
    );
    totalBytes = singleFileContent.byteLength;
  } else {
    const rootNode = await store.read(exportCid, readOptions);
    if (rootNode.type === "directory") {
      const seenPaths = new CaseCollisionTracker("export path");
      const visit = async (
        root: CID,
        relPath: string,
        depth: number,
      ): Promise<void> => {
        if (depth > bundleLimits.depth) {
          throw new HostError("Download tree exceeds Bundle limits.");
        }
        const node = await store.read(root, readOptions);
        if (node.type === "directory") {
          if (relPath) seenPaths.add(relPath, "directory");
          for await (const item of node.entries()) {
            assertSafeChildSegment(item.name);
            const nextPath = relPath ? `${relPath}/${item.name}` : item.name;
            relativePath(nextPath);
            await visit(item.cid, nextPath, depth + 1);
          }
        } else {
          seenPaths.add(relPath, "file");
          files.set(relPath, track(node.content()));
        }
      };
      await visit(exportCid, "", 0);
      kind = files.has(".bundle.yaml") ? "bundle" : "directory";
    } else {
      kind = "file";
      singleFileContent = track(rootNode.content());
    }
  }

  if (singleFileContent !== undefined) {
    const content = singleFileContent;
    const write = async (path: string) => {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(content, { signal: options.signal });
      } catch (cause) {
        await handle.close();
        await rm(path);
        throw cause;
      }
      await handle.close();
    };
    const fileKind = kind as "file" | "raw" | "cbor";
    const fileName = deriveSingleFileName(
      options.sourcePath,
      exportCid,
      fileKind,
    );
    if (options.output === undefined) {
      const tempDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-get-"),
      );
      const destination = join(tempDir, fileName);
      try {
        await write(destination);
      } catch (cause) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
        throw cause;
      }
      return {
        targetCid: targetCid.toString(),
        cid: exportCid.toString(),
        kind: fileKind,
        unwrapped,
        raw,
        destination,
        filesWritten: 1,
        bytesWritten: totalBytes,
      };
    }

    const isDirHint =
      options.output.endsWith("/") || options.output.endsWith("\\");
    const resolvedOutput = resolve(options.output);
    let outputStat: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      outputStat = await lstat(resolvedOutput);
    } catch (cause) {
      if (!nodeError(cause, "ENOENT") && !nodeError(cause, "ENOTDIR"))
        throw cause;
    }
    if (outputStat?.isSymbolicLink()) {
      throw new HostError(
        "Download destination must not cross a symbolic link.",
        1,
        "DESTINATION_UNSAFE",
      );
    }

    let destination: string;
    if (isDirHint || outputStat?.isDirectory()) {
      await assertNoSymlinkAncestors(resolvedOutput, false);
      await mkdir(resolvedOutput, { recursive: true });
      destination = join(resolvedOutput, fileName);
    } else if (outputStat) {
      throw new HostError(
        "Destination already exists.",
        1,
        "DESTINATION_EXISTS",
      );
    } else {
      await assertNoSymlinkAncestors(dirname(resolvedOutput), false);
      await mkdir(dirname(resolvedOutput), { recursive: true });
      destination = resolvedOutput;
    }

    try {
      await write(destination);
    } catch (cause) {
      if (nodeError(cause, "EEXIST")) {
        throw new HostError(
          "Destination already exists.",
          1,
          "DESTINATION_EXISTS",
        );
      }
      throw cause;
    }
    return {
      targetCid: targetCid.toString(),
      cid: exportCid.toString(),
      kind: fileKind,
      unwrapped,
      raw,
      destination,
      filesWritten: 1,
      bytesWritten: totalBytes,
    };
  }

  // Directory or Bundle export
  const directory =
    options.output === undefined
      ? await mkdtemp(join(await realpath(tmpdir()), "ipab-get-"))
      : resolve(options.output);
  try {
    await assertNoSymlinkAncestors(directory, false);
    try {
      const existingStat = await lstat(directory);
      if (!existingStat.isDirectory()) {
        throw new HostError(
          "Destination already exists and is not an empty directory.",
          1,
          "DESTINATION_EXISTS",
        );
      }
      const existingEntries = await readdir(directory);
      if (existingEntries.length > 0) {
        throw new HostError(
          "Destination already exists and is not an empty directory.",
          1,
          "DESTINATION_EXISTS",
        );
      }
    } catch (cause) {
      if (!nodeError(cause, "ENOENT")) throw cause;
    }
    const written =
      files.size === 0
        ? (await mkdir(directory, { recursive: true }), directory)
        : await scaffoldFiles(directory, files, readOptions);
    return {
      targetCid: targetCid.toString(),
      cid: exportCid.toString(),
      kind,
      unwrapped,
      raw,
      destination: written,
      filesWritten: files.size,
      bytesWritten: totalBytes,
    };
  } catch (cause) {
    if (options.output === undefined) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
    throw cause;
  }
}
