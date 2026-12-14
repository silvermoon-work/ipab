import {
  ContentBundleError,
  bundleLimits,
  detectSafeThumbnailMime,
  normalizeBundleManifest,
  normalizeBundlePreview,
  parseBundleManifest,
  safePath,
  validateBundleThumbnailPath,
} from "@ipab/bundle";
import type { BundleManifest, BundlePreviewMetadata } from "@ipab/bundle";
import { listTree, memoryFile, readBytes } from "./tree.js";
import type { ReadonlyFileTree, ReadOptions, TreeEntry } from "./tree.js";

const UTF8 = new TextEncoder();
const RESERVED_CONTROL_PATHS = [".bundle.yaml", ".bundle-ignore"] as const;

const UNSAFE_YAML_PLAIN_CHARS = /[\u2028\u2029\ufeff:#[\]{},'"\\&*!|>%@`?=~]/u;
const YAML_KEYWORD =
  /^(?:null|true|false|yes|no|on|off|y|n|\.?inf|\.?nan|---|\.\.\.)$/iu;
const YAML_NUMBER =
  /^(?:0x[0-9a-f]+|0o[0-7]+|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)$/iu;

export interface BundleCardPreviewInput {
  readonly previewPath: string;
  readonly preview: BundlePreviewMetadata;
  readonly thumbnailBytes?: Uint8Array;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafePlainYamlScalar(value: string): boolean {
  if (!value || value.trim() !== value) return false;
  if (hasControlChar(value) || UNSAFE_YAML_PLAIN_CHARS.test(value))
    return false;
  if (/^[-+]/u.test(value)) return false;
  if (/^\.(?:\.|[0-9]|inf$|nan$)/iu.test(value)) return false;
  if (YAML_KEYWORD.test(value) || YAML_NUMBER.test(value)) return false;
  return true;
}

function formatYamlString(value: string): string {
  if (isSafePlainYamlScalar(value)) return value;
  return JSON.stringify(value)
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
}

function preparePreviewForNormalization(value: unknown): unknown {
  if (!isPlainObject(value) || !Object.hasOwn(value, "thumbnail")) return value;
  const rawThumb = value.thumbnail;
  if (!isPlainObject(rawThumb)) return value;
  if (
    Object.hasOwn(rawThumb, "width") &&
    Object.hasOwn(rawThumb, "height") &&
    rawThumb.width === null &&
    rawThumb.height === null
  ) {
    const thumbnail: Record<string, unknown> = {};
    for (const key of Object.keys(rawThumb)) {
      if (key !== "width" && key !== "height") {
        thumbnail[key] = rawThumb[key];
      }
    }
    return { ...value, thumbnail };
  }
  return value;
}

function encodeNormalizedPreviewManifest(
  normalized: BundlePreviewMetadata,
): Uint8Array {
  const lines: string[] = [];
  if (normalized.title !== undefined) {
    lines.push(`title: ${formatYamlString(normalized.title)}`);
  }
  if (normalized.description !== undefined) {
    lines.push(`description: ${formatYamlString(normalized.description)}`);
  }
  if (normalized.layout !== undefined) {
    lines.push(`layout: ${normalized.layout}`);
  }
  if (normalized.thumbnail !== undefined) {
    lines.push("thumbnail:");
    lines.push(`  path: ${formatYamlString(normalized.thumbnail.path)}`);
    if (normalized.thumbnail.alt.length > 0) {
      lines.push(`  alt: ${formatYamlString(normalized.thumbnail.alt)}`);
    }
    if (
      normalized.thumbnail.width !== null &&
      normalized.thumbnail.height !== null
    ) {
      lines.push(`  width: ${String(normalized.thumbnail.width)}`);
      lines.push(`  height: ${String(normalized.thumbnail.height)}`);
    }
  }
  return UTF8.encode(lines.length === 0 ? "{}\n" : `${lines.join("\n")}\n`);
}

function encodeBundleManifest(
  manifest: BundleManifest & { readonly preview: string },
): Uint8Array {
  const lines = [`title: ${formatYamlString(manifest.title)}`];
  if (manifest.description.length > 0) {
    lines.push(`description: ${formatYamlString(manifest.description)}`);
  }
  lines.push(
    `entry: ${formatYamlString(manifest.entry)}`,
    `type: ${formatYamlString(manifest.type)}`,
    `preview: ${formatYamlString(manifest.preview)}`,
  );
  return UTF8.encode(`${lines.join("\n")}\n`);
}

function pathsConflict(left: string, right: string): boolean {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function isMissingDirectoryError(cause: unknown): boolean {
  if (cause instanceof ContentBundleError) {
    return (
      cause.code === "PATH_INVALID" || cause.code === "CONTENT_UNAVAILABLE"
    );
  }
  return (
    cause !== null &&
    typeof cause === "object" &&
    (cause as { code?: unknown }).code === "ENOENT"
  );
}

async function readUpdatedManifestBytes(
  tree: ReadonlyFileTree,
  previewPath: string,
  normalizedPreview: BundlePreviewMetadata,
  options: ReadOptions,
): Promise<Uint8Array> {
  const raw = await readBytes(
    tree,
    ".bundle.yaml",
    bundleLimits.manifestBytes,
    options,
  );
  const existing = parseBundleManifest(raw, bundleLimits.manifestBytes);
  let updated: BundleManifest;
  try {
    updated = normalizeBundleManifest({
      title: existing.title,
      description: existing.description,
      entry: existing.entry,
      type: existing.type,
      preview: previewPath,
    });
  } catch (cause) {
    if (cause instanceof ContentBundleError) throw cause;
    throw new ContentBundleError(
      "PATH_INVALID",
      cause instanceof Error
        ? cause.message
        : "Preview manifest path conflicts with bundle manifest paths.",
      previewPath,
      "",
      [],
      { cause },
    );
  }
  if (normalizedPreview.thumbnail !== undefined) {
    validateBundleThumbnailPath(normalizedPreview.thumbnail.path, updated);
  }
  return encodeBundleManifest({ ...updated, preview: previewPath });
}

export function encodePreviewManifest(
  preview: BundlePreviewMetadata,
): Uint8Array {
  const normalized = normalizeBundlePreview(
    preparePreviewForNormalization(preview),
  );
  return encodeNormalizedPreviewManifest(normalized);
}

export function withBundleCardPreview(
  tree: ReadonlyFileTree,
  input: BundleCardPreviewInput,
): ReadonlyFileTree {
  const rawInput: unknown = input;
  if (
    rawInput === null ||
    typeof rawInput !== "object" ||
    Array.isArray(rawInput)
  ) {
    throw new ContentBundleError(
      "OPTIONS_INVALID",
      "Card preview input must be an object.",
    );
  }

  const rawPreviewPath: unknown = (
    rawInput as { readonly previewPath?: unknown }
  ).previewPath;
  if (typeof rawPreviewPath !== "string" || !rawPreviewPath.trim()) {
    throw new ContentBundleError(
      "PATH_INVALID",
      "Explicit previewPath is required.",
      typeof rawPreviewPath === "string" ? rawPreviewPath : "",
    );
  }
  const previewPath = safePath(rawPreviewPath);
  for (const reserved of RESERVED_CONTROL_PATHS) {
    if (pathsConflict(previewPath, reserved)) {
      throw new ContentBundleError(
        "PATH_INVALID",
        `Preview manifest path conflicts with reserved control path "${reserved}".`,
        previewPath,
      );
    }
  }

  const normalizedPreview = normalizeBundlePreview(
    preparePreviewForNormalization(
      (rawInput as { readonly preview?: unknown }).preview,
    ),
  );
  const previewBytes = encodeNormalizedPreviewManifest(normalizedPreview);

  const overlayFiles = new Map<string, Uint8Array>([
    [previewPath, previewBytes],
  ]);

  if (normalizedPreview.thumbnail !== undefined) {
    const thumbPath = validateBundleThumbnailPath(
      normalizedPreview.thumbnail.path,
    );
    if (pathsConflict(thumbPath, previewPath)) {
      throw new ContentBundleError(
        "PATH_INVALID",
        "Thumbnail path conflicts with preview manifest path.",
        thumbPath,
      );
    }
  }

  const rawThumbnailBytes: unknown = (
    rawInput as { readonly thumbnailBytes?: unknown }
  ).thumbnailBytes;
  if (rawThumbnailBytes !== undefined) {
    if (normalizedPreview.thumbnail === undefined) {
      throw new ContentBundleError(
        "MANIFEST_INVALID",
        'thumbnailBytes requires "preview.thumbnail" to be declared.',
        previewPath,
      );
    }
    const thumbPath = normalizedPreview.thumbnail.path;
    if (!(rawThumbnailBytes instanceof Uint8Array)) {
      throw new ContentBundleError(
        "CONTENT_INVALID",
        "Thumbnail bytes must be a Uint8Array.",
        thumbPath,
      );
    }
    if (rawThumbnailBytes.byteLength === 0) {
      throw new ContentBundleError(
        "CONTENT_INVALID",
        "Thumbnail file cannot be empty.",
        thumbPath,
      );
    }
    if (rawThumbnailBytes.byteLength > bundleLimits.previewThumbnailBytes) {
      throw new ContentBundleError(
        "LIMIT_EXCEEDED",
        "Thumbnail exceeds its byte limit.",
        thumbPath,
      );
    }
    detectSafeThumbnailMime(rawThumbnailBytes, thumbPath);
    overlayFiles.set(thumbPath, Uint8Array.from(rawThumbnailBytes));
  }

  const overlayDirs = new Map<string, Map<string, TreeEntry>>([
    ["", new Map()],
  ]);
  for (const filePath of overlayFiles.keys()) {
    let parent = "";
    const parts = filePath.split("/");
    for (const [index, name] of parts.entries()) {
      const kind: TreeEntry["kind"] =
        index === parts.length - 1 ? "file" : "directory";
      const children = overlayDirs.get(parent)!;
      children.set(name, { name, kind });
      if (kind === "directory") {
        parent = parent ? `${parent}/${name}` : name;
        if (!overlayDirs.has(parent)) overlayDirs.set(parent, new Map());
      }
    }
  }

  return Object.freeze({
    async list(
      path: string,
      options: ReadOptions = {},
    ): Promise<readonly TreeEntry[]> {
      if (path) safePath(path);
      options.signal?.throwIfAborted();
      const overlayChildren = overlayDirs.get(path);
      let baseEntries: readonly TreeEntry[] | null = null;
      try {
        baseEntries = await listTree(tree, path, options);
      } catch (cause) {
        if (
          options.signal?.aborted ||
          (cause instanceof ContentBundleError && cause.code === "ABORTED") ||
          !overlayChildren ||
          !isMissingDirectoryError(cause)
        ) {
          throw cause;
        }
      }
      if (!baseEntries) {
        return [...overlayChildren!.values()]
          .map((entry) => ({ ...entry }))
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      }
      if (!overlayChildren || overlayChildren.size === 0) {
        return baseEntries;
      }
      const merged = new Map<string, TreeEntry>();
      for (const entry of baseEntries) {
        merged.set(entry.name, { ...entry });
      }
      for (const entry of overlayChildren.values()) {
        const existing = merged.get(entry.name);
        if (existing && existing.kind !== entry.kind) {
          throw new ContentBundleError(
            "PATH_INVALID",
            "File/directory collision.",
            path ? `${path}/${entry.name}` : entry.name,
          );
        }
        merged.set(entry.name, { ...entry });
      }
      return [...merged.values()].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    },
    async read(
      path: string,
      options: ReadOptions = {},
    ): Promise<ReadableStream<Uint8Array>> {
      safePath(path);
      options.signal?.throwIfAborted();
      if (path === ".bundle.yaml") {
        const manifestBytes = await readUpdatedManifestBytes(
          tree,
          previewPath,
          normalizedPreview,
          options,
        );
        return memoryFile(manifestBytes, options);
      }
      const overlayBytes = overlayFiles.get(path);
      if (overlayBytes !== undefined) {
        return memoryFile(overlayBytes, options);
      }
      return tree.read(path, options);
    },
  });
}
