import { useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import {
  formatBytes,
  type ConnectionEntry,
  type ConnectionsResponse,
  type DiagnosticEntry,
  type DiagnosticsResponse,
  type ProfileLoadState,
  type StorageResponse,
  type SwarmAvailability,
  type SwarmCatalogEntry,
} from "./model.js";
import type { SwarmSelectionContextValue } from "./swarm-context.js";
import { availabilityLabel, availabilityTone } from "./SwarmProfileMenu.js";

function sourceTagLabel(transport: ConnectionEntry["transport"]): string {
  if (transport === "local") return "本机";
  if (transport === "hub") return "Hub";
  return "Legacy";
}

function deriveConnectionAvailability(
  entry: ConnectionEntry,
  catalogMap: ReadonlyMap<string, SwarmCatalogEntry>,
): SwarmAvailability {
  const fromCatalog = catalogMap.get(entry.identityKey);
  if (fromCatalog) return fromCatalog.availability;
  if (entry.transport === "local") return "available";
  if (entry.transport === "legacy") return "unsupported";
  if (
    entry.reachability === "ok" &&
    entry.trust === "ok" &&
    entry.read === "ok"
  ) {
    return entry.stale ? "stale" : "available";
  }
  if (entry.reachability === "unobserved") return "unobserved";
  if (entry.read === "denied" || entry.trust === "denied") {
    return "unauthorized";
  }
  if (entry.reachability === "offline") return "offline";
  return "error";
}

function layerStatusLabel(status: string): string {
  const s = status.toLowerCase();
  if (s === "ok") return "正常";
  if (s === "unobserved") return "未探测";
  if (s === "denied") return "无权限";
  if (s === "offline") return "离线";
  if (s === "error") return "异常";
  if (s === "unsupported") return "不支持";
  return status;
}

function layerStatusTone(status: string): string {
  const s = status.toLowerCase();
  if (s === "ok") return "badge badge-ok";
  if (s === "denied" || s === "offline" || s === "error") {
    return "badge badge-danger";
  }
  if (s === "unsupported") return "badge badge-warn";
  return "badge badge-muted";
}

function storageCategoryLabel(category: string): string {
  const c = category.toLowerCase();
  if (c === "pin" || c === "pinned") return "固定 Pin";
  if (c === "history" || c === "run" || c === "runs") return "运行历史";
  if (c === "session" || c === "sessions" || c === "active-session") {
    return "活跃会话";
  }
  if (c === "sync" || c === "cache" || c === "swarm") return "同步缓存";
  return category;
}

function diagnosticStatusLabel(status: DiagnosticEntry["status"]): string {
  if (status === "conflict") return "冲突";
  if (status === "failed") return "失败";
  return "已同步";
}

function diagnosticStatusTone(status: DiagnosticEntry["status"]): string {
  if (status === "conflict" || status === "failed") return "badge badge-danger";
  return "badge badge-ok";
}

function diagnosticDefaultImpact(status: DiagnosticEntry["status"]): string {
  if (status === "conflict") {
    return "远端内容已先于本次写入更新，未发生静默覆盖。";
  }
  if (status === "failed") {
    return "本次同步或写入未能完成，请检查连接或权限状态。";
  }
  return "本次同步写入已确认完成。";
}

export interface ConnectionsSectionProps {
  readonly connections: ConnectionsResponse | null;
  readonly swarmCtx: SwarmSelectionContextValue;
  readonly busy: boolean;
  readonly hasClient: boolean;
  readonly onProbeAllConnections: () => void;
  readonly onProbeConnection: (identityKey: string) => void;
}

export function ConnectionsSection({
  connections,
  swarmCtx,
  busy,
  hasClient,
  onProbeAllConnections,
  onProbeConnection,
}: ConnectionsSectionProps) {
  const catalogMap = useMemo(() => {
    const map = new Map<string, SwarmCatalogEntry>();
    for (const item of swarmCtx.catalog) {
      map.set(item.identityKey, item);
    }
    return map;
  }, [swarmCtx.catalog]);

  const items = useMemo(() => connections?.items ?? [], [connections]);
  const [selectedKey, setSelectedKey] = useState<string | null>(
    swarmCtx.selectedIdentityKey,
  );

  useEffect(() => {
    if (items.length === 0) return;
    if (selectedKey && items.some((item) => item.identityKey === selectedKey)) {
      return;
    }
    const preferred =
      swarmCtx.selectedIdentityKey &&
      items.some((item) => item.identityKey === swarmCtx.selectedIdentityKey)
        ? swarmCtx.selectedIdentityKey
        : items[0]!.identityKey;
    setSelectedKey(preferred);
  }, [items, selectedKey, swarmCtx.selectedIdentityKey]);

  const activeItem =
    items.find((item) => item.identityKey === selectedKey) ?? items[0] ?? null;

  return (
    <section className="settings-section" aria-label="空间与连接">
      <header className="settings-section-head">
        <div>
          <h2>空间与连接</h2>
          <p className="settings-section-desc">
            管理本机与远端 Hub 空间的连通性、信任校验与读写权限。
          </p>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          data-testid="connections-probe-all"
          disabled={!hasClient || busy}
          onClick={onProbeAllConnections}
        >
          <RefreshCw size={13} aria-hidden="true" className="btn-icon" />
          {busy ? "探测中…" : "探测全部连接"}
        </button>
      </header>

      {!connections ? (
        <div className="settings-state-card" role="status">
          <p className="muted">正在加载空间与连接…</p>
        </div>
      ) : items.length === 0 ? (
        <div className="settings-state-card">
          <p className="muted">暂未发现已登记的空间或连接。</p>
        </div>
      ) : (
        <div className="settings-connections-split">
          <div
            className="settings-connections-list"
            role="listbox"
            aria-label="已登记空间列表"
          >
            {items.map((item) => {
              const availability = deriveConnectionAvailability(
                item,
                catalogMap,
              );
              const statusText =
                availabilityLabel(availability, item.transport) ?? "已连接";
              const isCurrentBrowsing =
                item.identityKey === swarmCtx.selectedIdentityKey;
              const isSelected = activeItem?.identityKey === item.identityKey;
              const displayName =
                item.transport === "local"
                  ? "local"
                  : (item.alias ?? "(未命名)");

              return (
                <button
                  key={item.identityKey}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-connection-key={item.identityKey}
                  className={
                    isSelected
                      ? "settings-conn-item settings-conn-item-selected"
                      : "settings-conn-item"
                  }
                  onClick={() => {
                    setSelectedKey(item.identityKey);
                  }}
                >
                  <div className="settings-conn-item-top">
                    <span className="settings-conn-name">{displayName}</span>
                    <span className={availabilityTone(availability)}>
                      {statusText}
                    </span>
                  </div>
                  <div className="settings-conn-item-meta">
                    <span className="badge badge-muted">
                      {sourceTagLabel(item.transport)}
                    </span>
                    {isCurrentBrowsing && (
                      <span className="badge swarm-scope-badge">当前浏览</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {activeItem && (
            <div className="settings-connection-detail">
              {(() => {
                const availability = deriveConnectionAvailability(
                  activeItem,
                  catalogMap,
                );
                const statusText =
                  availabilityLabel(availability, activeItem.transport) ??
                  "已连接";
                const isCurrentBrowsing =
                  activeItem.identityKey === swarmCtx.selectedIdentityKey;
                const displayName =
                  activeItem.transport === "local"
                    ? "local"
                    : (activeItem.alias ?? "(未命名)");

                return (
                  <>
                    <div className="settings-detail-head">
                      <div className="badge-row">
                        <h3>{displayName}</h3>
                        <span className="badge badge-muted">
                          {sourceTagLabel(activeItem.transport)}
                        </span>
                        <span className={availabilityTone(availability)}>
                          {statusText}
                        </span>
                        {isCurrentBrowsing && (
                          <span className="badge swarm-scope-badge">
                            当前浏览
                          </span>
                        )}
                      </div>
                      {activeItem.transport === "hub" && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          data-testid="connection-probe-one"
                          disabled={!hasClient || busy}
                          onClick={() => {
                            onProbeConnection(activeItem.identityKey);
                          }}
                        >
                          <RefreshCw
                            size={13}
                            aria-hidden="true"
                            className="btn-icon"
                          />
                          {busy
                            ? "探测中…"
                            : activeItem.errorCode
                              ? "重试"
                              : "探测连接"}
                        </button>
                      )}
                    </div>

                    <div
                      className="settings-diag-grid"
                      aria-label="四层连接诊断"
                    >
                      <div className="settings-diag-cell">
                        <span className="settings-diag-label">可达性</span>
                        <span
                          className={layerStatusTone(activeItem.reachability)}
                        >
                          {layerStatusLabel(activeItem.reachability)}
                        </span>
                      </div>
                      <div className="settings-diag-cell">
                        <span className="settings-diag-label">信任校验</span>
                        <span className={layerStatusTone(activeItem.trust)}>
                          {layerStatusLabel(activeItem.trust)}
                        </span>
                      </div>
                      <div className="settings-diag-cell">
                        <span className="settings-diag-label">读权限</span>
                        <span className={layerStatusTone(activeItem.read)}>
                          {layerStatusLabel(activeItem.read)}
                        </span>
                      </div>
                      <div className="settings-diag-cell">
                        <span className="settings-diag-label">写权限</span>
                        <span className={layerStatusTone(activeItem.write)}>
                          {layerStatusLabel(activeItem.write)}
                        </span>
                      </div>
                    </div>

                    <dl className="settings-kv-list">
                      <div>
                        <dt>最近观测时间</dt>
                        <dd className="mono">
                          {activeItem.observedAt ?? "尚未探测"}
                        </dd>
                      </div>
                      <div>
                        <dt>观测新鲜度</dt>
                        <dd>
                          <span
                            className={
                              activeItem.stale
                                ? "badge badge-warn"
                                : "badge badge-ok"
                            }
                          >
                            {activeItem.stale ? "缓存可能过期" : "最新观测"}
                          </span>
                        </dd>
                      </div>
                    </dl>

                    {(activeItem.errorCode || activeItem.errorMessage) && (
                      <div className="alert-banner" role="alert">
                        <strong>错误原因：</strong>
                        <span className="mono">
                          {activeItem.errorCode ?? "PROBE_FAILED"}
                        </span>
                        {activeItem.errorMessage
                          ? ` — ${activeItem.errorMessage}`
                          : ""}
                      </div>
                    )}

                    <details className="settings-details">
                      <summary>技术详情</summary>
                      <dl className="settings-tech-dl">
                        <div>
                          <dt>URL</dt>
                          <dd className="mono">{activeItem.url ?? "—"}</dd>
                        </div>
                        <div>
                          <dt>Owner</dt>
                          <dd className="mono">{activeItem.owner ?? "—"}</dd>
                        </div>
                        <div>
                          <dt>Swarm ID</dt>
                          <dd className="mono">{activeItem.swarmId ?? "—"}</dd>
                        </div>
                        <div>
                          <dt>Identity Key</dt>
                          <dd className="mono">{activeItem.identityKey}</dd>
                        </div>
                        <div>
                          <dt>Last Seq</dt>
                          <dd className="mono">
                            {activeItem.lastSeq !== null
                              ? String(activeItem.lastSeq)
                              : "—"}
                          </dd>
                        </div>
                        <div>
                          <dt>Last HEAD CID</dt>
                          <dd className="mono">
                            {activeItem.lastHeadCid ?? "—"}
                          </dd>
                        </div>
                        <div>
                          <dt>最近成功</dt>
                          <dd className="mono">
                            {activeItem.lastSuccessAt ?? "—"}
                          </dd>
                        </div>
                        <div>
                          <dt>最近失败</dt>
                          <dd className="mono">
                            {activeItem.lastFailureAt ?? "—"}
                          </dd>
                        </div>
                      </dl>
                    </details>
                  </>
                );
              })()}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export interface StorageSectionProps {
  readonly storage: StorageResponse | null;
  readonly busy: boolean;
  readonly hasClient: boolean;
  readonly onRefresh: () => void;
}

export function StorageSection({
  storage,
  busy,
  hasClient,
  onRefresh,
}: StorageSectionProps) {
  const st = storage?.storage ?? null;
  const cachedBytes = st?.cachedBytes ?? 0;
  const protectedPct =
    st && cachedBytes > 0
      ? Math.min(100, (st.protectedBytes / cachedBytes) * 100)
      : 0;
  const tempPct =
    st && cachedBytes > 0
      ? Math.min(
          100 - protectedPct,
          (st.tempProtection.uniqueLocalBytes / cachedBytes) * 100,
        )
      : 0;

  return (
    <section className="settings-section" aria-label="本地存储">
      <header className="settings-section-head">
        <div>
          <div className="badge-row">
            <h2>本地存储</h2>
            {storage && (
              <span
                className={
                  storage.completeness === "complete"
                    ? "badge badge-ok"
                    : "badge badge-warn"
                }
              >
                {storage.completeness === "complete" ? "完整观测" : "部分观测"}
              </span>
            )}
          </div>
          <p className="settings-section-desc">
            查看本机内容缓存占用、受保护并集与保留归属分布。
          </p>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={!hasClient || busy}
          onClick={onRefresh}
        >
          <RefreshCw size={13} aria-hidden="true" className="btn-icon" />
          刷新
        </button>
      </header>

      {!st ? (
        <div className="settings-state-card" role="status">
          <p className="muted">正在加载本地存储观测…</p>
        </div>
      ) : (
        <>
          <div className="settings-metric-cards">
            <div className="settings-metric-card">
              <span className="settings-metric-label">本地缓存总计</span>
              <strong className="settings-metric-value mono">
                {formatBytes(st.cachedBytes)}
              </strong>
            </div>
            <div className="settings-metric-card">
              <span className="settings-metric-label">已受保护并集</span>
              <strong className="settings-metric-value mono">
                {formatBytes(st.protectedBytes)}
              </strong>
              <span className="settings-metric-sub">
                含固定 Pin {formatBytes(st.pinnedBytes)}
              </span>
            </div>
            <div className="settings-metric-card">
              <span className="settings-metric-label">临时保护</span>
              <strong className="settings-metric-value mono">
                {formatBytes(st.tempProtection.uniqueLocalBytes)}
              </strong>
              <span className="settings-metric-sub">
                {st.tempProtection.intentRoots} 意图 ·{" "}
                {st.tempProtection.stagedBlocks} 暂存块
              </span>
            </div>
            <div className="settings-metric-card">
              <span className="settings-metric-label">可回收空间</span>
              <strong className="settings-metric-value">未估算</strong>
            </div>
          </div>

          <div className="storage-ratio-card" data-testid="storage-ratio-bar">
            <div className="storage-ratio-track" aria-hidden="true">
              {cachedBytes > 0 && protectedPct > 0 && (
                <div
                  className="storage-ratio-seg storage-ratio-protected"
                  style={{ width: `${protectedPct.toFixed(2)}%` }}
                />
              )}
              {cachedBytes > 0 && tempPct > 0 && (
                <div
                  className="storage-ratio-seg storage-ratio-temp"
                  style={{ width: `${tempPct.toFixed(2)}%` }}
                />
              )}
            </div>
            <div className="storage-ratio-legend">
              {cachedBytes === 0 ? (
                <span className="muted">当前无本地缓存块</span>
              ) : (
                <>
                  <span className="storage-legend-item">
                    <span className="storage-dot storage-dot-protected" />
                    已受保护并集（{protectedPct.toFixed(1)}%）
                  </span>
                  <span className="storage-legend-item">
                    <span className="storage-dot storage-dot-temp" />
                    临时保护（{tempPct.toFixed(1)}%）
                  </span>
                </>
              )}
            </div>
          </div>

          {!st.complete && (
            <div className="alert-banner" role="alert">
              <strong>部分观测：</strong>
              {st.incompleteReason ?? "未提供详细原因"}
              ——当前显示的字节数为下界，而非完整总计。
            </div>
          )}

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>归属标识</th>
                  <th>归属类别</th>
                  <th>生命周期</th>
                  <th>独占本地字节</th>
                  <th>完整性</th>
                </tr>
              </thead>
              <tbody>
                {st.owners.map((owner) => (
                  <tr key={owner.ownerId}>
                    <td className="mono">{owner.ownerId}</td>
                    <td>
                      <span className="badge badge-muted">
                        {storageCategoryLabel(owner.category)}
                      </span>
                    </td>
                    <td className="muted">{owner.lifecycle}</td>
                    <td className="mono">
                      {formatBytes(owner.uniqueLocalBytes)}
                    </td>
                    <td>
                      <span
                        className={
                          owner.complete ? "badge badge-ok" : "badge badge-warn"
                        }
                      >
                        {owner.complete
                          ? "完整"
                          : `缺失 ${owner.missingBlocks.length} 块`}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <details
            className="settings-details"
            data-testid="storage-tech-details"
          >
            <summary>技术详情与口径说明</summary>
            <dl className="settings-tech-dl">
              <div>
                <dt>共享块去重说明</dt>
                <dd>{st.overlapNote}</dd>
              </div>
              <div>
                <dt>可回收空间口径</dt>
                <dd>{st.reclaimableNote}</dd>
              </div>
              <div>
                <dt>内置应用 CAR（独立口径）</dt>
                <dd>
                  {st.hostBuiltin.count} 个应用 ·{" "}
                  {formatBytes(st.hostBuiltin.totalBlockBytes)} —{" "}
                  {st.hostBuiltin.note}
                </dd>
              </div>
            </dl>
            {st.owners.length > 0 && (
              <div className="settings-tech-owners">
                {st.owners.map((owner) => (
                  <div key={owner.ownerId} className="settings-tech-owner-row">
                    <strong className="mono">{owner.ownerId}</strong>
                    <div className="mono muted">
                      递归根：
                      {owner.recursiveRoots.length > 0
                        ? owner.recursiveRoots.join(", ")
                        : "无"}
                    </div>
                    <div className="mono muted">
                      直接根：
                      {owner.directRoots.length > 0
                        ? owner.directRoots.join(", ")
                        : "无"}
                    </div>
                    {owner.missingBlocks.length > 0 && (
                      <div className="mono muted">
                        缺失块：{owner.missingBlocks.join(", ")}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </details>
        </>
      )}
    </section>
  );
}

export interface DiagnosticsSectionProps {
  readonly diagnostics: DiagnosticsResponse | null;
  readonly busy: boolean;
  readonly hasClient: boolean;
  readonly onRefresh: () => void;
}

export function DiagnosticsSection({
  diagnostics,
  busy,
  hasClient,
  onRefresh,
}: DiagnosticsSectionProps) {
  return (
    <section className="settings-section" aria-label="同步与诊断">
      <header className="settings-section-head">
        <div>
          <h2>同步与诊断</h2>
          <p className="settings-section-desc">
            保留 {diagnostics?.totalRetained ?? 0} 条记录 · 观测起点{" "}
            <span className="mono">
              {diagnostics?.coverageStart ?? "暂无记录"}
            </span>
          </p>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={!hasClient || busy}
          onClick={onRefresh}
        >
          <RefreshCw size={13} aria-hidden="true" className="btn-icon" />
          刷新
        </button>
      </header>

      {!diagnostics ? (
        <div className="settings-state-card" role="status">
          <p className="muted">正在加载同步与诊断记录…</p>
        </div>
      ) : diagnostics.items.length === 0 ? (
        <div className="settings-state-card">
          <p className="muted">观测起点以来暂无写入冲突或同步异常记录。</p>
        </div>
      ) : (
        <div className="diagnostics-timeline" role="list">
          {diagnostics.items.map((ev) => {
            const swarmDisplay =
              ev.swarm.alias ||
              ev.swarm.url ||
              ev.swarm.swarmId ||
              "本机 / 未知空间";
            const impactText = ev.message || diagnosticDefaultImpact(ev.status);

            return (
              <article
                key={ev.eventId}
                role="listitem"
                className={
                  ev.status === "conflict" || ev.status === "failed"
                    ? "diagnostic-card diagnostic-card-alert"
                    : "diagnostic-card"
                }
              >
                <div className="diagnostic-card-head">
                  <div className="badge-row">
                    <span className={diagnosticStatusTone(ev.status)}>
                      {diagnosticStatusLabel(ev.status)}
                    </span>
                    <strong className="mono">{ev.operation}</strong>
                  </div>
                  <span className="mono meta-time">{ev.observedAt}</span>
                </div>

                <dl className="settings-kv-list">
                  <div>
                    <dt>冲突路径</dt>
                    <dd className="mono">{ev.path ?? "（未记录路径）"}</dd>
                  </div>
                  <div>
                    <dt>所属空间</dt>
                    <dd>{swarmDisplay}</dd>
                  </div>
                  <div>
                    <dt>来源</dt>
                    <dd className="mono">{ev.source}</dd>
                  </div>
                </dl>

                <p className="diagnostic-impact">{impactText}</p>

                <details
                  className="settings-details"
                  data-testid="diagnostic-tech-details"
                >
                  <summary>技术详情</summary>
                  <dl className="settings-tech-dl">
                    <div>
                      <dt>事件 ID</dt>
                      <dd className="mono">{ev.eventId}</dd>
                    </div>
                    <div>
                      <dt>错误码</dt>
                      <dd className="mono">{ev.code ?? "—"}</dd>
                    </div>
                    <div>
                      <dt>期望 CID</dt>
                      <dd className="mono">{ev.expectedCid ?? "—"}</dd>
                    </div>
                    <div>
                      <dt>实际 CID</dt>
                      <dd className="mono">{ev.actualCid ?? "—"}</dd>
                    </div>
                    <div>
                      <dt>序号 (Seq)</dt>
                      <dd className="mono">
                        {ev.seq !== null ? String(ev.seq) : "—"}
                      </dd>
                    </div>
                    <div>
                      <dt>返回 HEAD</dt>
                      <dd className="mono">{ev.headCid ?? "—"}</dd>
                    </div>
                    <div>
                      <dt>自动合并证据</dt>
                      <dd>
                        {ev.mergeEvidence === "explicit"
                          ? "已明确记录"
                          : "未知"}
                      </dd>
                    </div>
                  </dl>
                </details>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export interface ProfileSectionProps {
  readonly profileState: ProfileLoadState;
  readonly hasClient: boolean;
  readonly onRetryProfile: () => void;
}

export function ProfileSection({
  profileState,
  hasClient,
  onRetryProfile,
}: ProfileSectionProps) {
  const trimmedName =
    profileState.status === "ready" &&
    profileState.displayName &&
    profileState.displayName.trim().length > 0
      ? profileState.displayName.trim()
      : null;

  return (
    <section
      className="settings-section"
      aria-label="资料与配置"
      data-testid="profile-section"
    >
      <header className="settings-section-head">
        <div>
          <h2>资料与配置</h2>
          <p className="settings-section-desc">
            查看本机账号身份信息与只读配置落点。
          </p>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={!hasClient || profileState.status === "loading"}
          onClick={onRetryProfile}
        >
          <RefreshCw size={13} aria-hidden="true" className="btn-icon" />
          重新读取
        </button>
      </header>

      <div className="settings-profile-card">
        {profileState.status === "loading" && (
          <>
            <div className="badge-row">
              <h3>读取中…</h3>
              <span className="badge badge-muted">读取中</span>
            </div>
            <p className="muted">正在读取本机账号 Profile 信息…</p>
          </>
        )}

        {profileState.status === "ready" && trimmedName !== null && (
          <>
            <div className="badge-row">
              <h3>{trimmedName}</h3>
              <span className="badge badge-ok">已配置</span>
            </div>
            <p className="muted">
              当前本机身份名称已配置
              {profileState.sampledAt
                ? `（采样时间：${profileState.sampledAt}）`
                : ""}
              。
            </p>
          </>
        )}

        {profileState.status === "ready" && trimmedName === null && (
          <>
            <div className="badge-row">
              <h3>未配置名称</h3>
              <span className="badge badge-muted">未配置</span>
            </div>
            <p className="muted">
              本机尚未设置 Profile 显示名称，顶栏将以默认占位「Profile」展示。
            </p>
          </>
        )}

        {profileState.status === "error" && (
          <>
            <div className="badge-row">
              <h3>读取失败</h3>
              <span className="badge badge-danger">异常</span>
            </div>
            <p className="muted">{profileState.error}</p>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!hasClient}
                onClick={onRetryProfile}
              >
                重试
              </button>
            </div>
          </>
        )}
      </div>

      <div className="settings-reserved-grid">
        <article className="settings-reserved-card">
          <h3>本机身份资料</h3>
          <p className="muted">
            当前只读，后续版本将支持在此编辑本机显示名称与简介。
          </p>
        </article>
        <article className="settings-reserved-card">
          <h3>有效配置</h3>
          <p className="muted">
            预留给 US-16，后续支持查看本机配置来源与当前生效值。
          </p>
        </article>
      </div>
    </section>
  );
}
