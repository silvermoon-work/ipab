import { readBoundedStream, type IpabAppContext } from "@ipab/app-sdk";
import {
  DEFAULT_MCP_APP_ASSET_ROOT,
  MAX_MCP_APP_ASSET_BYTES,
  type ReadAppAsset,
} from "./types.js";

export { DEFAULT_MCP_APP_ASSET_ROOT };

// eslint-disable-next-line no-control-regex -- Intentional validation against ASCII control chars and NUL.
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

export function normalizeAssetPath(path: string): string {
  if (typeof path !== "string" || path.trim().length === 0) {
    throw new Error("App asset path must be a non-empty string.");
  }
  if (CONTROL_CHAR_PATTERN.test(path)) {
    throw new Error(
      `Invalid app asset path "${path}": control characters are not allowed.`,
    );
  }
  if (path.includes("\\")) {
    throw new Error(
      `Invalid app asset path "${path}": backslashes are not allowed.`,
    );
  }
  if (path.startsWith("/")) {
    throw new Error(
      `Invalid app asset path "${path}": leading "/" is not allowed.`,
    );
  }

  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      throw new Error(
        `Invalid app asset path "${path}": parent traversal ".." is not allowed.`,
      );
    }
    segments.push(segment);
  }

  if (segments.length === 0) {
    throw new Error(
      `Invalid app asset path "${path}": path resolves to empty.`,
    );
  }

  return segments.join("/");
}

export function normalizeAssetRoot(path: string): string {
  const normalized = normalizeAssetPath(path);
  const segments = normalized.split("/");
  if (segments.length < 2 || segments[0] !== "resources") {
    throw new Error(
      `Invalid app assetRoot "${path}": must be a subdirectory under "resources/" (e.g. "${DEFAULT_MCP_APP_ASSET_ROOT}").`,
    );
  }
  if (segments.some((segment) => segment.startsWith("."))) {
    throw new Error(
      `Invalid app assetRoot "${path}": hidden path segments starting with "." are not allowed.`,
    );
  }
  return normalized;
}

export function createAppAssetReader(
  context: IpabAppContext,
  options?: { readonly maxBytes?: number },
): ReadAppAsset {
  const maxBytes = options?.maxBytes ?? MAX_MCP_APP_ASSET_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error("maxBytes must be a non-negative safe integer.");
  }

  return async (path, readOptions) => {
    const normalizedPath = normalizeAssetPath(path);
    const signal = readOptions?.signal;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("App asset read was aborted.");
    }

    const node = await context.get(
      context.appCid,
      normalizedPath,
      signal ? { signal } : undefined,
    );
    if (node.type !== "file") {
      throw new Error(
        `App asset path "${normalizedPath}" is a ${node.type}, expected a file.`,
      );
    }

    return readBoundedStream(
      node.content,
      maxBytes,
      signal ? { signal } : undefined,
    );
  };
}
