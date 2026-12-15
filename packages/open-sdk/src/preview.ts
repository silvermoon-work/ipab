import {
  DEFAULT_MAX_SNAPSHOT_RASTER_BYTES,
  DEFAULT_MAX_SNAPSHOT_SVG_BYTES,
  detectSafeThumbnailMime,
  normalizeBundlePreview,
  safePath,
  validateBundleSnapshotPath,
  validateBundleThumbnailPath,
  validateSnapshotBytes,
  type BundlePreviewMetadata,
} from "@ipab/bundle/data";
import type { OpenFilePatch } from "./declarations.js";

const MAX_PREVIEW_THUMBNAIL_BYTES = 524_288;
const RESERVED_CONTROL_PATHS = [".bundle.yaml", ".bundle-ignore"] as const;

export interface CardPreviewPatchInput {
  /** Required explicit Bundle-relative preview path (e.g. ctx.bundle.manifest.preview); no implicit default filename. */
  readonly previewPath: string;
  readonly preview: BundlePreviewMetadata;
  readonly thumbnailBytes?: Uint8Array;
  readonly snapshotFiles?: Readonly<Record<string, Uint8Array>>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function pathsConflict(a: string, b: string): boolean {
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();
  return (
    lowerA === lowerB ||
    lowerA.startsWith(`${lowerB}/`) ||
    lowerB.startsWith(`${lowerA}/`)
  );
}

export function validateCardPreviewPath(
  previewPath: string,
  extraForbidden: readonly string[] = [],
): string {
  if (typeof previewPath !== "string" || !previewPath.trim()) {
    throw new Error(
      "Explicit non-empty previewPath is required (no implicit default filename)",
    );
  }
  const normalized = safePath(previewPath);
  const forbidden = [".bundle.yaml", ".bundle-ignore", ...extraForbidden];
  for (const reserved of forbidden) {
    if (pathsConflict(normalized, reserved)) {
      throw new Error(
        `previewPath "${normalized}" conflicts with reserved bundle path "${reserved}"`,
      );
    }
  }
  return normalized;
}

function preparePreviewForNormalization(value: unknown): unknown {
  if (!isPlainObject(value) || !Object.hasOwn(value, "thumbnail")) {
    return value;
  }
  const rawThumb = value.thumbnail;
  if (
    !isPlainObject(rawThumb) ||
    rawThumb.width !== null ||
    rawThumb.height !== null
  ) {
    return value;
  }
  const cleanThumb: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(rawThumb)) {
    if (key === "width" || key === "height") continue;
    Object.defineProperty(cleanThumb, key, {
      value: entry,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const cleanPreview: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    Object.defineProperty(cleanPreview, key, {
      value: key === "thumbnail" ? cleanThumb : entry,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return cleanPreview;
}

function yamlString(value: string): string {
  return JSON.stringify(value).replace(
    /[\u007f\u0085\u2028\u2029]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function encodePreviewYaml(preview: BundlePreviewMetadata): Uint8Array {
  const lines: string[] = [];
  if (preview.title !== undefined) {
    lines.push(`title: ${yamlString(preview.title)}`);
  }
  if (preview.description !== undefined) {
    lines.push(`description: ${yamlString(preview.description)}`);
  }
  if (preview.layout !== undefined) {
    lines.push(`layout: ${preview.layout}`);
  }
  if (preview.thumbnail !== undefined) {
    lines.push("thumbnail:");
    lines.push(`  path: ${yamlString(preview.thumbnail.path)}`);
    if (preview.thumbnail.alt.length > 0) {
      lines.push(`  alt: ${yamlString(preview.thumbnail.alt)}`);
    }
    if (preview.thumbnail.width !== null && preview.thumbnail.height !== null) {
      lines.push(`  width: ${String(preview.thumbnail.width)}`);
      lines.push(`  height: ${String(preview.thumbnail.height)}`);
    }
  }
  if (preview.snapshots !== undefined && preview.snapshots.length > 0) {
    lines.push("snapshots:");
    for (const snap of preview.snapshots) {
      lines.push(`  - id: ${yamlString(snap.id)}`);
      lines.push(`    path: ${yamlString(snap.path)}`);
      if (snap.title !== undefined) {
        lines.push(`    title: ${yamlString(snap.title)}`);
      }
      if (snap.alt !== undefined) {
        lines.push(`    alt: ${yamlString(snap.alt)}`);
      }
      if (snap.width !== undefined && snap.height !== undefined) {
        lines.push(`    width: ${String(snap.width)}`);
        lines.push(`    height: ${String(snap.height)}`);
      }
    }
  }
  const source = lines.length === 0 ? "{}\n" : `${lines.join("\n")}\n`;
  return new TextEncoder().encode(source);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Create a validated OpenFilePatch for an Artifact Bundle's card preview manifest
 * (and optional static raster thumbnail and/or static raster/Safe Static SVG snapshots).
 * Requires an explicit previewPath.
 */
export function createCardPreviewPatch(
  input: CardPreviewPatchInput,
): OpenFilePatch {
  if (!isPlainObject(input)) {
    throw new Error("CardPreviewPatchInput must be a plain object");
  }
  const previewPath = validateCardPreviewPath(input.previewPath);
  const normalized = normalizeBundlePreview(
    preparePreviewForNormalization(input.preview),
  );

  let thumbnailPath: string | undefined;
  if (normalized.thumbnail !== undefined) {
    thumbnailPath = validateBundleThumbnailPath(normalized.thumbnail.path);
    if (pathsConflict(thumbnailPath, previewPath)) {
      throw new Error(
        `Thumbnail path "${thumbnailPath}" conflicts with previewPath "${previewPath}"`,
      );
    }
  }

  let safeThumbnailBytes: Uint8Array | undefined;
  if (input.thumbnailBytes !== undefined) {
    if (thumbnailPath === undefined) {
      throw new Error(
        'thumbnailBytes requires "preview.thumbnail" to declare a thumbnail path',
      );
    }
    if (!(input.thumbnailBytes instanceof Uint8Array)) {
      throw new Error("thumbnailBytes must be a Uint8Array");
    }
    if (input.thumbnailBytes.byteLength === 0) {
      throw new Error("thumbnailBytes cannot be empty");
    }
    if (input.thumbnailBytes.byteLength > MAX_PREVIEW_THUMBNAIL_BYTES) {
      throw new Error(
        `thumbnailBytes exceeds maximum size of ${String(MAX_PREVIEW_THUMBNAIL_BYTES)} bytes`,
      );
    }
    detectSafeThumbnailMime(input.thumbnailBytes, thumbnailPath);
    safeThumbnailBytes = new Uint8Array(input.thumbnailBytes);
  }

  const declaredSnapshotPaths = new Set<string>();
  if (normalized.snapshots !== undefined) {
    for (const snap of normalized.snapshots) {
      const snapPath = validateBundleSnapshotPath(snap.path);
      if (pathsConflict(snapPath, previewPath)) {
        throw new Error(
          `Snapshot path "${snapPath}" conflicts with previewPath "${previewPath}"`,
        );
      }
      for (const reserved of RESERVED_CONTROL_PATHS) {
        if (pathsConflict(snapPath, reserved)) {
          throw new Error(
            `Snapshot path "${snapPath}" conflicts with reserved bundle path "${reserved}"`,
          );
        }
      }
      declaredSnapshotPaths.add(snapPath);
    }
  }

  const safeSnapshotFiles = new Map<string, Uint8Array>();
  if (input.snapshotFiles !== undefined) {
    if (!isPlainObject(input.snapshotFiles)) {
      throw new Error("snapshotFiles must be a plain object");
    }
    for (const [rawKey, rawBytes] of Object.entries(input.snapshotFiles)) {
      const snapPath = validateBundleSnapshotPath(rawKey);
      if (pathsConflict(snapPath, previewPath)) {
        throw new Error(
          `Snapshot path "${snapPath}" conflicts with previewPath "${previewPath}"`,
        );
      }
      if (safeSnapshotFiles.has(snapPath)) {
        throw new Error(`Duplicate snapshotFiles entry for "${snapPath}"`);
      }
      if (!declaredSnapshotPaths.has(snapPath)) {
        throw new Error(
          `snapshotFiles entry "${snapPath}" is not declared in preview.snapshots`,
        );
      }
      if (!(rawBytes instanceof Uint8Array)) {
        throw new Error(`snapshotFiles["${snapPath}"] must be a Uint8Array`);
      }
      validateSnapshotBytes(rawBytes, snapPath, {
        maxRasterBytes: DEFAULT_MAX_SNAPSHOT_RASTER_BYTES,
        maxSvgBytes: DEFAULT_MAX_SNAPSHOT_SVG_BYTES,
      });
      if (safeThumbnailBytes !== undefined && thumbnailPath === snapPath) {
        if (!bytesEqual(safeThumbnailBytes, rawBytes)) {
          throw new Error(
            `Conflicting bytes provided in thumbnailBytes and snapshotFiles for "${snapPath}"`,
          );
        }
      } else {
        safeSnapshotFiles.set(snapPath, new Uint8Array(rawBytes));
      }
    }
  }

  const yamlBytes = encodePreviewYaml(normalized);
  const patch: Record<string, Uint8Array> = {};
  Object.defineProperty(patch, previewPath, {
    value: yamlBytes,
    enumerable: true,
    configurable: true,
  });
  if (safeThumbnailBytes !== undefined) {
    Object.defineProperty(patch, thumbnailPath!, {
      value: safeThumbnailBytes,
      enumerable: true,
      configurable: true,
    });
  }
  for (const [snapPath, snapBytes] of safeSnapshotFiles.entries()) {
    Object.defineProperty(patch, snapPath, {
      value: snapBytes,
      enumerable: true,
      configurable: true,
    });
  }
  return Object.freeze(patch);
}
