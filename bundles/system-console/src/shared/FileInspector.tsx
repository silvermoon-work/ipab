import { useEffect } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  FileText,
  Folder,
  FolderOpen,
  HelpCircle,
  Package,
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
  size = 15,
}: {
  readonly kind: ConsoleFsEntryKind;
  readonly size?: number;
}) {
  if (kind === "bundle") {
    return <Package size={size} aria-hidden="true" className="entry-icon" />;
  }
  if (kind === "dir") {
    return <Folder size={size} aria-hidden="true" className="entry-icon" />;
  }
  if (kind === "file") {
    return <FileText size={size} aria-hidden="true" className="entry-icon" />;
  }
  return <HelpCircle size={size} aria-hidden="true" className="entry-icon" />;
}

export interface FileInspectorProps {
  readonly swarmName: string;
  readonly entry: ConsoleFsEntry | null;
  readonly statResponse: ConsoleFsStatResponse | null;
  readonly statLoading: boolean;
  readonly statError: string | null;
  readonly onRetryStat: () => void;
  readonly onEnterBundle: (path: string) => void;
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

  return (
    <aside
      className={
        isNarrow ? "inspector-panel inspector-panel-narrow" : "inspector-panel"
      }
      aria-label="对象详情"
      data-testid="file-inspector"
    >
      {isNarrow && onCloseNarrow && (
        <div className="inspector-narrow-bar">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onCloseNarrow}
          >
            <ArrowLeft size={14} aria-hidden="true" className="btn-icon" />
            <span>返回列表</span>
          </button>
        </div>
      )}

      <header className="inspector-head">
        <div className="inspector-title-row">
          <EntryKindIcon kind={effectiveEntry.kind} size={18} />
          <h3 className="inspector-title">{displayName}</h3>
        </div>
        <div className="badge-row">
          <span className="badge badge-muted">
            {entryKindLabel(effectiveEntry.kind)}
          </span>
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
      </header>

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
            className="btn btn-ghost btn-sm"
            onClick={onRetryStat}
          >
            重试
          </button>
        </div>
      )}

      <dl className="inspector-meta">
        <div>
          <dt>所属 Swarm</dt>
          <dd className="inspector-value">{swarmName}</dd>
        </div>
        <div>
          <dt>名称</dt>
          <dd className="inspector-value">
            {displayName}
            {effectiveEntry.kind === "bundle" &&
              effectiveEntry.title &&
              effectiveEntry.title !== effectiveEntry.name && (
                <span className="muted mono inspector-subname">
                  {" "}
                  ({effectiveEntry.name})
                </span>
              )}
          </dd>
        </div>
        <div>
          <dt>类型</dt>
          <dd className="inspector-value">
            {entryKindLabel(effectiveEntry.kind)}
          </dd>
        </div>
        <div>
          <dt>完整路径</dt>
          <dd className="mono inspector-value">{effectiveEntry.path}</dd>
        </div>
        <div>
          <dt>简介</dt>
          <dd className="inspector-value">
            {effectiveEntry.description ? (
              effectiveEntry.description
            ) : (
              <span className="muted">暂无简介</span>
            )}
          </dd>
        </div>
        <div>
          <dt>完整 CID</dt>
          <dd className="mono inspector-value">
            {effectiveEntry.cid ?? "无可用 CID"}
          </dd>
        </div>
        <div>
          <dt>内容链接</dt>
          <dd className="mono inspector-value">{contentLink ?? "—"}</dd>
        </div>
        {effectiveEntry.size !== null && (
          <div>
            <dt>大小</dt>
            <dd className="mono inspector-value">
              {formatBytes(effectiveEntry.size)}
            </dd>
          </div>
        )}
        {effectiveEntry.entryCount !== null && (
          <div>
            <dt>条目数</dt>
            <dd className="mono inspector-value">
              {effectiveEntry.entryCount}
            </dd>
          </div>
        )}
      </dl>

      <div className="inspector-actions">
        <CopyContentLinkAction
          cid={effectiveEntry.cid}
          contentLink={effectiveEntry.contentLink}
          unavailable={!effectiveEntry.available}
        />
        {effectiveEntry.kind === "bundle" && effectiveEntry.available && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              onEnterBundle(effectiveEntry.path);
            }}
          >
            <FolderOpen size={14} aria-hidden="true" className="btn-icon" />
            <span>查看内部文件</span>
          </button>
        )}
      </div>

      <p className="footnote">
        CID 标识当前这份确定内容；内容变化后会生成新的
        CID。复制链接仅传递内容标识，不保证接收方一定具备获取该内容的网络或权限条件。
      </p>
    </aside>
  );
}
