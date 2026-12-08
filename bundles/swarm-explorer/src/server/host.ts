import type { BundleInspection } from "../../../../apps/cli/src/context-types.js";
import { parseInspection, record, text } from "../shared/model.js";
import type { ExplorerContext } from "./explorer.js";

export interface ExplorerHostContext extends ExplorerContext {
  explorerRead?(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}
export function bridge(
  context: ExplorerHostContext,
  request: unknown,
  signal: AbortSignal,
) {
  if (!context.explorerRead)
    throw new Error(
      "This host does not support local-only Explorer reads; upgrade the CLI",
    );
  return context.explorerRead(request, { signal });
}
function binary(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array))
    throw new Error("Invalid Explorer host byte response");
  return value;
}
export function localExplorerContext(
  context: ExplorerHostContext,
  authorization?: { source: unknown; allowNetwork: true },
): ExplorerContext {
  const read = (request: object, signal?: AbortSignal) =>
    bridge(
      context,
      { ...request, ...authorization },
      signal ?? new AbortController().signal,
    );
  return {
    async inspectBundle(cid, options = {}): Promise<BundleInspection> {
      const result = record(
        await read({ operation: "inspect", cid }, options.signal),
      );
      const inspection = parseInspection(result);
      if (
        !Array.isArray(result.files) ||
        !result.files.every((path) => typeof path === "string")
      )
        throw new Error("Invalid Explorer inspection file list");
      return {
        ...inspection,
        description: text(result.description),
        files: result.files.map((path: unknown) => text(path)),
      };
    },
    async readBlock(cid, options = {}) {
      const result = binary(
        await read({ operation: "block", cid }, options.signal),
      );
      if (result.byteLength > (options.maxBytes ?? 65536))
        throw new Error("Block exceeds the requested read limit");
      return result;
    },
    async readFile(cid, path, options = {}) {
      const result = binary(
        await read({ operation: "file", cid, path }, options.signal),
      );
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(result);
          controller.close();
        },
      });
    },
  };
}
