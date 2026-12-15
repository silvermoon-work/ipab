import { createElement, useEffect, useRef } from "react";
import type { CSSProperties, ReactElement } from "react";
import {
  DEFAULT_SNAPSHOTS_TAG_NAME,
  registerBundleSnapshotsElement,
} from "./element.js";
import type { IpabBundleSnapshotsElement } from "./element.js";
import type { BundleSnapshotsViewProps } from "./types.js";

export interface BundleSnapshotsReactProps extends BundleSnapshotsViewProps {
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
}

export function BundleSnapshotsView(
  props: BundleSnapshotsReactProps,
): ReactElement {
  registerBundleSnapshotsElement();

  const elementRef = useRef<IpabBundleSnapshotsElement | null>(null);

  const {
    mode,
    snapshots,
    activeId,
    defaultActiveId,
    thumbnail,
    resolveSnapshotSrc,
    missingPolicy,
    showCaption,
    emptyLabel,
    onSelect,
    onOpenApp,
    className,
    style,
  } = props;

  useEffect(() => {
    const el = elementRef.current;
    if (!el) return;
    el.updateProps({
      mode,
      snapshots,
      activeId,
      defaultActiveId,
      thumbnail,
      resolveSnapshotSrc,
      missingPolicy,
      showCaption,
      emptyLabel,
      onSelect,
      onOpenApp,
    });
  }, [
    mode,
    snapshots,
    activeId,
    defaultActiveId,
    thumbnail,
    resolveSnapshotSrc,
    missingPolicy,
    showCaption,
    emptyLabel,
    onSelect,
    onOpenApp,
  ]);

  return createElement(DEFAULT_SNAPSHOTS_TAG_NAME, {
    ref: elementRef,
    className,
    style,
  });
}

export type {
  BundleSnapshotsMode,
  BundleSnapshotsViewProps,
  SafeSnapshotMimeType,
  SnapshotDisplayItem,
  SnapshotMissingPolicy,
  SnapshotSelectEventDetail,
  SnapshotThumbnailItem,
} from "./types.js";
