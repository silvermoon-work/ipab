import {
  bundleLimits,
  ContentBundleError,
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
  type ContentBundleErrorCode,
} from "@ipab/bundle";
import type { Entry, Inspection, Node, Page } from "@ipab/host-client";
import { KernelApiError, type KernelClient } from "@ipab/kernel-client";

const DOWNGRADABLE_KERNEL_ERROR_CODES: ReadonlySet<string> = new Set([
  "content.notFound",
  "content.wrongKind",
  "content.invalidGraph",
  "content.incomplete",
]);

const DOWNGRADABLE_BUNDLE_ERROR_CODES: ReadonlySet<ContentBundleErrorCode> =
  new Set([
    "MANIFEST_INVALID",
    "PATH_INVALID",
    "REFERENCE_INVALID",
    "SCHEMA_INVALID",
    "CONTENT_INVALID",
    "LIMIT_EXCEEDED",
  ]);

function isDowngradableKernelError(cause: unknown): boolean {
  return (
    cause instanceof KernelApiError &&
    DOWNGRADABLE_KERNEL_ERROR_CODES.has(cause.code)
  );
}

function isDowngradableBundleError(cause: unknown): boolean {
  return (
    cause instanceof ContentBundleError &&
    DOWNGRADABLE_BUNDLE_ERROR_CODES.has(cause.code)
  );
}

function isFileOrRawBlock(node: Node): node is
  | { readonly kind: "file"; readonly size: string }
  | {
      readonly kind: "block";
      readonly codec: "raw";
      readonly size: string;
    } {
  return node.kind === "file" || node.kind === "block";
}

function parseNonNegativeSize(value: string): bigint | null {
  if (!/^\d+$/.test(value)) return null;
  return BigInt(value);
}

async function readStreamBounded(
  stream: NodeJS.ReadableStream & { destroy?: () => void },
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    if (signal.aborted) {
      stream.destroy?.();
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Aborted", "AbortError");
    }
    const bytes =
      chunk instanceof Uint8Array ? chunk : Buffer.from(chunk, "utf8");
    total += bytes.byteLength;
    if (total > maxBytes) {
      stream.destroy?.();
      return null;
    }
    chunks.push(bytes);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readSmallFile(
  client: KernelClient,
  rootCid: string,
  relPath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ readonly cid: string; readonly bytes: Uint8Array } | null> {
  const target = { root: rootCid, path: `/${relPath}` };
  const inspected = await client.content.inspect({ target }, { signal });
  if (!isFileOrRawBlock(inspected.node)) return null;
  const size = parseNonNegativeSize(inspected.node.size);
  if (size === null || size > BigInt(maxBytes)) return null;
  const download = await client.downloadFile({ target, signal });
  const bytes = await readStreamBounded(download.stream, maxBytes, signal);
  if (bytes === null) return null;
  return { cid: inspected.cid, bytes };
}

/**
 * Reconciles an L0 `directory` inspection marked `invalidManifest: true` when
 * the directory is actually a valid UnixFS v1 Bundle whose `.bundle.yaml`,
 * `entry`, `type`, or `preview` files are stored as standard `raw` (`0x55`)
 * leaf blocks (which `ipab-kernel@0.3.1-rc.0`'s `read_small_file_bytes` /
 * `is_unixfs_file` reject because they require `dag-pb`).
 */
export async function reconcileRawLeafBundleInspection(
  client: KernelClient,
  inspection: Inspection,
  signal: AbortSignal,
): Promise<Inspection> {
  if (
    inspection.node.kind !== "directory" ||
    !inspection.node.invalidManifest
  ) {
    return inspection;
  }

  try {
    const manifestFile = await readSmallFile(
      client,
      inspection.cid,
      ".bundle.yaml",
      bundleLimits.manifestBytes,
      signal,
    );
    if (!manifestFile) return inspection;

    const manifest = parseBundleManifest(
      manifestFile.bytes,
      bundleLimits.manifestBytes,
    );

    const entryInspection = await client.content.inspect(
      { target: { root: inspection.cid, path: `/${manifest.entry}` } },
      { signal },
    );
    if (!isFileOrRawBlock(entryInspection.node)) return inspection;

    if (manifest.preview !== undefined) {
      const previewInspection = await client.content.inspect(
        { target: { root: inspection.cid, path: `/${manifest.preview}` } },
        { signal },
      );
      if (!isFileOrRawBlock(previewInspection.node)) return inspection;
    }

    const typeFile = await readSmallFile(
      client,
      inspection.cid,
      manifest.type,
      bundleLimits.manifestBytes,
      signal,
    );
    if (!typeFile) return inspection;

    const bundleType = parseBundleType(
      typeFile.bytes,
      bundleLimits.manifestBytes,
    );
    const schema = await encodeSchema(bundleType, {
      nodes: bundleLimits.nodes,
      depth: bundleLimits.validationDepth,
      jsonDepth: bundleLimits.jsonDepth,
      schemaBytes: bundleLimits.schemaBytes,
    });

    return {
      rootCid: inspection.rootCid,
      cid: inspection.cid,
      node: {
        kind: "bundle",
        entries: inspection.node.entries,
        tid: schema.cid.toV1().toString(),
        manifestCid: manifestFile.cid,
        manifest: {
          title: manifest.title,
          description: manifest.description,
          entry: manifest.entry,
          type: manifest.type,
          preview: manifest.preview ?? null,
        },
      },
    };
  } catch (cause) {
    if (
      !signal.aborted &&
      (isDowngradableKernelError(cause) || isDowngradableBundleError(cause))
    ) {
      return inspection;
    }
    throw cause;
  }
}

/**
 * Reconciles `directory` entries in an L0 `content.list` page that are actually
 * valid raw-leaf UnixFS v1 Bundles so directory listings report `kind: "bundle"`
 * consistently with `content.inspect`.
 */
export async function reconcileRawLeafBundleList(
  client: KernelClient,
  page: Page,
  signal: AbortSignal,
): Promise<Page> {
  if (!page.entries.some((entry) => entry.kind === "directory")) {
    return page;
  }

  let changed = false;
  const entries: Entry[] = [];
  for (const entry of page.entries) {
    if (entry.kind !== "directory") {
      entries.push(entry);
      continue;
    }
    let childInspection: Inspection;
    try {
      childInspection = await client.content.inspect(
        { target: { root: entry.cid, path: "/" } },
        { signal },
      );
    } catch (cause) {
      if (!signal.aborted && isDowngradableKernelError(cause)) {
        entries.push(entry);
        continue;
      }
      throw cause;
    }
    const reconciled = await reconcileRawLeafBundleInspection(
      client,
      childInspection,
      signal,
    );
    if (reconciled.node.kind === "bundle") {
      changed = true;
      entries.push({ ...entry, kind: "bundle" });
    } else {
      entries.push(entry);
    }
  }

  return changed ? { ...page, entries } : page;
}
