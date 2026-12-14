import { useState, type KeyboardEvent } from "react";
import {
  entryDisplayName,
  entryKindLabel,
  shortCid,
  type ConsoleFsEntry,
} from "./model.js";
import { EntryKindIcon } from "./FileInspector.js";

function computeCoverAspectRatio(
  width: number | null | undefined,
  height: number | null | undefined,
): string | undefined {
  if (!width || !height || width <= 0 || height <= 0) {
    return undefined;
  }
  const clamped = Math.min(2.4, Math.max(0.75, width / height));
  return clamped.toFixed(4);
}

export interface ArtifactCardProps {
  readonly entry: ConsoleFsEntry;
  readonly selected: boolean;
  readonly tabIndex?: number;
  readonly showPathHint?: boolean;
  readonly onSelect: (entry: ConsoleFsEntry) => void;
  readonly onActivate: (entry: ConsoleFsEntry) => void;
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
}

export function ArtifactCard({
  entry,
  selected,
  tabIndex = 0,
  showPathHint = false,
  onSelect,
  onActivate,
  onKeyDown,
}: ArtifactCardProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const preview = entry.cardPreview ?? null;
  const layout =
    entry.kind === "bundle" && preview?.layout === "large"
      ? "large"
      : "compact";
  const title = preview?.title.trim() || entryDisplayName(entry);
  const description =
    preview?.description.trim() || entry.description?.trim() || "";

  const rawThumb = preview?.thumbnail ?? null;
  const thumbnailUrl = rawThumb?.url.trim() ?? "";
  const activeThumb =
    rawThumb && thumbnailUrl.length > 0 && failedUrl !== thumbnailUrl
      ? rawThumb
      : null;

  const coverAspectRatio =
    layout === "large"
      ? computeCoverAspectRatio(rawThumb?.width, rawThumb?.height)
      : undefined;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      onActivate(entry);
    }
  };

  const cardClass = [
    "artifact-card",
    layout === "large" ? "artifact-card--large" : "artifact-card--compact",
    selected ? "artifact-card-selected" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const mediaNode = activeThumb ? (
    <img
      className="artifact-card-thumb"
      src={thumbnailUrl}
      alt={activeThumb.alt.trim() || title}
      width={activeThumb.width ?? undefined}
      height={activeThumb.height ?? undefined}
      loading="lazy"
      decoding="async"
      onError={() => {
        setFailedUrl(thumbnailUrl);
      }}
    />
  ) : (
    <EntryKindIcon
      kind={entry.kind}
      available={entry.available}
      size={layout === "large" ? 28 : 20}
    />
  );

  return (
    <div
      role="option"
      tabIndex={tabIndex}
      aria-selected={selected}
      className={cardClass}
      data-testid="artifact-card"
      data-card-layout={layout}
      data-entry-path={entry.path}
      data-entry-kind={entry.kind}
      onClick={() => {
        onSelect(entry);
      }}
      onDoubleClick={() => {
        onActivate(entry);
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        className={
          layout === "large"
            ? "artifact-card-cover"
            : "artifact-card-thumb-slot"
        }
        style={coverAspectRatio ? { aspectRatio: coverAspectRatio } : undefined}
      >
        {mediaNode}
      </div>

      <div className="artifact-card-body">
        <div className="artifact-card-title" title={title}>
          {title}
        </div>
        {description && (
          <p className="artifact-card-desc" title={description}>
            {description}
          </p>
        )}
        <div className="artifact-card-meta">
          <span className="badge badge-muted artifact-card-badge">
            {entryKindLabel(entry.kind)}
          </span>
          {!entry.available && (
            <span className="badge badge-warn artifact-card-badge">不可用</span>
          )}
          {showPathHint ? (
            <span className="artifact-card-path mono" title={entry.path}>
              {entry.path}
            </span>
          ) : (
            entry.cid && (
              <span className="artifact-card-cid mono" title={entry.cid}>
                {shortCid(entry.cid)}
              </span>
            )
          )}
        </div>
      </div>
    </div>
  );
}
