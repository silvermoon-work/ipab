import {
  readBoundedStream,
  type IpabAppContext,
  type IpabOpenSessionExtension,
  type IpabShutdownNegotiationExtension,
} from "@ipab/app-sdk";
import {
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
  safePath,
} from "@ipab/bundle/data";
import { CID } from "multiformats/cid";
import type { OpenStorage } from "./session.js";

const MAX_TRAVERSAL_DEPTH = 32;
const MAX_TRAVERSAL_ENTRIES = 10_000;

/** Narrow Layer 2 target metadata returned by an open-session host that supports target URI write-back. */
export interface OpenTargetHostInfo {
  readonly uri: string;
  readonly writable: boolean;
  readonly baseCid: string;
}

/** Narrow Layer 2 result returned by an open-session host's saveOpenTarget primitive. */
export type OpenTargetHostSaveResult =
  | {
      readonly status: "saved";
      readonly uri: string;
      readonly cid: string;
      readonly previousCid: string;
    }
  | {
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
    };

/** Narrow Layer 2 pending draft metadata returned by an open-session host. */
export interface OpenPendingDraftInfo {
  readonly baseCid: string;
  readonly draftCid: string;
  readonly remoteCid: string;
  readonly updatedAt: string;
}

/** Narrow Layer 2 result returned by an open-session host's saveOpenDraft primitive. */
export interface OpenDraftSaveResult {
  readonly status: "saved";
  readonly draftPath: string;
}

/** Optional Layer 2 extension detected on the open-session host context without modifying @ipab/app-sdk. */
export interface OpenTargetHostExtension {
  getOpenTarget?(options?: {
    readonly signal?: AbortSignal;
  }): Promise<OpenTargetHostInfo | null>;
  saveOpenTarget?(
    params: { readonly cid: string; readonly expectCid: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<OpenTargetHostSaveResult>;
  saveOpenDraft?(
    params: {
      readonly baseCid: string;
      readonly draftCid: string;
      readonly revision: number;
    },
    options?: { readonly signal?: AbortSignal },
  ): Promise<OpenDraftSaveResult>;
  getOpenDraft?(options?: {
    readonly signal?: AbortSignal;
  }): Promise<OpenPendingDraftInfo | null>;
  clearOpenDraft?(options?: { readonly signal?: AbortSignal }): Promise<void>;
}

/** Narrow host port built on Layer 0 IpabAppContext and the open-session extension. */
export type OpenHostContext = IpabAppContext &
  IpabOpenSessionExtension &
  OpenTargetHostExtension &
  Partial<IpabShutdownNegotiationExtension>;

function assertExactBundleCid(cid: string): void {
  if (typeof cid !== "string" || cid.length === 0 || cid.length > 256) {
    throw new Error("Open requires an exact content Bundle CID");
  }
  try {
    CID.parse(cid);
  } catch (error) {
    throw new Error("Open requires an exact content Bundle CID", {
      cause: error,
    });
  }
}

/** Bounded, cancellation-aware reads; Format loaders need not load every file. */
export async function readOpenFile(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return readBoundedStream(stream, limit, signal ? { signal } : undefined);
}

async function listBundleFiles(
  context: OpenHostContext,
  cid: string,
  options: { readonly signal?: AbortSignal },
): Promise<string[]> {
  const files: string[] = [];
  let visitedEntries = 0;

  async function walk(
    dirPath: string | undefined,
    depth: number,
  ): Promise<void> {
    options.signal?.throwIfAborted();
    if (depth > MAX_TRAVERSAL_DEPTH) {
      throw new Error(
        `Bundle directory depth exceeds limit of ${String(MAX_TRAVERSAL_DEPTH)}`,
      );
    }
    const node = await context.get(
      cid,
      dirPath,
      options.signal ? { signal: options.signal } : undefined,
    );
    if (node.type !== "directory") {
      throw new Error(
        dirPath === undefined
          ? "Open bundle root must be a directory"
          : `Expected directory at "${dirPath}", got ${node.type}`,
      );
    }
    for (const entry of node.entries) {
      options.signal?.throwIfAborted();
      visitedEntries++;
      if (visitedEntries > MAX_TRAVERSAL_ENTRIES) {
        throw new Error(
          `Bundle directory traversal exceeds limit of ${String(MAX_TRAVERSAL_ENTRIES)} entries`,
        );
      }
      const relativePath =
        dirPath === undefined ? entry.name : `${dirPath}/${entry.name}`;
      const validatedPath = safePath(relativePath);
      if (entry.type === "file") {
        files.push(validatedPath);
      } else {
        await walk(validatedPath, depth + 1);
      }
    }
  }

  await walk(undefined, 0);
  files.sort();
  return files;
}

/** Derived checkpoints are retained by the execution owner until the process ends.
 * Final results transfer to history retention when enabled; explicit pin is durable.
 */
export function createHostStorage(context: OpenHostContext): OpenStorage {
  return {
    async open(cid, options = {}) {
      assertExactBundleCid(cid);
      const files = await listBundleFiles(context, cid, options);
      const readFile = async (
        path: string,
        readOptions: { signal?: AbortSignal } = {},
      ): Promise<ReadableStream<Uint8Array>> => {
        const validated = safePath(path);
        const node = await context.get(
          cid,
          validated,
          readOptions.signal ? { signal: readOptions.signal } : undefined,
        );
        if (node.type !== "file") {
          throw new Error(
            `Bundle path "${validated}" is a ${node.type}, expected a file`,
          );
        }
        return node.content;
      };
      const manifest = parseBundleManifest(
        await readOpenFile(
          await readFile(".bundle.yaml", options),
          64 * 1024,
          options.signal,
        ),
      );
      const type = parseBundleType(
        await readOpenFile(
          await readFile(manifest.type, options),
          1024 * 1024,
          options.signal,
        ),
      );
      const typeCid = (await encodeSchema(type)).cid.toString();
      return { cid, manifest, type, typeCid, files, readFile };
    },
    save: ({ baseCid, files, signal, previewPath }) =>
      context.deriveBundle(
        baseCid,
        files,
        previewPath !== undefined
          ? { ...(signal ? { signal } : {}), previewPath }
          : signal
            ? { signal }
            : {},
      ),
    submit: (cid, options) => context.submitBundleResult(cid, options),
    ...(context.reportOpenSession
      ? {
          reportOpenSession: (report, options) =>
            context.reportOpenSession!(report, options),
        }
      : {}),
    ...(typeof context.getOpenTarget === "function"
      ? {
          getOpenTarget: (options) =>
            context.getOpenTarget!(
              options?.signal ? { signal: options.signal } : undefined,
            ),
        }
      : {}),
    ...(typeof context.saveOpenTarget === "function"
      ? {
          saveOpenTarget: ({ cid, expectCid, signal }) =>
            context.saveOpenTarget!(
              { cid, expectCid },
              signal ? { signal } : undefined,
            ),
        }
      : {}),
    ...(typeof context.saveOpenDraft === "function"
      ? {
          saveOpenDraft: ({ baseCid, draftCid, revision, signal }) =>
            context.saveOpenDraft!(
              { baseCid, draftCid, revision },
              signal ? { signal } : undefined,
            ),
        }
      : {}),
    ...(typeof context.getOpenDraft === "function"
      ? {
          getOpenDraft: (options) =>
            context.getOpenDraft!(
              options?.signal ? { signal: options.signal } : undefined,
            ),
        }
      : {}),
    ...(typeof context.clearOpenDraft === "function"
      ? {
          clearOpenDraft: (options) =>
            context.clearOpenDraft!(
              options?.signal ? { signal: options.signal } : undefined,
            ),
        }
      : {}),
  };
}
