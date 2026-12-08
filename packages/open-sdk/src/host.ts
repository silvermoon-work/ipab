import {
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
} from "@ipab/bundle/data";
import type { WebAppContext } from "@ipab/web-app-sdk";
import type { OpenSessionReport, OpenStorage } from "./session.js";

/** Narrow host port. No environment, generic output space or Store configuration. */
export interface OpenHostContext extends WebAppContext {
  readFile(
    this: void,
    rootCid: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
  beginOpenSession(
    this: void,
    inputCid: string,
    options?: { signal?: AbortSignal; supportedTypes?: readonly string[] },
  ): Promise<void>;
  cancelOpenSession(
    this: void,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  deriveBundle(
    this: void,
    inputCid: string,
    replacements: Record<string, Uint8Array>,
    options?: { signal?: AbortSignal },
  ): Promise<string>;
  submitBundleResult(
    this: void,
    cid: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  inspectBundle(
    this: void,
    cid: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ cid: string; schemaCid: string; files: string[] }>;
  reportOpenSession?(
    this: void,
    report: OpenSessionReport,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
}

/** Bounded, cancellation-aware reads; Format loaders need not load every file. */
export async function readOpenFile(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new Error("Invalid read limit");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) throw new Error(`Bundle file exceeds ${limit} bytes`);
      chunks.push(next.value);
    }
    return Buffer.concat(chunks);
  } finally {
    signal?.removeEventListener("abort", abort);
    await reader.cancel();
    reader.releaseLock();
  }
}

/** Derived checkpoints are retained by the execution owner until the process ends.
 * Final results transfer to history retention when enabled; explicit pin is durable.
 */
export function createHostStorage(context: OpenHostContext): OpenStorage {
  return {
    async open(cid, options = {}) {
      const inspected = await context.inspectBundle(cid, options);
      if (inspected.cid !== cid)
        throw new Error("Open requires an exact content Bundle CID");
      const readFile = (
        path: string,
        readOptions: { signal?: AbortSignal } = {},
      ) => context.readFile(cid, path, readOptions);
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
      if (typeCid !== inspected.schemaCid)
        throw new Error("Host Bundle type identity mismatch");
      return { cid, manifest, type, typeCid, files: inspected.files, readFile };
    },
    save: ({ baseCid, files, signal }) =>
      context.deriveBundle(baseCid, files, signal ? { signal } : {}),
    // deriveBundle confirms retention before returning. Identity checkpoints use the retained input.
    checkpoint: (_cid, { signal }) => {
      signal?.throwIfAborted();
      return Promise.resolve();
    },
    submit: (cid, options) => context.submitBundleResult(cid, options),
    ...(context.reportOpenSession
      ? {
          reportOpenSession: (report, options) =>
            context.reportOpenSession!(report, options),
        }
      : {}),
  };
}
