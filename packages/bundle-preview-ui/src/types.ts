export type SafeSnapshotMimeType =
  "image/png" | "image/jpeg" | "image/webp" | "image/avif" | "image/svg+xml";

export type BundleSnapshotsMode = "gallery" | "single" | "strip";

export type SnapshotMissingPolicy = "placeholder" | "fallback-first";

export interface SnapshotDisplayItem {
  readonly id: string;
  readonly src?: string | undefined;
  readonly title?: string | null | undefined;
  readonly alt?: string | undefined;
  readonly width?: number | null | undefined;
  readonly height?: number | null | undefined;
  readonly mimeType?: SafeSnapshotMimeType | undefined;
}

export interface SnapshotThumbnailItem {
  readonly src: string;
  readonly alt?: string | undefined;
  readonly width?: number | null | undefined;
  readonly height?: number | null | undefined;
}

export interface SnapshotSelectEventDetail {
  readonly snapshotId: string;
}

export interface BundleSnapshotsViewProps {
  readonly mode?: BundleSnapshotsMode | undefined;
  readonly snapshots: readonly SnapshotDisplayItem[];
  readonly activeId?: string | undefined;
  readonly defaultActiveId?: string | undefined;
  readonly thumbnail?: SnapshotThumbnailItem | null | undefined;
  readonly resolveSnapshotSrc?:
    ((item: SnapshotDisplayItem) => string | Promise<string>) | undefined;
  readonly missingPolicy?: SnapshotMissingPolicy | undefined;
  readonly showCaption?: boolean | undefined;
  readonly emptyLabel?: string | undefined;
  readonly onSelect?: ((snapshotId: string) => void) | undefined;
  readonly onOpenApp?: (() => void) | undefined;
}
