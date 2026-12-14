import type { CID } from "multiformats/cid";
import type { ContentBundleError } from "./errors.js";

export type JsonSchema = boolean | { readonly [key: string]: unknown };
export type ContentType = string;
export interface BundleManifest {
  readonly title: string;
  readonly description: string;
  readonly entry: string;
  readonly type: string;
  readonly preview?: string;
}
export type BundleCardLayout = "compact" | "large";
export type SafeThumbnailMimeType =
  "image/png" | "image/jpeg" | "image/webp" | "image/avif";
export interface BundlePreviewThumbnail {
  readonly path: string;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
}
export interface BundlePreviewMetadata {
  readonly title?: string;
  readonly description?: string;
  readonly layout?: BundleCardLayout;
  readonly thumbnail?: BundlePreviewThumbnail;
}
export type CardPreviewDegradedReason =
  | "PREVIEW_MANIFEST_MISSING"
  | "PREVIEW_MANIFEST_INVALID"
  | "PREVIEW_MANIFEST_TOO_LARGE"
  | "PREVIEW_UNAVAILABLE"
  | "THUMBNAIL_PATH_INVALID"
  | "THUMBNAIL_MISSING"
  | "THUMBNAIL_EMPTY"
  | "THUMBNAIL_TOO_LARGE"
  | "THUMBNAIL_MIME_UNSUPPORTED"
  | "THUMBNAIL_MAGIC_MISMATCH"
  | "THUMBNAIL_UNAVAILABLE";
export interface ResolvedBundleThumbnail {
  readonly path: string;
  readonly mimeType: SafeThumbnailMimeType;
  readonly bytes: number;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
}
export interface BundleCardPreview {
  readonly cid: string;
  readonly schemaCid: string;
  readonly contentType: string;
  readonly title: string;
  readonly description: string;
  readonly layout: BundleCardLayout;
  readonly thumbnail: ResolvedBundleThumbnail | null;
  readonly source: "preview-file" | "manifest-fallback";
  readonly degradedReason: CardPreviewDegradedReason | null;
}
export interface BundleThumbnailData {
  readonly bytes: Uint8Array;
  readonly mimeType: SafeThumbnailMimeType;
  readonly path: string;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
}
export interface BundleType {
  readonly contentType: ContentType;
  readonly schema?: JsonSchema;
}
export interface SchemaDefinitions {
  readonly schema: JsonSchema;
  readonly definitions: ReadonlyMap<string, JsonSchema>;
}
export interface SchemaBlock extends SchemaDefinitions {
  readonly type: BundleType;
  readonly cid: CID;
  readonly bytes: Uint8Array;
}
export interface BundleLimits {
  bytes: number;
  blocks: number;
  blockBytes: number;
  parsingBytes: number;
  files: number;
  depth: number;
  jsonDepth: number;
  validationDepth: number;
  manifestBytes: number;
  schemaBytes: number;
  documentBytes: number;
  previewManifestBytes: number;
  previewThumbnailBytes: number;
  nodes: number;
}
export interface OpenBundleOptions {
  resolveCid(cid: CID, options: { signal?: AbortSignal }): Promise<Uint8Array>;
  signal?: AbortSignal;
  limits?: Partial<BundleLimits>;
  /** Read only .bundle.yaml, manifest.type and manifest.entry without enumerating sibling files/subtrees. */
  shallow?: boolean;
}
export interface ReadBundleCardPreviewOptions {
  resolveCid(cid: CID, options: { signal?: AbortSignal }): Promise<Uint8Array>;
  signal?: AbortSignal;
  limits?: Partial<BundleLimits>;
  mode?: "graceful" | "strict";
}
export interface ReadBundleCardPreviewsOptions extends ReadBundleCardPreviewOptions {
  concurrency?: number;
}
export type BundleCardPreviewBatchItem =
  | {
      readonly ok: true;
      readonly cid: string;
      readonly preview: BundleCardPreview;
    }
  | {
      readonly ok: false;
      readonly cid: string;
      readonly error: ContentBundleError;
    };
export interface ReadBundleThumbnailOptions {
  resolveCid(cid: CID, options: { signal?: AbortSignal }): Promise<Uint8Array>;
  signal?: AbortSignal;
  limits?: Partial<BundleLimits>;
}
export interface ContentBundle {
  readonly kind: "content";
  readonly cid: CID;
  readonly manifest: BundleManifest;
  readonly preview: BundlePreviewMetadata | null;
  readonly schemaKey: string;
  readonly schema: SchemaBlock;
  readonly validation: EntryValidation;
  readonly files: readonly string[];
  readFile(
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
}
export type EntryValidation = {
  readonly status: "validated" | "schema-absent" | "unsupported";
  readonly contentType: string;
};
export type ContentBundleErrorCode =
  | "MANIFEST_INVALID"
  | "PATH_INVALID"
  | "REFERENCE_INVALID"
  | "SCHEMA_INVALID"
  | "CONTENT_INVALID"
  | "CONTENT_UNAVAILABLE"
  | "LIMIT_EXCEEDED"
  | "OPTIONS_INVALID"
  | "ABORTED";
