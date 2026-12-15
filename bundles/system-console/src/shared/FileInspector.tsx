import { useEffect, type ReactNode } from "react";
import {
  BundleSnapshotsView,
  type SnapshotDisplayItem,
} from "@ipab/bundle-preview-ui/react";
import {
  AlertTriangle,
  ChevronLeft,
  FileText,
  Folder,
  FolderOpen,
  HelpCircle,
  Package,
  Play,
  RefreshCw,
} from "lucide-react";
import {
  entryDisplayName,
  entryKindLabel,
  formatBytes,
  formatCidContentLink,
  type ConsoleFsEntry,
  type ConsoleFsEntryKind,
  type ConsoleFsStatResponse,
} from "./model.js";
import { CopyContentLinkAction } from "./CopyContentLinkAction.js";

export function EntryKindIcon({
  kind,
  available = true,
  size = 15,
}: {
  readonly kind: ConsoleFsEntryKind;
  readonly available?: boolean;
  readonly size?: number;
}) {
  if (!available) {
    return (
      <AlertTriangle
        size={size}
        aria-hidden="true"
        className="entry-icon entry-icon-warn"
      />
    );
  }
  if (kind === "bundle") {
    return (
      <Package
        size={size}
        aria-hidden="true"
        className="entry-icon entry-icon-bundle"
      />
    );
  }
  if (kind === "dir") {
    return (
      <Folder
        size={size}
        aria-hidden="true"
        className="entry-icon entry-icon-dir"
      />
    );
  }
  if (kind === "file") {
    return (
      <FileText
        size={size}
        aria-hidden="true"
        className="entry-icon entry-icon-file"
      />
    );
  }
  return (
    <HelpCircle
      size={size}
      aria-hidden="true"
      className="entry-icon entry-icon-unknown"
    />
  );
}

export interface FileInspectorProps {
  readonly swarmName: string;
  readonly entry: ConsoleFsEntry | null;
  readonly statResponse: ConsoleFsStatResponse | null;
  readonly statLoading: boolean;
  readonly statError: string | null;
  readonly onRetryStat: () => void;
  readonly onEnterBundle: (path: string) => void;
  readonly onOpenEmbeddedBundle?: (entry: ConsoleFsEntry) => void;
  readonly isEmbeddedOpen?: boolean;
  readonly embeddedPanel?: ReactNode;
  readonly isNarrow: boolean;
  readonly onCloseNarrow?: () => void;
}

export function FileInspector({
  swarmName,
  entry,
  statResponse,
  statLoading,
  statError,
  onRetryStat,
  onEnterBundle,
  onOpenEmbeddedBundle,
  isEmbeddedOpen = false,
  embeddedPanel,
  isNarrow,
  onCloseNarrow,
}: FileInspectorProps) {
  useEffect(() => {
    if (!isNarrow || !entry || !onCloseNarrow) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCloseNarrow();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isNarrow, entry, onCloseNarrow]);

  if (!entry) {
    if (isNarrow) return null;
    return (
      <aside className="inspector-panel inspector-empty" aria-label="对象详情">
        <p className="muted">
          在左侧列表中单击任意 Bundle、目录或文件以查看基本信息与完整 CID。
        </p>
      </aside>
    );
  }

  const effectiveEntry =
    statResponse && statResponse.entry.path === entry.path
      ? statResponse.entry
      : entry;
  const displayName = entryDisplayName(effectiveEntry);
  const contentLink =
    effectiveEntry.contentLink ?? formatCidContentLink(effectiveEntry.cid);
  const preview =
    effectiveEntry.kind === "bundle"
      ? (effectiveEntry.cardPreview ?? null)
      : null;
  const snapshotItems: SnapshotDisplayItem[] = (preview?.snapshots ?? [])
    .filter((snapshot) => snapshot.url.trim().length > 0)
    .map((snapshot) => ({
      id: snapshot.id,
      src: snapshot.url.trim(),
      title: snapshot.title,
      alt: snapshot.alt,
      width: snapshot.width,
      height: snapshot.height,
      mimeType: snapshot.mimeType,
    }));
  const rawPreviewThumb = preview?.thumbnail ?? null;
  const previewUrl = rawPreviewThumb?.url.trim() ?? "";
  const previewThumbnail =
    rawPreviewThumb && previewUrl.length > 0
      ? {
          src: previewUrl,
          alt: rawPreviewThumb.alt.trim() || displayName,
          width: rawPreviewThumb.width,
          height: rawPreviewThumb.height,
        }
      : null;
  const hasVisualPreview =
    snapshotItems.length > 0 || previewThumbnail !== null;

  return (
    <aside
      className={
        isNarrow
          ? embeddedPanel
            ? "inspector-panel inspector-panel-narrow inspector-panel-embedded"
            : "inspector-panel inspector-panel-narrow"
          : embeddedPanel
            ? "inspector-panel inspector-panel-embedded"
            : "inspector-panel"
      }
      aria-label="对象详情"
      data-testid="file-inspector"
    >
      {isNarrow && onCloseNarrow && (
        <div className="inspector-narrow-bar">
          <button
            type="button"
            className="icon-btn"
            aria-label="返回列表"
            title="返回列表"
            onClick={onCloseNarrow}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
        </div>
      )}

      <header className="inspector-hero">
        {hasVisualPreview ? (
          <div
            className="inspector-preview-snapshots-wrap"
            data-testid="inspector-preview-snapshots"
          >
            <BundleSnapshotsView
              mode="gallery"
              snapshots={snapshotItems}
              thumbnail={previewThumbnail}
              onOpenApp={
                effectiveEntry.kind === "bundle" &&
                effectiveEntry.available &&
                onOpenEmbeddedBundle
                  ? () => {
                      onOpenEmbeddedBundle(effectiveEntry);
                    }
                  : undefined
              }
            />
          </div>
        ) : (
          <div className="inspector-hero-icon">
            <EntryKindIcon
              kind={effectiveEntry.kind}
              available={effectiveEntry.available}
              size={30}
            />
          </div>
        )}
        <div className="inspector-hero-text">
          <h3 className="inspector-title">{displayName}</h3>
          <p className="inspector-subtitle">
            {entryKindLabel(effectiveEntry.kind)} · {swarmName}
            {effectiveEntry.kind === "bundle" &&
              effectiveEntry.title &&
              effectiveEntry.title !== effectiveEntry.name && (
                <span className="mono"> ({effectiveEntry.name})</span>
              )}
          </p>
        </div>
        {(statLoading || !effectiveEntry.available) && (
          <div className="badge-row">
            {statLoading && (
              <span className="badge badge-muted">加载详情中…</span>
            )}
            {!effectiveEntry.available && (
              <span className="badge badge-warn">
                <AlertTriangle
                  size={12}
                  aria-hidden="true"
                  className="badge-icon"
                />
                记录存在 · 内容暂不可用
              </span>
            )}
          </div>
        )}
      </header>

      <div className="inspector-actions">
        {effectiveEntry.kind === "bundle" &&
          effectiveEntry.available &&
          onOpenEmbeddedBundle && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-testid="open-embedded-bundle-btn"
              disabled={isEmbeddedOpen}
              onClick={() => {
                onOpenEmbeddedBundle(effectiveEntry);
              }}
            >
              <Play size={13} aria-hidden="true" />
              在面板中打开应用
            </button>
          )}
        <CopyContentLinkAction
          cid={effectiveEntry.cid}
          contentLink={effectiveEntry.contentLink}
          unavailable={!effectiveEntry.available}
        />
        {effectiveEntry.kind === "bundle" && effectiveEntry.available && (
          <button
            type="button"
            className="icon-btn"
            aria-label="进入内部文件"
            title="进入内部文件"
            onClick={() => {
              onEnterBundle(effectiveEntry.path);
            }}
          >
            <FolderOpen size={15} aria-hidden="true" />
          </button>
        )}
      </div>

      {embeddedPanel && (
        <div
          className="inspector-embed-section"
          data-testid="file-inspector-embed"
        >
          {embeddedPanel}
        </div>
      )}

      {!effectiveEntry.available && (
        <div className="notice-banner inspector-unavailable" role="status">
          <div>
            <strong>已找到该名称记录，但当前无法取得其内容。</strong>
            <p className="inspector-unavailable-reason">
              {effectiveEntry.unavailableReason ??
                "本地缓存缺少该内容块或远端暂不可达，无法读取完整内容。"}
            </p>
          </div>
        </div>
      )}

      {statError && (
        <div className="alert-banner alert-banner-row" role="alert">
          <span>
            <strong>详情读取失败：</strong>
            {statError}
          </span>
          <button
            type="button"
            className="icon-btn"
            aria-label="重试"
            title="重试"
            onClick={onRetryStat}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="inspector-info-section">
        <div className="inspector-section-label">Information</div>
        <dl className="inspector-info-list">
          <div className="inspector-info-row">
            <dt>所属 Swarm</dt>
            <dd className="inspector-value">{swarmName}</dd>
          </div>
          <div className="inspector-info-row">
            <dt>路径</dt>
            <dd className="mono inspector-value">{effectiveEntry.path}</dd>
          </div>
          <div className="inspector-info-row">
            <dt>简介</dt>
            <dd className="inspector-value">
              {effectiveEntry.description ? (
                effectiveEntry.description
              ) : (
                <span className="muted">暂无简介</span>
              )}
            </dd>
          </div>
          {effectiveEntry.size !== null && (
            <div className="inspector-info-row">
              <dt>大小</dt>
              <dd className="mono inspector-value">
                {formatBytes(effectiveEntry.size)}
              </dd>
            </div>
          )}
          {effectiveEntry.entryCount !== null && (
            <div className="inspector-info-row">
              <dt>条目数</dt>
              <dd className="mono inspector-value">
                {effectiveEntry.entryCount}
              </dd>
            </div>
          )}
          <div className="inspector-info-row inspector-info-row-stack">
            <dt>完整 CID</dt>
            <dd className="mono inspector-value">
              {effectiveEntry.cid ?? "无可用 CID"}
            </dd>
          </div>
          <div className="inspector-info-row inspector-info-row-stack">
            <dt>内容链接</dt>
            <dd className="mono inspector-value">{contentLink ?? "—"}</dd>
          </div>
          {preview?.degradedReason && (
            <div
              className="inspector-info-row inspector-info-row-stack"
              data-testid="inspector-preview-degraded"
            >
              <dt>预览降级</dt>
              <dd className="inspector-value inspector-degraded-note">
                <span>卡片预览已回退为默认展示，不影响正常查看。</span>
                <span className="mono inspector-degraded-code">
                  {preview.degradedReason}
                </span>
              </dd>
            </div>
          )}
        </dl>
      </div>

      <p className="footnote">
        CID 标识当前这份确定内容；内容变化后会生成新的
        CID。复制链接仅传递内容标识，不保证接收方一定具备获取该内容的网络或权限条件。
      </p>
    </aside>
  );
}
